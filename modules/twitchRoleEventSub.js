// Twitch EventSub WebSocket support for VIP role-sync updates.
//
// The polling/sync command path remains the source of truth, but EventSub can
// keep connected broadcaster state fresher when the provider connection is live.
const WebSocket = require(`ws`);
const { URL } = require(`node:url`);
const { Op } = require(`sequelize`);
const { TwitchRoleConfigs, TwitchRoleEventMessages } = require(`../database/dbObjects.js`);
const {
	applyTwitchRoleEvent,
	helixRequest,
} = require(`./twitchRoles.js`);
const { info, warn, error } = require(`../utils/writeLog.js`);

const EVENTSUB_WEBSOCKET_URL = `wss://eventsub.wss.twitch.tv/ws`;
const EVENTSUB_WEBSOCKET_HOST = `eventsub.wss.twitch.tv`;
const EVENTSUB_WEBSOCKET_PATHS = new Set([`/`, `/ws`]);
const RECONNECT_DELAY_MS = 15000;
const KEEPALIVE_GRACE_MS = 5000;
const DEFAULT_KEEPALIVE_TIMEOUT_MS = 30000;
const EVENT_MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SUBSCRIPTION_TYPES = [
	{ roleType: `vip`, shouldHave: true, type: `channel.vip.add` },
	{ roleType: `vip`, shouldHave: false, type: `channel.vip.remove` },
];

async function pruneOldEventMessages(now = Date.now()) {
	const cutoff = new Date(now - EVENT_MESSAGE_RETENTION_MS);
	return TwitchRoleEventMessages.destroy({
		where: {
			receivedAt: { [Op.lt]: cutoff },
		},
	});
}

let activeService = null;

function eventDetails(subscriptionType) {
	return SUBSCRIPTION_TYPES.find(details => details.type === subscriptionType) || null;
}

function sanitizeUrlReasonValue(value, fallback = `unknown`) {
	const normalized = String(value || fallback).replace(/[^\w.:/-]/gu, `_`);

	return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function normalizeEventSubWebSocketUrl(rawUrl) {
	let parsedUrl;

	try {
		parsedUrl = new URL(String(rawUrl));
	} catch {
		return null;
	}

	if (
		parsedUrl.protocol !== `wss:` ||
		parsedUrl.hostname !== EVENTSUB_WEBSOCKET_HOST ||
		!EVENTSUB_WEBSOCKET_PATHS.has(parsedUrl.pathname) ||
		parsedUrl.port ||
		parsedUrl.username ||
		parsedUrl.password ||
		parsedUrl.hash
	) {
		return null;
	}

	const trustedUrl = new URL(EVENTSUB_WEBSOCKET_URL);

	trustedUrl.pathname = parsedUrl.pathname;
	trustedUrl.search = parsedUrl.search;
	return trustedUrl.href;
}

function getEventSubWebSocketUrlRejectionReason(rawUrl) {
	let parsedUrl;

	try {
		parsedUrl = new URL(String(rawUrl));
	} catch {
		return `invalid URL`;
	}

	if (parsedUrl.protocol !== `wss:`) {
		return `protocol ${sanitizeUrlReasonValue(parsedUrl.protocol)} is not wss:`;
	}

	if (parsedUrl.hostname !== EVENTSUB_WEBSOCKET_HOST) {
		return `host ${sanitizeUrlReasonValue(parsedUrl.hostname)} is not ${EVENTSUB_WEBSOCKET_HOST}`;
	}

	if (!EVENTSUB_WEBSOCKET_PATHS.has(parsedUrl.pathname)) {
		return `path ${sanitizeUrlReasonValue(parsedUrl.pathname, `/`)} is not / or /ws`;
	}

	if (parsedUrl.port) {
		return `non-default port ${sanitizeUrlReasonValue(parsedUrl.port)} is not trusted`;
	}

	if (parsedUrl.username || parsedUrl.password) {
		return `URL includes credentials`;
	}

	if (parsedUrl.hash) {
		return `URL includes a fragment`;
	}

	return `URL failed trust validation`;
}

function createService(client) {
	let socket = null;
	let replacingSocket = null;
	let reconnectTimer = null;
	let keepaliveTimer = null;
	let keepaliveTimeoutMs = DEFAULT_KEEPALIVE_TIMEOUT_MS;
	let connectingPromise = null;
	let pausedForNoConfigs = false;
	let stopped = false;
	const activeTasks = new Set();

	function trackTask(task) {
		const pending = Promise.resolve(task);
		activeTasks.add(pending);
		void pending.then(
			() => activeTasks.delete(pending),
			() => activeTasks.delete(pending),
		);
		return pending;
	}

	function clearReconnectTimer() {
		if (reconnectTimer) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
	}

	function clearKeepaliveTimer() {
		if (keepaliveTimer) {
			clearTimeout(keepaliveTimer);
			keepaliveTimer = null;
		}
	}

	function resetKeepaliveTimer(ws) {
		clearKeepaliveTimer();
		if (stopped || socket !== ws) {
			return;
		}

		// Twitch closes or drops silent EventSub sockets after keepalive_timeout_seconds.
		// Reconnect proactively if neither keepalive nor notification arrives in time.
		keepaliveTimer = setTimeout(() => {
			keepaliveTimer = null;
			if (stopped || socket !== ws) {
				return;
			}
			warn(`Twitch role EventSub keepalive timed out after ${keepaliveTimeoutMs} ms; reconnecting.`);
			try {
				ws.terminate?.();
			} catch {
				ws.close(1000, `Keepalive timeout`);
			}
		}, keepaliveTimeoutMs + KEEPALIVE_GRACE_MS);
		keepaliveTimer.unref?.();
	}

	function scheduleReconnect() {
		if (stopped || reconnectTimer) {
			return;
		}

		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			trackTask(connectWhenConfigured());
		}, RECONNECT_DELAY_MS);
		reconnectTimer.unref?.();
	}

	async function getBroadcasterConfigs() {
		const configs = await TwitchRoleConfigs.findAll({
			order: [[`guildId`, `ASC`]],
		});

		return configs.filter(config =>
			config.broadcasterTwitchUserId &&
			config.vipRoleId,
		);
	}

	async function subscribeConfig(sessionId, config) {
		for (const subscription of SUBSCRIPTION_TYPES) {
			if (!config.vipRoleId) {
				continue;
			}

			try {
				await helixRequest(config, `/eventsub/subscriptions`, {
					method: `POST`,
					acceptStatuses: [409],
					body: {
						type: subscription.type,
						version: `1`,
						condition: {
							broadcaster_user_id: config.broadcasterTwitchUserId,
						},
						transport: {
							method: `websocket`,
							session_id: sessionId,
						},
					},
				});
			} catch (err) {
				warn(`Failed to subscribe to ${subscription.type} for Twitch broadcaster ${config.broadcasterLogin || config.broadcasterTwitchUserId}: ${err.message}`);
			}
		}
	}

	async function subscribeSession(sessionId) {
		const configs = await getBroadcasterConfigs();

		if (!configs.length) {
			pausedForNoConfigs = true;
			info(`Twitch role EventSub paused; no broadcaster role mappings configured.`);
			return false;
		}

		pausedForNoConfigs = false;
		await Promise.all(configs.map(config => subscribeConfig(sessionId, config)));
		info(`Twitch role EventSub subscribed for ${configs.length} broadcaster configuration(s).`);
		return true;
	}

	async function markEventSeen(metadata, subscriptionType, event) {
		if (!metadata?.message_id) {
			return true;
		}

		const [record, created] = await TwitchRoleEventMessages.findOrCreate({
			where: { messageId: metadata.message_id },
			defaults: {
				messageId: metadata.message_id,
				subscriptionType,
				broadcasterTwitchUserId: event.broadcaster_user_id,
				twitchUserId: event.user_id,
				receivedAt: new Date(),
			},
		});

		return Boolean(record && created);
	}

	async function handleNotification(message) {
		const subscriptionType = message.payload?.subscription?.type;
		const details = eventDetails(subscriptionType);
		const event = message.payload?.event;

		if (!details || !event?.user_id || !event?.broadcaster_user_id) {
			return;
		}

		const isNew = await markEventSeen(message.metadata, subscriptionType, event);

		if (!isNew) {
			return;
		}

		const result = await applyTwitchRoleEvent(client, {
			broadcasterTwitchUserId: event.broadcaster_user_id,
			roleType: details.roleType,
			shouldHave: details.shouldHave,
			twitchUserId: event.user_id,
		});

		info(
			`Processed Twitch ${subscriptionType} for ${event.user_login || event.user_id}: ` +
			`added ${result.added}, removed ${result.removed}, skipped ${result.skipped}.`,
		);
	}

	async function handleMessage(ws, raw) {
		let message;

		try {
			message = JSON.parse(raw.toString());
		} catch (err) {
			warn(`Received invalid Twitch EventSub WebSocket message: ${err.message}`);
			return;
		}

		const messageType = message.metadata?.message_type;
		resetKeepaliveTimer(ws);

		if (messageType === `session_welcome`) {
			const timeoutSeconds = Number(message.payload?.session?.keepalive_timeout_seconds);
			if (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) {
				keepaliveTimeoutMs = timeoutSeconds * 1000;
				resetKeepaliveTimer(ws);
			}

			// Close the superseded socket only after Twitch confirms the replacement session.
			const previousSocket = replacingSocket && replacingSocket !== ws ? replacingSocket : null;
			const isReconnectSwap = Boolean(previousSocket);
			replacingSocket = null;
			const sessionId = message.payload?.session?.id;

			if (previousSocket && previousSocket.readyState === WebSocket.OPEN) {
				previousSocket.close(1000, `EventSub session replaced`);
			}

			// Twitch preserves existing subscriptions across session_reconnect handoffs.
			if (sessionId && !isReconnectSwap) {
				const subscribed = await subscribeSession(sessionId);

				if (!subscribed && socket === ws && ws.readyState === WebSocket.OPEN) {
					ws.close(1000, `No Twitch role EventSub subscriptions configured`);
				}
			}
		} else if (messageType === `session_reconnect`) {
			const reconnectUrl = message.payload?.session?.reconnect_url;

			if (reconnectUrl) {
				connect(reconnectUrl, { isReconnect: true });
			}
		} else if (messageType === `notification`) {
			await handleNotification(message);
		} else if (messageType === `revocation`) {
			warn(`Twitch EventSub subscription was revoked: ${message.payload?.subscription?.type || `unknown type`}.`);
		}
	}

	function connect(url, { isReconnect = false } = {}) {
		if (stopped) {
			return;
		}

		const trustedUrl = normalizeEventSubWebSocketUrl(url);

		if (!trustedUrl) {
			// Reconnect URLs can include sensitive query strings, so log only the
			// validation failure category instead of the raw URL Twitch provided.
			warn(`Rejected untrusted Twitch EventSub WebSocket URL: ${getEventSubWebSocketUrlRejectionReason(url)}.`);
			if (socket && socket.readyState === WebSocket.OPEN) {
				socket.close(1000, `Rejected EventSub reconnect URL`);
			}
			scheduleReconnect();
			return;
		}

		clearReconnectTimer();

		const priorSocket = socket;
		if (isReconnect && priorSocket && priorSocket.readyState === WebSocket.OPEN) {
			replacingSocket = priorSocket;
		} else if (priorSocket && priorSocket.readyState !== WebSocket.CLOSED) {
			priorSocket.close(1000, `Replacing EventSub socket`);
		}

		const ws = new WebSocket(trustedUrl);
		socket = ws;

		ws.on(`open`, () => {
			info(`Twitch role EventSub WebSocket connected.`);
			resetKeepaliveTimer(ws);
		});

		ws.on(`message`, raw => {
			if (stopped) {
				return;
			}
			trackTask(handleMessage(ws, raw).catch(err => error(`Failed to handle Twitch EventSub message:`, err)));
		});

		ws.on(`close`, () => {
			if (replacingSocket === ws) {
				replacingSocket = null;
			}
			if (socket === ws && !stopped) {
				clearKeepaliveTimer();
				if (pausedForNoConfigs) {
					socket = null;
					return;
				}

				warn(`Twitch role EventSub WebSocket closed; reconnecting soon.`);
				scheduleReconnect();
			}
		});

		ws.on(`error`, err => {
			warn(`Twitch role EventSub WebSocket error: ${err.message}`);
		});
	}

	async function connectWhenConfigured() {
		if (stopped) {
			return;
		}

		if (connectingPromise) {
			return connectingPromise;
		}

		connectingPromise = (async () => {
			try {
				const configs = await getBroadcasterConfigs();

				if (!configs.length) {
					pausedForNoConfigs = true;
					info(`Twitch role EventSub paused; no broadcaster role mappings configured.`);
					return;
				}

				pausedForNoConfigs = false;
				connect(EVENTSUB_WEBSOCKET_URL);
			} catch (err) {
				error(`Failed to prepare Twitch role EventSub connection:`, err);
				scheduleReconnect();
			}
		})().finally(() => {
			connectingPromise = null;
		});

		return connectingPromise;
	}

	function start() {
		stopped = false;
		trackTask(pruneOldEventMessages().catch(err => warn(`Failed to prune old Twitch EventSub dedup rows: ${err.message}`)));
		trackTask(connectWhenConfigured());
	}

	function stop() {
		stopped = true;
		clearReconnectTimer();
		clearKeepaliveTimer();

		if (replacingSocket) {
			replacingSocket.close(1000, `Hachi shutting down`);
			replacingSocket = null;
		}

		if (socket) {
			socket.close(1000, `Hachi shutting down`);
			socket = null;
		}
		// Closing the socket prevents new messages; finish handlers that already
		// started before Sequelize closes its connections.
		return Promise.allSettled([...activeTasks]);
	}

	function restart() {
		clearReconnectTimer();
		clearKeepaliveTimer();
		pausedForNoConfigs = false;

		if (replacingSocket) {
			replacingSocket.close(1000, `Hachi refreshing Twitch EventSub subscriptions`);
			replacingSocket = null;
		}

		if (socket) {
			socket.close(1000, `Hachi refreshing Twitch EventSub subscriptions`);
			socket = null;
		}

		if (!stopped) {
			trackTask(connectWhenConfigured());
		}
	}

	return {
		restart,
		start,
		stop,
	};
}

function startTwitchRoleEventSub(client) {
	if (activeService) {
		return activeService;
	}

	activeService = createService(client);
	activeService.start();
	return activeService;
}

function stopTwitchRoleEventSub() {
	if (!activeService) {
		return Promise.resolve();
	}

	const stopped = activeService.stop();
	activeService = null;
	return stopped;
}

module.exports = {
	getEventSubWebSocketUrlRejectionReason,
	normalizeEventSubWebSocketUrl,
	pruneOldEventMessages,
	startTwitchRoleEventSub,
	stopTwitchRoleEventSub,
};
