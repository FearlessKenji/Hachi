// Shared birthday card delivery selection, reverification, transfer, and failover.
const { DateTime } = require(`luxon`);
const { Op } = require(`sequelize`);
// Read dbObjects dynamically so test fixtures that reload the registry share the live models.
function getDbObjects() {
	return require(`../../database/dbObjects.js`);
}
const { warn } = require(`../writeLog.js`);
const {
	deriveBirthdayDeliveryUrl,
	getBirthdayChannelId,
	getBirthdayDateForYear,
	getNextBirthdayDate,
	sendBirthdayMessage,
} = require(`./parsing.js`);

function compareGuildIds(left, right) {
	try {
		return BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0;
	} catch {
		return String(left).localeCompare(String(right));
	}
}

function selectBirthdayCardDeliveryGuild(card, candidates) {
	// Delivery goes to the earliest scheduled participating server. On a tie,
	// prefer the card owner, then a stable guild ID order so cron iteration order
	// cannot decide which community notifies the member.
	const ordered = [...candidates].sort((left, right) => {
		const timeDifference = left.scheduledAt.toMillis() - right.scheduledAt.toMillis();

		if (timeDifference) {
			return timeDifference;
		}

		if (left.guildId === card.guildId || right.guildId === card.guildId) {
			return left.guildId === card.guildId ? -1 : 1;
		}

		return compareGuildIds(left.guildId, right.guildId);
	});

	return ordered[0]?.guildId || null;
}

function pendingBirthdayCardDeliveryCandidates(candidates, notBefore = null, includeGuildId = null) {
	return candidates.filter(candidate =>
		candidate.lastBirthdayAnnouncementDate !== candidate.scheduledAt.toISODate() &&
		(!notBefore || candidate.scheduledAt >= notBefore || candidate.guildId === includeGuildId),
	);
}

async function getBirthdayCardDeliveryCandidates(card, { transaction } = {}) {
	const birthdays = await getDbObjects().BirthdayUsers.findAll({
		raw: true,
		transaction,
		where: { userId: card.userId, leftAt: null },
	});
	const guildIds = [...new Set(birthdays.map(birthday => birthday.guildId))];

	if (!guildIds.length) {
		return [];
	}

	const [configs, activeServers] = await Promise.all([
		getDbObjects().BirthdayConfigs.findAll({ raw: true, transaction, where: { guildId: { [Op.in]: guildIds } } }),
		getDbObjects().Servers.findAll({
			attributes: [`guildId`],
			raw: true,
			transaction,
			where: { guildId: { [Op.in]: guildIds }, leftAt: null },
		}),
	]);
	const configByGuildId = new Map(configs.map(config => [config.guildId, config]));
	const activeGuildIds = new Set(activeServers.map(server => server.guildId));

	return birthdays.flatMap(birthday => {
		const config = configByGuildId.get(birthday.guildId);

		if (!config || !activeGuildIds.has(birthday.guildId)) {
			return [];
		}

		const scheduledAt = getBirthdayDateForYear(config.timezone, card.year, birthday.month, birthday.day)
			.set({ hour: config.hour });

		if (!scheduledAt.isValid || scheduledAt.year !== card.year) {
			return [];
		}

		return [{
			guildId: birthday.guildId,
			lastBirthdayAnnouncementDate: birthday.lastBirthdayAnnouncementDate,
			scheduledAt,
		}];
	});
}

async function reverifyBirthdayCardDelivery(card, {
	excludeGuildIds = [],
	force = false,
	includeGuildId = null,
	notBefore = DateTime.now(),
	requirePendingAnnouncement = true,
	transaction = undefined,
	transferOwnership = true,
} = {}) {
	// Ownership controls who may replace or remove the shared card; delivery
	// controls which server sends its one member notification. Recalculate those
	// independently as memberships and announcement eligibility change.
	const ownershipCandidates = await getBirthdayCardDeliveryCandidates(card, { transaction });
	const remainingCandidates = ownershipCandidates.filter(candidate => !excludeGuildIds.includes(candidate.guildId));
	const deliveryCandidates = requirePendingAnnouncement ?
		pendingBirthdayCardDeliveryCandidates(remainingCandidates, notBefore, includeGuildId) :
		remainingCandidates.filter(candidate => !notBefore || candidate.scheduledAt >= notBefore);
	const currentIsEligible = deliveryCandidates.some(candidate => candidate.guildId === card.deliveryGuildId);
	let deliveryGuildId = card.deliveryGuildId;

	if (!card.notificationDeliveredAt && (force || !currentIsEligible)) {
		deliveryGuildId = selectBirthdayCardDeliveryGuild(card, deliveryCandidates);
	}
	const ownerIsEligible = ownershipCandidates.some(candidate => candidate.guildId === card.guildId && !excludeGuildIds.includes(card.guildId));
	let guildId = card.guildId;

	if (transferOwnership && !ownerIsEligible) {
		guildId = selectBirthdayCardDeliveryGuild(card, remainingCandidates);
	}

	if (card.deliveryGuildId !== deliveryGuildId || card.guildId !== guildId) {
		await card.update({ deliveryGuildId, guildId }, { transaction });
	}

	return { candidates: deliveryCandidates, deliveryGuildId, guildId };
}

async function reverifyBirthdayCardsForUser(userId, options = {}) {
	const cards = await getDbObjects().BirthdayCards.findAll({ where: { userId }, transaction: options.transaction });
	const results = [];
	for (const card of cards) {
		// SQLite transactions use one connection; keep their dependent reads and
		// writes in order so a failed card leaves the membership unchanged.
		results.push(await reverifyBirthdayCardDelivery(card, options));
	}
	return results;
}

async function reverifyBirthdayCardsForGuild(guildId, options = {}) {
	const birthdays = await getDbObjects().BirthdayUsers.findAll({
		attributes: [`userId`],
		raw: true,
		where: { guildId, leftAt: null },
	});
	const userIds = [...new Set(birthdays.map(birthday => birthday.userId))];

	if (!userIds.length) {
		return [];
	}

	const cards = await getDbObjects().BirthdayCards.findAll({ where: { userId: { [Op.in]: userIds } } });

	return Promise.all(cards.map(card => reverifyBirthdayCardDelivery(card, options)));
}

async function transferBirthdayCardsFromGuild(guildId, { transaction } = {}) {
	const cards = await getDbObjects().BirthdayCards.findAll({
		transaction,
		where: {
			[Op.or]: [
				{ guildId },
				{ deliveryGuildId: guildId },
			],
		},
	});

	const results = [];
	for (const card of cards) {
		results.push(await reverifyBirthdayCardDelivery(card, {
			excludeGuildIds: [guildId],
			force: true,
			transaction,
		}));
	}
	return results;
}

async function failOverBirthdayCardNotification(client, card, failedGuildId, now) {
	// Record each candidate before trying it. A future-hour candidate will send
	// on its own schedule; an eligible current-hour candidate gets a separate
	// card message because its day announcement may already have been posted.
	const deliveryUrl = card.deliveryUrl || deriveBirthdayDeliveryUrl(card.url);

	if (!deliveryUrl) {
		warn(`Birthday card ${card.id} has no valid delivery URL; fallback notification skipped.`);
		return;
	}

	const candidates = (await getBirthdayCardDeliveryCandidates(card))
		.filter(candidate => candidate.guildId !== failedGuildId && candidate.scheduledAt >= now.startOf(`hour`));
	const remaining = [...candidates];

	while (remaining.length) {
		const nextGuildId = selectBirthdayCardDeliveryGuild(card, remaining);
		const nextCandidate = remaining.find(candidate => candidate.guildId === nextGuildId);

		await card.update({ deliveryGuildId: nextGuildId });

		if (nextCandidate.scheduledAt > now) {
			return;
		}

		// A tied server may already have posted without notifying. A separate
		// card message makes the fallback independent of cron iteration order.
		const config = await getDbObjects().BirthdayConfigs.findByPk(nextGuildId);

		try {
			const sent = await sendBirthdayMessage(client, config, getBirthdayChannelId(config, `day`), {
				allowedMentions: { roles: [], users: [card.userId] },
				content: `<@${card.userId}> Your birthday card: ${deliveryUrl}`,
			});

			if (sent) {
				await card.update({ notificationDeliveredAt: new Date() });
				return;
			}
		} catch (err) {
			warn(`Fallback birthday card delivery failed for guild ${nextGuildId}:`, err);
		}

		remaining.splice(remaining.findIndex(candidate => candidate.guildId === nextGuildId), 1);
	}

	await card.update({ deliveryGuildId: null });
}

function shouldSendLateBirthdayCard(card, birthday, now) {
	return !card.notificationDeliveredAt &&
		!card.deliveryGuildId &&
		card.year === now.year &&
		birthday.lastBirthdayAnnouncementDate === now.toISODate() &&
		getNextBirthdayDate(now, birthday).toISODate() === now.toISODate();
}

async function sendLateBirthdayCard(client, card, guildId) {
	if (card.notificationDeliveredAt || card.deliveryGuildId) {
		return false;
	}

	const [config, birthday] = await Promise.all([
		getDbObjects().BirthdayConfigs.findByPk(guildId),
		getDbObjects().BirthdayUsers.findOne({ raw: true, where: { guildId, userId: card.userId, leftAt: null } }),
	]);

	if (!config || !birthday) {
		return false;
	}

	const now = DateTime.now().setZone(config.timezone);
	const deliveryUrl = card.deliveryUrl || deriveBirthdayDeliveryUrl(card.url);

	if (!now.isValid || !deliveryUrl || !shouldSendLateBirthdayCard(card, birthday, now)) {
		return false;
	}

	const sent = await sendBirthdayMessage(client, config, getBirthdayChannelId(config, `day`), {
		allowedMentions: { roles: [], users: [card.userId] },
		content: `<@${card.userId}> Your birthday card: ${deliveryUrl}`,
	});

	if (sent) {
		await card.update({ deliveryGuildId: guildId, notificationDeliveredAt: new Date() });
	}

	return sent;
}

module.exports = {
	failOverBirthdayCardNotification,
	pendingBirthdayCardDeliveryCandidates,
	reverifyBirthdayCardDelivery,
	reverifyBirthdayCardsForGuild,
	reverifyBirthdayCardsForUser,
	selectBirthdayCardDeliveryGuild,
	sendLateBirthdayCard,
	shouldSendLateBirthdayCard,
	transferBirthdayCardsFromGuild,
};
