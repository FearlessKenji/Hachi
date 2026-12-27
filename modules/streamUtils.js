// Shared stream-notification helpers.
//
// Twitch and Kick notifications use the same Discord-side behavior: find target
// channels, build embeds, fetch/edit messages, format role mentions, and load
// server/channel state efficiently for each cron tick.
const { EmbedBuilder } = require(`discord.js`);
const { URL } = require(`node:url`);
const { Op } = require(`sequelize`);
const { Servers, Channels } = require(`../database/dbObjects.js`);
const { warn } = require(`../utils/writeLog.js`);

const STREAM_TIME_ZONE = `America/New_York`;
// Retry age begins when Hachi confirms the stream ended, not when it started.
const VOD_WAIT_MS = 6 * 60 * 60 * 1000;
// Viewer counts change almost every poll; throttle viewer-only Discord edits
// while still applying title, category, link, and offline changes immediately.
const VIEWER_ONLY_EDIT_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TRACKED_EDIT_TIMESTAMPS = 2000;
const lastLiveEditTimestamps = new Map();

function rememberLiveEditTimestamp(messageId, timestamp = Date.now()) {
	if (!messageId) {
		return;
	}
	lastLiveEditTimestamps.delete(messageId);
	lastLiveEditTimestamps.set(messageId, timestamp);
	if (lastLiveEditTimestamps.size > MAX_TRACKED_EDIT_TIMESTAMPS) {
		lastLiveEditTimestamps.delete(lastLiveEditTimestamps.keys().next().value);
	}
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

function formatStreamTime(input) {
	const date = input instanceof Date ? input : new Date(input);

	if (Number.isNaN(date.getTime())) {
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

function liveFooter(startedAt) {
	return `Started ${formatStreamTime(startedAt)}. Last edited ${formatStreamTime(new Date())}.`;
}

function offlineFooter(existingEmbed) {
	const previousFooter = existingEmbed?.footer?.text;
	// A replay may arrive on a later poll. Keep the time recorded by the first
	// offline edit rather than changing it each time the replay lookup runs.
	if (previousFooter && /Stream ended .+\.$/u.test(previousFooter)) {
		return previousFooter;
	}

	const endedText = `Stream ended ${formatStreamTime(new Date())}.`;
	if (!previousFooter) {
		return endedText;
	}
	if (/Last edited .+\.$/u.test(previousFooter)) {
		return previousFooter.replace(/Last edited .+\.$/u, endedText);
	}
	return `${previousFooter} ${endedText}`;
}

function vodWaitExpired(endedAt, now = new Date()) {
	const endedTime = new Date(endedAt).getTime();
	return Number.isFinite(endedTime) && now.getTime() - endedTime >= VOD_WAIT_MS;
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
		c => c.channelName && /^[a-z0-9_-]+$/u.test(c.channelName),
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
		// Preserve a corrected start time while ignoring the changing edit time.
		startedAt: data.footer?.text?.split(`. Last edited `)[0] || null,
	};
}

async function syncMessage({
	discordChannel,
	messageId,
	shouldEdit,
	content,
	embed,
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
			const sameNonViewerEmbed = JSON.stringify(comparableLiveEmbed(existingMessage.embeds?.[0], { includeViewers: false })) ===
				JSON.stringify(comparableLiveEmbed(embed, { includeViewers: false }));
			const sameFullEmbed = sameNonViewerEmbed &&
				JSON.stringify(comparableLiveEmbed(existingMessage.embeds?.[0], { includeViewers: true })) ===
				JSON.stringify(comparableLiveEmbed(embed, { includeViewers: true }));
			const requiresImmediateEdit = !sameContent || !sameNonViewerEmbed;

			if (requiresImmediateEdit) {
				await existingMessage.edit({ content, embeds: [embed], allowedMentions });
				rememberLiveEditTimestamp(existingMessage.id, now);
			} else if (!sameFullEmbed) {
				const lastEditedAt = lastLiveEditTimestamps.get(existingMessage.id) ??
					existingMessage.editedTimestamp ??
					existingMessage.createdTimestamp ??
					0;
				if (!lastEditedAt || (now - lastEditedAt) >= VIEWER_ONLY_EDIT_INTERVAL_MS) {
					await existingMessage.edit({ content, embeds: [embed], allowedMentions });
					rememberLiveEditTimestamp(existingMessage.id, now);
				}
			}
			return existingMessage;
		}
	}

	const message = await discordChannel.send({ content, embeds: [embed], allowedMentions });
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

function liveEmbed({
	provider,
	color,
	name,
	title,
	url,
	category,
	viewers,
	thumbnail,
	image,
	discordUrl,
	startedAt,
	discordInline = false,
}) {
	const safeDiscordUrl = safeHttpUrl(discordUrl);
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
			name: provider,
			value: `[Watch stream](${url})`,
		},
	];

	if (safeDiscordUrl) {
		fields.push({
			name: `Discord Server`,
			value: `[Join here](${safeDiscordUrl})`,
			inline: discordInline,
		});
	}

	const embed = new EmbedBuilder()
		.setTitle(`${String(name || `Streamer`).slice(0, 220)} is now live`)
		.setDescription(String(title || `Live now`).slice(0, 4096))
		.setURL(url)
		.setColor(color)
		.setFields(fields)
		.setFooter({ text: liveFooter(startedAt) });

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
// Keep the recorded end footer stable as the provider field changes.
function offlineEmbed({ provider, existingEmbed, vodUrl, imageUrl, vodUnavailable = false }) {
	const embed = existingEmbed ?
		EmbedBuilder.from(existingEmbed) :
		new EmbedBuilder();
	const existingFields = existingEmbed?.fields?.length ?
		existingEmbed.fields :
		[{ name: provider, value: `Fetching VoD...` }];
	let vodFieldValue = `Fetching VoD...`;
	if (vodUrl) {
		vodFieldValue = `[Watch VoD](${vodUrl})`;
	} else if (vodUnavailable) {
		vodFieldValue = `No VoD available`;
	}
	const fields = existingFields.map(field => {
		if (field.name === provider) {
			return {
				name: provider,
				value: vodFieldValue,
				inline: field.inline,
			};
		}

		return field;
	});
	if (!fields.some(field => field.name === provider)) {
		fields.push({ name: provider, value: vodFieldValue });
	}
	const title = existingEmbed?.title ?
		existingEmbed.title.replace(`is now live`, `was live`) :
		`${provider} stream was live`;
	const footerText = offlineFooter(existingEmbed);

	embed
		.setTitle(title)
		.setURL(vodUrl || null)
		.setFields(fields)
		.setFooter({ text: footerText })
		.setImage(imageUrl || null);

	return embed;
}

module.exports = {
	fetchMessage,
	formatStreamTime,
	groupChannels,
	liveEmbed,
	loadState,
	notificationRoleId,
	offlineEmbed,
	roleMention,
	streamCategory,
	streamViewerCount,
	syncMessage,
	targetChannel,
	vodWaitExpired,
};
