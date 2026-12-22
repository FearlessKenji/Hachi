// Bound provider HTTP calls so a stalled API cannot hold a polling job forever,
// and honor short HTTP 429 retry hints before surfacing rate limits.
const PROVIDER_HTTP_TIMEOUT_MS = 20_000;
const MAX_RATE_LIMIT_WAIT_MS = 5_000;

function readAuthorizationHeader(headers) {
	if (!headers) {
		return null;
	}

	if (typeof headers.get === `function`) {
		return headers.get(`authorization`);
	}

	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === `authorization`) {
			return value;
		}
	}

	return null;
}

function parseRateLimitDelayMs(response) {
	const retryAfter = response.headers?.get?.(`retry-after`);
	if (retryAfter) {
		const seconds = Number(retryAfter);
		if (Number.isFinite(seconds) && seconds > 0) {
			return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.ceil(seconds * 1000));
		}
		const targetDate = Date.parse(retryAfter);
		if (Number.isFinite(targetDate) && targetDate > Date.now()) {
			return Math.min(MAX_RATE_LIMIT_WAIT_MS, targetDate - Date.now());
		}
	}

	const resetHeader = response.headers?.get?.(`ratelimit-reset`);
	if (resetHeader) {
		const resetEpoch = Number(resetHeader);
		if (Number.isFinite(resetEpoch)) {
			const resetMs = resetEpoch > 1e12 ? resetEpoch : resetEpoch * 1000;
			if (resetMs > Date.now()) {
				return Math.min(MAX_RATE_LIMIT_WAIT_MS, resetMs - Date.now());
			}
		}
	}

	return 0;
}

function sleep(ms, signal = null) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason || Object.assign(new Error(`Request aborted.`), { name: `AbortError` }));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason || Object.assign(new Error(`Request aborted.`), { name: `AbortError` }));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener?.(`abort`, onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener?.(`abort`, onAbort, { once: true });
	});
}

async function fetchProviderApi(url, options = {}) {
	const { appTokenProvider, ...requestOptions } = options;
	const createSignal = () => {
		const timeoutSignal = globalThis.AbortSignal.timeout(PROVIDER_HTTP_TIMEOUT_MS);
		return requestOptions.signal ?
			globalThis.AbortSignal.any([requestOptions.signal, timeoutSignal]) :
			timeoutSignal;
	};

	let response = await fetch(url, { ...requestOptions, signal: createSignal() });

	// Honor short HTTP 429 retry hints once when the request is idempotent (GET/HEAD)
	// and has a short Retry-After / Ratelimit-Reset window.
	const method = String(requestOptions.method || `GET`).toUpperCase();
	if (response.status === 429 && (method === `GET` || method === `HEAD`)) {
		const waitMs = parseRateLimitDelayMs(response);
		if (waitMs > 0) {
			await response.body?.cancel?.().catch(() => null);
			await sleep(waitMs, requestOptions.signal || null);
			response = await fetch(url, { ...requestOptions, signal: createSignal() });
		}
	}

	if (response.status === 401 && appTokenProvider) {
		// Only calls explicitly using an app token participate. Twitch broadcaster
		// OAuth and device authorization have their own recovery paths.
		const authorization = readAuthorizationHeader(requestOptions.headers);
		const rejectedToken = typeof authorization === `string` && authorization.startsWith(`Bearer `) ?
			authorization.slice(`Bearer `.length) :
			null;
		const { handleUnauthorizedToken } = require(`../auth/refreshAuthTokens.js`);
		handleUnauthorizedToken(appTokenProvider, rejectedToken);
	}
	return response;
}

module.exports = { fetchProviderApi };
