// Kick VoD lookup helper.
//
// Match Kick's past streams to the announcement's saved start time before
// supplying a replay link. The newest listed video may belong to another stream.
const { error, info, warn } = require(`../utils/writeLog.js`);
const { formatStreamTime } = require(`./streamUtils.js`);
const { fetchProviderApi } = require(`./providerFetch.js`);
const missingChannelWarnings = new Set();
const securityPolicyWarnings = new Set();
const REPLAY_ERROR_REPEAT_MS = 30 * 60 * 1000;
const MAX_REPLAY_ERROR_KEYS = 200;
const replayFailures = new Map();

function addBoundedWarning(warningSet, key) {
	warningSet.delete(key);
	warningSet.add(key);
	if (warningSet.size > MAX_REPLAY_ERROR_KEYS) {
		warningSet.delete(warningSet.values().next().value);
	}
}

function logReplayFailure(channelName, err) {
	const now = Date.now();
	const previous = replayFailures.get(channelName);
	if (previous && now - previous.lastLoggedAt < REPLAY_ERROR_REPEAT_MS) {
		previous.suppressedCount++;
		return;
	}

	const repeats = previous?.suppressedCount ? ` (${previous.suppressedCount} repeated failure(s) suppressed)` : ``;
	error(`Failed to fetch Kick VoD for ${channelName}${repeats}:`, err);
	// Each entry belongs to a configured broadcaster; cap retained failures in
	// case many stale names accumulate across successive stream polls.
	replayFailures.delete(channelName);
	replayFailures.set(channelName, { lastLoggedAt: now, suppressedCount: 0 });
	if (replayFailures.size > MAX_REPLAY_ERROR_KEYS) {
		replayFailures.delete(replayFailures.keys().next().value);
	}
}

function logReplayRecovery(channelName) {
	const hadFailure = replayFailures.delete(channelName);
	const hadMissingChannel = missingChannelWarnings.delete(channelName);
	const hadSecurityBlock = securityPolicyWarnings.delete(channelName);
	if (hadFailure || hadMissingChannel || hadSecurityBlock) {
		info(`Kick VoD lookup recovered for ${channelName}.`);
	}
}

function isSecurityPolicyBlock(status, text) {
	return status === 403 && /security policy/iu.test(String(text || ``));
}

function parseKickStartTime(value) {
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value;
	}
	if (typeof value !== `string` || !value.trim()) {
		return null;
	}
	// Kick's replay endpoint can omit the zone on a SQL-style UTC timestamp.
	const rawTime = value.trim().replace(` `, `T`);
	const zonedTime = /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(rawTime) ? rawTime : `${rawTime}Z`;
	const date = new Date(zonedTime);
	return Number.isNaN(date.getTime()) ? null : date;
}

function matchesStartLabel(livestream, startLabel) {
	for (const value of [livestream?.start_time, livestream?.created_at]) {
		const date = parseKickStartTime(value);
		// Old announcements retain only a displayed minute. Never link a replay
		// when more than one past stream fits that approximate window.
		if (date && [-60_000, 0, 60_000].some(offset =>
			formatStreamTime(new Date(date.getTime() + offset)) === startLabel)) {
			return true;
		}
	}

	return false;
}

function hasPlayableVod(livestream) {
	const video = livestream?.video;
	return Boolean(video?.uuid && !video.deleted_at && !video.is_private);
}

async function getLatest(channelName, startLabel = null, providerStartTime = null) {
	const safeSlug = String(channelName || ``).trim();
	if (!safeSlug || !/^[a-z0-9_-]+$/iu.test(safeSlug)) {
		return null;
	}

	try {
		// Kick emptied previous_livestreams on /api/v1/channels/<slug>; past
		// broadcasts and their video UUIDs now come from /api/v2/channels/<slug>/videos.
		const res = await fetchProviderApi(
			`https://kick.com/api/v2/channels/${encodeURIComponent(safeSlug)}/videos`,
			{
				headers: {
					'Accept': `application/json`,
					'User-Agent': `Hachi`,
				},
			});

		if (!res.ok) {
			const text = await res.text();

			if (isSecurityPolicyBlock(res.status, text)) {
				if (!securityPolicyWarnings.has(safeSlug)) {
					warn(`Kick VoD lookup was blocked by Kick's security policy for ${safeSlug}.`);
					addBoundedWarning(securityPolicyWarnings, safeSlug);
				}
				return {
					blocked: true,
					retryable: true,
					url: null,
				};
			}
			if (res.status === 404) {
				if (!missingChannelWarnings.has(safeSlug)) {
					warn(`Kick's VoD endpoint returned HTTP 404 for ${safeSlug}; the replay lookup will be retried.`);
					addBoundedWarning(missingChannelWarnings, safeSlug);
				}
				return { retryable: true, url: null };
			}

			throw new Error(`HTTP ${res.status} - ${text.slice(0, 240)}`);
		}

		const data = await res.json();
		const pastStreams = Array.isArray(data) ?
			data.filter(Boolean) :
			(Array.isArray(data?.previous_livestreams) ? data.previous_livestreams.filter(Boolean) : []);
		const exactStart = parseKickStartTime(providerStartTime);
		let matchingStreams;
		if (exactStart) {
			// Compare to the second to separate rapid restarts hidden by the
			// Discord footer minute.
			matchingStreams = pastStreams.filter(stream => {
				const pastStart = parseKickStartTime(stream.start_time || stream.created_at);
				return pastStart && Math.floor(pastStart.getTime() / 1000) ===
					Math.floor(exactStart.getTime() / 1000);
			});
		} else if (startLabel) {
			matchingStreams = pastStreams.filter(stream => matchesStartLabel(stream, startLabel));
		} else {
			// The v2 videos list includes an active livestream at index 0 with is_live: true.
			// Skip active broadcasts when falling back without a saved start timestamp.
			matchingStreams = pastStreams.filter(stream => !stream.is_live).slice(0, 1);
		}
		// An ambiguous legacy minute is safer left pending than linked to the
		// wrong session. The first ended item without a saved start is a best effort.
		const livestream = matchingStreams.length === 1 ? matchingStreams[0] : null;

		if (!hasPlayableVod(livestream)) {
			logReplayRecovery(safeSlug);
			return null;
		}

		const resolvedSlug = typeof data?.slug === `string` && /^[a-z0-9_-]+$/iu.test(data.slug) ? data.slug : safeSlug;
		const vod = {
			title: livestream.session_title,
			startTime: livestream.start_time || livestream.created_at || null,
			url: `https://kick.com/${encodeURIComponent(resolvedSlug)}/videos/${encodeURIComponent(String(livestream.video.uuid))}`,
			thumbnail: livestream.thumbnail?.src ||
				(typeof livestream.thumbnail === `string` ? livestream.thumbnail : null) ||
				livestream.video.thumbnail?.src ||
				(typeof livestream.video.thumbnail === `string` ? livestream.video.thumbnail : null),
		};
		logReplayRecovery(safeSlug);
		return vod;
	} catch (err) {
		logReplayFailure(safeSlug, err);
		return { retryable: true, url: null };
	}
}

module.exports = {
	getLatest,
	isSecurityPolicyBlock,
	parseKickStartTime,
};
