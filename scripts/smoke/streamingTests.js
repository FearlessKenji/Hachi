// Smoke tests for Twitch and Kick stream polling, replay lookups, batching, and watchdogs.
const fs = require(`node:fs`);
const os = require(`node:os`);
const path = require(`node:path`);
const { setImmediate: waitImmediate } = require(`node:timers/promises`);
const { URL } = require(`node:url`);
const {
	assert,
	requireFresh,
	resolveProject,
	restoreEnvValue,
} = require(`./harness.js`);

async function validateKickVodLookup() {
	const originalFetch = global.fetch;
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const originalWarn = log.warn;
	const originalError = log.error;
	const originalInfo = log.info;
	const warnings = [];
	const errors = [];
	const recoveryMessages = [];
	const vodModulePath = resolveProject(`modules`, `kickVods.js`);

	try {
		log.warn = message => warnings.push(message);
		log.error = (message, err) => errors.push({ message, err });
		log.info = message => recoveryMessages.push(message);
		const { getLatest } = requireFresh(`modules`, `kickVods.js`);
		const missingChannelBody = `No query results for model [App\\Models\\Channel].`;

		global.fetch = async () => ({
			ok: false,
			status: 404,
			text: async () => missingChannelBody,
		});
		assert((await getLatest(`missing_kick_channel`))?.retryable,
			`A missing Kick endpoint should defer the VoD cutoff.`);
		assert((await getLatest(`missing_kick_channel`))?.retryable,
			`A repeated missing Kick endpoint should remain retryable.`);
		global.fetch = async () => ({
			ok: false,
			status: 404,
			text: async () => JSON.stringify({ message: missingChannelBody }),
		});
		assert((await getLatest(`missing_kick_channel`))?.retryable,
			`A JSON-formatted Kick 404 should defer the VoD cutoff.`);
		assert(warnings.length === 1 && errors.length === 0, `A missing Kick channel should warn once without an error stack.`);

		let requestedUrl = null;
		global.fetch = async url => {
			requestedUrl = url;
			return {
				ok: true,
				json: async () => ([
					{
						is_live: true,
						session_title: `Currently live stream`,
						start_time: `2026-10-23 12:00:00`,
						video: { uuid: `live-vod` },
					},
					{
						is_live: false,
						session_title: `Test stream`,
						start_time: `2026-10-23 08:09:00`,
						video: { uuid: `test-vod` },
					},
				]),
			};
		};
		const vod = await getLatest(`current_kick_channel`);
		assert(recoveryMessages.length === 0, `An unrelated Kick VoD lookup logged a false recovery.`);
		assert(requestedUrl === `https://kick.com/api/v2/channels/current_kick_channel/videos`, `Kick VoD lookup used the wrong channel endpoint.`);
		assert(vod?.url === `https://kick.com/current_kick_channel/videos/test-vod`, `Kick VoD lookup did not return the replay link.`);
		assert(vod?.title === `Test stream`, `Kick VoD lookup lost the replay title.`);
		assert(vod?.startTime === `2026-10-23 08:09:00`, `Kick VoD lookup lost the past stream start time.`);
		global.fetch = async () => ({
			ok: true,
			json: async () => ([
				{ is_live: false, session_title: `Just ended`, video: null },
				{ is_live: false, session_title: `Older stream`, video: { uuid: `older-vod` } },
			]),
		});
		assert(await getLatest(`current_kick_channel`) === null,
			`Kick should wait for the newest stream's replay instead of linking an older VoD.`);

		global.fetch = async () => ({
			ok: true,
			json: async () => ([
				{ is_live: false, start_time: `2026-10-23 08:09:40`, video: { uuid: `newer-replay` } },
				{ is_live: false, start_time: `2026-10-23 08:09:10`, video: { uuid: `original-replay` } },
			]),
		});
		const sameMinuteLabel = `10/23/2026, 4:09 AM EDT`;
		const exactReplay = await getLatest(
			`current_kick_channel`, sameMinuteLabel, new Date(`2026-10-23T08:09:10Z`));
		assert(exactReplay?.url === `https://kick.com/current_kick_channel/videos/original-replay`,
			`An exact Kick start time should select its replay among same-minute streams.`);
		assert(await getLatest(`current_kick_channel`, sameMinuteLabel) === null,
			`An ambiguous legacy Kick start minute should not link an arbitrary replay.`);
	} finally {
		// This test owns the fetch stub until its awaited lookups finish.
		// eslint-disable-next-line require-atomic-updates
		global.fetch = originalFetch;
		log.warn = originalWarn;
		log.error = originalError;
		log.info = originalInfo;
		delete require.cache[require.resolve(vodModulePath)];
	}
}

async function validateReplayFailureLogging() {
	const originalFetch = global.fetch;
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const originalError = log.error;
	const originalInfo = log.info;
	const errors = [];
	const recoveries = [];
	const twitchPath = resolveProject(`modules`, `twitchVods.js`);
	const kickPath = resolveProject(`modules`, `kickVods.js`);

	try {
		log.error = (message, err) => errors.push({ message, err });
		log.info = message => recoveries.push(message);
		const twitchVods = requireFresh(`modules`, `twitchVods.js`);
		const kickVods = requireFresh(`modules`, `kickVods.js`);
		global.fetch = async () => ({ ok: false, status: 503, text: async () => `provider unavailable` });
		for (let attempt = 0; attempt < 3; attempt++) {
			assert((await twitchVods.getForStream(`broadcaster`, `stream`, `client`, `token`))?.retryable,
				`Twitch VoD failure was not retryable.`);
			assert((await kickVods.getLatest(`broadcaster`))?.retryable,
				`Kick VoD failure was not retryable.`);
		}
		assert(errors.length === 2 && errors.every(entry => entry.err instanceof Error),
			`Repeated replay outages should log once per provider lookup with the original errors.`);

		global.fetch = async url => url.includes(`twitch.tv`) ?
			{ ok: true, json: async () => ({ data: [] }) } :
			{ ok: true, json: async () => ([]) };
		await twitchVods.getForStream(`broadcaster`, `stream`, `client`, `token`);
		await kickVods.getLatest(`broadcaster`);
		assert(recoveries.length === 2 && recoveries.some(message => message.includes(`Twitch`)) &&
			recoveries.some(message => message.includes(`Kick`)),
		`Replay lookups did not log one recovery per previously failing provider.`);
	} finally {
		Reflect.set(global, `fetch`, originalFetch);
		log.error = originalError;
		log.info = originalInfo;
		delete require.cache[require.resolve(twitchPath)];
		delete require.cache[require.resolve(kickPath)];
	}
}

async function validateKickMissingSlugResponse() {
	const originalFetch = global.fetch;
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const originalError = log.error;
	const errors = [];
	const streamUtilsPath = resolveProject(`modules`, `streamUtils.js`);
	const kickStreamsPath = resolveProject(`modules`, `kickStreams.js`);

	try {
		log.error = (message, err) => errors.push({ message, err });
		delete require.cache[require.resolve(streamUtilsPath)];
		const { getStreams } = requireFresh(`modules`, `kickStreams.js`);
		global.fetch = async () => ({
			ok: false,
			status: 404,
			text: async () => `No query results for model [App\\Models\\Channel].`,
		});

		for (let attempt = 0; attempt < 2; attempt++) {
			const result = (await getStreams([`missing_kick_channel`], `client`, `token`)).missing_kick_channel;
			assert(result?.data === null && result.error === false,
				`Kick HTTP 404 should be an unresolved channel, not a failed poll.`);
		}
		assert(errors.length === 0, `Repeated Kick HTTP 404 responses should not produce error logs.`);
	} finally {
		// Keep the fetch stub scoped to this awaited provider lookup.
		global.fetch = originalFetch;
		log.error = originalError;
		delete require.cache[require.resolve(kickStreamsPath)];
		delete require.cache[require.resolve(streamUtilsPath)];
	}
}

async function validateTwitchStreamBatchLookup() {
	const originalFetch = global.fetch;
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const originalError = log.error;
	const errors = [];
	const twitchStreamsPath = resolveProject(`modules`, `twitchStreams.js`);
	const names = Array.from({ length: 101 }, (_, index) => `stream_${index}`);
	const urls = [];
	let activeRequests = 0;
	let maxActiveRequests = 0;

	try {
		log.error = (message, err) => errors.push({ message, err });
		const { getStreams } = requireFresh(`modules`, `twitchStreams.js`);
		global.fetch = async url => {
			activeRequests += 1;
			maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
			urls.push(new URL(url));
			try {
				await Promise.resolve();
				let data = [{ user_login: `stream_100`, id: `live-100` }];
				if (urls.length === 1) {
					data = [
						{ user_login: `stream_0`, id: `live-0` },
						{ user_login: `STREAM_97`, id: `live-97` },
					];
				}

				return {
					ok: true,
					json: async () => ({ data }),
				};
			} finally {
				activeRequests -= 1;
			}
		};
		const streams = await getStreams(names, `client`, `token`);
		assert(urls.length === 2 && maxActiveRequests === 1,
			`Twitch stream polling should issue sequential requests for groups of at most 100 logins.`);
		assert(urls[0].searchParams.getAll(`user_login`).length === 100 &&
			urls[1].searchParams.getAll(`user_login`).join(`,`) === `stream_100` &&
			urls.every(url => url.searchParams.get(`first`) === `100`),
		`Twitch stream polling should request every login and enough results for a full batch.`);
		assert(streams.stream_0.data?.id === `live-0` && streams.stream_97.data?.id === `live-97` &&
			streams.stream_100.data?.id === `live-100`,
		`Twitch stream results should map returned streams by login, regardless of response order or case.`);
		assert(streams.stream_1.data === null && streams.stream_1.error === false,
			`An omitted Twitch login should be treated as offline.`);
		assert(errors.length === 0, `Successful Twitch batches should not log errors.`);

		urls.length = 0;
		global.fetch = async url => {
			urls.push(new URL(url));
			if (urls.length === 1) {
				throw new Error(`socket disconnected`);
			}

			return {
				ok: true,
				json: async () => ({ data: [{ user_login: `stream_100`, id: `live-100` }] }),
			};
		};
		const partial = await getStreams(names, `client`, `token`);
		assert(errors.length === 1 && urls.length === 2,
			`A failed Twitch batch should log once and allow later batches to run.`);
		assert(partial.stream_0.error && partial.stream_99.error && partial.stream_0.data === null,
			`Every login in a failed Twitch batch should be marked as unavailable.`);
		assert(!partial.stream_100.error && partial.stream_100.data?.id === `live-100`,
			`A later successful Twitch batch should retain its stream data.`);
	} finally {
		// Keep the fetch stub scoped to these awaited provider lookups.
		// eslint-disable-next-line require-atomic-updates
		global.fetch = originalFetch;
		log.error = originalError;
		delete require.cache[require.resolve(twitchStreamsPath)];
	}
}

async function validateStreamMessageFetch() {
	const { fetchMessage } = requireFresh(`modules`, `streamUtils.js`);
	const discordChannel = {
		messages: {
			cache: new Map(),
			fetch: async () => {
				const error = new Error(`Unknown Message`);
				error.code = 10008;
				throw error;
			},
		},
	};

	assert(await fetchMessage(discordChannel, `deleted-message`) === null,
		`A deleted stream announcement should be treated as missing.`);
	discordChannel.messages.fetch = async () => {
		throw new Error(`Temporary Discord failure`);
	};
	let transientErrorPropagated = false;
	try {
		await fetchMessage(discordChannel, `retry-message`);
	} catch (error) {
		transientErrorPropagated = error.message === `Temporary Discord failure`;
	}
	assert(transientErrorPropagated, `A transient Discord fetch failure should preserve the stream's retry state.`);
}

function createPendingVodStore() {
	const rows = new Map();
	let nextId = 1;
	const findCreateFind = async ({ where, defaults }) => {
		const existing = rows.get(where.messageId);
		if (existing) {
			return [existing, false];
		}
		const row = { id: nextId++, ...defaults, ...where };
		row.destroy = async () => rows.delete(row.messageId);
		rows.set(row.messageId, row);
		return [row, true];
	};

	return {
		rows,
		findCreateFind,
		findAll: async ({ where }) => [...rows.values()].filter(row =>
			Object.entries(where || {}).every(([key, value]) => row[key] === value)),
		destroy: async ({ where }) => {
			let removed = 0;
			for (const [messageId, row] of rows) {
				if (Object.entries(where || {}).every(([key, value]) => row[key] === value)) {
					rows.delete(messageId);
					removed++;
				}
			}
			return removed;
		},
	};
}

function createKickSessionStore() {
	const rows = new Map();
	return {
		rows,
		findAll: async () => [...rows.values()].map(row => ({ ...row })),
		upsert: async row => {
			rows.set(row.channelId, { ...row });
		},
		destroy: async ({ where }) => Number(rows.delete(where.channelId)),
	};
}

async function validateStreamUpdateSuppression() {
	const {
		liveComponents,
		liveEmbed,
		offlineComponents,
		offlineEmbed,
		syncMessage,
	} = requireFresh(`modules`, `streamUtils.js`);
	const startedAt = `2026-11-08T12:00:00Z`;
	const startUnix = Math.floor(Date.parse(startedAt) / 1000);
	const embedOptions = {
		color: 0x9146FF, name: `Streamer`, title: `Still live`,
		url: `https://www.twitch.tv/streamer`, category: `Noita`, viewers: 11,
		image: `https://example.com/preview.jpg?cacheBypass=1`, startedAt,
	};
	const liveBuilt = liveEmbed(embedOptions).toJSON();
	assert(liveBuilt.fields.length === 3 &&
		liveBuilt.fields[0].name === `Playing` && liveBuilt.fields[0].inline === true &&
		liveBuilt.fields[1].name === `Viewers` && liveBuilt.fields[1].inline === true &&
		liveBuilt.fields[2].name === `Started` && liveBuilt.fields[2].inline === false &&
		liveBuilt.fields[2].value === `<t:${startUnix}:t>` &&
		liveBuilt.footer.text === `11/8/2026`,
	`Live stream embed did not use 2-wide Playing/Viewers, non-inline Started timestamp, and date-only footer.`);
	const buttonsWithoutDiscord = liveComponents({ provider: `Twitch`, url: embedOptions.url, discordUrl: null });
	assert(buttonsWithoutDiscord.length === 1 && buttonsWithoutDiscord[0].toJSON().components.length === 1 &&
		buttonsWithoutDiscord[0].toJSON().components[0].label === `Watch Twitch`,
	`Live stream buttons should omit Join Discord when no Discord URL is configured.`);
	const buttonsWithDiscord = liveComponents({
		provider: `Twitch`,
		url: embedOptions.url,
		discordUrl: `https://discord.gg/hachi`,
	});
	assert(buttonsWithDiscord.length === 1 && buttonsWithDiscord[0].toJSON().components.length === 2 &&
		buttonsWithDiscord[0].toJSON().components[1].label === `Join Discord`,
	`Live stream buttons should include Join Discord when a Discord URL is configured.`);
	const crossMidnightEndedAt = new Date(`2026-11-09T06:15:00Z`);
	const endedUnix = Math.floor(crossMidnightEndedAt.getTime() / 1000);
	const pendingOffline = offlineEmbed({
		provider: `Twitch`,
		existingEmbed: liveBuilt,
		endedAt: crossMidnightEndedAt,
	}).toJSON();
	assert(pendingOffline.footer.text === `11/8/2026 – 11/9/2026` &&
		pendingOffline.fields.find(field => field.name === `Ended`)?.value === `<t:${endedUnix}:t>` &&
		pendingOffline.fields.find(field => field.name === `Ended`)?.inline === false &&
		pendingOffline.fields.find(field => field.name === `Replay`)?.value === `Fetching VoD...` &&
		pendingOffline.image?.url === embedOptions.image,
	`Ended embed did not record a non-inline Ended timestamp, cross-midnight date range, pending replay field, and preserved preview image.`);
	assert(offlineComponents({ provider: `Twitch`, vodUrl: null, discordUrl: null }).length === 0,
		`Ended stream without Discord URL or VoD should omit all link buttons.`);
	const completedOffline = offlineEmbed({
		provider: `Twitch`,
		existingEmbed: pendingOffline,
		vodUrl: `https://www.twitch.tv/videos/12345`,
		endedAt: new Date(`2026-11-10T12:00:00Z`),
	}).toJSON();
	assert(completedOffline.footer.text === `11/8/2026 – 11/9/2026` &&
		completedOffline.fields.find(field => field.name === `Ended`)?.value === `<t:${endedUnix}:t>` &&
		!completedOffline.fields.some(field => field.name === `Replay`),
	`Completed VoD embed should preserve Ended/footer and remove the temporary Replay field.`);
	const completedButtons = offlineComponents({
		provider: `Twitch`,
		vodUrl: `https://www.twitch.tv/videos/12345`,
		discordUrl: `https://discord.gg/hachi`,
	});
	assert(completedButtons[0].toJSON().components.map(button => button.label).join(`,`) ===
		`Watch Twitch VoD,Join Discord`,
	`Completed VoD buttons should link Watch Twitch VoD and preserve Join Discord.`);

	const edits = [];
	const message = {
		id: `saved-alert`,
		content: `<@&notify-role> Streamer just went live`,
		embeds: [liveBuilt],
		components: buttonsWithoutDiscord.map(row => row.toJSON()),
		edit: async payload => {
			edits.push(payload);
			message.content = payload.content;
			message.embeds = payload.embeds.map(embed => embed.toJSON());
			message.components = (payload.components || []).map(row => row.toJSON?.() || row);
		},
	};
	const channel = { messages: { cache: new Map([[message.id, message]]) } };
	const baseNow = Date.parse(`2026-11-08T12:10:00Z`);
	const sync = (embed, now = baseNow, components = buttonsWithoutDiscord) => syncMessage({
		discordChannel: channel,
		messageId: message.id,
		shouldEdit: true,
		content: message.content,
		embed,
		components,
		allowedRoleId: `notify-role`,
		now,
		onSend: () => { throw new Error(`An existing alert should not be resent.`); },
	});
	await sync(liveEmbed({ ...embedOptions, image: `https://example.com/preview.jpg?cacheBypass=2` }));
	assert(edits.length === 0, `An unchanged live alert was edited only for its preview query.`);
	// At the 5-minute mark, even an unchanged alert with a live preview refreshes its thumbnail.
	await sync(liveEmbed({ ...embedOptions, image: `https://example.com/preview.jpg?cacheBypass=3` }), baseNow + (5 * 60 * 1000));
	assert(edits.length === 1, `Live preview should refresh after 5 minutes even when viewers and title are unchanged.`);
	await sync(liveEmbed({ ...embedOptions, viewers: 12 }), baseNow + (5 * 60 * 1000) + 60_000);
	assert(edits.length === 1, `Viewer-count-only edits should be throttled within the 5-minute window.`);
	await sync(liveEmbed({ ...embedOptions, title: `Updated stream title`, viewers: 12 }), baseNow + (5 * 60 * 1000) + 120_000);
	assert(edits.length === 2 && edits[1].allowedMentions.roles.join(`,`) === `notify-role` &&
		edits[1].allowedMentions.parse.length === 0,
	`Title or category changes must bypass the 5-minute throttle with configured-role-only mentions.`);
	await sync(liveEmbed({ ...embedOptions, title: `Updated stream title`, viewers: 13 }), baseNow + (10 * 60 * 1000) + 120_000);
	assert(edits.length === 3, `Viewer-count-only edits should resume once the 5-minute interval elapses.`);
	await sync(liveEmbed({ ...embedOptions, title: `Updated stream title`, viewers: 13 }), baseNow + (10 * 60 * 1000) + 180_000, buttonsWithDiscord);
	assert(edits.length === 4, `Button changes should bypass 5-minute throttling.`);
	// Removing cacheBypass from an existing URL must be treated as a real URL change.
	await sync(liveEmbed({ ...embedOptions, title: `Updated stream title`, viewers: 13, image: `https://example.com/preview.jpg` }),
		baseNow + (10 * 60 * 1000) + 210_000, buttonsWithDiscord);
	assert(edits.length === 5, `Removing cacheBypass from an embed image URL should trigger an immediate edit.`);

	// Kick attachment previews normalize Discord's rewritten CDN URL so minutes 1-4 skip
	// fetching/uploading while minute 5 invokes preparePayload to upload a fresh JPEG.
	const kickMessage = {
		id: `kick-attachment-alert`,
		content: `Streamer just went live on Kick`,
		createdTimestamp: baseNow,
		embeds: [liveEmbed({
			...embedOptions,
			image: `https://cdn.discordapp.com/attachments/1/2/kick-preview-1000.jpg?ex=abc`,
		}).toJSON()],
		components: buttonsWithoutDiscord.map(row => row.toJSON()),
		edit: async payload => {
			kickEdits.push(payload);
			kickMessage.embeds = payload.embeds.map(embed => embed.toJSON());
		},
	};
	const kickEdits = [];
	let prepareCalls = 0;
	const kickChannel = { messages: { cache: new Map([[kickMessage.id, kickMessage]]) } };
	const syncKickAttachment = (now) => syncMessage({
		discordChannel: kickChannel,
		messageId: kickMessage.id,
		shouldEdit: true,
		content: kickMessage.content,
		embed: liveEmbed({ ...embedOptions, image: `attachment://kick-preview-0.jpg` }),
		components: buttonsWithoutDiscord,
		allowedRoleId: `notify-role`,
		now,
		preparePayload: async ({ now: refreshNow }) => {
			prepareCalls += 1;
			return {
				attachments: [],
				embed: liveEmbed({ ...embedOptions, image: `attachment://kick-preview-${refreshNow}.jpg` }),
				files: [{ name: `kick-preview-${refreshNow}.jpg` }],
			};
		},
		onSend: () => { throw new Error(`Existing Kick alert should not resend.`); },
	});
	await syncKickAttachment(baseNow + 60_000);
	assert(kickEdits.length === 0 && prepareCalls === 0,
		`Kick attachment preview should skip fetching/uploading inside the 5-minute window.`);
	await syncKickAttachment(baseNow + (5 * 60 * 1000));
	assert(kickEdits.length === 1 && prepareCalls === 1 &&
		Array.isArray(kickEdits[0].attachments) && kickEdits[0].attachments.length === 0 &&
		kickEdits[0].files?.length === 1 &&
		kickMessage.embeds[0].image.url === `attachment://kick-preview-${baseNow + (5 * 60 * 1000)}.jpg`,
	`Kick attachment preview should upload a fresh JPEG and clear prior attachments at 5 minutes.`);

	// Newly posted Kick alert probes early until a new frame hash arrives, then
	// settles into the 5-minute periodic refresh interval.
	const freshStart = Date.parse(`2026-11-08T13:00:00Z`);
	const freshPostNow = freshStart + 15_000;
	const startupKickMessages = new Map();
	const startupKickEdits = [];
	const startupKickReasons = [];
	let currentKickHash = `hash-stale`;
	const startupKickChannel = {
		messages: { cache: startupKickMessages },
		send: async payload => {
			const sent = {
				id: `kick-startup-alert`,
				content: payload.content,
				createdTimestamp: freshPostNow,
				embeds: payload.embeds.map(embed => embed.toJSON()),
				components: (payload.components || []).map(row => row.toJSON?.() || row),
				edit: async editPayload => {
					startupKickEdits.push(editPayload);
					sent.embeds = editPayload.embeds.map(embed => embed.toJSON());
				},
			};
			startupKickMessages.set(sent.id, sent);
			return sent;
		},
	};
	const freshKickBase = { ...embedOptions, startedAt: new Date(freshStart).toISOString() };
	const syncFreshKick = (shouldEdit, now) => syncMessage({
		discordChannel: startupKickChannel,
		messageId: `kick-startup-alert`,
		shouldEdit,
		content: `Streamer just went live on Kick`,
		embed: liveEmbed({ ...freshKickBase, image: `attachment://kick-preview-0.jpg` }),
		components: buttonsWithoutDiscord,
		allowedRoleId: `notify-role`,
		now,
		preparePayload: async ({ now: refreshNow, reason, previousImageHash }) => {
			startupKickReasons.push(reason);
			if (reason === `startup-preview` && previousImageHash && currentKickHash === previousImageHash) {
				return { skipEdit: true };
			}
			return {
				attachments: [],
				embed: liveEmbed({ ...freshKickBase, image: `attachment://kick-preview-${refreshNow}.jpg` }),
				files: [{ name: `kick-preview-${refreshNow}.jpg` }],
				previewHash: currentKickHash,
			};
		},
		onSend: () => Promise.resolve(),
	});
	await syncFreshKick(false, freshPostNow);
	// +1 min: Kick CDN still returns the stale prior-stream frame -> no Discord edit.
	await syncFreshKick(true, freshPostNow + 60_000);
	assert(startupKickEdits.length === 0 && startupKickReasons.at(-1) === `startup-preview`,
		`Unchanged Kick startup frame should skip Discord edits while warmup continues.`);
	// +2 min: Kick generates a fresh live frame -> immediate upload, warmup finishes.
	currentKickHash = `hash-live-1`;
	await syncFreshKick(true, freshPostNow + 120_000);
	assert(startupKickEdits.length === 1 &&
		startupKickMessages.get(`kick-startup-alert`).embeds[0].image.url ===
			`attachment://kick-preview-${freshPostNow + 120_000}.jpg`,
	`Newly generated Kick startup frame should update the alert immediately.`);
	// +3 min (+1 min after startup refresh): settled into 5-minute interval, no fetch/edit.
	const reasonsAfterStartup = startupKickReasons.length;
	await syncFreshKick(true, freshPostNow + 180_000);
	assert(startupKickEdits.length === 1 && startupKickReasons.length === reasonsAfterStartup,
		`Kick preview should stop startup probing once a fresh frame has been uploaded.`);
	// +7 min (+5 min after startup refresh): periodic 5-minute refresh triggers.
	currentKickHash = `hash-live-2`;
	await syncFreshKick(true, freshPostNow + 120_000 + (5 * 60 * 1000));
	assert(startupKickEdits.length === 2 && startupKickReasons.at(-1) === `periodic-preview`,
		`Kick preview should resume 5-minute periodic refreshes after startup warmup.`);

	// Newly posted Twitch alert refreshes once early (~90s after stream start), then every 5 min.
	const twitchStartupMessages = new Map();
	const twitchStartupEdits = [];
	const twitchStartupChannel = {
		messages: { cache: twitchStartupMessages },
		send: async payload => {
			const sent = {
				id: `twitch-startup-alert`,
				content: payload.content,
				createdTimestamp: freshPostNow,
				embeds: payload.embeds.map(embed => embed.toJSON()),
				components: (payload.components || []).map(row => row.toJSON?.() || row),
				edit: async editPayload => {
					twitchStartupEdits.push(editPayload);
					sent.embeds = editPayload.embeds.map(embed => embed.toJSON());
				},
			};
			twitchStartupMessages.set(sent.id, sent);
			return sent;
		},
	};
	const syncFreshTwitch = (shouldEdit, now) => syncMessage({
		discordChannel: twitchStartupChannel,
		messageId: `twitch-startup-alert`,
		shouldEdit,
		content: `Streamer just went live on Twitch`,
		embed: liveEmbed({ ...freshKickBase, image: `https://example.com/preview.jpg?cacheBypass=${now}` }),
		components: buttonsWithoutDiscord,
		allowedRoleId: `notify-role`,
		now,
		onSend: () => Promise.resolve(),
	});
	await syncFreshTwitch(false, freshPostNow);
	// +60s (75s into stream): wait for the 90-second stream-start mark.
	await syncFreshTwitch(true, freshPostNow + 60_000);
	assert(twitchStartupEdits.length === 0,
		`Twitch startup refresh should wait until the stream has been live for 90 seconds.`);
	// +120s (135s into stream): one early startup refresh runs.
	await syncFreshTwitch(true, freshPostNow + 120_000);
	assert(twitchStartupEdits.length === 1,
		`Twitch startup preview should refresh once early after stream start.`);
	// +180s: settled into 5-minute interval.
	await syncFreshTwitch(true, freshPostNow + 180_000);
	assert(twitchStartupEdits.length === 1,
		`Twitch should not repeat startup refreshes after the early refresh runs.`);
	// +5 min after startup refresh: normal 5-minute refresh runs.
	await syncFreshTwitch(true, freshPostNow + 120_000 + (5 * 60 * 1000));
	assert(twitchStartupEdits.length === 2,
		`Twitch should resume 5-minute preview refreshes after the startup refresh.`);
}

async function validateReplayWorkerBounds() {
	const { processReplayRows, selectReplayRows } = requireFresh(`modules`, `replayWorker.js`);
	const rows = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
	const firstBatch = selectReplayRows(rows, 40);
	const secondBatch = selectReplayRows(rows, firstBatch.at(-1).id);
	assert(firstBatch.length === 40 && firstBatch[0].id === 41 && secondBatch[0].id === 81 &&
		secondBatch.at(-1).id === 20,
	`Replay batches did not limit work and rotate past older failing rows.`);
	let active = 0;
	let highestActive = 0;
	const processed = [];
	await processReplayRows(firstBatch, async row => {
		active++;
		highestActive = Math.max(highestActive, active);
		await waitImmediate();
		processed.push(row.id);
		active--;
	});
	assert(processed.length === 40 && highestActive === 4,
		`Replay processing did not enforce its four-request concurrency cap.`);
}

async function validateStreamPollWatchdog() {
	const { StreamPollHealth } = require(resolveProject(`database`, `dbObjects.js`));
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const original = {
		error: log.error,
		upsert: StreamPollHealth.upsert,
	};
	const healthWrites = [];
	const stalls = [];
	let releaseBlockedPoll;
	let pollCalls = 0;
	let notifications = 0;
	const blockedPoll = new Promise(resolve => {
		releaseBlockedPoll = resolve;
	});

	try {
		StreamPollHealth.upsert = async values => {
			healthWrites.push({ ...values });
		};
		const { runProviderPoll } = requireFresh(`modules`, `streamPollSupervisor.js`);
		const first = await runProviderPoll({
			provider: `Twitch`,
			intervalMs: 60_000,
			watchdogMs: 30,
			onStall: error => stalls.push(error),
			task: async context => {
				pollCalls += 1;
				await context.stage(`identity-write`, { channelId: 1 });
				await blockedPoll;
				if (!context.isExpired()) {
					notifications += 1;
				}
				return { configuredCount: 1, liveCount: 1, notificationCount: 1 };
			},
		});
		assert(first === null && stalls.length === 1 &&
			stalls[0].pollProvider === `Twitch` &&
			stalls[0].pollStage === `identity-write`,
		`A stalled provider poll was not identified with its active stage.`);
		assert(healthWrites.some(write => write.lastStatus === `stalled` &&
			write.lastStage === `identity-write`),
		`A stalled poll did not persist its durable health state.`);

		const second = await runProviderPoll({
			provider: `Twitch`,
			intervalMs: 60_000,
			watchdogMs: 200,
			onStall: error => stalls.push(error),
			task: async context => {
				pollCalls += 1;
				await context.stage(`discord-reconcile`, { channelId: 1 });
				notifications += 1;
				return { configuredCount: 1, liveCount: 1, notificationCount: 1 };
			},
		});
		assert(pollCalls === 2 && second.notificationCount === 1 && notifications === 1,
			`The next poll did not resume cleanly after the watchdog timeout.`);
		assert(healthWrites.some(write => write.lastStatus === `completed` &&
			write.lastStage === `completed` && write.lastDurationMs >= 0),
		`A completed provider poll did not persist its duration and counts.`);

		releaseBlockedPoll();
		await waitImmediate();
		assert(notifications === 1, `A timed-out poll emitted a duplicate notification after recovery.`);
		assert(log.error === original.error, `Watchdog test unexpectedly replaced the logger.`);
	} finally {
		releaseBlockedPoll();
		StreamPollHealth.upsert = original.upsert;
		log.error = original.error;
		delete require.cache[require.resolve(resolveProject(`modules`, `streamPollSupervisor.js`))];
	}
}

async function validateTwitchPendingVodUpdate() {
	const twitchStreams = require(resolveProject(`modules`, `twitchStreams.js`));
	const twitchVods = require(resolveProject(`modules`, `twitchVods.js`));
	const twitchChannel = require(resolveProject(`modules`, `twitchChannel.js`));
	const twitchIdentity = require(resolveProject(`modules`, `twitchIdentity.js`));
	const streamNameMonitor = require(resolveProject(`modules`, `streamNameMonitor.js`));
	const streamUtils = require(resolveProject(`modules`, `streamUtils.js`));
	const authTokens = require(resolveProject(`auth`, `authTokens.js`));
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const { Channels, PendingStreamVods } = require(resolveProject(`database`, `dbObjects.js`));
	const original = {
		getStreams: twitchStreams.getStreams,
		getForStream: twitchVods.getForStream,
		getChannel: twitchChannel.getChannel,
		getTwitchUsers: twitchIdentity.getTwitchUsers,
		getIdentityMap: streamNameMonitor.getIdentityMap,
		recordStreamName: streamNameMonitor.recordStreamName,
		loadState: streamUtils.loadState,
		targetChannel: streamUtils.targetChannel,
		syncMessage: streamUtils.syncMessage,
		getAuthTokens: authTokens.getAuthTokens,
		update: Channels.update,
		pendingFindCreateFind: PendingStreamVods.findCreateFind,
		pendingFindAll: PendingStreamVods.findAll,
		pendingDestroy: PendingStreamVods.destroy,
		error: log.error,
	};
	const channel = {
		id: 1,
		channelName: `piratesoftware`,
		discordUrl: `https://discord.gg/piratesoftware`,
		twitchMessageId: `twitch-message-id`,
		twitchStreamId: `stream-1`,
		twitchNotif: true,
	};
	const server = { guildId: `twitch-guild-id` };
	const edits = [];
	const updates = [];
	const vodLookups = [];
	const liveSyncs = [];
	const errors = [];
	const initialStartUnix = Math.floor(Date.parse(`2026-10-23T08:09:00Z`) / 1000);
	const message = {
		id: `twitch-message-id`,
		content: `PirateSoftware just went live`,
		embeds: [{
			title: `PirateSoftware is now live`,
			url: `https://www.twitch.tv/piratesoftware`,
			fields: [
				{ name: `Playing`, value: `Noita`, inline: true },
				{ name: `Viewers`, value: `100`, inline: true },
				{ name: `Started`, value: `<t:${initialStartUnix}:t>`, inline: false },
			],
			footer: { text: `10/23/2026` },
		}],
		components: [{
			components: [
				{ label: `Watch Twitch`, url: `https://www.twitch.tv/piratesoftware` },
				{ label: `Join Discord`, url: `https://discord.gg/piratesoftware` },
			],
		}],
		edit: async payload => {
			edits.push(payload);
			message.content = payload.content;
			message.embeds = payload.embeds.map(embed => embed.toJSON?.() || embed);
			message.components = (payload.components || []).map(row => row.toJSON?.() || row);
		},
	};
	const discordChannel = { messages: { cache: new Map([[channel.twitchMessageId, message]]) } };
	const pendingStore = createPendingVodStore();
	let vodResult = null;
	let streamData = null;
	let newMessageCount = 0;
	let channelSearches = 0;

	try {
		twitchStreams.getStreams = async () => ({ piratesoftware: { data: streamData, error: false } });
		twitchVods.getForStream = async (userId, streamId) => {
			vodLookups.push({ userId, streamId });
			return vodResult;
		};
		twitchChannel.getChannel = async () => {
			channelSearches += 1;
			return {
				id: `user-1`,
				broadcaster_login: `piratesoftware`,
				display_name: `PirateSoftware`,
				title: `A new stream`,
				game_name: `Noita`,
				thumbnail_url: `https://example.com/profile.jpg`,
			};
		};
		twitchIdentity.getTwitchUsers = async () => new Map([[channel.id, {
			id: `user-1`, login: `piratesoftware`, display_name: `PirateSoftware`,
			profile_image_url: `https://example.com/profile.jpg`,
		}]]);
		streamNameMonitor.getIdentityMap = async () => new Map();
		streamNameMonitor.recordStreamName = async () => null;
		streamUtils.loadState = async () => ({
			servers: [server],
			channels: [channel],
			channelsByGuild: new Map([[server.guildId, [channel]]]),
		});
		streamUtils.targetChannel = () => ({ id: `twitch-discord-channel-id`, discordChannel });
		streamUtils.syncMessage = async options => {
			liveSyncs.push(options);
			if (!options.shouldEdit) {
				const newMessage = {
					id: `new-twitch-message-${++newMessageCount}`,
					content: options.content,
					embeds: [options.embed.toJSON()],
					components: (options.components || []).map(row => row.toJSON?.() || row),
					edit: async payload => {
						newMessage.content = payload.content;
						newMessage.embeds = payload.embeds.map(embed => embed.toJSON?.() || embed);
						newMessage.components = (payload.components || []).map(row => row.toJSON?.() || row);
					},
				};
				discordChannel.messages.cache.set(newMessage.id, newMessage);
				await options.onSend(newMessage);
				return newMessage;
			}
			const existing = discordChannel.messages.cache.get(options.messageId);
			if (existing) {
				existing.content = options.content;
				existing.embeds = [options.embed.toJSON()];
				existing.components = (options.components || []).map(row => row.toJSON?.() || row);
			}
			return existing;
		};
		authTokens.getAuthTokens = () => ({ twitchAuthToken: `smoke-token` });
		Channels.update = async (state, options) => {
			updates.push([state, options]);
			Object.assign(channel, state);
		};
		PendingStreamVods.findCreateFind = pendingStore.findCreateFind;
		PendingStreamVods.findAll = pendingStore.findAll;
		PendingStreamVods.destroy = pendingStore.destroy;
		log.error = (messageText, reason) => errors.push({ messageText, reason });

		const twitchModule = requireFresh(`modules`, `getTwitch.js`);
		let pollNow = Date.parse(`2026-10-23T12:00:00Z`);
		const getTwitch = async (client, options = {}) => {
			await twitchModule.getTwitch(client, undefined, { now: pollNow, ...options });
			await twitchModule.waitForPendingReplayWork();
		};
		const client = {
			guilds: { cache: new Map([[server.guildId, { name: `test guild` }]]) },
			channels: { cache: new Map([[`twitch-discord-channel-id`, discordChannel]]) },
		};
		// First offline poll starts the 90-second disconnect grace window.
		await getTwitch(client);
		assert(edits.length === 0 && channel.twitchStreamId === `stream-1` && pendingStore.rows.size === 0,
			`Twitch ended the stream before the 90-second disconnect grace period elapsed.`);

		// Reconnecting within 90 seconds (even with a new stream ID) reuses the live alert
		// and preserves the original Started timestamp without double-pinging.
		pollNow += 45_000;
		streamData = {
			id: `stream-1-reconnected`, user_id: `user-1`, user_login: `piratesoftware`, user_name: `PirateSoftware`,
			title: `Back after drop`, game_name: `Noita`, viewer_count: 105, started_at: `2026-10-23T12:00:40Z`,
		};
		await getTwitch(client);
		assert(liveSyncs.at(-1)?.shouldEdit === true &&
			channel.twitchMessageId === `twitch-message-id` &&
			channel.twitchStreamId === `stream-1-reconnected` &&
			message.embeds[0].fields.find(field => field.name === `Started`)?.value === `<t:${initialStartUnix}:t>`,
		`Twitch reconnect within 90s did not reuse the live alert, update streamId, or preserve Started.`);

		// Going offline and staying offline for 90 seconds marks the stream ended and queues VoD.
		streamData = null;
		pollNow += 60_000;
		await getTwitch(client);
		assert(edits.length === 0 && channel.twitchStreamId === `stream-1-reconnected`,
			`Twitch ended the stream on the first offline poll after a reconnect.`);
		pollNow += 90_000;
		await getTwitch(client);
		assert(edits.length === 1 && message.content === `The Twitch stream has ended.` &&
			message.embeds[0].fields.find(field => field.name === `Replay`)?.value === `Fetching VoD...` &&
			message.components[0]?.components?.map(btn => btn.label).join(`,`) === `Join Discord`,
		`Twitch did not mark the stream ended with Join Discord only while its VoD was unavailable.`);
		assert(channel.twitchStreamId === null && pendingStore.rows.has(`twitch-message-id`) &&
			pendingStore.rows.get(`twitch-message-id`).streamId === `stream-1-reconnected`,
		`Twitch did not queue the reconnected stream ID for replay retries.`);
		const pendingFooter = message.embeds[0].footer.text;
		const pendingEnded = message.embeds[0].fields.find(field => field.name === `Ended`)?.value;
		await getTwitch(client);
		assert(vodLookups.length === 2 && edits.length === 1 && pendingStore.rows.size === 1,
			`Twitch should retry a queued VoD without repeatedly editing or queuing the message.`);

		streamData = {
			id: `stream-2`, user_id: `user-1`, user_login: `piratesoftware`, user_name: `PirateSoftware`,
			title: `A new stream`, game_name: `Noita`, viewer_count: 10, started_at: `2026-10-23T21:00:00Z`,
		};
		await getTwitch(client);
		assert(liveSyncs.at(-1)?.shouldEdit === false && channel.twitchMessageId === `new-twitch-message-1` &&
			pendingStore.rows.has(`twitch-message-id`),
		`A new Twitch stream replaced the old replay queue instead of posting a new announcement.`);
		assert(channelSearches === 0 && liveSyncs.at(-1)?.embed.toJSON().thumbnail?.url === `https://example.com/profile.jpg`,
			`A resolved live broadcaster triggered a redundant Twitch channel search or lost its profile image.`);
		const newLiveMessage = discordChannel.messages.cache.get(channel.twitchMessageId);

		vodResult = { url: `https://www.twitch.tv/videos/smoke-vod`, thumbnail_url: null };
		await getTwitch(client);
		assert(edits.length === 2 &&
			!message.embeds[0].fields.some(field => field.name === `Replay`) &&
			message.components[0]?.components?.map(btn => btn.label).join(`,`) === `Watch Twitch VoD,Join Discord` &&
			message.components[0]?.components?.[0]?.url === `https://www.twitch.tv/videos/smoke-vod`,
		`Twitch did not replace the pending status with a Watch Twitch VoD button after finding a VoD.`);
		assert(message.embeds[0].footer.text === pendingFooter &&
			message.embeds[0].fields.find(field => field.name === `Ended`)?.value === pendingEnded,
		`Twitch changed its recorded end time when the VoD became available.`);
		assert(pendingStore.rows.size === 0 && channel.twitchStreamId === `stream-2` &&
			newLiveMessage.content.includes(`just went live`),
		`Completing an older Twitch replay changed the new live announcement or left the queue uncleared.`);

		// The next stream can start between polls; the prior live message must
		// become a separate pending replay before its replacement is posted.
		vodResult = null;
		streamData = {
			id: `stream-3`, user_id: `user-1`, user_login: `piratesoftware`, user_name: `PirateSoftware`,
			title: `Another new stream`, game_name: `Noita`, viewer_count: 11, started_at: `2026-10-23T22:00:00Z`,
		};
		await getTwitch(client);
		assert(newLiveMessage.content === `The Twitch stream has ended.` &&
			pendingStore.rows.has(`new-twitch-message-1`) &&
			pendingStore.rows.get(`new-twitch-message-1`).streamId === `stream-2` &&
			channel.twitchMessageId === `new-twitch-message-2`,
		`Twitch did not queue a prior stream that ended between polls.`);
		const expiredTwitchRow = pendingStore.rows.get(`new-twitch-message-1`);
		expiredTwitchRow.endedAt = new Date(Date.now() - 6 * 60 * 60 * 1000 - 1000);
		const endedFooter = newLiveMessage.embeds[0].footer.text;
		vodResult = { retryable: true, url: null };
		await getTwitch(client);
		assert(pendingStore.rows.has(`new-twitch-message-1`) &&
			newLiveMessage.embeds[0].fields.find(field => field.name === `Replay`)?.value === `Fetching VoD...`,
		`A Twitch provider error should defer the expired replay cutoff.`);
		const livePreviewImage = newLiveMessage.embeds[0].image?.url;
		vodResult = null;
		await getTwitch(client);
		assert(newLiveMessage.embeds[0].fields.find(field => field.name === `Replay`)?.value ===
			`No VoD available` && newLiveMessage.embeds[0].footer.text === endedFooter &&
			newLiveMessage.embeds[0].image?.url === livePreviewImage &&
			!pendingStore.rows.has(`new-twitch-message-1`) && channel.twitchStreamId === `stream-3`,
		`Twitch did not finish an expired replay while preserving its end time and last live preview image.`);

		// A temporary Users lookup failure still has the existing Search Channels
		// fallback for the profile image and a matching broadcaster ID.
		twitchIdentity.getTwitchUsers = async () => new Map();
		const twitchWithoutUsersModule = requireFresh(`modules`, `getTwitch.js`);
		const getTwitchWithoutUsers = async pollClient => {
			await twitchWithoutUsersModule.getTwitch(pollClient, undefined, { now: pollNow });
			await twitchWithoutUsersModule.waitForPendingReplayWork();
		};
		await getTwitchWithoutUsers(client);
		assert(channelSearches === 1,
			`The Twitch channel fallback was not used when the batched Users lookup was unavailable.`);
		streamData = { ...streamData, viewer_count: null };
		await getTwitchWithoutUsers(client);
		assert(liveSyncs.at(-1)?.embed.toJSON().fields.find(field => field.name === `Viewers`)?.value === `0` &&
			!errors.some(item => item.messageText.includes(`Failed to process Twitch channel`)),
		`A missing Twitch viewer count did not fall back to zero.`);
	} finally {
		twitchStreams.getStreams = original.getStreams;
		twitchVods.getForStream = original.getForStream;
		twitchChannel.getChannel = original.getChannel;
		twitchIdentity.getTwitchUsers = original.getTwitchUsers;
		streamNameMonitor.getIdentityMap = original.getIdentityMap;
		streamNameMonitor.recordStreamName = original.recordStreamName;
		streamUtils.loadState = original.loadState;
		streamUtils.targetChannel = original.targetChannel;
		streamUtils.syncMessage = original.syncMessage;
		authTokens.getAuthTokens = original.getAuthTokens;
		Channels.update = original.update;
		PendingStreamVods.findCreateFind = original.pendingFindCreateFind;
		PendingStreamVods.findAll = original.pendingFindAll;
		PendingStreamVods.destroy = original.pendingDestroy;
		log.error = original.error;
		delete require.cache[require.resolve(resolveProject(`modules`, `getTwitch.js`))];
	}
}

async function validateKickChannelRouting() {
	const kickStreams = require(resolveProject(`modules`, `kickStreams.js`));
	const kickUser = require(resolveProject(`modules`, `kickUser.js`));
	const kickVods = require(resolveProject(`modules`, `kickVods.js`));
	const kickIdentity = require(resolveProject(`modules`, `kickIdentity.js`));
	const streamNameMonitor = require(resolveProject(`modules`, `streamNameMonitor.js`));
	const streamUtils = require(resolveProject(`modules`, `streamUtils.js`));
	const authTokens = require(resolveProject(`auth`, `authTokens.js`));
	const { Channels, KickLiveSessions, PendingStreamVods } = require(resolveProject(`database`, `dbObjects.js`));
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const original = {
		fetch: global.fetch,
		getStreams: kickStreams.getStreams,
		getUsersByIds: kickUser.getUsersByIds,
		getLatest: kickVods.getLatest,
		getChannelsByBroadcasterIds: kickIdentity.getChannelsByBroadcasterIds,
		getIdentityMap: streamNameMonitor.getIdentityMap,
		recordStreamName: streamNameMonitor.recordStreamName,
		loadState: streamUtils.loadState,
		targetChannel: streamUtils.targetChannel,
		fetchMessage: streamUtils.fetchMessage,
		offlineEmbed: streamUtils.offlineEmbed,
		syncMessage: streamUtils.syncMessage,
		getAuthTokens: authTokens.getAuthTokens,
		update: Channels.update,
		pendingFindCreateFind: PendingStreamVods.findCreateFind,
		pendingFindAll: PendingStreamVods.findAll,
		pendingDestroy: PendingStreamVods.destroy,
		kickSessionFindAll: KickLiveSessions.findAll,
		kickSessionUpsert: KickLiveSessions.upsert,
		kickSessionDestroy: KickLiveSessions.destroy,
		warn: log.warn,
	};
	const channel = {
		id: 1,
		guildId: `guild-id`,
		channelName: `old_kick_name`,
		kickMessageId: `message-id`,
		kickIsLive: true,
		kickNotif: true,
	};
	const twitchOnlyChannel = { ...channel, id: 2, channelName: `twitch_only_name`, kickNotif: false };
	const server = { guildId: `guild-id` };
	const edits = [];
	const warnings = [];
	const message = {
		id: `message-id`,
		content: `Old Kick just went live`,
		attachments: new Map([[`kick-att-1`, { id: `kick-att-1`, name: `kick-preview-12345.jpg` }]]),
		embeds: [{
			title: `Old Kick is now live`,
			url: `https://kick.com/old_kick_name`,
			image: { url: `https://cdn.discordapp.com/attachments/1/2/kick-preview-12345.jpg?ex=abc` },
			fields: [{ name: `Kick`, value: `[Watch stream](https://kick.com/old_kick_name)` }],
			footer: { text: `Started 10/23/2026, 4:09 AM EDT. Last edited 10/23/2026, 4:46 PM EDT.` },
		}],
		components: [],
		edit: async payload => {
			edits.push(payload);
			message.content = payload.content;
			message.embeds = payload.embeds.map(embed => embed.toJSON?.() || embed);
			message.components = (payload.components || []).map(row => row.toJSON?.() || row);
			if (Array.isArray(payload.attachments)) {
				const retainedIds = new Set(payload.attachments.map(item => item.id));
				for (const key of [...message.attachments.keys()]) {
					if (!retainedIds.has(key)) {
						message.attachments.delete(key);
					}
				}
			}
		},
	};
	const messageMap = new Map([[message.id, message]]);
	const discordChannel = { messages: { cache: messageMap } };
	const vodLookups = [];
	const vodLookupArguments = [];
	const polledNames = [];
	const updates = [];
	const pendingStore = createPendingVodStore();
	const kickSessionStore = createKickSessionStore();
	const streamResponseStub = async names => {
		polledNames.push(names);
		return { [channel.channelName]: { data: channelData, error: false } };
	};
	let channelData = { slug: `current_kick_name`, stream: { is_live: false } };
	let savedIdentities = new Map();
	let channelsById = new Map();
	let userLookups = 0;
	let vodResult = null;
	let liveSync = null;
	let newMessageCount = 0;

	try {
		kickStreams.getStreams = streamResponseStub;
		kickVods.getLatest = async (slug, startLabel, providerStartTime) => {
			vodLookups.push(slug);
			vodLookupArguments.push({ slug, startLabel, providerStartTime });
			if (vodResult?.startTime) {
				const vodStart = new Date(`${vodResult.startTime.replace(` `, `T`)}Z`);
				if (providerStartTime ?
					vodStart.getTime() !== new Date(providerStartTime).getTime() :
					streamUtils.formatStreamTime(vodStart) !== startLabel) {
					return null;
				}
			}
			return vodResult;
		};
		kickIdentity.getChannelsByBroadcasterIds = async () => channelsById;
		streamNameMonitor.getIdentityMap = async () => savedIdentities;
		streamNameMonitor.recordStreamName = async () => null;
		kickUser.getUsersByIds = async () => {
			userLookups++;
			return new Map();
		};
		streamUtils.loadState = async () => ({
			servers: [server],
			channels: [channel, twitchOnlyChannel],
			channelsByGuild: new Map([[server.guildId, [channel, twitchOnlyChannel]]]),
		});
		streamUtils.targetChannel = () => ({ id: `discord-channel-id`, discordChannel });
		streamUtils.fetchMessage = async (_target, messageId) => messageMap.get(messageId) || null;
		streamUtils.syncMessage = async options => {
			liveSync = options;
			if (!options.shouldEdit) {
				const newMessage = {
					id: `new-kick-message-${++newMessageCount}`,
					content: options.content,
					embeds: [options.embed.toJSON()],
					components: (options.components || []).map(row => row.toJSON?.() || row),
					edit: async payload => {
						newMessage.content = payload.content;
						newMessage.embeds = payload.embeds.map(embed => embed.toJSON?.() || embed);
						newMessage.components = (payload.components || []).map(row => row.toJSON?.() || row);
					},
				};
				messageMap.set(newMessage.id, newMessage);
				await options.onSend(newMessage);
				return newMessage;
			}
			const existing = messageMap.get(options.messageId);
			if (existing) {
				existing.content = options.content;
				existing.embeds = [options.embed.toJSON()];
				existing.components = (options.components || []).map(row => row.toJSON?.() || row);
			}
			return existing;
		};
		authTokens.getAuthTokens = () => ({ kickAuthToken: `test-token` });
		Channels.update = async (state, options) => {
			updates.push([state, options]);
			Object.assign(channel, state);
		};
		PendingStreamVods.findCreateFind = pendingStore.findCreateFind;
		PendingStreamVods.findAll = pendingStore.findAll;
		PendingStreamVods.destroy = pendingStore.destroy;
		KickLiveSessions.findAll = kickSessionStore.findAll;
		KickLiveSessions.upsert = kickSessionStore.upsert;
		KickLiveSessions.destroy = kickSessionStore.destroy;
		log.warn = messageText => warnings.push(messageText);

		const kickModule = requireFresh(`modules`, `getKick.js`);
		let pollNow = Date.parse(`2026-10-23T12:00:00Z`);
		const getKick = async (client, options = {}) => {
			await kickModule.getKick(client, undefined, { now: pollNow, ...options });
			await kickModule.waitForPendingReplayWork();
		};
		const client = {
			guilds: { cache: new Map([[server.guildId, { name: `test guild` }]]) },
			channels: { cache: new Map([[`discord-channel-id`, discordChannel]]) },
		};
		// First offline poll starts the 90-second disconnect grace window.
		await getKick(client);
		assert(polledNames[0].join(`,`) === `old_kick_name`, `Kick polled a channel with notifications disabled.`);
		assert(edits.length === 0 && channel.kickIsLive === true && pendingStore.rows.size === 0,
			`Kick ended the stream before the 90-second disconnect grace period elapsed.`);
		pollNow += 90_000;
		await getKick(client);
		assert(vodLookups.join(`,`) === `current_kick_name`, `Kick VoD lookup did not use Kick's resolved slug.`);
		assert(edits.length === 1 && message.content === `The Kick stream has ended.` &&
			message.embeds[0].fields.find(field => field.name === `Replay`)?.value === `Fetching VoD...` &&
			edits[0].attachments?.[0]?.id === `kick-att-1` &&
			message.embeds[0].image?.url === `attachment://kick-preview-12345.jpg`,
		`Kick did not mark the stream ended while preserving its live preview attachment.`);
		assert(channel.kickIsLive === false && pendingStore.rows.has(message.id) &&
			pendingStore.rows.get(message.id).startLabel === `10/23/2026, 4:09 AM EDT`,
		`Kick did not queue the original announcement after marking it ended.`);
		const pendingFooter = message.embeds[0].footer.text;
		await getKick(client);
		assert(vodLookups.length === 2 && edits.length === 1 && pendingStore.rows.size === 1,
			`Kick should retry a queued VoD without repeatedly editing or queuing the message.`);
		vodResult = {
			url: `https://kick.com/current_kick_name/videos/older-vod`,
			startTime: `2026-10-22 08:09:00`,
		};
		await getKick(client);
		assert(edits.length === 1 && pendingStore.rows.size === 1,
			`Kick linked an older replay while the just-ended stream was still processing.`);
		vodResult = {
			url: `https://kick.com/current_kick_name/videos/test-vod`,
			startTime: `2026-10-23 08:09:00`,
			thumbnail: `https://web.kick.com/api/v1/channels/9516548/thumbnail.jpeg?height=720`,
		};
		await getKick(client);
		assert(edits.length === 2 &&
			!message.embeds[0].fields.some(field => field.name === `Replay`) &&
			message.components[0]?.components?.[0]?.label === `Watch Kick VoD` &&
			message.components[0]?.components?.[0]?.url === `https://kick.com/current_kick_name/videos/test-vod` &&
			edits[1].attachments?.[0]?.id === `kick-att-1` &&
			message.embeds[0].image?.url === `attachment://kick-preview-12345.jpg`,
		`Kick did not preserve the stream's live preview attachment when Kick returned its shared static channel thumbnail URL.`);
		assert(message.embeds[0].footer.text === pendingFooter,
			`Kick changed its recorded end time when the VoD became available.`);
		assert(pendingStore.rows.size === 0 && channel.kickIsLive === false,
			`Kick did not remove the completed replay queue entry.`);
		message.embeds[0].fields.push({ name: `Replay`, value: `Fetching VoD...`, inline: false });
		message.embeds[0].url = null;
		message.components = [];
		vodResult = null;
		await pendingStore.findCreateFind({
			where: { messageId: message.id },
			defaults: {
				channelId: channel.id,
				provider: `Kick`,
				discordChannelId: `discord-channel-id`,
				providerName: `current_kick_name`,
				startLabel: `10/23/2026, 4:09 AM EDT`,
				endedAt: new Date(Date.now() - 6 * 60 * 60 * 1000 - 1000),
			},
		});
		vodResult = { retryable: true, url: null };
		await getKick(client);
		assert(pendingStore.rows.has(message.id) &&
			message.embeds[0].fields.find(field => field.name === `Replay`)?.value === `Fetching VoD...`,
		`A Kick provider error should defer the expired replay cutoff.`);
		vodResult = null;
		await getKick(client);
		assert(message.embeds[0].fields.find(field => field.name === `Replay`)?.value ===
			`No VoD available` && message.embeds[0].footer.text === pendingFooter &&
			message.embeds[0].image?.url === `attachment://kick-preview-12345.jpg` &&
			edits.at(-1)?.attachments?.[0]?.id === `kick-att-1` &&
			pendingStore.rows.size === 0,
		`Kick did not finish an expired replay while preserving its end time and last live preview attachment.`);

		// Exercise the provider's actual missing-slug response through the
		// notification loop, which must leave VoD state untouched.
		kickStreams.getStreams = original.getStreams;
		global.fetch = async () => ({
			ok: false,
			status: 404,
			text: async () => `No query results for model [App\\Models\\Channel].`,
		});
		Object.assign(message, {
			content: `Old Kick just went live`,
			embeds: [{
				title: `Old Kick is now live`,
				url: `https://kick.com/old_kick_name`,
				fields: [{ name: `Kick`, value: `[Watch stream](https://kick.com/old_kick_name)` }],
			}],
			components: [],
		});
		Object.assign(channel, { kickIsLive: true, kickMessageId: message.id });
		vodLookups.splice(0);
		updates.splice(0);
		await getKick(client);
		assert(vodLookups.length === 0, `An unrecognized Kick channel triggered a VoD lookup.`);
		assert(updates.length === 0, `An unrecognized Kick channel cleared live state without a VoD.`);

		Object.assign(message, { embeds: [{ url: `https://kick.com/old_kick_name/videos/existing-vod`, fields: [] }] });
		await getKick(client);
		assert(updates.some(([state]) => state.kickIsLive === false), `An existing Kick VoD did not clear stale live state.`);
		assert(warnings.length === 1, `An unrecognized Kick channel should warn once.`);
		kickStreams.getStreams = streamResponseStub;

		// A bound ID controls both live and replay routing after a slug changes.
		// A recycled old slug must never be treated as the configured account.
		savedIdentities = new Map([[channel.id, { providerUserId: `42` }]]);
		channelsById = new Map([[`42`, {
			broadcaster_user_id: 42,
			slug: `current_kick_name`,
			stream: { is_live: false },
		}]]);
		channelData = { broadcaster_user_id: 99, slug: `old_kick_name`, stream: { is_live: true } };
		Object.assign(message, {
			content: `Old Kick just went live`,
			embeds: [{
				title: `Old Kick is now live`,
				url: `https://kick.com/old_kick_name`,
				fields: [{ name: `Kick`, value: `[Watch stream](https://kick.com/old_kick_name)` }],
				footer: { text: `Started 10/23/2026, 4:09 AM EDT. Last edited 10/23/2026, 4:46 PM EDT.` },
			}],
			components: [],
		});
		Object.assign(channel, { kickIsLive: true, kickMessageId: message.id });
		vodLookups.splice(0);
		await getKick(client);
		pollNow += 90_000;
		await getKick(client);
		assert(polledNames.at(-1).length === 0, `A bound Kick channel should be polled by ID instead of its stale slug.`);
		assert(vodLookups.join(`,`) === `current_kick_name`, `A bound Kick channel should use its ID-resolved slug for VoD.`);
		assert(userLookups === 0, `A recycled Kick slug triggered a different account's live notification.`);

		// A new live session can begin between polls. Queue the previous message
		// before sending a distinct announcement for the new session.
		Object.assign(message, {
			content: `Old Kick just went live`,
			embeds: [{
				title: `Old Kick is now live`,
				url: `https://kick.com/old_kick_name`,
				fields: [{ name: `Kick`, value: `[Watch stream](https://kick.com/old_kick_name)` }],
				footer: { text: `Started 10/23/2026, 4:09 AM EDT. Last edited 10/23/2026, 4:46 PM EDT.` },
			}],
			components: [],
		});
		Object.assign(channel, { kickIsLive: true, kickMessageId: message.id });
		vodResult = null;
		channelsById = new Map([[`42`, {
			broadcaster_user_id: 42,
			slug: `current_kick_name`,
			stream_title: `New Kick stream`,
			category: { name: `Noita` },
			stream: {
				is_live: true,
				viewer_count: 10,
				thumbnail: `https://example.com/kick-thumbnail.jpg`,
				start_time: `2026-10-23T20:00:10Z`,
			},
		}]]);
		kickUser.getUsersByIds = async () => {
			userLookups++;
			return new Map([[`42`, { name: `Current Kick`, profile_picture: `https://example.com/profile.jpg` }]]);
		};
		await getKick(client);
		assert(liveSync?.shouldEdit === false &&
			channel.kickMessageId === `new-kick-message-1` &&
			message.content === `The Kick stream has ended.` && pendingStore.rows.has(message.id),
		`A new Kick stream reused an ended announcement instead of sending a new one.`);
		const newLiveMessage = messageMap.get(channel.kickMessageId);
		const newLiveStartUnix = Math.floor(Date.parse(`2026-10-23T20:00:10Z`) / 1000);
		assert(kickSessionStore.rows.get(channel.id)?.messageId === newLiveMessage.id &&
			new Date(kickSessionStore.rows.get(channel.id).startTime).getTime() ===
			Date.parse(`2026-10-23T20:00:10Z`),
		`Kick did not persist the exact start time beside the active announcement.`);

		// A brief Kick disconnect (<90s) followed by a new start_time reuses the live
		// alert, keeps original Started, and updates KickLiveSessions to the reconnect.
		channelsById.get(`42`).stream.is_live = false;
		pollNow += 60_000;
		await getKick(client);
		assert(channel.kickIsLive === true && channel.kickMessageId === `new-kick-message-1` &&
			!pendingStore.rows.has(`new-kick-message-1`),
		`Kick ended a live announcement during the 90-second grace window.`);
		channelsById.get(`42`).stream.is_live = true;
		channelsById.get(`42`).stream.start_time = `2026-10-23T20:00:25Z`;
		pollNow += 45_000;
		await getKick(client);
		assert(liveSync?.shouldEdit === true &&
			channel.kickMessageId === `new-kick-message-1` &&
			newLiveMessage.embeds[0].fields.find(field => field.name === `Started`)?.value === `<t:${newLiveStartUnix}:t>` &&
			new Date(kickSessionStore.rows.get(channel.id).startTime).getTime() ===
			Date.parse(`2026-10-23T20:00:25Z`),
		`Kick reconnect within 90s did not reuse the alert, preserve Started, or update the session start time.`);

		vodResult = {
			url: `https://kick.com/current_kick_name/videos/test-vod`,
			startTime: `2026-10-23 08:09:00`,
		};
		await getKick(client);
		assert(pendingStore.rows.size === 0 &&
			message.components[0]?.components?.[0]?.url === `https://kick.com/current_kick_name/videos/test-vod` &&
			newLiveMessage.content.includes(`just went live`),
		`Kick did not finish an older replay while preserving the new live announcement.`);
		vodResult = null;
		// Both starts display as 4:00 PM EDT, so the exact persisted time must
		// distinguish this restart from a routine live-message refresh.
		channelsById.get(`42`).stream.start_time = `2026-10-23T20:00:40Z`;
		await getKick(client);
		assert(newLiveMessage.content === `The Kick stream has ended.` &&
			pendingStore.rows.has(newLiveMessage.id) &&
			channel.kickMessageId === `new-kick-message-2` &&
			new Date(pendingStore.rows.get(newLiveMessage.id).providerStartTime).getTime() ===
			Date.parse(`2026-10-23T20:00:25Z`) &&
			vodLookupArguments.at(-1)?.providerStartTime,
		`Kick did not retain the prior replay when a stream restarted between polls.`);
		pendingStore.rows.get(newLiveMessage.id).endedAt = new Date(Date.now() - 6 * 60 * 60 * 1000 - 1000);
		await getKick(client);
		assert(newLiveMessage.embeds[0].fields.find(field => field.name === `Replay`)?.value ===
			`No VoD available` && !pendingStore.rows.has(newLiveMessage.id) && channel.kickIsLive,
		`The expired Kick replay changed the current live stream or stayed pending.`);

		channelsById.clear();
		vodLookups.splice(0);
		const userLookupsBeforeFailedId = userLookups;
		await getKick(client);
		assert(vodLookups.length === 0 && userLookups === userLookupsBeforeFailedId,
			`A bound Kick channel should skip a mismatched slug when its ID lookup fails.`);
	} finally {
		// Restore the provider fetch stub even if a routing assertion fails.
		// eslint-disable-next-line require-atomic-updates
		global.fetch = original.fetch;
		kickStreams.getStreams = original.getStreams;
		kickUser.getUsersByIds = original.getUsersByIds;
		kickVods.getLatest = original.getLatest;
		kickIdentity.getChannelsByBroadcasterIds = original.getChannelsByBroadcasterIds;
		streamNameMonitor.getIdentityMap = original.getIdentityMap;
		streamNameMonitor.recordStreamName = original.recordStreamName;
		Object.assign(streamUtils, {
			loadState: original.loadState,
			targetChannel: original.targetChannel,
			fetchMessage: original.fetchMessage,
			offlineEmbed: original.offlineEmbed,
			syncMessage: original.syncMessage,
		});
		authTokens.getAuthTokens = original.getAuthTokens;
		Channels.update = original.update;
		PendingStreamVods.findCreateFind = original.pendingFindCreateFind;
		PendingStreamVods.findAll = original.pendingFindAll;
		PendingStreamVods.destroy = original.pendingDestroy;
		KickLiveSessions.findAll = original.kickSessionFindAll;
		KickLiveSessions.upsert = original.kickSessionUpsert;
		KickLiveSessions.destroy = original.kickSessionDestroy;
		log.warn = original.warn;
		delete require.cache[require.resolve(resolveProject(`modules`, `getKick.js`))];
	}
}

async function validateStreamNameMonitoring() {
	const { StreamChannelIdentities } = require(resolveProject(`database`, `dbObjects.js`));
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const original = {
		identityFindAll: StreamChannelIdentities.findAll,
		identityFindCreateFind: StreamChannelIdentities.findCreateFind,
		info: log.info,
	};
	const channels = [
		{ id: 101, guildId: `rename-guild`, channelName: `shared_name`, twitchNotif: true, kickNotif: true },
		{ id: 102, guildId: `other-guild`, channelName: `other_name`, twitchNotif: true, kickNotif: false },
	];
	const identities = [];
	const renameEvents = [];
	const monitorPath = resolveProject(`modules`, `streamNameMonitor.js`);
	let nextIdentityId = 1;

	try {
		log.info = (message, options) => renameEvents.push({ message: String(message), options });
		StreamChannelIdentities.findCreateFind = async ({ where, defaults }) => {
			if (where.channelId === 999) {
				return new Promise(resolve => {
					void resolve;
				});
			}
			let identity = identities.find(item => item.channelId === where.channelId && item.provider === where.provider);
			if (identity) {
				return [identity, false];
			}

			identity = {
				id: nextIdentityId++,
				...where,
				...defaults,
				async update(changes) {
					Object.assign(this, changes);
					return this;
				},
			};
			identities.push(identity);
			return [identity, true];
		};
		StreamChannelIdentities.findAll = async ({ where }) => {
			const ids = Reflect.ownKeys(where.channelId).map(key => where.channelId[key]).find(Array.isArray) || [];
			return identities.filter(identity => ids.includes(identity.channelId) &&
				(where.provider === undefined || identity.provider === where.provider))
				.map(identity => ({ ...identity }));
		};
		const monitor = requireFresh(`modules`, `streamNameMonitor.js`);

		await monitor.recordStreamName(channels[0], `twitch`, `twitch-id-101`, `shared_name`);
		await monitor.recordStreamName(channels[0], `kick`, `202`, `shared_name`);
		await monitor.recordStreamName(channels[0], `twitch`, `twitch-id-101`, `SHARED_NAME`);
		assert(renameEvents.length === 0, `Initial ID capture and case-only names should not emit a rename audit event.`);
		await monitor.recordStreamName(channels[0], `twitch`, `twitch-id-101`, `new_twitch_name`);
		await monitor.recordStreamName(channels[0], `kick`, `202`, `new_kick_name`);
		await monitor.recordStreamName(channels[0], `twitch`, `twitch-id-101`, `new_twitch_name`);
		await monitor.recordStreamName(channels[0], `kick`, `202`, `new_kick_name`);
		await monitor.recordStreamName(channels[1], `twitch`, `twitch-id-102`, `other_current_name`);
		await monitor.recordStreamName(channels[0], `twitch`, `different-account`, `hijacked_name`);
		const timeoutStartedAt = Date.now();
		let identityTimeout = null;
		try {
			await monitor.recordStreamName(
				{ id: 999, guildId: `timeout-guild`, channelName: `timeout_stream` },
				`twitch`,
				`timeout-user`,
				`timeout_stream`,
				{ timeoutMs: 20 },
			);
		} catch (err) {
			identityTimeout = err;
		}
		assert(identityTimeout?.code === `IDENTITY_OPERATION_TIMEOUT` &&
			Date.now() - timeoutStartedAt < 500,
		`A stuck identity operation did not time out promptly.`);
		const resumedIdentity = await monitor.recordStreamName(
			channels[1],
			`twitch`,
			`twitch-id-102`,
			`other_current_name`,
			{ timeoutMs: 100 },
		);
		assert(resumedIdentity?.providerUserId === `twitch-id-102`,
			`The identity queue did not resume after a timed-out operation.`);
		assert(renameEvents.length === 2,
			`Only actual Twitch and Kick name changes should emit rename audit events.`);
		assert(renameEvents[0].message.includes(`shared_name -> new_twitch_name`) &&
			!Number.isNaN(Date.parse(renameEvents[0].options?.meta?.detectedAt)) &&
			renameEvents[0].message.includes(renameEvents[0].options.meta.detectedAt) &&
			renameEvents[0].options?.meta?.provider === `twitch` &&
			renameEvents[0].options.meta.providerUserId === `twitch-id-101` &&
			renameEvents[0].options.meta.savedEntry === `shared_name` &&
			renameEvents[0].options.meta.guildId === `rename-guild` &&
			renameEvents[0].options.meta.previousName === `shared_name` &&
			renameEvents[0].options.meta.currentName === `new_twitch_name`,
		`A Twitch rename audit event should include its provider, ID, saved alias, guild, and old/new names.`);
		assert(renameEvents[1].message.includes(`shared_name -> new_kick_name`) &&
			!Number.isNaN(Date.parse(renameEvents[1].options?.meta?.detectedAt)) &&
			renameEvents[1].message.includes(renameEvents[1].options.meta.detectedAt) &&
			renameEvents[1].options?.meta?.provider === `kick` &&
			renameEvents[1].options.meta.providerUserId === `202` &&
			renameEvents[1].options.meta.savedEntry === `shared_name` &&
			renameEvents[1].options.meta.guildId === `rename-guild` &&
			renameEvents[1].options.meta.previousName === `shared_name` &&
			renameEvents[1].options.meta.currentName === `new_kick_name`,
		`A Kick rename audit event should include its provider, ID, saved alias, guild, and old/new names.`);
		assert(identities.length === 3, `Name monitoring should keep independent identities for each provider on one saved row.`);
		assert(identities[0].currentName === `new_twitch_name` && identities[0].providerUserId === `twitch-id-101`,
			`A reused login should not replace a saved Twitch provider ID.`);
		assert(identities[1].currentName === `new_kick_name` && identities[1].providerUserId === `202`,
			`A Kick rename should update only Kick's current name and preserve its provider ID.`);
		assert(channels[0].channelName === `shared_name`, `Provider renames should preserve the saved shared alias.`);
		const twitchMap = await monitor.getIdentityMap(channels, `twitch`);
		assert(twitchMap.size === 2 && twitchMap.get(101).providerUserId === `twitch-id-101`,
			`Twitch identities were not loaded by stable provider ID.`);
		const kickMap = await monitor.getIdentityMap(channels, `kick`);
		assert(kickMap.size === 1 && kickMap.get(101).currentName === `new_kick_name` &&
			twitchMap.get(101).currentName === `new_twitch_name`,
		`One saved row should retain different current Twitch and Kick names.`);
	} finally {
		StreamChannelIdentities.findAll = original.identityFindAll;
		StreamChannelIdentities.findCreateFind = original.identityFindCreateFind;
		log.info = original.info;
		delete require.cache[require.resolve(monitorPath)];
	}
}

async function validateConcurrentStreamIdentityWrites() {
	const Sequelize = require(`sequelize`);
	const dialectModule = requireFresh(`database`, `sqlcipherSqlite3.js`);
	const { databaseFileStatus } = requireFresh(`database`, `dbEncryption.js`);
	const dbObjects = require(resolveProject(`database`, `dbObjects.js`));
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-stream-identities-`));
	const dbPath = path.join(tempDir, `identities.sqlite`);
	const monitorPath = resolveProject(`modules`, `streamNameMonitor.js`);
	const originalModel = dbObjects.StreamChannelIdentities;
	const previousKey = process.env.HACHI_DB_KEY;
	const previousKeyFile = process.env.HACHI_DB_KEY_FILE;
	let sequelize = null;

	try {
		process.env.HACHI_DB_KEY = `smoke-stream-identities-${Date.now()}`;
		delete process.env.HACHI_DB_KEY_FILE;
		sequelize = new Sequelize(`database`, ``, ``, {
			dialect: `sqlite`,
			dialectModule,
			storage: dbPath,
			logging: false,
		});
		const TestIdentities = require(resolveProject(`database`, `models`, `streamChannelIdentities.js`))(
			sequelize,
			Sequelize.DataTypes,
		);
		await sequelize.sync();
		dbObjects.StreamChannelIdentities = TestIdentities;
		const { recordStreamName } = requireFresh(`modules`, `streamNameMonitor.js`);
		const channels = Array.from({ length: 8 }, (_, index) => ({
			id: index + 1,
			guildId: `identity-write-test`,
			channelName: `streamer_${index + 1}`,
		}));

		// The Twitch poll records many previously unseen IDs at once. Use the
		// encrypted runtime adapter so transaction lock errors cannot hide behind mocks.
		const writes = await Promise.allSettled(channels.map(channel => recordStreamName(
			channel,
			`twitch`,
			`user-${channel.id}`,
			channel.channelName,
		)));
		const failedWrites = writes.filter(result => result.status === `rejected`);
		assert(failedWrites.length === 0,
			`Concurrent Twitch identity capture failed: ${failedWrites.map(result => result.reason?.message).join(`; `)}`);

		const identities = await TestIdentities.findAll({ raw: true });
		assert(identities.length === channels.length,
			`Concurrent Twitch identity capture did not persist every channel.`);
		for (const channel of channels) {
			assert(identities.some(identity => identity.channelId === channel.id &&
				identity.provider === `twitch` &&
				identity.providerUserId === `user-${channel.id}`),
			`Concurrent Twitch identity capture lost ${channel.channelName}.`);
		}
		assert(databaseFileStatus(dbPath).encryptedLikely,
			`Concurrent identity test database was not encrypted.`);
	} finally {
		dbObjects.StreamChannelIdentities = originalModel;
		delete require.cache[require.resolve(monitorPath)];
		if (sequelize) {
			await sequelize.close().catch(() => null);
		}
		restoreEnvValue(`HACHI_DB_KEY`, previousKey);
		restoreEnvValue(`HACHI_DB_KEY_FILE`, previousKeyFile);
		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateStreamListProviderNames() {
	const { PermissionFlagsBits } = require(`discord.js`);
	const { Channels, StreamChannelIdentities } = require(resolveProject(`database`, `dbObjects.js`));
	const originalFindAll = Channels.findAll;
	const originalFindOne = Channels.findOne;
	const originalIdentitiesFindAll = StreamChannelIdentities.findAll;
	const streamCommand = requireFresh(`commands`, `globalCommands`, `utility`, `stream.js`);
	const channels = [
		{
			id: 101,
			channelName: `shared_name`,
			isSelf: false,
			twitchNotif: true,
			kickNotif: true,
		},
		{
			id: 102,
			channelName: `kenji`,
			twitchUsername: `kenji_tv`,
			kickUsername: `kenji_kick`,
			isSelf: true,
			twitchNotif: true,
			kickNotif: true,
		},
	];
	const twitchIdentities = new Map([[101, { currentName: `new_twitch_name` }]]);
	const kickIdentities = new Map([[101, { currentName: `new_kick_name` }]]);
	const lines = streamCommand.buildChannelList(channels, twitchIdentities, kickIdentities);

	assert(lines.length === 2 && lines[0].includes(`shared_name`),
		`/stream list should keep one configured row with its saved alias.`);
	assert(lines[0].includes(`Twitch`) && lines[0].includes(`new_twitch_name`) &&
		lines[0].includes(`Kick`) && lines[0].includes(`new_kick_name`),
	`/stream list should show each platform's independently updated name.`);
	assert(lines[1].includes(`kenji`) && lines[1].includes(`kenji_tv`) && lines[1].includes(`kenji_kick`),
		`/stream list should display configured per-platform usernames before IDs are captured.`);

	try {
		Channels.findAll = async () => channels;
		Channels.findOne = async ({ where }) => channels.find(chan => chan.channelName === where.channelName) || null;
		StreamChannelIdentities.findAll = async ({ where }) => {
			if (where.provider === `twitch`) {
				return [{ channelId: 101, provider: `twitch`, providerUserId: `t-101`, currentName: `new_twitch_name` }];
			}
			if (where.provider === `kick`) {
				return [{ channelId: 101, provider: `kick`, providerUserId: `k-101`, currentName: `new_kick_name` }];
			}
			return [];
		};
		let choices = null;
		await streamCommand.autocomplete({
			guildId: `test-guild`,
			memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
			options: { getFocused: () => ({ name: `name`, value: `kenji_tv` }) },
			respond: async result => { choices = result; },
		});
		assert(choices?.length === 1 && choices[0].value === `kenji` && choices[0].name.includes(`Twitch: kenji_tv`),
			`/stream autocomplete did not match a saved entry by its platform-specific username.`);
		await streamCommand.autocomplete({
			guildId: `test-guild`,
			memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
			options: { getFocused: () => ({ name: `name`, value: `new_kick_name` }) },
			respond: async result => { choices = result; },
		});
		assert(choices?.length === 1 && choices[0].value === `shared_name` &&
			choices[0].name.includes(`Twitch: new_twitch_name`) && choices[0].name.includes(`Kick: new_kick_name`),
		`/stream autocomplete did not match a saved entry by its tracked renamed Kick username.`);
		await streamCommand.autocomplete({
			guildId: `test-guild`,
			memberPermissions: { has: () => false },
			options: { getFocused: () => ({ name: `name`, value: `` }) },
			respond: async result => { choices = result; },
		});
		assert(Array.isArray(choices) && choices.length === 0,
			`/stream autocomplete exposed saved stream entries without Manage Server.`);

		let editReply = null;
		const makeAddInteraction = (id, optionValues) => ({
			id,
			guild: { id: `test-guild` },
			user: { id: `mod-1` },
			memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
			options: {
				getSubcommand: () => `add`,
				getString: key => optionValues[key] ?? null,
			},
			reply: async payload => { editReply = payload; },
		});
		await streamCommand.execute(makeAddInteraction(`edit-keep`, { name: `shared_name`, kick: `new_kick_name` }));
		assert(editReply?.content?.includes(`Twitch Username: **new_twitch_name**`) &&
			editReply.content.includes(`Kick Username: **new_kick_name**`) &&
			!editReply.content.includes(`Submitting will re-link`),
		`/stream add edit should show tracked renamed usernames and avoid re-linking when unchanged.`);
		await streamCommand.execute(makeAddInteraction(`edit-rebind`, { name: `shared_name`, kick: `different_kick` }));
		assert(editReply?.content?.includes(`Kick Username: **different_kick**`) &&
			editReply.content.includes(`Submitting will re-link Kick`),
		`/stream add edit should indicate re-linking when a genuinely different username is provided.`);
	} finally {
		Channels.findAll = originalFindAll;
		Channels.findOne = originalFindOne;
		StreamChannelIdentities.findAll = originalIdentitiesFindAll;
	}
}

async function validateProviderIdentityLookups() {
	const originalFetch = global.fetch;
	try {
		const { getTwitchUsers } = requireFresh(`modules`, `twitchIdentity.js`);
		const { getChannelsByBroadcasterIds } = requireFresh(`modules`, `kickIdentity.js`);
		const requestedUrls = [];
		global.fetch = async url => {
			const parsed = new URL(url);
			requestedUrls.push(parsed);
			if (parsed.hostname === `api.twitch.tv`) {
				return { ok: true, json: async () => ({ data: [
					{ id: `42`, login: `new_twitch_name` },
					{ id: `55`, login: `fresh_twitch_override` },
					{ id: `999`, login: `unrelated_name` },
				] }) };
			}
			return { ok: true, json: async () => ({ data: [
				{ broadcaster_user_id: 72, slug: `new_kick_name` },
				{ broadcaster_user_id: 999, slug: `unrelated_kick_name` },
			] }) };
		};

		const twitchUsers = await getTwitchUsers([
			{ id: 1, channelName: `old_twitch_name` },
			{ id: 2, channelName: `fresh_name`, twitchUsername: `fresh_twitch_override` },
			{ id: 3, channelName: `missing_name` },
		], new Map([[1, { providerUserId: `42` }]]), `client`, `token`);
		const twitchRequest = requestedUrls.find(url => url.hostname === `api.twitch.tv`);
		assert(twitchRequest.searchParams.getAll(`id`).includes(`42`) &&
			!twitchRequest.searchParams.getAll(`login`).includes(`old_twitch_name`) &&
			twitchRequest.searchParams.getAll(`login`).includes(`fresh_twitch_override`),
		`Twitch should resolve saved accounts by ID and unbound accounts by configured Twitch username.`);
		assert(twitchUsers.get(1)?.login === `new_twitch_name` && twitchUsers.get(2)?.id === `55` && !twitchUsers.has(3),
			`Twitch identity lookup matched an unrequested account or lost a resolved account.`);

		const kickChannels = await getChannelsByBroadcasterIds([`72`, `72`, `73`], `client`, `token`);
		const kickRequest = requestedUrls.find(url => url.hostname === `api.kick.com`);
		assert(kickRequest.searchParams.getAll(`broadcaster_user_id`).join(`,`) === `72,73`,
			`Kick should deduplicate and look up saved broadcaster IDs.`);
		assert(kickChannels.get(`72`)?.slug === `new_kick_name` && !kickChannels.has(`999`) && !kickChannels.has(`73`),
			`Kick identity lookup associated an unrelated channel with a saved ID.`);
	} finally {
		// This test owns the fetch stub until both awaited provider lookups finish.
		// eslint-disable-next-line require-atomic-updates
		global.fetch = originalFetch;
	}
}

async function validateKickSlugBatching() {
	const originalFetch = global.fetch;
	const { getStreams } = requireFresh(`modules`, `kickStreams.js`);
	const requestedSlugs = [];
	try {
		global.fetch = async url => {
			const slugs = new URL(url).searchParams.getAll(`slug`);
			requestedSlugs.push(slugs);
			return { ok: true, json: async () => ({ data: [
				{ slug: `beta`, stream: { is_live: true } },
				{ slug: `Alpha`, stream: { is_live: false } },
				{ slug: `unrelated`, stream: { is_live: true } },
			] }) };
		};
		const streams = await getStreams([`Alpha`, `beta`, `Alpha`, `missing`], `client`, `token`);
		assert(requestedSlugs.length === 1 && requestedSlugs[0].join(`,`) === `alpha,beta,missing`,
			`Kick slug lookup did not combine unique channel names into one request.`);
		assert(streams.Alpha.data?.slug === `Alpha` && streams.beta.data?.slug === `beta` &&
			streams.missing.data === null && streams.missing.error === false && !streams.unrelated,
		`Kick slug lookup associated an unrelated channel or treated a missing slug as an API error.`);

		requestedSlugs.length = 0;
		global.fetch = async url => {
			const slugs = new URL(url).searchParams.getAll(`slug`);
			requestedSlugs.push(slugs);
			return { ok: true, json: async () => ({ data: slugs.map(slug => ({ slug })) }) };
		};
		const manySlugs = Array.from({ length: 51 }, (_, index) => `channel_${index}`);
		const manyStreams = await getStreams(manySlugs, `client`, `token`);
		assert(requestedSlugs.length === 2 && requestedSlugs[0].length === 50 &&
			requestedSlugs[1].length === 1 && Object.keys(manyStreams).length === 51,
		`Kick slug batches exceeded the provider's 50-name limit or lost a result.`);

		requestedSlugs.length = 0;
		global.fetch = async url => {
			const slugs = new URL(url).searchParams.getAll(`slug`);
			requestedSlugs.push(slugs);
			if (slugs.length > 1) {
				return { ok: false, status: 400 };
			}
			return slugs[0] === `missing` ?
				{ ok: false, status: 404 } :
				{ ok: true, json: async () => ({ data: [{ slug: slugs[0] }] }) };
		};
		const isolatedStreams = await getStreams([`valid`, `missing`], `client`, `token`);
		assert(requestedSlugs.length === 3 && isolatedStreams.valid.data?.slug === `valid` &&
			isolatedStreams.missing.data === null && !isolatedStreams.missing.error,
		`A bad Kick slug batch did not preserve valid channels through individual fallback.`);

		requestedSlugs.length = 0;
		global.fetch = async url => {
			requestedSlugs.push(new URL(url).searchParams.getAll(`slug`));
			return { ok: false, status: 429 };
		};
		const limitedStreams = await getStreams([`one`, `two`], `client`, `token`);
		assert(requestedSlugs.length === 1 && limitedStreams.one.error && limitedStreams.two.error,
			`Kick rate limiting triggered an individual-request surge or looked like offline channels.`);
	} finally {
		// eslint-disable-next-line require-atomic-updates
		global.fetch = originalFetch;
	}
}

async function validateKickUserBatching() {
	const originalFetch = global.fetch;
	const { getUsersByIds } = requireFresh(`modules`, `kickUser.js`);
	const requestedIds = [];
	try {
		global.fetch = async url => {
			const ids = new URL(url).searchParams.getAll(`id`);
			requestedIds.push(ids);
			return { ok: true, json: async () => ({ data: [
				{ user_id: 43, name: `Second` },
				{ user_id: 42, name: `First` },
				{ user_id: 999, name: `Unrelated` },
			] }) };
		};
		const users = await getUsersByIds([42, `42`, 43, 44], `client`, `token`);
		assert(requestedIds.length === 1 && requestedIds[0].join(`,`) === `42,43,44`,
			`Kick user lookup did not deduplicate broadcaster IDs.`);
		assert(users.get(`42`)?.name === `First` && users.get(`43`)?.name === `Second` &&
			!users.has(`44`) && !users.has(`999`),
		`Kick user lookup associated an unrequested profile with a broadcaster.`);

		requestedIds.length = 0;
		global.fetch = async url => {
			const ids = new URL(url).searchParams.getAll(`id`);
			requestedIds.push(ids);
			return { ok: true, json: async () => ({ data: ids.map(id => ({ user_id: Number(id), name: id })) }) };
		};
		const manyIds = Array.from({ length: 51 }, (_, index) => index + 1);
		const manyUsers = await getUsersByIds(manyIds, `client`, `token`);
		assert(requestedIds.length === 2 && requestedIds[0].length === 50 &&
			requestedIds[1].length === 1 && manyUsers.size === 51,
		`Kick user-profile batches exceeded their bound or lost a profile.`);

		requestedIds.length = 0;
		global.fetch = async url => {
			const ids = new URL(url).searchParams.getAll(`id`);
			requestedIds.push(ids);
			if (ids.length > 1) {
				return { ok: false, status: 400, statusText: `Bad Request` };
			}
			return ids[0] === `44` ?
				{ ok: false, status: 404, statusText: `Not Found` } :
				{ ok: true, json: async () => ({ data: [{ user_id: Number(ids[0]), name: `Valid` }] }) };
		};
		const isolatedUsers = await getUsersByIds([42, 44], `client`, `token`);
		assert(requestedIds.length === 3 && isolatedUsers.get(`42`)?.name === `Valid` && !isolatedUsers.has(`44`),
			`A bad Kick user batch did not preserve valid profiles through individual fallback.`);

		requestedIds.length = 0;
		global.fetch = async url => {
			requestedIds.push(new URL(url).searchParams.getAll(`id`));
			return { ok: false, status: 429, statusText: `Too Many Requests` };
		};
		const limitedUsers = await getUsersByIds([42, 43], `client`, `token`);
		assert(requestedIds.length === 1 && limitedUsers.size === 0,
			`Kick user rate limiting triggered an individual-request surge.`);
	} finally {
		// eslint-disable-next-line require-atomic-updates
		global.fetch = originalFetch;
	}
}

async function validateKickSharedProfilesAcrossGuilds() {
	const kickStreams = require(resolveProject(`modules`, `kickStreams.js`));
	const kickUser = require(resolveProject(`modules`, `kickUser.js`));
	const kickIdentity = require(resolveProject(`modules`, `kickIdentity.js`));
	const streamNameMonitor = require(resolveProject(`modules`, `streamNameMonitor.js`));
	const streamUtils = require(resolveProject(`modules`, `streamUtils.js`));
	const authTokens = require(resolveProject(`auth`, `authTokens.js`));
	const log = require(resolveProject(`utils`, `writeLog.js`));
	const { KickLiveSessions, PendingStreamVods } = require(resolveProject(`database`, `dbObjects.js`));
	const original = {
		getStreams: kickStreams.getStreams,
		getUsersByIds: kickUser.getUsersByIds,
		getChannelsByBroadcasterIds: kickIdentity.getChannelsByBroadcasterIds,
		getIdentityMap: streamNameMonitor.getIdentityMap,
		recordStreamName: streamNameMonitor.recordStreamName,
		loadState: streamUtils.loadState,
		targetChannel: streamUtils.targetChannel,
		syncMessage: streamUtils.syncMessage,
		getAuthTokens: authTokens.getAuthTokens,
		kickSessionFindAll: KickLiveSessions.findAll,
		pendingFindAll: PendingStreamVods.findAll,
		error: log.error,
	};
	const channels = [
		{ id: 201, guildId: `guild-one`, channelName: `old_slug`, kickNotif: true },
		{ id: 202, guildId: `guild-two`, channelName: `old_slug`, kickNotif: true },
	];
	const profileBatches = [];
	const announcements = [];
	const errors = [];
	let providerChannel = {
		broadcaster_user_id: 42,
		slug: `current_slug`,
		stream_title: `Current stream`,
		category: { name: `Games` },
		stream: {
			is_live: true,
			viewer_count: 2,
			thumbnail: `https://example.com/stream.jpg`,
			start_time: `2026-10-27T18:00:00Z`,
		},
	};
	try {
		kickStreams.getStreams = async () => ({});
		kickIdentity.getChannelsByBroadcasterIds = async () => new Map([[`42`, providerChannel]]);
		kickUser.getUsersByIds = async ids => {
			profileBatches.push(ids);
			return new Map([[`42`, {
				name: `Current Kick`,
				profile_picture: `https://example.com/profile.jpg`,
			}]]);
		};
		streamNameMonitor.getIdentityMap = async () => new Map(channels.map(chan =>
			[chan.id, { providerUserId: `42` }]));
		streamNameMonitor.recordStreamName = async () => null;
		streamUtils.loadState = async () => ({
			servers: [{ guildId: `guild-one` }, { guildId: `guild-two` }],
			channels,
			channelsByGuild: new Map([
				[`guild-one`, [channels[0]]],
				[`guild-two`, [channels[1]]],
			]),
		});
		streamUtils.targetChannel = () => ({ id: `announcement-channel`, discordChannel: {} });
		streamUtils.syncMessage = async options => {
			announcements.push(options);
			return null;
		};
		authTokens.getAuthTokens = () => ({ kickAuthToken: `token` });
		KickLiveSessions.findAll = async () => [];
		PendingStreamVods.findAll = async () => [];
		log.error = (message, reason) => errors.push({ message, reason });
		const kickModule = requireFresh(`modules`, `getKick.js`);
		const getKick = async client => {
			await kickModule.getKick(client);
			await kickModule.waitForPendingReplayWork();
		};
		await getKick({ guilds: { cache: new Map([
			[`guild-one`, { name: `Guild One` }],
			[`guild-two`, { name: `Guild Two` }],
		]) } });
		assert(profileBatches.length === 1 && profileBatches[0].join(`,`) === `42` &&
			announcements.length === 2 && announcements.every(item =>
			item.content.includes(`Current Kick`) &&
			item.embed.toJSON().image?.url === `https://example.com/stream.jpg`),
		`Kick fetched duplicate profiles, altered the live thumbnail URL, or failed to announce the shared broadcaster in both guilds.`);
		kickUser.getUsersByIds = async () => new Map();
		await getKick({ guilds: { cache: new Map() } });
		assert(announcements.length === 4 && announcements.slice(2).every(item =>
			item.content.includes(`current_slug just went live`) && !item.embed.toJSON().thumbnail),
		`Kick did not announce verified live channels when their profiles were missing.`);
		kickUser.getUsersByIds = async () => {
			throw new Error(`Profile request unavailable`);
		};
		await getKick({ guilds: { cache: new Map() } });
		assert(announcements.length === 6 && announcements.slice(4).every(item =>
			item.content.includes(`current_slug just went live`)) &&
			errors.some(item => item.message.includes(`Failed to fetch Kick user profiles`)),
		`Kick suppressed live alerts after a failed profile batch.`);
		providerChannel = { ...providerChannel, category: null, stream: { ...providerChannel.stream, viewer_count: null } };
		await getKick({ guilds: { cache: new Map() } });
		assert(announcements.length === 8 && announcements.slice(6).every(item => {
			const fields = item.embed.toJSON().fields;
			return fields.find(field => field.name === `Playing`)?.value === `No Category` &&
				fields.find(field => field.name === `Viewers`)?.value === `0`;
		}) && !errors.some(item => item.message.includes(`Failed to process Kick channel`)),
		`Missing Kick category and viewer count did not use the configured fallbacks.`);
	} finally {
		kickStreams.getStreams = original.getStreams;
		kickUser.getUsersByIds = original.getUsersByIds;
		kickIdentity.getChannelsByBroadcasterIds = original.getChannelsByBroadcasterIds;
		streamNameMonitor.getIdentityMap = original.getIdentityMap;
		streamNameMonitor.recordStreamName = original.recordStreamName;
		streamUtils.loadState = original.loadState;
		streamUtils.targetChannel = original.targetChannel;
		streamUtils.syncMessage = original.syncMessage;
		authTokens.getAuthTokens = original.getAuthTokens;
		KickLiveSessions.findAll = original.kickSessionFindAll;
		PendingStreamVods.findAll = original.pendingFindAll;
		log.error = original.error;
		delete require.cache[require.resolve(resolveProject(`modules`, `getKick.js`))];
	}
}

module.exports = {
	validateConcurrentStreamIdentityWrites,
	validateKickChannelRouting,
	validateKickMissingSlugResponse,
	validateKickSharedProfilesAcrossGuilds,
	validateKickSlugBatching,
	validateKickUserBatching,
	validateKickVodLookup,
	validateProviderIdentityLookups,
	validateReplayFailureLogging,
	validateReplayWorkerBounds,
	validateStreamListProviderNames,
	validateStreamMessageFetch,
	validateStreamNameMonitoring,
	validateStreamPollWatchdog,
	validateStreamUpdateSuppression,
	validateTwitchPendingVodUpdate,
	validateTwitchStreamBatchLookup,
};
