// Shared stream-notification helpers.
//
// Twitch and Kick notifications use the same Discord-side behavior: find target
// channels, build embeds and link buttons, fetch/edit messages, track offline
// reconnect grace windows, format role mentions, and load server/channel state.
const {
	ActionRowBuilder,
	AttachmentBuilder,
	ButtonBuilder,
	ButtonStyle,
	EmbedBuilder,
} = require(`discord.js`);
const { Buffer } = require(`node:buffer`);
const { createHash } = require(`node:crypto`);
const { URL } = require(`node:url`);
const { Op } = require(`sequelize`);
const { Servers, Channels } = require(`../database/dbObjects.js`);
const { fetchProviderApi } = require(`./providerFetch.js`);
const { warn } = require(`../utils/writeLog.js`);

const STREAM_TIME_ZONE = `America/New_York`;
const STREAM_HANDLE_PATTERN = /^[a-z0-9_-]+$/u;
// Retry age begins when Hachi confirms the stream ended, not when it started.
const VOD_WAIT_MS = 6 * 60 * 60 * 1000;
// Refresh viewer counts and live stream preview frames every 5 minutes while
// still applying title, category, button, and offline updates immediately.
const VIEWER_ONLY_EDIT_INTERVAL_MS = 5 * 60 * 1000;
const LIVE_PREVIEW_REFRESH_INTERVAL_MS = VIEWER_ONLY_EDIT_INTERVAL_MS;
// Newly started streams often serve a cached prior frame or placeholder during
// the first ~60-90 seconds. Probe early after posting so the first fresh live
// frame replaces it as soon as possible, then settle into the 5-minute interval.
const STARTUP_PREVIEW_PROBE_INTERVAL_MS = 45 * 1000;
const STARTUP_PREVIEW_REFRESH_DELAY_MS = 90 * 1000;
const STARTUP_PREVIEW_WARMUP_WINDOW_MS = 3 * 60 * 1000;
const MAX_PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;
const ATTACHMENT_IMAGE_PATTERN = /^attachment:\/\/[a-zA-Z0-9_.-]+$/u;
const KICK_PREVIEW_FILENAME_PATTERN = /(?:^|\/)kick-preview-\d+\.(?:jpe?g|png|webp)$/iu;
// Wait 90 seconds before marking a live stream ended so brief OBS/ingest drops
// reconnect cleanly on the same Discord alert without a duplicate ping.
const OFFLINE_GRACE_MS = 90 * 1000;
const MAX_TRACKED_STATE_ENTRIES = 2000;
const liveAlertStates = new Map();
const offlineGraceEntries = new Map();

function setBoundedMapEntry(map, key, value) {
	map.delete(key);
	map.set(key, value);
	if (map.size > MAX_TRACKED_STATE_ENTRIES) {
		map.delete(map.keys().next().value);
	}
}

function getLiveAlertState(messageId) {
	return messageId ? liveAlertStates.get(messageId) || null : null;
}

function setLiveAlertState(messageId, state) {
	if (!messageId) {
		return;
	}
	setBoundedMapEntry(liveAlertStates, messageId, state);
}

function offlineGraceKey(provider, channelId) {
	return `${String(provider || ``).toLowerCase()}:${channelId}`;
}

function shouldDelayOfflineEnd(provider, channelId, messageId, { now = Date.now(), graceMs = OFFLINE_GRACE_MS } = {}) {
	const key = offlineGraceKey(provider, channelId);
	if (!Number.isFinite(graceMs) || graceMs <= 0) {
		offlineGraceEntries.delete(key);
		return false;
	}
	const existing = offlineGraceEntries.get(key);
	if (!existing || existing.messageId !== messageId) {
		setBoundedMapEntry(offlineGraceEntries, key, { firstOfflineAt: now, messageId });
		return true;
	}
	if ((now - existing.firstOfflineAt) < graceMs) {
		return true;
	}
	// Keep the expired grace entry until clearOfflineGrace() runs after a
	// successful offline edit so transient Discord failures retry immediately.
	return false;
}

function consumeOfflineGrace(provider, channelId, messageId, { now = Date.now(), graceMs = OFFLINE_GRACE_MS } = {}) {
	const key = offlineGraceKey(provider, channelId);
	const existing = offlineGraceEntries.get(key);
	offlineGraceEntries.delete(key);
	if (!existing || existing.messageId !== messageId) {
		return false;
	}
	return Number.isFinite(graceMs) && graceMs > 0 && (now - existing.firstOfflineAt) < graceMs;
}

function clearOfflineGrace(provider, channelId) {
	offlineGraceEntries.delete(offlineGraceKey(provider, channelId));
}

const streamTimeFormatter = new Intl.DateTimeFormat(`en-US`, {
	day: `numeric`,
	hour: `numeric`,
	minute: `2-digit`,
	month: `numeric`,
	timeZone: STREAM_TIME_ZONE,
	timeZoneName: `short`,
	year: `numeric`,
});

const streamDateFormatter = new Intl.DateTimeFormat(`en-US`, {
	day: `numeric`,
	month: `numeric`,
	timeZone: STREAM_TIME_ZONE,
	year: `numeric`,
});

function parseValidDate(input) {
	if (input instanceof Date) {
		return Number.isNaN(input.getTime()) ? null : input;
	}
	if (typeof input === `number`) {
		const date = new Date(input);
		return Number.isNaN(date.getTime()) ? null : date;
	}
	if (typeof input === `string` && input.trim()) {
		const trimmed = input.trim();
		// Support SQL-style UTC timestamps returned by Kick endpoints.
		const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/u.test(trimmed) ?
			`${trimmed.replace(` `, `T`)}Z` :
			trimmed;
		const date = new Date(normalized);
		return Number.isNaN(date.getTime()) ? null : date;
	}
	return null;
}

function toUnixSeconds(input) {
	const date = parseValidDate(input);
	return date ? Math.floor(date.getTime() / 1000) : null;
}

function formatDiscordTime(input) {
	const unix = toUnixSeconds(input);
	return unix !== null ? `<t:${unix}:t>` : `Unknown`;
}

function formatStreamDate(input) {
	const date = parseValidDate(input);
	if (!date) {
		return null;
	}
	const parts = Object.fromEntries(
		streamDateFormatter
			.formatToParts(date)
			.filter(part => part.type !== `literal`)
			.map(part => [part.type, part.value]),
	);
	return `${parts.month}/${parts.day}/${parts.year}`;
}

function formatStreamTime(input) {
	const date = parseValidDate(input);

	if (!date) {
		return `unknown time`;
	}

	const parts = Object.fromEntries(
		streamTimeFormatter
			.formatToParts(date)
			.filter(part => part.type !== `literal`)
			.map(part => [part.type, part.value]),
	);

	return `${parts.month}/${parts.day}/${parts.year}, ${parts.hour}:${parts.minute} ${parts.dayPeriod} ${parts.timeZoneName}`;
}

function extractStartUnix(embed) {
	const startedValue = (embed?.fields || []).find(field => field.name === `Started`)?.value;
	const match = typeof startedValue === `string` ? /<t:(\d+)(?::[tTdDfFR])?>/u.exec(startedValue) : null;
	if (!match) {
		return null;
	}
	const unix = Number(match[1]);
	return Number.isSafeInteger(unix) && unix > 0 ? unix : null;
}

function extractLegacyStartLabel(embed) {
	const label = embed?.footer?.text?.match(/^Started (.+?)\. (?:Last edited|Stream ended(?: at)?) /u)?.[1];
	return label && label !== `unknown time` ? label : null;
}

function extractStartLabel(embed) {
	const unix = extractStartUnix(embed);
	if (unix !== null) {
		return formatStreamTime(new Date(unix * 1000));
	}
	return extractLegacyStartLabel(embed);
}

function extractStartDate(embed) {
	const unix = extractStartUnix(embed);
	if (unix !== null) {
		return formatStreamDate(new Date(unix * 1000));
	}
	const footerText = embed?.footer?.text || ``;
	const legacyMatch = /^Started (\d{1,2}\/\d{1,2}\/\d{4}),/u.exec(footerText);
	if (legacyMatch) {
		return legacyMatch[1];
	}
	const dateMatch = /^(\d{1,2}\/\d{1,2}\/\d{4})(?:\s*[–-]\s*\d{1,2}\/\d{1,2}\/\d{4})?$/u.exec(footerText.trim());
	return dateMatch ? dateMatch[1] : null;
}

function liveFooter(startedAt) {
	return formatStreamDate(startedAt) || formatStreamDate(new Date()) || ``;
}

function offlineFooter(existingEmbed, endedAt = new Date()) {
	const previousFooter = existingEmbed?.footer?.text || ``;
	const hasRecordedEnd = (existingEmbed?.fields || []).some(field => field.name === `Ended`);
	// A replay may arrive on a later poll. Keep the date recorded by the first
	// offline edit rather than shifting it across midnight while waiting for a VoD.
	if (hasRecordedEnd && previousFooter) {
		return previousFooter;
	}
	if (/^Started .+?\. Stream ended .+\.$/u.test(previousFooter)) {
		return previousFooter;
	}

	const startDate = extractStartDate(existingEmbed);
	const endDate = formatStreamDate(endedAt);
	if (startDate && endDate && startDate !== endDate) {
		return `${startDate} – ${endDate}`;
	}
	return endDate || startDate || previousFooter || ``;
}

function vodWaitExpired(endedAt, now = new Date()) {
	const endedTime = new Date(endedAt).getTime();
	return Number.isFinite(endedTime) && now.getTime() - endedTime >= VOD_WAIT_MS;
}

function configuredProviderUsername(chan, provider) {
	const normalizedProvider = String(provider || ``).toLowerCase();
	const override = normalizedProvider === `twitch` ?
		chan?.twitchUsername :
		(normalizedProvider === `kick` ? chan?.kickUsername : null);
	const raw = String(override || chan?.channelName || ``).trim().toLowerCase();
	return STREAM_HANDLE_PATTERN.test(raw) ? raw : null;
}

function groupChannels(channels) {
	const channelsByGuild = new Map();

	for (const chan of channels) {
		if (!channelsByGuild.has(chan.guildId)) {
			channelsByGuild.set(chan.guildId, []);
		}

		channelsByGuild.get(chan.guildId).push(chan);
	}

	return channelsByGuild;
}

async function loadState() {
	// Exclude servers Hachi has left (during their 7-day retention window) so
	// stream polls neither query provider APIs for them nor log missing channels.
	const servers = await Servers.findAll({ raw: true, where: { leftAt: null } });
	const activeGuildIds = [...new Set(servers.map(server => server.guildId).filter(Boolean))];
	const channels = activeGuildIds.length ?
		await Channels.findAll({ raw: true, where: { guildId: { [Op.in]: activeGuildIds } } }) :
		[];
	const validChannels = channels.filter(
		c => c.channelName && (
			STREAM_HANDLE_PATTERN.test(c.channelName) ||
			configuredProviderUsername(c, `twitch`) ||
			configuredProviderUsername(c, `kick`)
		),
	);

	return {
		servers,
		channels: validChannels,
		channelsByGuild: groupChannels(validChannels),
	};
}

function targetChannel(client, chan, server, selfChannelKey) {
	const id = chan.isSelf ?
		server[selfChannelKey] :
		server.affiliateChannelId;

	return {
		id,
		discordChannel: client.channels.cache.get(id),
	};
}

function notificationRoleId(chan, server, selfRoleKey) {
	return chan.isSelf ?
		server[selfRoleKey] :
		server.affiliateRoleId;
}

function roleMention(chan, server, selfRoleKey) {
	const roleId = notificationRoleId(chan, server, selfRoleKey);
	return roleId ? `<@&${roleId}> ` : ``;
}

async function fetchMessage(discordChannel, messageId) {
	if (!messageId) {
		return null;
	}

	const cachedMessage = discordChannel.messages.cache.get(messageId);

	if (cachedMessage) {
		return cachedMessage;
	}

	try {
		return await discordChannel.messages.fetch(messageId);
	} catch (err) {
		// Only a deleted message is gone for good. A transient Discord error must
		// leave the saved stream state intact so the next poll can retry.
		if (Number(err?.code) === 10008) {
			return null;
		}
		throw err;
	}
}

function safeHttpUrl(value) {
	if (typeof value !== `string` || !value.trim()) {
		return null;
	}
	try {
		const parsed = new URL(value.trim());
		return parsed.protocol === `http:` || parsed.protocol === `https:` ? parsed.toString() : null;
	} catch {
		return null;
	}
}

function extractMessageButtons(components) {
	if (!Array.isArray(components)) {
		return [];
	}
	const buttons = [];
	for (const row of components) {
		const rawRow = typeof row?.toJSON === `function` ? row.toJSON() : row;
		for (const item of rawRow?.components || []) {
			const rawItem = typeof item?.toJSON === `function` ? item.toJSON() : item;
			if (rawItem) {
				buttons.push({
					label: rawItem.label || null,
					url: safeHttpUrl(rawItem.url),
				});
			}
		}
	}
	return buttons;
}

function extractDiscordUrl(message) {
	const button = extractMessageButtons(message?.components).find(
		item => item.label === `Join Discord` && item.url,
	);
	if (button) {
		return button.url;
	}
	// Fall back to legacy embeds so alerts sent before link buttons keep their
	// Discord invite when edited to offline or updated with a VoD.
	const legacyField = (message?.embeds?.[0]?.fields || []).find(field => field.name === `Discord Server`)?.value;
	const match = typeof legacyField === `string` ? /\((https?:\/\/[^)\s]+)\)/iu.exec(legacyField) : null;
	return match ? safeHttpUrl(match[1]) : null;
}

function findMessageVodUrl(message, provider) {
	const vodLabel = `Watch ${provider} VoD`;
	const button = extractMessageButtons(message?.components).find(
		item => item.label === vodLabel && item.url,
	);
	if (button) {
		return button.url;
	}
	const embed = message?.embeds?.[0];
	const legacyField = (embed?.fields || []).find(field => field.name === provider)?.value;
	const legacyMatch = typeof legacyField === `string` ? /^\[Watch VoD\]\((https?:\/\/[^)\s]+)\)$/iu.exec(legacyField.trim()) : null;
	if (legacyMatch) {
		return safeHttpUrl(legacyMatch[1]);
	}
	if (String(provider || ``).toLowerCase() === `kick`) {
		const candidates = [
			embed?.url,
			...(embed?.fields || []).map(field => field.value),
		].filter(Boolean);
		const kickMatch = candidates
			.map(value => String(value).match(/https?:\/\/(?:www\.)?kick\.com\/[^\s)\]]+\/videos\/[A-Za-z0-9_-]+/iu)?.[0])
			.find(Boolean);
		if (kickMatch) {
			return safeHttpUrl(kickMatch);
		}
	}
	return null;
}

function isVodUnavailable(embed, provider) {
	return (embed?.fields || []).some(
		field => (field.name === `Replay` || field.name === provider) && field.value === `No VoD available`,
	);
}

function isAwaitingVod(embed, provider) {
	return (embed?.fields || []).some(
		field => (field.name === `Replay` || field.name === provider) && field.value === `Fetching VoD...`,
	);
}

function buildStreamComponents({ primaryLabel = null, primaryUrl = null, discordUrl = null } = {}) {
	const buttons = [];
	const safePrimaryUrl = safeHttpUrl(primaryUrl);
	if (primaryLabel && safePrimaryUrl) {
		buttons.push(
			new ButtonBuilder()
				.setLabel(primaryLabel)
				.setStyle(ButtonStyle.Link)
				.setURL(safePrimaryUrl),
		);
	}
	const safeDiscordUrl = safeHttpUrl(discordUrl);
	if (safeDiscordUrl) {
		buttons.push(
			new ButtonBuilder()
				.setLabel(`Join Discord`)
				.setStyle(ButtonStyle.Link)
				.setURL(safeDiscordUrl),
		);
	}
	return buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [];
}

function liveComponents({ provider, url, discordUrl = null }) {
	return buildStreamComponents({
		primaryLabel: `Watch ${provider}`,
		primaryUrl: url,
		discordUrl,
	});
}

function offlineComponents({ provider, vodUrl = null, discordUrl = null }) {
	return buildStreamComponents({
		primaryLabel: vodUrl ? `Watch ${provider} VoD` : null,
		primaryUrl: vodUrl,
		discordUrl,
	});
}

function safeEmbedImageUrl(value) {
	if (typeof value !== `string` || !value.trim()) {
		return null;
	}
	const trimmed = value.trim();
	if (ATTACHMENT_IMAGE_PATTERN.test(trimmed)) {
		return trimmed;
	}
	return safeHttpUrl(trimmed);
}

function previewExtensionFromContentType(contentType) {
	const normalized = String(contentType || ``).split(`;`)[0].trim().toLowerCase();
	if (normalized === `image/jpeg` || normalized === `image/jpg`) {
		return `jpg`;
	}
	if (normalized === `image/png`) {
		return `png`;
	}
	if (normalized === `image/webp`) {
		return `webp`;
	}
	return null;
}

async function fetchPreviewImage(url) {
	const safeUrl = safeHttpUrl(url);
	if (!safeUrl) {
		return null;
	}
	try {
		const response = await fetchProviderApi(safeUrl, {
			headers: {
				Accept: `image/*`,
			},
		});
		if (!response.ok) {
			return null;
		}
		const extension = previewExtensionFromContentType(response.headers?.get?.(`content-type`));
		if (!extension) {
			return null;
		}
		const arrayBuffer = await response.arrayBuffer();
		const buffer = Buffer.from(arrayBuffer);
		if (!buffer.length || buffer.length > MAX_PREVIEW_IMAGE_BYTES) {
			return null;
		}
		// Keep only a SHA-256 digest in memory after upload so startup warmup can
		// detect when Kick serves a newly generated frame without retaining buffers.
		const hash = createHash(`sha256`).update(buffer).digest(`hex`);
		return { buffer, extension, hash };
	} catch {
		return null;
	}
}

function buildPreviewAttachment(preview, { prefix = `kick-preview`, timestamp = Date.now() } = {}) {
	if (!preview?.buffer?.length || !preview.extension) {
		return null;
	}
	const name = `${prefix}-${timestamp}.${preview.extension}`;
	return {
		attachment: new AttachmentBuilder(preview.buffer, { name }),
		imageUrl: `attachment://${name}`,
		name,
	};
}

function findPreviewAttachment(message) {
	const attachments = message?.attachments;
	if (!attachments) {
		return null;
	}
	const list = typeof attachments.values === `function` ?
		[...attachments.values()] :
		(Array.isArray(attachments) ? attachments : []);
	return list.find(item =>
		item?.id &&
		typeof item.name === `string` &&
		KICK_PREVIEW_FILENAME_PATTERN.test(item.name),
	) || null;
}

// Kick's channel and VoD APIs reuse one static channel-wide URL across every
// stream and past VoD, which causes Discord's image proxy to show the same
// cached screenshot on unrelated ended alerts.
function isSharedKickChannelThumbnailUrl(value) {
	const safeUrl = safeHttpUrl(value);
	if (!safeUrl) {
		return false;
	}
	try {
		const parsed = new URL(safeUrl);
		return parsed.hostname === `web.kick.com` &&
			/^\/api\/v1\/channels\/\d+\/thumbnail\.(?:jpe?g|png|webp)$/iu.test(parsed.pathname);
	} catch {
		return false;
	}
}

function comparableImageUrl(value) {
	if (!value) {
		return null;
	}
	const trimmed = String(value).trim();
	if (ATTACHMENT_IMAGE_PATTERN.test(trimmed)) {
		const filename = trimmed.slice(`attachment://`.length);
		return KICK_PREVIEW_FILENAME_PATTERN.test(filename) ? `attachment://kick-preview` : trimmed;
	}
	try {
		const url = new URL(trimmed);
		// Discord rewrites uploaded attachment://kick-preview-<ts>.jpg images to
		// cdn.discordapp.com/attachments/...; normalize both to one canonical marker
		// so periodic attachment refreshes do not trigger 1-minute edit loops.
		if ((url.hostname === `cdn.discordapp.com` || url.hostname === `media.discordapp.net`) &&
			KICK_PREVIEW_FILENAME_PATTERN.test(url.pathname)) {
			return `attachment://kick-preview`;
		}
		// Normalize changing cacheBypass timestamps to a fixed marker when present
		// so Twitch's per-poll timestamps do not force 1-minute edits, while adding
		// or removing cacheBypass still registers as a real URL change.
		if (url.searchParams.has(`cacheBypass`)) {
			url.searchParams.set(`cacheBypass`, `1`);
		}
		return url.toString();
	} catch {
		return trimmed;
	}
}

function comparableLiveEmbed(embed, { includeViewers = true } = {}) {
	const data = typeof embed?.toJSON === `function` ? embed.toJSON() : embed;
	if (!data) {
		return null;
	}
	return {
		title: data.title || null,
		description: data.description || null,
		url: data.url || null,
		color: data.color ?? null,
		fields: (data.fields || [])
			.filter(field => includeViewers || field.name !== `Viewers`)
			.map(field => ({
				name: field.name,
				value: field.value,
				inline: Boolean(field.inline),
			})),
		thumbnail: comparableImageUrl(data.thumbnail?.url),
		image: comparableImageUrl(data.image?.url),
		// Preserve the date (or legacy start footer) while ignoring legacy edit times.
		footer: data.footer?.text?.split(`. Last edited `)[0] || null,
	};
}

function comparableComponents(components) {
	return extractMessageButtons(components);
}

function hasCacheBypassParam(value) {
	if (typeof value !== `string` || !value.trim()) {
		return false;
	}
	try {
		return new URL(value.trim()).searchParams.has(`cacheBypass`);
	} catch {
		return false;
	}
}

function createStartupPreviewState({ embedData, now, hasPreparePayload }) {
	const imageUrl = embedData?.image?.url;
	if (!imageUrl) {
		return null;
	}
	const startUnix = extractStartUnix(embedData);
	const streamStartedAtMs = startUnix !== null ? startUnix * 1000 : null;
	if (hasPreparePayload) {
		if (streamStartedAtMs !== null && (now - streamStartedAtMs) >= STARTUP_PREVIEW_WARMUP_WINDOW_MS) {
			return null;
		}
		return {
			mode: `hash`,
			lastProbeAt: now,
			windowEndsAt: now + STARTUP_PREVIEW_WARMUP_WINDOW_MS,
		};
	}
	if (!hasCacheBypassParam(imageUrl)) {
		return null;
	}
	if (streamStartedAtMs !== null && (now - streamStartedAtMs) >= STARTUP_PREVIEW_REFRESH_DELAY_MS) {
		return null;
	}
	return {
		mode: `delay`,
		refreshAt: Math.max(
			now + STARTUP_PREVIEW_PROBE_INTERVAL_MS,
			(streamStartedAtMs ?? now) + STARTUP_PREVIEW_REFRESH_DELAY_MS,
		),
	};
}

function isStartupPreviewDue(startupPreview, now) {
	if (!startupPreview) {
		return false;
	}
	if (startupPreview.mode === `hash`) {
		return now <= startupPreview.windowEndsAt &&
			(now - startupPreview.lastProbeAt) >= STARTUP_PREVIEW_PROBE_INTERVAL_MS;
	}
	if (startupPreview.mode === `delay`) {
		return now >= startupPreview.refreshAt;
	}
	return false;
}

function updateStartupPreviewAfterEdit(startupPreview, { now, previousImageHash, newPreviewHash }) {
	if (!startupPreview) {
		return null;
	}
	if (startupPreview.mode === `hash`) {
		if (newPreviewHash && previousImageHash && newPreviewHash !== previousImageHash) {
			return null;
		}
		if (now >= startupPreview.windowEndsAt) {
			return null;
		}
		return { ...startupPreview, lastProbeAt: now };
	}
	if (startupPreview.mode === `delay`) {
		return now >= startupPreview.refreshAt ? null : startupPreview;
	}
	return null;
}

async function syncMessage({
	discordChannel,
	messageId,
	shouldEdit,
	content,
	embed,
	components = [],
	allowedRoleId,
	preparePayload = null,
	onSend,
	now = Date.now(),
}) {
	// Provider text can contain Discord mention syntax. Only the configured
	// notification role may ping when an alert is sent or refreshed.
	const allowedMentions = { parse: [], roles: allowedRoleId ? [allowedRoleId] : [] };
	const hasPreparePayload = typeof preparePayload === `function`;
	const buildDiscordPayload = async ({ isEdit, reason, previousImageHash = null }) => {
		const prepared = hasPreparePayload ?
			await preparePayload({ isEdit, now, reason, previousImageHash }) :
			null;
		if (prepared?.skipEdit) {
			return { skipEdit: true, previewHash: prepared.previewHash ?? null };
		}
		const resolvedEmbed = prepared?.embed || embed;
		const payload = {
			content,
			embeds: [resolvedEmbed],
			components,
			allowedMentions,
		};
		if (prepared?.files?.length) {
			payload.files = prepared.files;
		}
		if (isEdit && Array.isArray(prepared?.attachments)) {
			payload.attachments = prepared.attachments;
		}
		return {
			skipEdit: false,
			payload,
			resolvedEmbed,
			previewHash: prepared?.previewHash ?? null,
		};
	};

	if (shouldEdit && messageId) {
		const existingMessage = await fetchMessage(discordChannel, messageId);
		if (existingMessage) {
			// Apply title, category, button, and link changes immediately. Probe
			// newly posted alerts early until a fresh preview is ready, then throttle
			// viewer-count and preview refreshes to every 5 minutes.
			const sameContent = existingMessage.content === content;
			const sameComponents = JSON.stringify(comparableComponents(existingMessage.components)) ===
				JSON.stringify(comparableComponents(components));
			const sameNonViewerEmbed = JSON.stringify(comparableLiveEmbed(existingMessage.embeds?.[0], { includeViewers: false })) ===
				JSON.stringify(comparableLiveEmbed(embed, { includeViewers: false }));
			const sameFullEmbed = sameNonViewerEmbed &&
				JSON.stringify(comparableLiveEmbed(existingMessage.embeds?.[0], { includeViewers: true })) ===
				JSON.stringify(comparableLiveEmbed(embed, { includeViewers: true }));
			const requiresImmediateEdit = !sameContent || !sameComponents || !sameNonViewerEmbed;
			const embedData = typeof embed?.toJSON === `function` ? embed.toJSON() : embed;
			const hasLivePreview = Boolean(embedData?.image?.url);
			const trackedState = getLiveAlertState(existingMessage.id);
			const lastEditedAt = trackedState?.lastEditedAt ??
				existingMessage.editedTimestamp ??
				existingMessage.createdTimestamp ??
				0;
			const previousImageHash = trackedState?.lastPreviewHash ?? null;
			let startupPreview = trackedState?.startupPreview ?? null;
			if (startupPreview?.mode === `hash` && now > startupPreview.windowEndsAt) {
				startupPreview = null;
			}

			let editReason = null;
			if (requiresImmediateEdit) {
				editReason = `immediate`;
			} else if (hasLivePreview && isStartupPreviewDue(startupPreview, now)) {
				editReason = `startup-preview`;
			} else {
				const intervalElapsed = lastEditedAt > 0 && (now - lastEditedAt) >= LIVE_PREVIEW_REFRESH_INTERVAL_MS;
				const shouldRefreshViewers = !sameFullEmbed && (!lastEditedAt || intervalElapsed);
				const shouldRefreshPreview = sameFullEmbed && hasLivePreview && intervalElapsed;
				if (shouldRefreshViewers) {
					editReason = `viewer-refresh`;
				} else if (shouldRefreshPreview) {
					editReason = `periodic-preview`;
				}
			}

			if (editReason) {
				const built = await buildDiscordPayload({
					isEdit: true,
					reason: editReason,
					previousImageHash,
				});
				// Avoid redundant edits when a fallback preview produces the exact
				// message already shown on Discord (e.g. during a thumbnail outage).
				const unchangedFallback = !built.skipEdit &&
					hasPreparePayload &&
					editReason === `immediate` &&
					!built.payload.files?.length &&
					sameContent &&
					sameComponents &&
					JSON.stringify(comparableLiveEmbed(existingMessage.embeds?.[0], { includeViewers: true })) ===
						JSON.stringify(comparableLiveEmbed(built.resolvedEmbed, { includeViewers: true }));

				if (built.skipEdit || unchangedFallback) {
					const nextStartup = editReason === `startup-preview` && startupPreview?.mode === `hash` ?
						(now >= startupPreview.windowEndsAt ? null : { ...startupPreview, lastProbeAt: now }) :
						startupPreview;
					setLiveAlertState(existingMessage.id, {
						lastEditedAt: lastEditedAt || now,
						lastPreviewHash: previousImageHash,
						startupPreview: nextStartup,
					});
				} else {
					await existingMessage.edit(built.payload);
					const nextStartup = updateStartupPreviewAfterEdit(startupPreview, {
						now,
						previousImageHash,
						newPreviewHash: built.previewHash,
					});
					setLiveAlertState(existingMessage.id, {
						lastEditedAt: now,
						lastPreviewHash: built.previewHash ?? previousImageHash,
						startupPreview: nextStartup,
					});
				}
			} else if (!trackedState || startupPreview !== trackedState.startupPreview) {
				setLiveAlertState(existingMessage.id, {
					lastEditedAt: lastEditedAt || now,
					lastPreviewHash: previousImageHash,
					startupPreview,
				});
			}
			return existingMessage;
		}
	}

	const built = await buildDiscordPayload({ isEdit: false, reason: `send` });
	const message = await discordChannel.send(built.payload);
	const sentEmbedData = typeof built.resolvedEmbed?.toJSON === `function` ?
		built.resolvedEmbed.toJSON() :
		built.resolvedEmbed;
	setLiveAlertState(message.id, {
		lastEditedAt: now,
		lastPreviewHash: built.previewHash,
		startupPreview: createStartupPreviewState({
			embedData: sentEmbedData,
			now,
			hasPreparePayload,
		}),
	});
	try {
		await onSend(message);
	} catch (err) {
		// Discord and the database cannot commit atomically. Remove an alert
		// whose ID was not saved so the next poll can safely send it again.
		try {
			await message.delete();
		} catch (cleanupError) {
			warn(`Failed to delete unsaved stream alert ${message.id}:`, cleanupError);
		}
		liveAlertStates.delete(message.id);
		throw err;
	}
	return message;
}

function streamCategory(value) {
	return typeof value === `string` && value.trim() ? value : `No Category`;
}

function streamViewerCount(value) {
	const count = Number(value);
	return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function liveEmbed({
	color,
	name,
	title,
	url,
	category,
	viewers,
	thumbnail,
	image,
	startedAt,
}) {
	const fields = [
		{
			name: `Playing`,
			value: String(category || `No Category`).slice(0, 1024),
			inline: true,
		},
		{
			name: `Viewers`,
			value: viewers.toString(),
			inline: true,
		},
		{
			name: `Started`,
			value: formatDiscordTime(startedAt),
			inline: false,
		},
	];

	const embed = new EmbedBuilder()
		.setTitle(`${String(name || `Streamer`).slice(0, 220)} is now live`)
		.setDescription(String(title || `Live now`).slice(0, 4096))
		.setURL(url)
		.setColor(color)
		.setFields(fields);

	const footerText = liveFooter(startedAt);
	if (footerText) {
		embed.setFooter({ text: footerText });
	}

	const safeThumb = safeHttpUrl(thumbnail);
	if (safeThumb) {
		embed.setThumbnail(safeThumb);
	}

	const safeImg = safeEmbedImageUrl(image);
	if (safeImg) {
		embed.setImage(safeImg);
	}

	return embed;
}

// One embed shape serves the pending, linked, and unavailable replay states.
// Keep the recorded Started/Ended fields and date footer stable across VoD retries.
function offlineEmbed({ provider, existingEmbed, vodUrl, imageUrl, vodUnavailable = false, endedAt = new Date() }) {
	const embed = existingEmbed ?
		EmbedBuilder.from(existingEmbed) :
		new EmbedBuilder();
	const rawExistingFields = existingEmbed?.fields || [];
	const preservedEndedField = rawExistingFields.find(field => field.name === `Ended`);
	const fields = rawExistingFields
		.filter(field => ![provider, `Discord Server`, `Ended`, `Replay`].includes(field.name))
		.map(field => ({
			name: field.name,
			value: field.value,
			inline: Boolean(field.inline),
		}));

	if (!fields.some(field => field.name === `Started`)) {
		const legacyStartLabel = extractLegacyStartLabel(existingEmbed);
		const legacyStartUnix = legacyStartLabel ? toUnixSeconds(legacyStartLabel) : null;
		if (legacyStartUnix !== null) {
			fields.push({
				name: `Started`,
				value: `<t:${legacyStartUnix}:t>`,
				inline: false,
			});
		}
	}

	fields.push(preservedEndedField ?
		{
			name: `Ended`,
			value: preservedEndedField.value,
			inline: false,
		} :
		{
			name: `Ended`,
			value: formatDiscordTime(endedAt),
			inline: false,
		});

	if (!vodUrl) {
		fields.push({
			name: `Replay`,
			value: vodUnavailable ? `No VoD available` : `Fetching VoD...`,
			inline: false,
		});
	}

	const title = existingEmbed?.title ?
		existingEmbed.title.replace(`is now live`, `was live`) :
		`${provider} stream was live`;
	const footerText = offlineFooter(existingEmbed, endedAt);

	const resolvedImageUrl = safeEmbedImageUrl(imageUrl) ||
		safeEmbedImageUrl(existingEmbed?.image?.url) ||
		null;

	embed
		.setTitle(title)
		.setURL(safeHttpUrl(vodUrl) || null)
		.setFields(fields)
		.setImage(resolvedImageUrl);

	if (footerText) {
		embed.setFooter({ text: footerText });
	}

	return embed;
}

module.exports = {
	LIVE_PREVIEW_REFRESH_INTERVAL_MS,
	OFFLINE_GRACE_MS,
	buildPreviewAttachment,
	clearOfflineGrace,
	configuredProviderUsername,
	consumeOfflineGrace,
	extractDiscordUrl,
	extractStartLabel,
	extractStartUnix,
	fetchMessage,
	fetchPreviewImage,
	findMessageVodUrl,
	findPreviewAttachment,
	formatDiscordTime,
	formatStreamDate,
	formatStreamTime,
	groupChannels,
	isAwaitingVod,
	isSharedKickChannelThumbnailUrl,
	isVodUnavailable,
	liveComponents,
	liveEmbed,
	loadState,
	notificationRoleId,
	offlineComponents,
	offlineEmbed,
	roleMention,
	safeHttpUrl,
	shouldDelayOfflineEnd,
	streamCategory,
	streamViewerCount,
	syncMessage,
	targetChannel,
	toUnixSeconds,
	vodWaitExpired,
};
