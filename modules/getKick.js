// High-level Kick notification loop.
//
// A channel row tracks its current live announcement. An ended announcement
// (after a 90-second disconnect grace window) moves to PendingStreamVods after
// its Discord edit, letting later streams use new messages while older replays
// keep retrying until found or timed out.
const { PermissionFlagsBits } = require(`discord.js`);
const { Channels, KickLiveSessions, PendingStreamVods } = require(`../database/dbObjects.js`);
const kickUser = require(`./kickUser.js`);
const kickStreams = require(`./kickStreams.js`);
const kickVods = require(`./kickVods.js`);
const { getChannelsByBroadcasterIds, normalizeBroadcasterId } = require(`./kickIdentity.js`);
const { getIdentityMap, recordStreamName } = require(`./streamNameMonitor.js`);
const { processReplayRows, selectReplayRows } = require(`./replayWorker.js`);
const { noopProviderPollContext } = require(`./streamPollSupervisor.js`);
const authTokens = require(`../auth/authTokens.js`);
const { warn, error } = require(`../utils/writeLog.js`);
const {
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
	formatStreamTime,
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
	vodWaitExpired,
} = require(`./streamUtils.js`);
const kickClientId = process.env.kickClientId;
const provider = `Kick`;
const endedContent = `The Kick stream has ended.`;
const MAX_WARNING_ENTRIES = 200;
const HARD_VOD_RETRY_CUTOFF_MS = 24 * 60 * 60 * 1000;
const unavailableChannelWarnings = new Set();
const unavailableReplayChannels = new Set();
let pendingReplayWork = null;
let lastReplayRowId = 0;

function addBoundedWarning(set, key) {
	set.delete(key);
	set.add(key);
	if (set.size > MAX_WARNING_ENTRIES) {
		set.delete(set.values().next().value);
	}
}

async function observeKickName(chan, streamInfo, savedIdentity) {
	const observedUserId = normalizeBroadcasterId(streamInfo?.broadcaster_user_id);
	if (!observedUserId || typeof streamInfo.slug !== `string` || !streamInfo.slug) {
		return;
	}
	const observedName = streamInfo.slug.toLowerCase();
	if (savedIdentity?.providerUserId === observedUserId && savedIdentity.currentName === observedName) {
		return;
	}

	await recordStreamName(chan, `kick`, observedUserId, observedName);
}

function findKickVodUrl(target) {
	if (target?.embeds || target?.components) {
		return findMessageVodUrl(target, provider);
	}
	return findMessageVodUrl({ embeds: target ? [target] : [] }, provider);
}

function canAttachFiles(discordChannel, client) {
	if (!client?.user || typeof discordChannel?.permissionsFor !== `function`) {
		return false;
	}
	return Boolean(discordChannel.permissionsFor(client.user)?.has(PermissionFlagsBits.AttachFiles));
}

// Keep a message's last uploaded Kick preview attachment bound as attachment://
// so Discord re-signs it permanently instead of expiring or colliding on Kick's
// shared static channel thumbnail URL.
function preservedOfflinePreview(message) {
	const preserved = findPreviewAttachment(message);
	if (preserved) {
		return {
			attachments: [{ id: preserved.id }],
			imageUrl: `attachment://${preserved.name}`,
		};
	}
	return {
		attachments: [],
		imageUrl: null,
	};
}

function isEndedKickMessage(message) {
	return message?.content === endedContent ||
		message?.embeds?.[0]?.title?.endsWith(`was live`);
}

function liveSessionFor(chan, sessionsByChannel) {
	const session = sessionsByChannel.get(chan.id);
	return session?.messageId === chan.kickMessageId ? session : null;
}

async function retireKickLiveSession(chan, liveSession) {
	if (liveSession) {
		await KickLiveSessions.destroy({ where: { channelId: chan.id } });
	}
}

async function queueEndedKickMessage(chan, discordChannelId, existingMessage, kickSlug, providerUserId, liveSession) {
	const existingEmbed = existingMessage.embeds[0];
	if (findKickVodUrl(existingMessage) || isVodUnavailable(existingEmbed, provider)) {
		await Channels.update({ kickIsLive: false }, { where: { id: chan.id } });
		await retireKickLiveSession(chan, liveSession);
		clearOfflineGrace(provider, chan.id);
		return;
	}
	const startLabel = extractStartLabel(existingEmbed);
	if (!isAwaitingVod(existingEmbed, provider)) {
		// Edit before queueing, so a failed Discord edit cannot be mistaken for
		// an announcement that was already marked ended.
		const discordUrl = extractDiscordUrl(existingMessage) || chan.discordUrl;
		const { attachments, imageUrl } = preservedOfflinePreview(existingMessage);
		const pendingEmbed = offlineEmbed({ provider, existingEmbed, vodUrl: null, imageUrl });
		const pendingComponents = offlineComponents({ provider, vodUrl: null, discordUrl });
		await existingMessage.edit({
			attachments,
			content: endedContent,
			embeds: [pendingEmbed],
			components: pendingComponents,
		});
	}

	// Avoid a per-message SQLite transaction when several streams end together.
	await PendingStreamVods.findCreateFind({
		where: { messageId: chan.kickMessageId },
		defaults: {
			channelId: chan.id,
			provider,
			discordChannelId: String(discordChannelId),
			messageId: chan.kickMessageId,
			streamId: null,
			providerUserId: providerUserId || null,
			providerName: kickSlug,
			startLabel,
			providerStartTime: liveSession?.startTime || null,
			endedAt: new Date(),
		},
	});
	await Channels.update({ kickIsLive: false }, { where: { id: chan.id } });
	await retireKickLiveSession(chan, liveSession);
	clearOfflineGrace(provider, chan.id);
}

// An unresolved channel is not enough evidence to end its announcement.
// Only a resolved offline state can move the message into the replay queue.
async function checkEndedKickMessage(chan, server, guild, client, kickSlug, providerUserId, liveSession) {
	if (!chan.kickMessageId || !chan.kickIsLive || !chan.kickNotif) {
		clearOfflineGrace(provider, chan.id);
		return;
	}

	const { id: discordChannelId, discordChannel } = targetChannel(client, chan, server, `selfKickChannelId`);

	if (!discordChannel) {
		warn(`Kick VoD update cannot be sent to ${discordChannelId} channel in server ${guild?.name} (ID: ${server.guildId}). Channel not found.`);
		return;
	}

	const existingMessage = await fetchMessage(discordChannel, chan.kickMessageId);

	if (!existingMessage) {
		await Channels.update({ kickIsLive: false }, { where: { id: chan.id } });
		await retireKickLiveSession(chan, liveSession);
		clearOfflineGrace(provider, chan.id);
		return;
	}

	if (findKickVodUrl(existingMessage) || isVodUnavailable(existingMessage.embeds[0], provider)) {
		await Channels.update({ kickIsLive: false }, { where: { id: chan.id } });
		await retireKickLiveSession(chan, liveSession);
		clearOfflineGrace(provider, chan.id);
		return;
	}
	if (!kickSlug) {
		// Keep the live state until the account can be resolved again.
		return;
	}

	await queueEndedKickMessage(chan, discordChannelId, existingMessage, kickSlug, providerUserId, liveSession);
}

async function finishUnavailableKickVod(pending, message) {
	const discordUrl = extractDiscordUrl(message);
	const { attachments, imageUrl } = preservedOfflinePreview(message);
	const embed = offlineEmbed({
		provider,
		existingEmbed: message.embeds[0],
		imageUrl,
		vodUnavailable: true,
	});
	const components = offlineComponents({ provider, vodUrl: null, discordUrl });
	await message.edit({ attachments, content: endedContent, embeds: [embed], components });
	await pending.destroy();
}

async function processPendingKickVods(client, channelsById) {
	// Queue rows belong to Discord messages, not the current channel session.
	// Process them even when the same broadcaster has already gone live again.
	let pendingRows;
	try {
		pendingRows = await PendingStreamVods.findAll({ where: { provider } });
	} catch (err) {
		error(`Failed to load pending Kick replay updates:`, err);
		return;
	}

	const replayRows = selectReplayRows(pendingRows, lastReplayRowId);
	if (replayRows.length) {
		lastReplayRowId = replayRows.at(-1).id;
	}
	const replayLookups = new Map();
	const vodPreviewFetches = new Map();
	const getVodPreviewImage = url => {
		if (!url) {
			return Promise.resolve(null);
		}
		if (!vodPreviewFetches.has(url)) {
			vodPreviewFetches.set(url, fetchPreviewImage(url));
		}
		return vodPreviewFetches.get(url);
	};
	await processReplayRows(replayRows, async pending => {
		try {
			let discordChannel = client.channels?.cache?.get(pending.discordChannelId);
			if (!discordChannel && typeof client.channels?.fetch === `function`) {
				try {
					discordChannel = await client.channels.fetch(pending.discordChannelId);
				} catch (err) {
					if (Number(err?.code) === 10003) {
						// A confirmed deleted channel cannot receive a replay update.
						await pending.destroy();
						return;
					}
					// Network and permission failures remain retryable.
				}
			}
			const endedAgeMs = Date.now() - new Date(pending.endedAt).getTime();
			const hardExpired = Number.isFinite(endedAgeMs) && endedAgeMs >= HARD_VOD_RETRY_CUTOFF_MS;

			if (!discordChannel) {
				if (hardExpired) {
					await pending.destroy();
					return;
				}
				if (!unavailableReplayChannels.has(pending.discordChannelId)) {
					warn(`Kick replay update cannot find Discord channel ${pending.discordChannelId}.`);
					addBoundedWarning(unavailableReplayChannels, pending.discordChannelId);
				}
				return;
			}
			unavailableReplayChannels.delete(pending.discordChannelId);

			const message = await fetchMessage(discordChannel, pending.messageId);
			if (!message || findKickVodUrl(message) || isVodUnavailable(message.embeds[0], provider)) {
				await pending.destroy();
				return;
			}

			const currentName = channelsById.get(normalizeBroadcasterId(pending.providerUserId))?.slug;
			const slug = currentName || pending.providerName;
			if (!slug) {
				if (hardExpired) {
					await finishUnavailableKickVod(pending, message);
				}
				return;
			}
			// Several guilds can announce the same stream; share one replay lookup
			// for their matching pending messages during this cron tick.
			const lookupKey = JSON.stringify([slug, pending.providerStartTime || pending.startLabel]);
			if (!replayLookups.has(lookupKey)) {
				replayLookups.set(lookupKey, kickVods.getLatest(
					slug, pending.startLabel, pending.providerStartTime,
				));
			}
			const vod = await replayLookups.get(lookupKey);
			if (vod?.retryable) {
				// Bound permanent WAF/404 blocks so stalled rows cannot starve newer replays forever.
				if (hardExpired) {
					await finishUnavailableKickVod(pending, message);
				}
				return;
			}
			if (!vod?.url) {
				if (vodWaitExpired(pending.endedAt)) {
					// Give the provider a final chance on the cutoff poll before ending retries.
					await finishUnavailableKickVod(pending, message);
				}
				return;
			}

			const discordUrl = extractDiscordUrl(message);
			const preserved = findPreviewAttachment(message);
			const hasUniqueVodThumbnail = Boolean(
				safeHttpUrl(vod.thumbnail) && !isSharedKickChannelThumbnailUrl(vod.thumbnail),
			);
			let attachments = [];
			let files;
			let imageUrl = null;
			if (hasUniqueVodThumbnail) {
				imageUrl = vod.thumbnail;
			} else if (preserved) {
				// Preserve the stream's own live preview attachment rather than
				// overwriting it with Kick's shared static channel thumbnail URL.
				attachments = [{ id: preserved.id }];
				imageUrl = `attachment://${preserved.name}`;
			} else if (vod.thumbnail && canAttachFiles(discordChannel, client)) {
				const preview = await getVodPreviewImage(vod.thumbnail);
				const built = buildPreviewAttachment(preview, { prefix: `kick-preview` });
				if (built) {
					imageUrl = built.imageUrl;
					files = [built.attachment];
				} else {
					imageUrl = vod.thumbnail;
				}
			} else if (vod.thumbnail && !message.embeds[0]?.image?.url) {
				imageUrl = vod.thumbnail;
			}

			const embed = offlineEmbed({
				provider,
				existingEmbed: message.embeds[0],
				vodUrl: vod.url,
				imageUrl,
			});
			const components = offlineComponents({ provider, vodUrl: vod.url, discordUrl });
			const editPayload = {
				attachments,
				content: endedContent,
				embeds: [embed],
				components,
			};
			if (files?.length) {
				editPayload.files = files;
			}
			await message.edit(editPayload);
			await pending.destroy();
		} catch (err) {
			error(`Failed to update pending Kick replay for message ${pending.messageId}:`, err);
		}
	});
}

/**
 * Main Kick monitoring loop
 * - Loads servers + channels
 * - Resolves per-platform usernames and stable broadcaster IDs
 * - Groups channels by guild for fast lookup
 * - Fetches Kick data once globally
 * - Processes Discord updates per server with a 90-second disconnect grace window
 */
async function getKick(
	client,
	pollContext = noopProviderPollContext,
	{ now = Date.now(), offlineGraceMs = OFFLINE_GRACE_MS } = {},
) {
	const { kickAuthToken } = authTokens.getAuthTokens();
	await pollContext.stage(`database-state`);
	const [streamState, liveSessions] = await Promise.all([
		loadState(),
		KickLiveSessions.findAll({ raw: true }),
	]);
	const { servers, channels, channelsByGuild } = streamState;
	const sessionsByChannel = new Map(liveSessions.map(session => [session.channelId, session]));
	await pollContext.stage(`identity-read`, {
		configuredCount: channels.filter(channel => channel.kickNotif).length,
	});
	const identityMap = await getIdentityMap(channels, `kick`);
	const channelNames = channels
		.filter(c => c.kickNotif && !identityMap.get(c.id)?.providerUserId)
		.map(c => configuredProviderUsername(c, `kick`))
		.filter(Boolean);
	await pollContext.stage(`provider-lookup`, { channelCount: channelNames.length });
	const [streamsData, channelsById] = await Promise.all([
		kickStreams.getStreams(channelNames, kickClientId, kickAuthToken),
		getChannelsByBroadcasterIds(
			channels.filter(c => c.kickNotif).map(c => identityMap.get(c.id)?.providerUserId),
			kickClientId,
			kickAuthToken,
		),
	]);
	const serversByGuildId = new Map(servers.map(server => [server.guildId, server]));
	const resolvedChannels = new Map();
	const liveBroadcasterIds = new Set();
	let liveCount = 0;
	let errorCount = 0;
	for (const chan of channels) {
		if (!chan.kickNotif) {
			continue;
		}
		const savedUserId = normalizeBroadcasterId(identityMap.get(chan.id)?.providerUserId);
		const configuredSlug = configuredProviderUsername(chan, `kick`);
		const streamRecord = configuredSlug ? streamsData[configuredSlug] : null;
		const slugInfo = streamRecord?.data;
		// A bound row may use its old slug only when that response has the
		// same broadcaster ID; a recycled slug must not change its identity.
		const streamInfo = savedUserId ?
			(channelsById.get(savedUserId) ||
				(normalizeBroadcasterId(slugInfo?.broadcaster_user_id) === savedUserId ? slugInfo : null)) :
			slugInfo;
		resolvedChannels.set(chan.id, { configuredSlug, savedUserId, streamRecord, streamInfo });
		const server = serversByGuildId.get(chan.guildId);
		if (streamInfo?.stream?.is_live && server &&
			targetChannel(client, chan, server, `selfKickChannelId`).discordChannel) {
			liveCount += 1;
			const liveUserId = normalizeBroadcasterId(streamInfo.broadcaster_user_id);
			if (liveUserId) {
				liveBroadcasterIds.add(liveUserId);
			}
		}
	}
	for (const resolved of resolvedChannels.values()) {
		if (resolved.streamRecord?.error) {
			errorCount += 1;
		}
	}
	await pollContext.stage(`identity-write`, {
		configuredCount: [...resolvedChannels.keys()].length,
	});
	await Promise.all(channels.filter(channel => channel.kickNotif).map(async channel => {
		const { streamInfo } = resolvedChannels.get(channel.id);
		try {
			await observeKickName(channel, streamInfo, identityMap.get(channel.id));
		} catch (err) {
			errorCount += 1;
			error(`Failed to record Kick channel name for ${channel.channelName}:`, err);
		}
	}));
	// Profiles are shared across servers during this poll, including when the
	// same broadcaster has an announcement in more than one guild.
	const usersByIdPromise = liveBroadcasterIds.size ?
		kickUser.getUsersByIds([...liveBroadcasterIds], kickClientId, kickAuthToken)
			.catch(err => {
				errorCount += 1;
				error(`Failed to fetch Kick user profiles:`, err);
				return new Map();
			}) :
		Promise.resolve(new Map());

	await pollContext.stage(`provider-users`, { liveCount });
	await pollContext.stage(`discord-reconcile`, {
		configuredCount: channels.filter(channel => channel.kickNotif).length,
		serverCount: servers.length,
	});
	let notificationCount = 0;
	// Share live Kick preview image downloads across servers during one poll,
	// fetched lazily only when a Discord message is actually sent or refreshed.
	const previewFetches = new Map();
	const getPreviewImage = url => {
		if (!url) {
			return Promise.resolve(null);
		}
		if (!previewFetches.has(url)) {
			previewFetches.set(url, fetchPreviewImage(url));
		}
		return previewFetches.get(url);
	};

	for (const server of servers) {
		const guild = client.guilds.cache.get(server.guildId);
		const serverChannels = channelsByGuild.get(server.guildId) || [];
		const channelPromises = serverChannels.map(async (chan) => {
			if (!chan.kickNotif) {
				return;
			}

			const { configuredSlug, savedUserId, streamRecord, streamInfo } = resolvedChannels.get(chan.id);

			if (!savedUserId && (!streamRecord || streamRecord.error)) {
				return;
			}

			if (!streamInfo) {
				// An unresolved account is not evidence that a tracked stream ended.
				// Inspect the existing notification without starting a new VoD lookup.
				if (!unavailableChannelWarnings.has(chan.id)) {
					const targetSummary = configuredSlug && configuredSlug !== chan.channelName ?
						`${chan.channelName} (Kick: ${configuredSlug})` :
						chan.channelName;
					warn(
						`Kick could not resolve saved entry ${targetSummary}. ` +
						`If its name changed before Hachi recorded its ID, update it with /stream add (kick option) or remove and re-add the entry.`,
					);
					unavailableChannelWarnings.add(chan.id);
				}
				if (chan.kickIsLive) {
					try {
						await checkEndedKickMessage(
							chan, server, guild, client, null, null, liveSessionFor(chan, sessionsByChannel),
						);
					} catch (err) {
						errorCount += 1;
						error(`Failed to check ended Kick message for ${chan.channelName}:`, err);
					}
				}
				return;
			}

			unavailableChannelWarnings.delete(chan.id);

			if (!streamInfo.stream?.is_live) {
				if (chan.kickIsLive) {
					if (chan.kickMessageId &&
						shouldDelayOfflineEnd(provider, chan.id, chan.kickMessageId, { now, graceMs: offlineGraceMs })) {
						return;
					}
					try {
						await checkEndedKickMessage(
							chan,
							server,
							guild,
							client,
							streamInfo.slug || (!savedUserId && configuredSlug),
							savedUserId || normalizeBroadcasterId(streamInfo.broadcaster_user_id),
							liveSessionFor(chan, sessionsByChannel),
						);
					} catch (err) {
						errorCount += 1;
						error(`Failed to update ended Kick message for ${chan.channelName}:`, err);
					}
				}

				return;
			}

			const { id: discordChannelId, discordChannel } = targetChannel(client, chan, server, `selfKickChannelId`);

			if (!discordChannel) {
				warn(`Kick updates cannot be sent to ${discordChannelId} channel in server ${guild?.name} (ID: ${server.guildId}). Channel not found.`);
				return;
			}

			const broadcasterId = normalizeBroadcasterId(streamInfo.broadcaster_user_id);
			if (!broadcasterId || typeof streamInfo.slug !== `string` || !streamInfo.slug) {
				return;
			}
			const user = (await usersByIdPromise).get(broadcasterId);
			// The channel lookup already established the broadcaster's ID and live
			// status. A missing profile must not suppress its announcement.
			const displayName = user?.name || streamInfo.slug;

			const streamUrl = `https://www.kick.com/${streamInfo.slug}`;
			const categoryName = streamCategory(streamInfo.category?.name);
			const viewerCount = streamViewerCount(streamInfo.stream?.viewer_count);
			const streamTitle = typeof streamInfo.stream_title === `string` && streamInfo.stream_title.trim() ?
				streamInfo.stream_title :
				`Live now`;
			// Kick's thumbnail endpoint (web.kick.com/api/v1/channels/<id>/thumbnail.jpeg)
			// strictly rejects unknown query params like cacheBypass with HTTP 400.
			const imageUrl = streamInfo.stream?.thumbnail || null;
			const allowedRoleId = notificationRoleId(chan, server, `selfKickRoleId`);
			const roleText = roleMention(chan, server, `selfKickRoleId`);
			const content = `${roleText}${displayName} just went live on Kick streaming ${categoryName}!`;

			try {
				const reconnectedWithinGrace = Boolean(
					chan.kickIsLive &&
					chan.kickMessageId &&
					consumeOfflineGrace(provider, chan.id, chan.kickMessageId, { now, graceMs: offlineGraceMs }),
				);
				const previousMessage = chan.kickIsLive ?
					await fetchMessage(discordChannel, chan.kickMessageId) :
					null;
				const liveSession = liveSessionFor(chan, sessionsByChannel);
				const currentExactStart = kickVods.parseKickStartTime(streamInfo.stream?.start_time);
				const previousStart = extractStartLabel(previousMessage?.embeds[0]);
				const currentStart = formatStreamTime(streamInfo.stream?.start_time);
				const isNewStream = liveSession && currentExactStart ?
					new Date(liveSession.startTime).getTime() !== currentExactStart.getTime() :
					Boolean(previousStart && currentStart !== `unknown time` && previousStart !== currentStart);
				const previousEnded = isEndedKickMessage(previousMessage);
				const shouldReuseAfterGrace = reconnectedWithinGrace && Boolean(previousMessage) && !previousEnded;

				if (previousMessage && ((isNewStream && !shouldReuseAfterGrace) || previousEnded)) {
					// A new stream can begin between polls. Queue the old replay before
					// replacing the tracked live message ID with the new announcement.
					await queueEndedKickMessage(
						chan,
						discordChannelId,
						previousMessage,
						streamInfo.slug || configuredSlug || chan.channelName,
						savedUserId || normalizeBroadcasterId(streamInfo.broadcaster_user_id),
						liveSession,
					);
				}

				let startedAt = streamInfo.stream?.start_time;
				if (shouldReuseAfterGrace) {
					// Keep the original Started time when reusing an alert after a brief drop.
					const priorStartUnix = extractStartUnix(previousMessage?.embeds?.[0]);
					if (priorStartUnix !== null) {
						startedAt = new Date(priorStartUnix * 1000);
					}
				}

				const usePreviewAttachment = Boolean(imageUrl && canAttachFiles(discordChannel, client));
				const baseEmbedOptions = {
					color: 0x00E701,
					name: displayName,
					title: streamTitle,
					url: streamUrl,
					category: categoryName,
					viewers: viewerCount,
					thumbnail: user?.profile_picture,
					startedAt,
				};
				const sendEmbed = liveEmbed({
					...baseEmbedOptions,
					// Use a canonical attachment placeholder for diffing so syncMessage
					// only fetches and uploads a fresh JPEG when sending or refreshing.
					image: usePreviewAttachment ? `attachment://kick-preview-0.jpg` : imageUrl,
				});
				const sendComponents = liveComponents({
					provider,
					url: streamUrl,
					discordUrl: chan.discordUrl,
				});
				const preparePayload = usePreviewAttachment ?
					async ({ now: refreshNow, reason, previousImageHash }) => {
						const preview = await getPreviewImage(imageUrl);
						const built = buildPreviewAttachment(preview, { prefix: `kick-preview`, timestamp: refreshNow });
						if (!built) {
							if (reason === `startup-preview` || reason === `periodic-preview`) {
								return { skipEdit: true };
							}
							return {
								attachments: [],
								embed: liveEmbed({ ...baseEmbedOptions, image: imageUrl }),
							};
						}
						if (reason === `startup-preview` && previousImageHash && preview.hash === previousImageHash) {
							// Kick's CDN returned the same cached frame as the initial post;
							// wait for the next startup probe instead of editing redundantly.
							return { skipEdit: true };
						}
						return {
							attachments: [],
							embed: liveEmbed({ ...baseEmbedOptions, image: built.imageUrl }),
							files: [built.attachment],
							previewHash: preview.hash,
						};
					} :
					null;

				const syncedMessage = await syncMessage({
					discordChannel,
					messageId: chan.kickMessageId,
					shouldEdit: chan.kickIsLive && (!isNewStream || shouldReuseAfterGrace) && !previousEnded,
					content,
					embed: sendEmbed,
					components: sendComponents,
					allowedRoleId,
					preparePayload,
					now,
					onSend: message => Channels.update(
						{ kickMessageId: message.id, kickIsLive: true },
						{ where: { id: chan.id } },
					),
				});
				const sessionMatchesMessage = liveSession && syncedMessage?.id &&
					liveSession.messageId === syncedMessage.id &&
					new Date(liveSession.startTime).getTime() === currentExactStart?.getTime();
				if (currentExactStart && syncedMessage?.id && !sessionMatchesMessage) {
					// The exact start survives bot restarts; the embed alone cannot
					// distinguish two sessions that began in the same second. Write only
					// when the announcement changes to avoid SQLite churn each poll.
					await KickLiveSessions.upsert({
						channelId: chan.id,
						messageId: syncedMessage.id,
						startTime: currentExactStart,
					});
				}
				notificationCount += 1;
			} catch (err) {
				errorCount += 1;
				error(`Failed to send/edit kick message for ${chan.channelName}:`, err);
			}
		});

		const channelResults = await Promise.allSettled(channelPromises);
		for (const [index, result] of channelResults.entries()) {
			if (result.status === `rejected`) {
				errorCount += 1;
				const channel = serverChannels[index];
				error(`Failed to process Kick channel ${channel.channelName} (row ${channel.id}) in guild ${server.guildId}:`, result.reason);
			}
		}
	}

	// Replay retries run behind a bounded worker, so slow archives never delay
	// the next live-alert poll. The saved queue survives a process restart.
	await pollContext.stage(`replay-queue`);
	if (!pendingReplayWork) {
		pendingReplayWork = processPendingKickVods(client, channelsById)
			.catch(err => error(`Failed to process pending Kick replays:`, err))
			.finally(() => { pendingReplayWork = null; });
	}

	return {
		configuredCount: channels.filter(channel => channel.kickNotif).length,
		errorCount,
		liveCount,
		notificationCount,
	};
}

module.exports = {
	findKickVodUrl,
	getKick,
	waitForPendingReplayWork: () => pendingReplayWork || Promise.resolve(),
};
