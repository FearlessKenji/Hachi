// Shared stream-notification helpers.
//
// Twitch and Kick notifications use the same Discord-side behavior: find target
// channels, build embeds and link buttons, fetch/edit messages, track offline
// reconnect grace windows, format role mentions, and load server/channel state.
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require(`discord.js`);
const { URL } = require(`node:url`);
const { Op } = require(`sequelize`);
const { Servers, Channels } = require(`../database/dbObjects.js`);
const { warn } = require(`../utils/writeLog.js`);

const STREAM_TIME_ZONE = `America/New_York`;
const STREAM_HANDLE_PATTERN = /^[a-z0-9_-]+$/u;
// Retry age begins when Hachi confirms the stream ended, not when it started.
const VOD_WAIT_MS = 6 * 60 * 60 * 1000;
// Viewer counts change almost every poll; throttle viewer-only Discord edits
// while still applying title, category, link, and offline changes immediately.
const VIEWER_ONLY_EDIT_INTERVAL_MS = 5 * 60 * 1000;
// Wait 90 seconds before marking a live stream ended so brief OBS/ingest drops
// reconnect cleanly on the same Discord alert without a duplicate ping.
const OFFLINE_GRACE_MS = 90 * 1000;
const MAX_TRACKED_STATE_ENTRIES = 2000;
const lastLiveEditTimestamps = new Map();
const offlineGraceEntries = new Map();

function setBoundedMapEntry(map, key, value) {
	map.delete(key);
	map.set(key, value);
	if (map.size > MAX_TRACKED_STATE_ENTRIES) {
		map.delete(map.keys().next().value);
	}
}

function rememberLiveEditTimestamp(messageId, timestamp = Date.now()) {
	if (!messageId) {
		return;
	}
	setBoundedMapEntry(lastLiveEditTimestamps, messageId, timestamp);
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

function comparableImageUrl(value) {
	if (!value) {
		return null;
	}
	try {
		const url = new URL(value);
		// Preview URLs deliberately carry a fresh query value each poll. That is
		// not a visible stream change and must not force a Discord edit.
		url.searchParams.delete(`cacheBypass`);
		return url.toString();
	} catch {
		return value;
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

async function syncMessage({
	discordChannel,
	messageId,
	shouldEdit,
	content,
	embed,
	components = [],
	allowedRoleId,
	onSend,
	now = Date.now(),
}) {
	// Provider text can contain Discord mention syntax. Only the configured
	// notification role may ping when an alert is sent or refreshed.
	const allowedMentions = { parse: [], roles: allowedRoleId ? [allowedRoleId] : [] };

	if (shouldEdit && messageId) {
		const existingMessage = await fetchMessage(discordChannel, messageId);
		if (existingMessage) {
			// Keep the one-minute provider poll accurate without a Discord write when
			// visible fields are unchanged, and throttle viewer-count-only edits.
			const sameContent = existingMessage.content === content;
			const sameComponents = JSON.stringify(comparableComponents(existingMessage.components)) ===
				JSON.stringify(comparableComponents(components));
			const sameNonViewerEmbed = JSON.stringify(comparableLiveEmbed(existingMessage.embeds?.[0], { includeViewers: false })) ===
				JSON.stringify(comparableLiveEmbed(embed, { includeViewers: false }));
			const sameFullEmbed = sameNonViewerEmbed &&
				JSON.stringify(comparableLiveEmbed(existingMessage.embeds?.[0], { includeViewers: true })) ===
				JSON.stringify(comparableLiveEmbed(embed, { includeViewers: true }));
			const requiresImmediateEdit = !sameContent || !sameComponents || !sameNonViewerEmbed;

			if (requiresImmediateEdit) {
				await existingMessage.edit({ content, embeds: [embed], components, allowedMentions });
				rememberLiveEditTimestamp(existingMessage.id, now);
			} else if (!sameFullEmbed) {
				const lastEditedAt = lastLiveEditTimestamps.get(existingMessage.id) ??
					existingMessage.editedTimestamp ??
					existingMessage.createdTimestamp ??
					0;
				if (!lastEditedAt || (now - lastEditedAt) >= VIEWER_ONLY_EDIT_INTERVAL_MS) {
					await existingMessage.edit({ content, embeds: [embed], components, allowedMentions });
					rememberLiveEditTimestamp(existingMessage.id, now);
				}
			}
			return existingMessage;
		}
	}

	const message = await discordChannel.send({ content, embeds: [embed], components, allowedMentions });
	rememberLiveEditTimestamp(message.id, now);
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

	const safeImg = safeHttpUrl(image);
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

	embed
		.setTitle(title)
		.setURL(safeHttpUrl(vodUrl) || null)
		.setFields(fields)
		.setImage(safeHttpUrl(imageUrl) || null);

	if (footerText) {
		embed.setFooter({ text: footerText });
	}

	return embed;
}

module.exports = {
	OFFLINE_GRACE_MS,
	clearOfflineGrace,
	configuredProviderUsername,
	consumeOfflineGrace,
	extractDiscordUrl,
	extractStartLabel,
	extractStartUnix,
	fetchMessage,
	findMessageVodUrl,
	formatDiscordTime,
	formatStreamDate,
	formatStreamTime,
	groupChannels,
	isAwaitingVod,
	isVodUnavailable,
	liveComponents,
	liveEmbed,
	loadState,
	notificationRoleId,
	offlineComponents,
	offlineEmbed,
	roleMention,
	shouldDelayOfflineEnd,
	streamCategory,
	streamViewerCount,
	syncMessage,
	targetChannel,
	toUnixSeconds,
	vodWaitExpired,
};
