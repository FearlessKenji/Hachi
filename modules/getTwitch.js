// High-level Twitch notification loop.
//
// A channel row tracks its current live announcement. When that stream ends,
// Hachi edits the message immediately and moves its replay lookup into
// PendingStreamVods. Each cron tick retries those saved messages independently,
// so a new broadcast cannot replace an older pending replay.
const { Channels, PendingStreamVods } = require(`../database/dbObjects.js`);
const { warn, error } = require(`../utils/writeLog.js`);
const twitchChannel = require(`./twitchChannel.js`);
const { getTwitchUsers } = require(`./twitchIdentity.js`);
const twitchStreams = require(`./twitchStreams.js`);
const twitchVods = require(`./twitchVods.js`);
const { getIdentityMap, recordStreamName } = require(`./streamNameMonitor.js`);
const { processReplayRows, selectReplayRows } = require(`./replayWorker.js`);
const { noopProviderPollContext } = require(`./streamPollSupervisor.js`);
const authTokens = require(`../auth/authTokens.js`);
const {
	fetchMessage,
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
} = require(`./streamUtils.js`);
const twitchClientId = process.env.twitchClientId;
const provider = `Twitch`;
const endedContent = `The Twitch stream has ended.`;
let pendingReplayWork = null;
let lastReplayRowId = 0;

function hasCompletedTwitchVod(message) {
	return message?.content === endedContent && message.embeds?.[0]?.fields?.some(field =>
		field.name === provider && field.value?.startsWith(`[Watch VoD](`));
}

// First end the visible announcement, then persist its stream ID for later
// replay lookup. Clear the channel's live ID only after the queue write succeeds.
async function queueEndedTwitchMessage(chan, server, guild, client, twitchUser, twitchIdentity) {
	if (!chan.twitchMessageId || !chan.twitchStreamId || !chan.twitchNotif) {
		return;
	}

	const { id: discordChannelId, discordChannel } = targetChannel(client, chan, server, `selfTwitchChannelId`);

	if (!discordChannel) {
		warn(`Twitch VoD update cannot be sent to ${discordChannelId} channel in server ${guild?.name} (ID: ${server.guildId}). Channel not found.`);
		return;
	}

	try {
		const existingMessage = discordChannel.messages.cache.get(chan.twitchMessageId) ||
			await discordChannel.messages.fetch(chan.twitchMessageId);
		const existingEmbed = existingMessage.embeds[0];
		const replayField = existingEmbed?.fields?.find(field => field.name === provider)?.value;
		if (hasCompletedTwitchVod(existingMessage) || replayField === `No VoD available`) {
			await Channels.update({ twitchStreamId: null }, { where: { id: chan.id } });
			return;
		}

		// Mark the stream ended before asking Twitch for its archive. A missing or
		// delayed VoD must not leave the Discord announcement claiming it is live.
		if (existingMessage.content !== endedContent || !existingEmbed?.title?.endsWith(`was live`)) {
			const pendingEmbed = offlineEmbed({ provider, existingEmbed });
			await existingMessage.edit({ content: endedContent, embeds: [pendingEmbed] });
		}

		const startLabel = /^Started (.+?)\. (?:Last edited|Stream ended)/u
			.exec(existingEmbed?.footer?.text || ``)?.[1] || null;
		await PendingStreamVods.findCreateFind({
			where: { messageId: chan.twitchMessageId },
			defaults: {
				channelId: chan.id,
				provider,
				discordChannelId,
				messageId: chan.twitchMessageId,
				streamId: chan.twitchStreamId,
				providerUserId: twitchUser?.id || twitchIdentity?.providerUserId || null,
				providerName: twitchUser?.login || twitchIdentity?.currentName || chan.channelName,
				startLabel,
				endedAt: new Date(),
			},
		});
		// The queue now owns replay lookup for this announcement. Free the
		// channel row so a subsequent live session can get a new message.
		await Channels.update({ twitchStreamId: null }, { where: { id: chan.id } });
	} catch (err) {
		// Only a confirmed deleted message ends retries. Permission and network
		// failures must keep the saved stream ID for the next poll.
		if (Number(err?.code) === 10008) {
			await Channels.update({ twitchStreamId: null }, { where: { id: chan.id } });
			return;
		}
		throw err;
	}
}

async function finishUnavailableTwitchVod(pending, existingMessage) {
	// A six-hour wait is measured from the first confirmed offline edit. Keep its
	// footer timestamp while replacing the pending label and retiring the row.
	const embed = offlineEmbed({
		provider,
		existingEmbed: existingMessage.embeds[0],
		vodUnavailable: true,
	});
	await existingMessage.edit({ content: endedContent, embeds: [embed] });
	await PendingStreamVods.destroy({ where: { id: pending.id } });
}

async function processPendingTwitchVod(pending, client, twitchAuthToken, vodLookups) {
	try {
		const discordChannel = client.channels.cache.get(pending.discordChannelId) ||
			await client.channels.fetch(pending.discordChannelId);
		if (!discordChannel) {
			throw new Error(`Discord channel ${pending.discordChannelId} is unavailable.`);
		}

		const existingMessage = await fetchMessage(discordChannel, pending.messageId);
		if (!existingMessage) {
			await PendingStreamVods.destroy({ where: { id: pending.id } });
			return;
		}
		const replayField = existingMessage.embeds[0]?.fields?.find(field => field.name === provider)?.value;
		if (hasCompletedTwitchVod(existingMessage) || replayField === `No VoD available`) {
			await PendingStreamVods.destroy({ where: { id: pending.id } });
			return;
		}

		const endedAgeMs = Date.now() - new Date(pending.endedAt).getTime();
		const hardExpired = Number.isFinite(endedAgeMs) && endedAgeMs >= 24 * 60 * 60 * 1000;

		const userId = pending.providerUserId ||
			(await twitchChannel.getChannel(
				pending.providerName,
				twitchClientId,
				twitchAuthToken,
			))?.id;
		if (!userId || !pending.streamId) {
			// Retire permanently unresolvable replay rows after 24 hours so they cannot clog the queue.
			if (hardExpired) {
				await finishUnavailableTwitchVod(pending, existingMessage);
			}
			return;
		}

		// Several guilds can await the same broadcaster's archive. Share one
		// lookup per stream per poll so retries do not multiply Twitch requests.
		const vodKey = `${userId}:${pending.streamId}`;
		if (!vodLookups.has(vodKey)) {
			vodLookups.set(vodKey, twitchVods.getForStream(
				userId,
				pending.streamId,
				twitchClientId,
				twitchAuthToken,
			));
		}
		const vod = await vodLookups.get(vodKey);
		if (vod?.retryable) {
			if (hardExpired) {
				await finishUnavailableTwitchVod(pending, existingMessage);
			}
			return;
		}
		if (!vod?.url) {
			if (vodWaitExpired(pending.endedAt)) {
				await finishUnavailableTwitchVod(pending, existingMessage);
			}
			return;
		}

		const imageUrl = vod.thumbnail_url ?
			vod.thumbnail_url.replace(`%{width}`, `640`).replace(`%{height}`, `360`) :
			null;
		const embed = offlineEmbed({
			provider,
			existingEmbed: existingMessage.embeds[0],
			vodUrl: vod.url,
			imageUrl,
		});
		await existingMessage.edit({ content: endedContent, embeds: [embed] });
		await PendingStreamVods.destroy({ where: { id: pending.id } });
	} catch (err) {
		if (Number(err?.code) === 10008 || Number(err?.code) === 10003) {
			await PendingStreamVods.destroy({ where: { id: pending.id } });
			return;
		}
		error(`Failed to update pending Twitch VoD message ${pending.messageId}:`, err);
	}
}

async function processPendingTwitchVods(client, twitchAuthToken) {
	// Include rows from older streams even if their channel is live again.
	const pendingVods = await PendingStreamVods.findAll({ where: { provider }, raw: true });
	const replayRows = selectReplayRows(pendingVods, lastReplayRowId);
	if (replayRows.length) {
		lastReplayRowId = replayRows.at(-1).id;
	}
	const vodLookups = new Map();
	await processReplayRows(replayRows, pending =>
		processPendingTwitchVod(pending, client, twitchAuthToken, vodLookups));
}

/**
 * Main Twitch monitoring loop
 * - Loads servers + channels
 * - Normalizes channel names once
 * - Groups channels by guild for fast lookup
 * - Fetches Twitch data once globally
 * - Processes Discord updates per server
 */
async function getTwitch(client, pollContext = noopProviderPollContext) {
	const { twitchAuthToken } = authTokens.getAuthTokens();
	await pollContext.stage(`database-state`);
	const { servers, channels, channelsByGuild } = await loadState();
	const twitchChannels = channels.filter(chan => chan.twitchNotif);
	await pollContext.stage(`identity-read`, { configuredCount: twitchChannels.length });
	const identityMap = await getIdentityMap(twitchChannels, `twitch`);
	await pollContext.stage(`provider-users`, { configuredCount: twitchChannels.length });
	const twitchUsers = await getTwitchUsers(twitchChannels, identityMap, twitchClientId, twitchAuthToken);
	await pollContext.stage(`identity-write`, { configuredCount: twitchChannels.length });
	await Promise.all(twitchChannels.map(async chan => {
		const user = twitchUsers.get(chan.id);
		if (user) {
			const savedIdentity = identityMap.get(chan.id);
			const observedName = user.login.toLowerCase();
			if (savedIdentity?.providerUserId === user.id && savedIdentity.currentName === observedName) {
				return;
			}
			try {
				await recordStreamName(chan, `twitch`, user.id, observedName);
			} catch (err) {
				error(`Failed to record Twitch account identity for ${chan.channelName}:`, err);
			}
		}
	}));

	const loginsByChannel = new Map();
	for (const chan of twitchChannels) {
		const user = twitchUsers.get(chan.id);
		// Once a row is bound to an ID, an unavailable lookup must not make a
		// recycled old login appear to be the same broadcaster.
		if (user || !identityMap.get(chan.id)?.providerUserId) {
			loginsByChannel.set(chan.id, user?.login.toLowerCase() || chan.channelName);
		}
	}

	const channelNames = [...loginsByChannel.values()];
	await pollContext.stage(`provider-streams`, { channelCount: channelNames.length });
	const streamsData = await twitchStreams.getStreams(
		channelNames,
		twitchClientId,
		twitchAuthToken,
	);

	let liveCount = 0;
	let notificationCount = 0;
	let errorCount = Object.values(streamsData).filter(record => record?.error).length;
	await pollContext.stage(`discord-reconcile`, {
		configuredCount: twitchChannels.length,
		serverCount: servers.length,
	});

	for (const server of servers) {
		const guild = client.guilds.cache.get(server.guildId);
		const serverChannels = channelsByGuild.get(server.guildId) || [];
		const channelPromises = serverChannels.map(async (chan) => {
			const login = loginsByChannel.get(chan.id);
			if (!login) {
				return;
			}

			const twitchUser = twitchUsers.get(chan.id);
			const streamRecord = streamsData[login];
			const streamInfo = streamRecord?.data;

			if (!streamRecord || streamRecord.error) {
				return;
			}

			if (streamInfo && twitchUser && String(streamInfo.user_id) !== twitchUser.id) {
				warn(`Twitch stream identity did not match configured account for ${chan.channelName}.`);
				return;
			}

			if (!streamInfo) {
				try {
					await queueEndedTwitchMessage(chan, server, guild, client, twitchUser, identityMap.get(chan.id));
				} catch (err) {
					error(`Failed to update ended Twitch message for ${chan.channelName}:`, err);
				}
				return;
			}
			liveCount += 1;
			if (chan.twitchStreamId && chan.twitchStreamId !== streamInfo.id) {
				// A stream can end and restart between polls. Save the prior message
				// for replay retries before replacing this channel's tracked stream.
				try {
					await queueEndedTwitchMessage(chan, server, guild, client, twitchUser, identityMap.get(chan.id));
				} catch (err) {
					error(`Failed to end previous Twitch message for ${chan.channelName}:`, err);
					return;
				}
			}

			const { id: discordChannelId, discordChannel } = targetChannel(client, chan, server, `selfTwitchChannelId`);

			if (!discordChannel) {
				warn(`Twitch updates cannot be sent to ${discordChannelId} channel in server ${guild?.name} (ID: ${server.guildId}). Channel not found.`);
				return;
			}

			// The batched Users and Streams responses already contain the live
			// broadcaster details. Search only when the Users lookup was unavailable.
			let searchedChannel = null;
			if (!twitchUser) {
				searchedChannel = await twitchChannel.getChannel(
					login,
					twitchClientId,
					twitchAuthToken,
				);
			}
			if (!twitchUser && (!searchedChannel || String(searchedChannel.id) !== String(streamInfo.user_id))) {
				return;
			}
			const broadcasterLogin = streamInfo.user_login || searchedChannel?.broadcaster_login || login;
			const displayName = streamInfo.user_name || searchedChannel?.display_name || twitchUser?.display_name || login;
			const profileImageUrl = twitchUser?.profile_image_url || searchedChannel?.thumbnail_url || null;
			const streamUrl = `https://www.twitch.tv/${broadcasterLogin}`;
			const categoryName = streamCategory(streamInfo.game_name);
			const viewerCount = streamViewerCount(streamInfo.viewer_count);
			const streamTitle = typeof streamInfo.title === `string` && streamInfo.title.trim() ?
				streamInfo.title :
				`Live now`;
			const sendEmbed = liveEmbed({
				provider,
				color: 0x9146FF,
				name: displayName,
				title: streamTitle,
				url: streamUrl,
				category: categoryName,
				viewers: viewerCount,
				thumbnail: profileImageUrl,
				image: `https://static-cdn.jtvnw.net/previews-ttv/live_user_${broadcasterLogin}-640x360.jpg?cacheBypass=${Date.now()}`,
				discordUrl: chan.discordUrl,
				startedAt: streamInfo.started_at,
			});
			const allowedRoleId = notificationRoleId(chan, server, `selfTwitchRoleId`);
			const roleText = roleMention(chan, server, `selfTwitchRoleId`);
			const content = `${roleText}${displayName} just went live on Twitch streaming ${categoryName}!`;

			try {
				await syncMessage({
					discordChannel,
					messageId: chan.twitchMessageId,
					shouldEdit: chan.twitchStreamId === streamInfo.id,
					content,
					embed: sendEmbed,
					allowedRoleId,
					onSend: message => Channels.update(
						{ twitchMessageId: message.id, twitchStreamId: streamInfo.id },
						{ where: { id: chan.id } },
					),
				});
				notificationCount += 1;
			} catch (err) {
				errorCount += 1;
				error(`Failed to send/edit Twitch message for ${chan.channelName}:`, err);
			}
		});

		const channelResults = await Promise.allSettled(channelPromises);
		for (const [index, result] of channelResults.entries()) {
			if (result.status === `rejected`) {
				errorCount += 1;
				const channel = serverChannels[index];
				error(`Failed to process Twitch channel ${channel.channelName} (row ${channel.id}) in guild ${server.guildId}:`, result.reason);
			}
		}
	}

	// Do not keep the live poll open for slow replay retries. Only one bounded
	// replay worker runs per provider, while rows remain durable in SQLite.
	await pollContext.stage(`replay-queue`);
	if (!pendingReplayWork) {
		pendingReplayWork = processPendingTwitchVods(client, twitchAuthToken)
			.catch(err => error(`Failed to process pending Twitch replays:`, err))
			.finally(() => { pendingReplayWork = null; });
	}

	return {
		configuredCount: twitchChannels.length,
		errorCount,
		liveCount,
		notificationCount,
	};
}

module.exports = {
	getTwitch,
	waitForPendingReplayWork: () => pendingReplayWork || Promise.resolve(),
};
