// Scheduled birthday posting, immediate announcements, membership retention, and maintenance.
const { DateTime } = require(`luxon`);
const { Op, Transaction } = require(`sequelize`);
// Read dbObjects dynamically so test fixtures that reload the registry share the live models.
function getDbObjects() {
	return require(`../../database/dbObjects.js`);
}
const { error, warn } = require(`../writeLog.js`);
const {
	BIRTHDAY_MEMBER_RETENTION_MS,
	IMMEDIATE_ANNOUNCEMENT_COOLDOWN_MS,
	IMMEDIATE_BIRTHDAY_REMINDER_DAYS,
	MAX_IMMEDIATE_ANNOUNCEMENT_RECORDS,
	MEMBERSHIP_FETCH_BATCH_SIZE,
	UPCOMING_BIRTHDAY_DAYS,
	buildDayContent,
	buildUpcomingReminderContent,
	fetchBirthdayCardsForUsers,
	fetchBirthdaysForDate,
	fetchMemberDisplay,
	getBirthdayChannelId,
	getBirthdayGuild,
	getBirthdayNotificationUserIds,
	getNewBirthdayAnnouncementAction,
	getNextBirthdayDate,
	getPendingUpcomingBirthdayEntries,
	sendBirthdayMessage,
} = require(`./parsing.js`);
const {
	failOverBirthdayCardNotification,
	reverifyBirthdayCardDelivery,
	reverifyBirthdayCardsForUser,
} = require(`./cards.js`);
const {
	markBirthdayBoardDirty,
	refreshBirthdayBoard,
	refreshBirthdayBoardForMembership,
	retryPendingBirthdayBoardWork,
} = require(`./boards.js`);

let membershipReconciliationComplete = false;
const recentImmediateAnnouncements = new Map();

function canSendImmediateBirthdayAnnouncement(guildId, userId, nowMs = Date.now()) {
	const key = `${guildId}:${userId}`;
	for (const [entryKey, timestamp] of recentImmediateAnnouncements) {
		if (nowMs - timestamp >= IMMEDIATE_ANNOUNCEMENT_COOLDOWN_MS) {
			recentImmediateAnnouncements.delete(entryKey);
		}
	}

	const lastSentAt = recentImmediateAnnouncements.get(key);
	return !lastSentAt || nowMs - lastSentAt >= IMMEDIATE_ANNOUNCEMENT_COOLDOWN_MS;
}

function recordImmediateBirthdayAnnouncement(guildId, userId, nowMs = Date.now()) {
	const key = `${guildId}:${userId}`;
	recentImmediateAnnouncements.delete(key);
	recentImmediateAnnouncements.set(key, nowMs);
	while (recentImmediateAnnouncements.size > MAX_IMMEDIATE_ANNOUNCEMENT_RECORDS) {
		recentImmediateAnnouncements.delete(recentImmediateAnnouncements.keys().next().value);
	}
}

async function markBirthdayEntries(entries, field, valueForEntry) {
	await Promise.all(entries.map(entry => getDbObjects().BirthdayUsers.update(
		{ [field]: valueForEntry(entry) },
		{ where: { guildId: entry.guildId, userId: entry.userId, leftAt: null } },
	)));
}

async function resolveDisplayNamesByUserId(client, guildId, userIds) {
	const uniqueIds = [...new Set(userIds.filter(Boolean))];
	if (!uniqueIds.length) {
		return new Map();
	}
	const guild = await getBirthdayGuild(client, guildId);
	if (!guild) {
		return new Map();
	}
	const pairs = await Promise.all(uniqueIds.map(async userId => {
		const display = await fetchMemberDisplay(guild, userId);
		return [userId, display.displayName];
	}));
	return new Map(pairs);
}

async function sendPendingUpcomingBirthdayReminders(client, config, now, maxDays = UPCOMING_BIRTHDAY_DAYS) {
	const birthdays = await getDbObjects().BirthdayUsers.findAll({
		order: [[`month`, `ASC`], [`day`, `ASC`], [`userId`, `ASC`]],
		raw: true,
		where: { guildId: config.guildId, leftAt: null },
	});
	const entries = getPendingUpcomingBirthdayEntries(birthdays, now, maxDays);

	if (!entries.length) {
		return false;
	}

	const displayNamesByUserId = await resolveDisplayNamesByUserId(
		client,
		config.guildId,
		entries.map(entry => entry.userId),
	);
	const sent = await sendBirthdayMessage(client, config, getBirthdayChannelId(config, `week`), {
		allowedMentions: {
			roles: config.weekRoleId ? [config.weekRoleId] : [],
			users: [],
		},
		content: buildUpcomingReminderContent(config, entries, displayNamesByUserId),
	});

	if (!sent) {
		return false;
	}

	// Mark an occurrence only after Discord accepts the message so a transient
	// delivery failure remains eligible for the next scheduled check.
	await markBirthdayEntries(entries, `lastUpcomingReminderDate`, entry => entry.date.toISODate());
	await config.update({ lastWeekPostDate: now.toISODate() });
	return true;
}

async function sendPendingBirthdayAnnouncements(client, config, now, { immediate = false } = {}) {
	// Discord delivery is the commit point: only after a successful send do we
	// mark this guild's occurrence and the selected card notification complete.
	// A failure leaves the occurrence pending and moves the card notification to
	// another eligible server without marking this guild's post as sent.
	const todayKey = now.toISODate();
	const birthdays = (await fetchBirthdaysForDate(config.guildId, {
		day: now.day,
		month: now.month,
		year: now.year,
	})).filter(birthday => birthday.lastBirthdayAnnouncementDate !== todayKey);

	if (!birthdays.length) {
		return false;
	}

	const cards = await fetchBirthdayCardsForUsers(now.year, birthdays.map(birthday => birthday.userId));

	await Promise.all([...cards.values()].map(card => reverifyBirthdayCardDelivery(card, {
		force: immediate,
		includeGuildId: immediate ? config.guildId : null,
		notBefore: now.startOf(`hour`),
	})));

	const notifyingCards = [...cards.values()].filter(card =>
		!card.notificationDeliveredAt && card.deliveryGuildId === config.guildId,
	);
	const notifyingUserIds = getBirthdayNotificationUserIds(birthdays, cards, config.guildId);
	const unpingedUserIds = birthdays
		.map(birthday => birthday.userId)
		.filter(userId => !notifyingUserIds.includes(userId));
	const displayNamesByUserId = unpingedUserIds.length ?
		await resolveDisplayNamesByUserId(client, config.guildId, unpingedUserIds) :
		null;
	let sent = false;

	try {
		sent = await sendBirthdayMessage(client, config, getBirthdayChannelId(config, `day`), {
			allowedMentions: {
				roles: config.dayRoleId ? [config.dayRoleId] : [],
				users: notifyingUserIds,
			},
			content: buildDayContent(config, birthdays, cards, {
				displayNamesByUserId,
				notifyingUserIds,
			}),
		});
	} catch (err) {
		warn(`Birthday announcement failed for guild ${config.guildId}; selecting fallback card delivery servers.`, err);
	}

	if (!sent) {
		await Promise.all(notifyingCards.map(card =>
			failOverBirthdayCardNotification(client, card, config.guildId, now),
		));
		return false;
	}

	await Promise.all(notifyingCards.map(card => card.update({ notificationDeliveredAt: new Date() })));

	// Same-day additions can arrive after the scheduled post, so deduplicate by
	// member and occurrence rather than relying on the config's daily timestamp.
	await markBirthdayEntries(birthdays, `lastBirthdayAnnouncementDate`, () => todayKey);
	await config.update({ lastDayPostDate: todayKey });
	return true;
}

async function announceNewlyStoredBirthday(client, guildId, userId) {
	const config = await getDbObjects().BirthdayConfigs.findByPk(guildId);

	if (!config?.timezone) {
		return false;
	}

	const now = DateTime.now().setZone(config.timezone);

	if (!now.isValid) {
		return false;
	}

	const birthday = await getDbObjects().BirthdayUsers.findOne({ raw: true, where: { guildId, userId, leftAt: null } });

	if (!birthday) {
		return false;
	}

	const daysAway = Math.floor(getNextBirthdayDate(now, birthday).diff(now.startOf(`day`), `days`).days);

	const action = getNewBirthdayAnnouncementAction(daysAway, now.hour, config.hour);

	if (!action || !canSendImmediateBirthdayAnnouncement(guildId, userId)) {
		return false;
	}

	let announced = false;
	if (action === `birthday`) {
		announced = await sendPendingBirthdayAnnouncements(client, config, now, { immediate: true });
	} else if (action === `upcoming`) {
		announced = await sendPendingUpcomingBirthdayReminders(client, config, now, IMMEDIATE_BIRTHDAY_REMINDER_DAYS);
	}

	if (announced) {
		recordImmediateBirthdayAnnouncement(guildId, userId);
	}

	return announced;
}

async function markBirthdayMemberLeft(client, guildId, userId, { now = new Date() } = {}) {
	const changed = await getDbObjects().sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, async transaction => {
		const [updated] = await getDbObjects().BirthdayUsers.update(
			{ leftAt: now },
			{ transaction, where: { guildId, userId, leftAt: null } },
		);
		if (!updated) {
			return false;
		}
		await reverifyBirthdayCardsForUser(userId, { force: true, transaction });
		await markBirthdayBoardDirty(guildId, transaction);
		return true;
	});

	if (!changed) {
		return false;
	}

	// A Discord failure leaves the durable revision pending for hourly/startup retry.
	await refreshBirthdayBoardForMembership(client, guildId).catch(err =>
		warn(`Birthday board refresh remains queued after member ${userId} left guild ${guildId}:`, err));
	return true;
}

async function markBirthdayMemberJoined(client, guildId, userId, {
	joinedAt = new Date(),
	now = new Date(),
} = {}) {
	const transition = await getDbObjects().sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, async transaction => {
		const birthday = await getDbObjects().BirthdayUsers.findOne({ raw: true, transaction, where: { guildId, userId } });
		if (!birthday?.leftAt) {
			return `unchanged`;
		}
		const expiresAt = new Date(birthday.leftAt).getTime() + BIRTHDAY_MEMBER_RETENTION_MS;
		if (new Date(joinedAt).getTime() > expiresAt) {
			return `expired`;
		}
		const [changed] = await getDbObjects().BirthdayUsers.update(
			{ leftAt: null },
			{ transaction, where: { guildId, userId, leftAt: { [Op.ne]: null } } },
		);
		if (!changed) {
			return `unchanged`;
		}
		await reverifyBirthdayCardsForUser(userId, { force: true, transaction });
		await markBirthdayBoardDirty(guildId, transaction);
		return `restored`;
	});

	if (transition === `expired`) {
		// Expiration is based on the actual rejoin time, not when an offline bot
		// happened to observe the member again.
		await purgeExpiredBirthdayDepartures({ guildId, now, userId });
		return false;
	}
	if (transition !== `restored`) {
		return false;
	}
	await refreshBirthdayBoardForMembership(client, guildId).catch(err =>
		warn(`Birthday board refresh remains queued after member ${userId} rejoined guild ${guildId}:`, err));
	return true;
}

async function removeBirthdayMembership(guildId, userId) {
	return getDbObjects().sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, async transaction => {
		const birthday = await getDbObjects().BirthdayUsers.findOne({ transaction, where: { guildId, userId } });
		if (!birthday) {
			return 0;
		}

		const otherMemberships = await getDbObjects().BirthdayUsers.count({
			transaction,
			where: { guildId: { [Op.ne]: guildId }, userId },
		});
		if (!otherMemberships) {
			// A shared card has no valid owner after the final membership is gone.
			await getDbObjects().BirthdayCards.destroy({ transaction, where: { userId } });
		}
		return getDbObjects().BirthdayUsers.destroy({ transaction, where: { guildId, userId } });
	});
}

async function purgeExpiredBirthdayDepartures({ guildId = null, now = new Date(), userId = null } = {}) {
	const cutoff = new Date(now.getTime() - BIRTHDAY_MEMBER_RETENTION_MS);
	return getDbObjects().sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, async transaction => {
		const expired = await getDbObjects().BirthdayUsers.findAll({
			attributes: [`id`, `userId`],
			raw: true,
			transaction,
			where: {
				...(guildId ? { guildId } : {}),
				...(userId ? { userId } : {}),
				leftAt: { [Op.ne]: null, [Op.lte]: cutoff },
			},
		});
		if (!expired.length) {
			return { birthdays: 0, cards: 0 };
		}

		const expiredIds = expired.map(row => row.id);
		const candidateUserIds = [...new Set(expired.map(row => row.userId))];
		const retained = await getDbObjects().BirthdayUsers.findAll({
			attributes: [`userId`],
			raw: true,
			transaction,
			where: {
				id: { [Op.notIn]: expiredIds },
				userId: { [Op.in]: candidateUserIds },
			},
		});
		const retainedUserIds = new Set(retained.map(row => row.userId));
		const orphanedUserIds = candidateUserIds.filter(candidateUserId => !retainedUserIds.has(candidateUserId));
		// Delete global cards before their final membership IDs. The immediate
		// transaction prevents a concurrent rejoin from racing this decision.
		let cards = 0;
		if (orphanedUserIds.length) {
			cards = await getDbObjects().BirthdayCards.destroy({
				transaction,
				where: { userId: { [Op.in]: orphanedUserIds } },
			});
		}
		const birthdays = await getDbObjects().BirthdayUsers.destroy({
			transaction,
			where: {
				id: { [Op.in]: expiredIds },
				leftAt: { [Op.ne]: null, [Op.lte]: cutoff },
			},
		});
		return { birthdays, cards };
	});
}

async function reconcileStoredBirthdayMemberships(client, { now = new Date() } = {}) {
	membershipReconciliationComplete = false;
	const birthdays = await getDbObjects().BirthdayUsers.findAll({
		attributes: [`guildId`, `userId`, `leftAt`],
		raw: true,
	});
	const birthdaysByGuild = new Map();
	for (const birthday of birthdays) {
		if (!birthdaysByGuild.has(birthday.guildId)) {
			birthdaysByGuild.set(birthday.guildId, []);
		}
		birthdaysByGuild.get(birthday.guildId).push(birthday);
	}
	let left = 0;
	let restored = 0;
	let unverified = 0;

	for (const [guildId, guildBirthdays] of birthdaysByGuild) {
		const guild = client.guilds.cache.get(guildId);
		if (!guild) {
			unverified += guildBirthdays.length;
			warn(`Could not verify ${guildBirthdays.length} birthday memberships because guild ${guildId} is unavailable.`);
			continue;
		}

		for (let offset = 0; offset < guildBirthdays.length; offset += MEMBERSHIP_FETCH_BATCH_SIZE) {
			const batch = guildBirthdays.slice(offset, offset + MEMBERSHIP_FETCH_BATCH_SIZE);
			let members;
			try {
				// Discord's member gateway accepts multiple IDs per request. An empty
				// successful result means absent; a failed request remains unknown.
				members = await guild.members.fetch({
					user: batch.map(birthday => birthday.userId),
					time: 30_000,
				});
			} catch (err) {
				unverified += batch.length;
				warn(`Could not verify ${batch.length} birthday memberships for guild ${guildId}:`, err);
				continue;
			}

			for (const birthday of batch) {
				const member = members.get(birthday.userId);
				try {
					if (member && birthday.leftAt) {
						restored += Number(await markBirthdayMemberJoined(client, guildId, birthday.userId, {
							joinedAt: member.joinedAt || now,
							now,
						}));
					} else if (!member && !birthday.leftAt) {
						left += Number(await markBirthdayMemberLeft(client, guildId, birthday.userId, { now }));
					}
				} catch (err) {
					unverified++;
					warn(`Could not update birthday membership for guild ${guildId}, user ${birthday.userId}:`, err);
				}
			}
		}
	}

	membershipReconciliationComplete = unverified === 0;
	return { left, restored, unverified };
}

async function runBirthdayPostingStage(stage, operation) {
	try {
		return await operation();
	} catch (err) {
		// The outer cron logs one failure per guild. Retain the original SQL or
		// Discord error as the cause while identifying the interrupted stage.
		throw new Error(`Birthday ${stage} failed.`, { cause: err });
	}
}

async function processBirthdayConfig(client, config) {
	const now = DateTime.now().setZone(config.timezone);

	// The global cron wakes this checker on a fixed schedule, but each guild owns its
	// local posting hour and timezone in the database. This lets one bot process many
	// servers without rewriting config files or spawning one cron job per server.
	if (!now.isValid || now.hour !== config.hour) {
		return;
	}

	const todayKey = now.toISODate();
	const stages = [
		[`upcoming reminders`, () => sendPendingUpcomingBirthdayReminders(client, config, now)],
		[`day announcements`, () => sendPendingBirthdayAnnouncements(client, config, now)],
		...(config.lastBoardPostDate !== todayKey ?
			[[`board refresh`, () => refreshBirthdayBoard(client, config, now, { scheduled: true })]] :
			[]),
	];

	for (const [stageName, operation] of stages) {
		try {
			await runBirthdayPostingStage(stageName, operation);
		} catch (err) {
			error(`Failed birthday stage (${stageName}) for guild ${config.guildId}:`, err);
		}
	}
}

async function checkBirthdays(client) {
	const configs = await getDbObjects().BirthdayConfigs.findAll();

	for (const config of configs) {
		try {
			await processBirthdayConfig(client, config);
		} catch (err) {
			error(`Failed to process birthday config for guild ${config.guildId}:`, err);
		}
	}
}

async function runBirthdayMaintenance(client) {
	// Cleanup is independent of each guild's configured posting hour. Run it on
	// a separate cron tick so it does not compete with timely birthday posts.
	// A failed member fetch could hide a timely offline rejoin. Automatic purges
	// wait until every stored membership has been verified successfully.
	if (membershipReconciliationComplete) {
		await purgeExpiredBirthdayDepartures();
	}
	await retryPendingBirthdayBoardWork(client);
}

module.exports = {
	announceNewlyStoredBirthday,
	checkBirthdays,
	markBirthdayMemberJoined,
	markBirthdayMemberLeft,
	purgeExpiredBirthdayDepartures,
	reconcileStoredBirthdayMemberships,
	removeBirthdayMembership,
	runBirthdayMaintenance,
};
