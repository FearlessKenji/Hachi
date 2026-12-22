// Provider poll health and watchdog support.
//
// A cron callback can otherwise remain pending forever while Node continues
// handling Discord events. Persist the active stage, bound each poll, and exit
// for PM2 recovery when the provider loop stops making progress.
const { StreamPollHealth } = require(`../database/dbObjects.js`);
const { error, debug } = require(`../utils/writeLog.js`);

const MIN_WATCHDOG_MS = 60_000;
const MAX_WATCHDOG_MS = 5 * 60_000;
const FALLBACK_INTERVAL_MS = 60_000;
const STALL_EXIT_DELAY_MS = 100;
const HEALTH_DETAIL_LENGTH = 2_000;

const noopProviderPollContext = Object.freeze({
	stage: async () => null,
	isExpired: () => false,
});

class PollWatchdogTimeoutError extends Error {
	constructor(provider, stage, detail, elapsedMs, watchdogMs) {
		super(`${provider} poll exceeded its ${watchdogMs} ms watchdog while in stage ${stage} (${elapsedMs} ms elapsed).`);
		this.name = `PollWatchdogTimeoutError`;
		this.code = `POLL_WATCHDOG_TIMEOUT`;
		this.pollProvider = provider;
		this.pollStage = stage;
		this.pollDetail = detail;
		this.elapsedMs = elapsedMs;
		this.watchdogMs = watchdogMs;
	}
}

function normalizeIntervalMs(intervalMs) {
	const numeric = Number(intervalMs);
	return Number.isFinite(numeric) && numeric > 0 ? numeric : FALLBACK_INTERVAL_MS;
}

function watchdogTimeoutMs(intervalMs) {
	const normalized = normalizeIntervalMs(intervalMs);
	return Math.max(MIN_WATCHDOG_MS, Math.min(MAX_WATCHDOG_MS, normalized * 2));
}

function serializeDetail(detail) {
	if (detail === null || detail === undefined) {
		return null;
	}

	try {
		return JSON.stringify(detail).slice(0, HEALTH_DETAIL_LENGTH);
	} catch {
		return String(detail).slice(0, HEALTH_DETAIL_LENGTH);
	}
}

async function persistHealth(provider, state) {
	await StreamPollHealth.upsert({
		provider,
		...state,
	});
}

function defaultOnStall(errorValue) {
	const meta = {
		elapsedMs: errorValue.elapsedMs,
		stage: errorValue.pollStage,
		detail: errorValue.pollDetail || null,
		watchdogMs: errorValue.watchdogMs,
	};
	error(`${errorValue.pollProvider} poll watchdog expired. Restarting through PM2.`, errorValue, {
		meta,
		module: `stream-poll`,
	});
	setTimeout(() => process.exit(1), STALL_EXIT_DELAY_MS);
}

async function runProviderPoll({
	provider,
	intervalMs,
	task,
	watchdogMs = watchdogTimeoutMs(intervalMs),
	onStall = defaultOnStall,
	healthWriter = persistHealth,
} = {}) {
	if (typeof task !== `function`) {
		throw new TypeError(`Provider poll task must be a function.`);
	}

	const startedAt = new Date();
	const normalizedWatchdogMs = Math.max(1, Number(watchdogMs) || watchdogTimeoutMs(intervalMs));
	let activeStage = `starting`;
	let activeDetail = null;
	let expired = false;
	let timedOut = false;
	let watchdogTimer;
	const state = {
		lastStartedAt: startedAt,
		lastCompletedAt: null,
		lastDurationMs: null,
		lastStatus: `running`,
		lastStage: activeStage,
		lastDetail: null,
		lastError: null,
		configuredCount: 0,
		liveCount: 0,
		notificationCount: 0,
		errorCount: 0,
	};

	const controller = new globalThis.AbortController();
	const context = {
		async stage(stage, detail = null) {
			if (expired) {
				return;
			}

			activeStage = String(stage || `unknown`);
			activeDetail = detail;
			state.lastStage = activeStage;
			state.lastDetail = serializeDetail(activeDetail);
			if (!expired) {
				await healthWriter(provider, { ...state });
			}
		},
		isExpired: () => expired,
		signal: controller.signal,
	};

	const execution = (async () => {
		await healthWriter(provider, { ...state });
		const summary = await task(context);
		if (expired) {
			return null;
		}

		const completedAt = new Date();
		Object.assign(state, {
			lastCompletedAt: completedAt,
			lastDurationMs: completedAt.getTime() - startedAt.getTime(),
			lastStatus: summary?.status || `completed`,
			lastStage: `completed`,
			lastDetail: null,
			lastError: null,
			configuredCount: Number(summary?.configuredCount) || 0,
			liveCount: Number(summary?.liveCount) || 0,
			notificationCount: Number(summary?.notificationCount) || 0,
			errorCount: Number(summary?.errorCount) || 0,
		});
		if (!expired) {
			await healthWriter(provider, { ...state });
		}
		return summary || {};
	})();

	const timeout = new Promise((_, reject) => {
		watchdogTimer = setTimeout(() => {
			timedOut = true;
			expired = true;
			controller.abort(new Error(`${provider} poll watchdog expired.`));
			const elapsedMs = Date.now() - startedAt.getTime();
			reject(new PollWatchdogTimeoutError(
				provider,
				activeStage,
				activeDetail,
				elapsedMs,
				normalizedWatchdogMs,
			));
		}, normalizedWatchdogMs);
	});

	try {
		return await Promise.race([execution, timeout]);
	} catch (err) {
		clearTimeout(watchdogTimer);
		expired = true;
		// Suppress late rejections from an abandoned execution after watchdog timeout
		// so they do not trigger unhandledRejection crash dumps.
		if (timedOut) {
			execution.catch(() => null);
		}
		Object.assign(state, {
			lastStatus: timedOut ? `stalled` : `failed`,
			lastStage: timedOut ? activeStage : state.lastStage,
			lastDetail: serializeDetail(activeDetail),
			lastError: err?.message || String(err),
			lastDurationMs: Date.now() - startedAt.getTime(),
		});

		if (timedOut) {
			const stalledWrite = healthWriter(provider, { ...state }).catch(healthError => {
				error(`Failed to persist stalled ${provider} poll health.`, healthError, {
					module: `stream-poll`,
				});
			});
			await Promise.race([
				stalledWrite,
				new Promise(resolve => {
					const timer = setTimeout(resolve, 1_000);
					timer.unref?.();
				}),
			]);
			onStall(err);
			return null;
		}

		const failure = err instanceof Error ? err : new Error(String(err));
		failure.pollProvider = provider;
		failure.pollStage = activeStage;
		failure.pollDetail = activeDetail;
		await healthWriter(provider, { ...state }).catch(healthError => {
			error(`Failed to persist failed ${provider} poll health.`, healthError, {
				module: `stream-poll`,
			});
		});
		throw failure;
	} finally {
		clearTimeout(watchdogTimer);
		if (!timedOut) {
			debug(`${provider} poll ${expired ? `ended` : `completed`} with stage ${activeStage}.`, {
				meta: { durationMs: Date.now() - startedAt.getTime(), provider },
				module: `stream-poll`,
			});
		}
	}
}

module.exports = {
	MIN_WATCHDOG_MS,
	MAX_WATCHDOG_MS,
	PollWatchdogTimeoutError,
	noopProviderPollContext,
	runProviderPoll,
	watchdogTimeoutMs,
};
