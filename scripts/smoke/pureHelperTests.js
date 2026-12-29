// Smoke tests for pure utility helpers (dates, formatting, link normalization, embeds).
const fs = require(`node:fs`);
const {
	assert,
	requireFresh,
	resolveProject,
} = require(`./harness.js`);

function validatePureHelpers() {
	const { DateTime } = require(`luxon`);
	const { birthdayAutocompletes, timezoneAutocompletes } = requireFresh(`utils`, `autocompletes.js`);
	const {
		buildCreateCardButton,
		buildBirthdayPanelComponents,
		deriveBirthdayDeliveryUrl,
		formatBoardEntry,
		getBirthdayBoardRefreshAction,
		getBirthdayNotificationUserIds,
		getNewBirthdayAnnouncementAction,
		getPendingUpcomingBirthdayEntries,
		IMMEDIATE_BIRTHDAY_REMINDER_DAYS,
		normalizeBirthdayCardUrl,
		pendingBirthdayCardDeliveryCandidates,
		selectBirthdayCardDeliveryGuild,
		shouldSendLateBirthdayCard,
		UPCOMING_BIRTHDAY_DAYS,
	} = requireFresh(`utils`, `birthdays.js`);
	const { normalizeColorInput } = requireFresh(`utils`, `colors.js`);
	const { dateToString } = requireFresh(`utils`, `dateToString.js`);
	const {
		formatPatchNotesMessages,
		parseLatestPatchNotes,
		parsePatchNoteReleases,
		selectPatchNotesForAnnouncement,
	} = requireFresh(`utils`, `announcements.js`);
	const {
		buildFixedSocialLinks,
		fixSocialUrl,
		normalizeDomain,
		RECOMMENDED_FIX_RULES,
		rewriteInstagramShare,
	} = requireFresh(`utils`, `socialLinks.js`);
	const { findKickVodUrl } = requireFresh(`modules`, `getKick.js`);
	const {
		domainKeyword,
		expandAffiliateDomains,
		MAX_BLOCKED_DOMAINS,
		syncAllLinkBlockRules,
	} = requireFresh(`utils`, `linkBlocking.js`);
	const { isSecurityPolicyBlock } = requireFresh(`modules`, `kickVods.js`);
	const {
		getEventSubWebSocketUrlRejectionReason,
		normalizeEventSubWebSocketUrl,
	} = requireFresh(`modules`, `twitchRoleEventSub.js`);
	const { offlineEmbed, vodWaitExpired } = requireFresh(`modules`, `streamUtils.js`);
	const serverLifecycle = requireFresh(`utils`, `serverLifecycle.js`);
	const {
		getTimezoneChoicesForRegion,
		getTimezoneRegionId,
	} = requireFresh(`utils`, `timezones.js`);

	assert(typeof serverLifecycle.reconcileServerRows === `function`, `server lifecycle reconciliation helper is missing.`);
	assert(typeof serverLifecycle.markServerLeft === `function`, `server lifecycle leave tracker is missing.`);
	assert(
		fixSocialUrl(`https://www.instagram.com/reel/DbAO3edgEWh/?igsh=tracking`, RECOMMENDED_FIX_RULES)?.url ===
		`https://www.kkinstagram.com/reel/DbAO3edgEWh/`,
		`Instagram link fixing did not remove tracking data.`,
	);
	assert(
		fixSocialUrl(`https://www.facebook.com/watch/?v=1481060365360701`, RECOMMENDED_FIX_RULES) === null,
		`Facebook unexpectedly remained a recommended link-fixing provider.`,
	);
	const fixedSocialLinks = buildFixedSocialLinks([
		`https://www.tiktok.com/@example/video/123?tracking=one`,
		`https://www.instagram.com/reel/DbAO3edgEWh/?igsh=one`,
		`https://www.instagram.com/reel/DbAO3edgEWh/?igsh=duplicate`,
	].join(`\n`), RECOMMENDED_FIX_RULES);
	assert(
		rewriteInstagramShare(`Watch this: [reel](https://www.instagram.com/reel/example/?igsh=tracking)`, RECOMMENDED_FIX_RULES) ===
		`Watch this: [reel](https://www.kkinstagram.com/reel/example/)`,
		`Instagram replacement must preserve accompanying text and Markdown.`,
	);

	assert(fixedSocialLinks.links.length === 2, `Social-link fixing did not remove a canonical duplicate.`);
	assert(
		fixedSocialLinks.content === [
			`https://kktiktok.com/@example/video/123`,
			`https://www.kkinstagram.com/reel/DbAO3edgEWh/`,
		].join(`\n`),
		`Fixed social links did not expose their replacement URLs.`,
	);
	const customFixedLinks = buildFixedSocialLinks(
		`https://www.example.com/one?tracking=yes\nhttps://example.com/two?tracking=yes`,
		[{ sourceDomain: `example.com`, targetDomain: `embed.example.net` }],
	);
	assert(
		customFixedLinks.content === [
			`https://embed.example.net/one`,
			`https://embed.example.net/two`,
		].join(`\n`),
		`Custom fixed links did not expose their replacement URLs.`,
	);
	assert(normalizeDomain(`Instagram.com`) === `instagram.com`, `Domain normalization failed.`);
	assert(normalizeDomain(`https://instagram.com`) === null, `Domain normalization accepted a URL.`);
	assert(normalizeDomain(`127.0.0.1`) === null, `Domain normalization accepted an IPv4 address.`);
	assert(domainKeyword(`blocked.example`) === `*blocked.example*`, `Blocked-domain wildcard was not generated correctly.`);
	assert(MAX_BLOCKED_DOMAINS === 100, `Blocked-domain keyword capacity does not match Discord's limit.`);
	assert(typeof syncAllLinkBlockRules === `function`, `Periodic link-block synchronization helper is missing.`);
	assert(
		expandAffiliateDomains(`www.instagram.com`).join(`|`) === `instagram.com|kkinstagram.com`,
		`Instagram affiliate blocking did not include its embed provider.`,
	);
	assert(
		expandAffiliateDomains(`facecot.com`).join(`|`) === `facebook.com|facecot.com`,
		`Facebook affiliate blocking was not bidirectional.`,
	);
	assert(
		expandAffiliateDomains(`example.com`, [{ sourceDomain: `example.com`, targetDomain: `embed.example.net` }]).join(`|`) ===
		`embed.example.net|example.com`,
		`Configured link-fixing affiliates were not expanded.`,
	);
	assert(birthdayAutocompletes(`jan`).some(choice => choice.value === `January`), `Birthday autocomplete did not find January.`);
	assert(UPCOMING_BIRTHDAY_DAYS === 14, `Birthday board upcoming window should stay at two weeks.`);
	const birthdayPanelNoUpcoming = buildBirthdayPanelComponents({ dayRoleId: null }, [
		{ daysAway: 0, card: {} },
	]).toJSON();
	const birthdayPanelWithoutCard = buildBirthdayPanelComponents({ dayRoleId: null }, [
		{ daysAway: 3, card: null },
		{ daysAway: 0, card: {} },
	]).toJSON();
	const birthdayPanelWithCard = buildBirthdayPanelComponents({ dayRoleId: `456` }, [
		{ daysAway: 3, card: {} },
	]).toJSON();
	const birthdayPanelMixed = buildBirthdayPanelComponents({ dayRoleId: `456` }, [
		{ daysAway: 3, card: {} },
		{ daysAway: 5, card: null },
	]).toJSON();

	assert(
		birthdayPanelNoUpcoming.components.length === 1 &&
		birthdayPanelNoUpcoming.components[0].custom_id === `birthday:panel:set` &&
		birthdayPanelNoUpcoming.components[0].label === `Set / Update Your Birthday`,
		`Birthday board without upcoming birthdays should show only Set / Update Your Birthday.`,
	);
	assert(
		birthdayPanelWithoutCard.components.map(component => component.label).join(`|`) ===
		`Set / Update Your Birthday|Create a Card|Set Upcoming Card`,
		`Birthday board with an uncarded upcoming birthday did not show Create a Card and Set Upcoming Card.`,
	);
	assert(
		birthdayPanelWithoutCard.components[1].url === `https://recocards.com/create-card/HAPPY_BIRTHDAY` &&
		birthdayPanelWithoutCard.components[2].custom_id === `birthday:panel:setCard`,
		`Birthday board Create a Card / Set Upcoming Card button wiring is invalid.`,
	);
	assert(
		birthdayPanelWithCard.components.map(component => component.label).join(`|`) ===
		`Set / Update Your Birthday|Sign Upcoming Card|Toggle Birthday Pings`,
		`Birthday board with only carded upcoming birthdays should hide Create a Card and Set Upcoming Card.`,
	);
	assert(
		birthdayPanelMixed.components.length === 5 &&
		birthdayPanelMixed.components.map(component => component.label).join(`|`) ===
		`Set / Update Your Birthday|Sign Upcoming Card|Create a Card|Set Upcoming Card|Toggle Birthday Pings`,
		`Birthday board with mixed upcoming birthdays did not preserve the 5-button order.`,
	);
	assert(IMMEDIATE_BIRTHDAY_REMINDER_DAYS === 2, `Urgent birthday reminder window should stay at two days.`);
	const birthdayReminderNow = DateTime.fromISO(`2026-09-01T12:00:00`, { zone: `UTC` });
	const pendingBirthdayReminders = getPendingUpcomingBirthdayEntries([
		{ day: 2, guildId: `guild`, month: 9, userId: `one` },
		{ day: 3, guildId: `guild`, month: 9, userId: `two` },
		{ day: 15, guildId: `guild`, month: 9, userId: `fourteen` },
		{ day: 16, guildId: `guild`, month: 9, userId: `fifteen` },
		{ day: 5, guildId: `guild`, lastUpcomingReminderDate: `2026-09-05`, month: 9, userId: `sent` },
	], birthdayReminderNow);

	assert(
		pendingBirthdayReminders.map(entry => entry.userId).join(`,`) === `one,two,fourteen`,
		`Upcoming birthday reminders did not include the full unannounced two-week window.`,
	);
	assert(getNewBirthdayAnnouncementAction(2, 1, 12) === `upcoming`, `Two-day birthday reminder was not immediate.`);
	assert(getNewBirthdayAnnouncementAction(3, 13, 12) === null, `Non-urgent birthday reminder did not wait for the schedule.`);
	assert(getNewBirthdayAnnouncementAction(0, 13, 12) === `birthday`, `Late same-day birthday did not announce immediately.`);
	assert(getNewBirthdayAnnouncementAction(0, 11, 12) === null, `Early same-day birthday did not wait for the schedule.`);
	const deliveryCard = { guildId: `200`, userId: `birthday-user`, year: 2026 };
	const tiedDeliveryCandidates = [
		{ guildId: `100`, scheduledAt: DateTime.fromISO(`2026-09-22T12:00:00Z`) },
		{ guildId: `200`, scheduledAt: DateTime.fromISO(`2026-09-22T12:00:00Z`) },
	];

	assert(
		selectBirthdayCardDeliveryGuild(deliveryCard, tiedDeliveryCandidates) === `200`,
		`The card-owning server did not win an equal-time birthday delivery tie.`,
	);
	assert(
		selectBirthdayCardDeliveryGuild({ ...deliveryCard, guildId: `300` }, tiedDeliveryCandidates) === `100`,
		`Equal-time birthday delivery did not fall back to the stable lowest guild ID.`,
	);
	assert(
		selectBirthdayCardDeliveryGuild(deliveryCard, [
			...tiedDeliveryCandidates,
			{ guildId: `400`, scheduledAt: DateTime.fromISO(`2026-09-22T11:00:00Z`) },
		]) === `400`,
		`Birthday card delivery did not select the earliest absolute posting time.`,
	);
	const pendingDeliveryCandidates = pendingBirthdayCardDeliveryCandidates([
		{ guildId: `100`, lastBirthdayAnnouncementDate: `2026-09-22`, scheduledAt: DateTime.fromISO(`2026-09-22T10:00:00Z`) },
		{ guildId: `200`, lastBirthdayAnnouncementDate: null, scheduledAt: DateTime.fromISO(`2026-09-22T11:00:00Z`) },
		{ guildId: `300`, lastBirthdayAnnouncementDate: null, scheduledAt: DateTime.fromISO(`2026-09-22T12:00:00Z`) },
	], DateTime.fromISO(`2026-09-22T10:30:00Z`));

	assert(
		selectBirthdayCardDeliveryGuild(deliveryCard, pendingDeliveryCandidates) === `200`,
		`Birthday card notification could be assigned to a server that already posted.`,
	);
	assert(
		pendingBirthdayCardDeliveryCandidates([
			{ guildId: `100`, lastBirthdayAnnouncementDate: null, scheduledAt: DateTime.fromISO(`2026-09-22T10:00:00Z`) },
		], DateTime.fromISO(`2026-09-22T10:30:00Z`), `100`).length === 1,
		`A newly stored same-day birthday was excluded after its server posting hour.`,
	);
	const lateCardDate = DateTime.fromISO(`2026-09-22T18:00:00Z`);
	const lateCard = { year: 2026, deliveryGuildId: null, notificationDeliveredAt: null };
	const postedBirthday = { month: 9, day: 22, lastBirthdayAnnouncementDate: `2026-09-22` };

	assert(shouldSendLateBirthdayCard(lateCard, postedBirthday, lateCardDate), `A card set after today's birthday post was not eligible for delivery.`);
	assert(!shouldSendLateBirthdayCard({ ...lateCard, notificationDeliveredAt: new Date() }, postedBirthday, lateCardDate),
		`An already delivered birthday card could be notified again.`);
	assert(!shouldSendLateBirthdayCard(lateCard, { ...postedBirthday, day: 23 }, lateCardDate),
		`A card was eligible for late delivery before the member's birthday.`);
	const notificationCards = new Map([
		[`winner`, { deliveryGuildId: `100`, notificationDeliveredAt: null }],
		[`later`, { deliveryGuildId: `200`, notificationDeliveredAt: null }],
		[`delivered`, { deliveryGuildId: `100`, notificationDeliveredAt: new Date() }],
	]);

	assert(
		getBirthdayNotificationUserIds([
			{ userId: `winner` },
			{ userId: `later` },
			{ userId: `delivered` },
			{ userId: `no-card` },
		], notificationCards, `100`).join(`,`) === `winner,no-card`,
		`Birthday notification filtering did not limit global-card pings to the selected server.`,
	);
	assert(
		getBirthdayBoardRefreshAction({ boardOnlyWhenUpcoming: false }, [], null) === `replace`,
		`Daily Birthday Board mode did not preserve daily replacement behavior.`,
	);
	assert(
		getBirthdayBoardRefreshAction({ boardOnlyWhenUpcoming: true }, [], null) === `remove`,
		`Upcoming-only Birthday Board mode did not stay quiet without upcoming birthdays.`,
	);
	assert(
		getBirthdayBoardRefreshAction({ boardOnlyWhenUpcoming: true }, [{}], { edit: () => true }) === `edit`,
		`Card updates did not edit the existing upcoming-only Birthday Board.`,
	);
	assert(
		getBirthdayBoardRefreshAction({ boardOnlyWhenUpcoming: true }, [{}], { edit: () => true }, { scheduled: true }) === `replace`,
		`Upcoming-only Birthday Board mode did not post a fresh daily board.`,
	);
	assert(
		getBirthdayBoardRefreshAction({ boardOnlyWhenUpcoming: true }, [], null, { hadBirthdayYesterday: true, scheduled: true }) === `replace`,
		`Upcoming-only Birthday Board mode did not post on the day after a birthday.`,
	);
	const birthdayCommandSource = fs.readFileSync(resolveProject(`commands`, `globalCommands`, `utility`, `birthday.js`), `utf8`);

	assert(
		birthdayCommandSource.includes(`You will now receive birthday pings when it's someone's birthday.`) &&
		birthdayCommandSource.includes(`You will no longer receive pings on birthdays.`),
		`Birthday ping role feedback does not match the intended member-facing wording.`,
	);
	const createCardButton = buildCreateCardButton().toJSON().components[0];

	assert(
		createCardButton.label === `Create a Card` &&
		createCardButton.url === `https://recocards.com/create-card/HAPPY_BIRTHDAY`,
		`Upcoming birthday reminder is missing the direct RecoCards creation link.`,
	);
	const birthdayBoardEntry = {
		card: { boardUrl: `https://recocards.com/board/smoke` },
		date: { toFormat: () => `Aug 25` },
		daysAway: 4,
		displayName: `Learning_to_adult`,
		mention: `<@123>`,
	};

	assert(
		formatBoardEntry(birthdayBoardEntry) === `**Aug 25 (in 4 days)** - Learning\\_to\\_adult (has card)`,
		`Birthday board entry did not render escaped displayName with its saved-card status.`,
	);
	assert(
		formatBoardEntry({ ...birthdayBoardEntry, card: null }) === `**Aug 25 (in 4 days)** - Learning\\_to\\_adult (no card set)`,
		`Birthday board entry did not render escaped displayName with its missing-card status.`,
	);
	assert(
		formatBoardEntry({ ...birthdayBoardEntry, daysAway: 0 }) === `**Today** - Learning\\_to\\_adult`,
		`Today's birthday board entry unexpectedly showed a card status.`,
	);
	assert(
		normalizeBirthdayCardUrl(`https://recocards.com/board/happy-birthday-smoke-123`) ===
		`https://recocards.com/board/happy-birthday-smoke-123`,
		`Birthday card URL validation rejected a RecoCards board link.`,
	);
	assert(
		deriveBirthdayDeliveryUrl(`https://recocards.com/board/happy-birthday-smoke-123`) ===
		`https://recocards.com/view/b/happy-birthday-smoke-123`,
		`Birthday delivery URL derivation did not convert a RecoCards board link.`,
	);
	assert(normalizeBirthdayCardUrl(`https://example.com/board/nope`) === null, `Birthday card URL validation accepted an untrusted host.`);
	assert(deriveBirthdayDeliveryUrl(`https://example.com/board/nope`) === null, `Birthday delivery URL derivation accepted an untrusted host.`);
	assert(timezoneAutocompletes(`new_york`).some(choice => choice.value === `America/New_York`), `Timezone autocomplete did not find America/New_York.`);
	assert(normalizeColorInput(`#abc`)?.color === 0xaabbcc, `Short hex color normalization failed.`);
	assert(getTimezoneRegionId(`America/New_York`) === `us`, `Timezone region detection failed.`);
	assert(getTimezoneChoicesForRegion(`us`).length <= 25, `Timezone region choices exceed Discord limit.`);
	assert(isSecurityPolicyBlock(403, `Request blocked by security policy.`), `Kick security-policy block detection failed.`);
	assert(findKickVodUrl({
		fields: [{ name: `Kick`, value: `[Watch VoD](https://kick.com/piratesoftware/videos/smoke_vod)` }],
	}) === `https://kick.com/piratesoftware/videos/smoke_vod`, `Kick VoD URL detection failed.`);
	assert(
		normalizeEventSubWebSocketUrl(`wss://eventsub.wss.twitch.tv/ws?session_id=smoke`) ===
		`wss://eventsub.wss.twitch.tv/ws?session_id=smoke`,
		`Twitch EventSub WebSocket URL validation rejected the canonical endpoint.`,
	);
	assert(
		normalizeEventSubWebSocketUrl(`wss://127.0.0.1/ws?session_id=smoke`) === null,
		`Twitch EventSub WebSocket URL validation accepted an internal host.`,
	);
	assert(
		normalizeEventSubWebSocketUrl(`https://eventsub.wss.twitch.tv/ws?session_id=smoke`) === null,
		`Twitch EventSub WebSocket URL validation accepted a non-WebSocket scheme.`,
	);
	assert(
		getEventSubWebSocketUrlRejectionReason(`https://eventsub.wss.twitch.tv/ws?session_id=smoke`).includes(`protocol https:`),
		`Twitch EventSub WebSocket rejection reason should explain rejected protocols.`,
	);
	assert(
		getEventSubWebSocketUrlRejectionReason(`wss://127.0.0.1/ws?session_id=smoke`).includes(`host 127.0.0.1`),
		`Twitch EventSub WebSocket rejection reason should explain rejected hosts.`,
	);
	const fragmentRejectionReason = getEventSubWebSocketUrlRejectionReason(
		`wss://eventsub.wss.twitch.tv/ws?session_id=sensitive_smoke#fragment`,
	);

	assert(fragmentRejectionReason === `URL includes a fragment`, `Twitch EventSub WebSocket rejection reason should explain fragments.`);
	assert(!fragmentRejectionReason.includes(`sensitive_smoke`), `Twitch EventSub WebSocket rejection reason should not include query values.`);
	for (const [provider, streamUrl, vodUrl] of [
		[`Twitch`, `https://www.twitch.tv/piratesoftware`, `https://www.twitch.tv/videos/smoke_vod`],
		[`Kick`, `https://kick.com/piratesoftware`, `https://kick.com/piratesoftware/videos/smoke_vod`],
	]) {
		const pendingEmbed = offlineEmbed({
			existingEmbed: {
				title: `PirateSoftware is now live`,
				url: streamUrl,
				fields: [{ name: provider, value: `[Watch stream](${streamUrl})` }],
				footer: { text: `Started 10/23/2026, 4:09 AM EDT. Last edited 10/23/2026, 4:46 PM EDT.` },
			},
			provider,
			vodUrl: null,
			endedAt: new Date(`2026-10-23T20:46:00Z`),
		}).toJSON();

		assert(pendingEmbed.title === `PirateSoftware was live`, `${provider} pending VoD embed still claims the stream is live.`);
		assert(pendingEmbed.fields.find(field => field.name === `Replay`)?.value === `Fetching VoD...`,
			`${provider} pending VoD embed did not show its retry status.`);
		assert(pendingEmbed.fields.find(field => field.name === `Ended`)?.value?.startsWith(`<t:`) &&
			pendingEmbed.fields.find(field => field.name === `Ended`)?.inline === false,
		`${provider} offline embed did not record a non-inline Ended Discord timestamp.`);
		assert(pendingEmbed.footer.text === `10/23/2026`, `${provider} offline footer did not record the stream date.`);
		assert(!pendingEmbed.url, `${provider} pending VoD embed linked to an unavailable replay.`);
		const unavailableEmbed = offlineEmbed({
			provider,
			existingEmbed: pendingEmbed,
			vodUnavailable: true,
			endedAt: new Date(`2026-10-24T12:00:00Z`),
		}).toJSON();
		assert(unavailableEmbed.fields.find(field => field.name === `Replay`)?.value === `No VoD available` &&
			unavailableEmbed.fields.find(field => field.name === `Ended`)?.value ===
			pendingEmbed.fields.find(field => field.name === `Ended`)?.value &&
			unavailableEmbed.footer.text === pendingEmbed.footer.text && !unavailableEmbed.url,
		`${provider} expired VoD embed did not preserve the end time and remove the pending status.`);

		const completeEmbed = offlineEmbed({
			provider,
			existingEmbed: pendingEmbed,
			vodUrl,
			endedAt: new Date(`2026-10-24T12:00:00Z`),
		}).toJSON();

		assert(!completeEmbed.fields.some(field => field.name === `Replay`),
			`${provider} replay embed did not remove its temporary Replay status field once the VoD arrived.`);
		assert(completeEmbed.url === vodUrl, `${provider} replay embed did not link its title to the VoD.`);
		assert(completeEmbed.footer.text === pendingEmbed.footer.text &&
			completeEmbed.fields.find(field => field.name === `Ended`)?.value ===
			pendingEmbed.fields.find(field => field.name === `Ended`)?.value,
		`${provider} replay update changed the previously recorded end time.`);
	}
	const endedAt = new Date(`2026-10-23T12:00:00Z`);
	assert(!vodWaitExpired(endedAt, new Date(`2026-10-23T17:59:59Z`)) &&
		vodWaitExpired(endedAt, new Date(`2026-10-23T18:00:00Z`)),
	`The missing VoD status should begin six hours after the detected end.`);
	const latestPatchNotes = parseLatestPatchNotes(`# Unreleased

- Draft manager note.

# v3.3.1 - 2026-07-12

### Reliability

- Released note.
`);
	assert(latestPatchNotes?.id === `v3.3.1`, `Patch-note parser should skip Unreleased sections.`);
	assert(!latestPatchNotes.body.includes(`Draft manager note`), `Patch-note parser included Unreleased content.`);
	const patchNoteMessage = formatPatchNotesMessages(latestPatchNotes)[0] || ``;
	assert(patchNoteMessage.startsWith(`## Hachi v3.3.1 - 2026-07-12`), `Patch-note announcement should use a single Discord product release heading.`);
	assert(patchNoteMessage.includes(`### Reliability`), `Patch-note announcement should preserve release category headings.`);
	assert(!patchNoteMessage.includes(`## HachiGen`), `Hachi patch-note formatter should not invent HachiGen sections.`);
	const splitPatchNoteMessages = formatPatchNotesMessages({
		heading: `v9.9.9 - 2026-07-24`,
		body: `### Long Notes\n\n- ${`Long patch note. `.repeat(180)}`,
	});

	assert(splitPatchNoteMessages.length > 1, `Long patch-note announcements should split into multiple messages.`);
	assert(!splitPatchNoteMessages.some(message => /_Part \d+\/\d+_/u.test(message)), `Split patch-note announcements should not add Part X/Y labels.`);
	const { summarizeResults } = requireFresh(`commands`, `globalCommands`, `admin`, `announce.js`);
	const summarizedBroadcast = summarizeResults([
		...Array.from({ length: 12 }, (_, index) => ({
			guildId: `success-${index + 1}`,
			message: `Delivered.`,
			ok: true,
			skipped: false,
		})),
		{ guildId: `skipped-server`, guildName: `Skipped Guild`, message: `Already sent.`, ok: true, skipped: true },
		{ guildId: `failed-server`, guildName: `Failed Guild`, message: `Missing access.`, ok: false, skipped: false },
		{ guildId: `long-failure`, guildName: `Long Failure Guild`, message: `x`.repeat(2000), ok: false, skipped: false },
	]);
	const completeBroadcastSummary = summarizedBroadcast.join(`\n`);

	assert(summarizedBroadcast.every(message => message.length <= 1900), `Patch-note summaries should stay within Discord's safe message length.`);
	assert(completeBroadcastSummary.includes(`Sent: 12`), `Patch-note summaries should condense successful deliveries into the sent total.`);
	assert(completeBroadcastSummary.includes(`Skipped Guild (skipped-server): skipped. Already sent.`), `Patch-note summaries should name every skipped server.`);
	assert(completeBroadcastSummary.includes(`Failed Guild (failed-server): failed. Missing access.`), `Patch-note summaries should name every failed server.`);
	assert(completeBroadcastSummary.includes(`long-failure`), `Patch-note summaries should preserve long failures across messages.`);
	assert(!completeBroadcastSummary.includes(`more result`), `Patch-note summaries should not use ambiguous result overflow text.`);
	const multiReleasePatchNotes = parsePatchNoteReleases(`# Unreleased

# v3.5.0 - 2026-07-24

- Newest release.

# v3.4.0 - 2026-07-23

- Middle release.

# v3.3.3 - 2026-07-16

- Last sent release.
`);
	const pendingPatchNotes = selectPatchNotesForAnnouncement(multiReleasePatchNotes, `v3.3.3`);

	assert(
		pendingPatchNotes.map(note => note.id).join(`,`) === `v3.4.0,v3.5.0`,
		`Patch-note catch-up should send unsent releases oldest-to-newest.`,
	);
	assert(
		selectPatchNotesForAnnouncement(multiReleasePatchNotes, `v3.5.0`).length === 0,
		`Patch-note catch-up should skip when the latest release was already sent.`,
	);
	assert(
		selectPatchNotesForAnnouncement(multiReleasePatchNotes, `unknown`).map(note => note.id).join(`,`) === `v3.5.0`,
		`Patch-note catch-up should send only the latest release when the stored ID is unknown.`,
	);
	assert(
		selectPatchNotesForAnnouncement(multiReleasePatchNotes, `v3.3.3`, { force: true }).map(note => note.id).join(`,`) === `v3.5.0`,
		`Forced patch-note sends should resend only the latest release.`,
	);
	assert(typeof dateToString(new Date(`2026-07-07T12:00:00Z`)) === `string`, `dateToString did not return a string.`);
}

module.exports = {
	validatePureHelpers,
};
