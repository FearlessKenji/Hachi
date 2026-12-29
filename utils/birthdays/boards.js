// Per-guild serialized birthday board refreshes, dirty tracking, and retired board cleanup.
const { DateTime } = require(`luxon`);
const { Op, Transaction } = require(`sequelize`);
// Read dbObjects dynamically so test fixtures that reload the registry share the live models.
function getDbObjects() {
	return require(`../../database/dbObjects.js`);
}
const { error, info, warn } = require(`../writeLog.js`);
const {
	MAX_PENDING_BOARD_WARNINGS,
	UPCOMING_BIRTHDAY_DAYS,
	buildBirthdayBoardPayload,
	getBirthdayChannelId,
	getBirthdayGuild,
	getNextBirthdayDate,
	getUpcomingBirthdayEntries,
} = require(`./parsing.js`);

const boardWorkTails = new Map();
const pendingBoardWarnings = new Map();

function warnPendingBoardUnavailable(guildId, reason) {
	if (pendingBoardWarnings.get(guildId) === reason) {
		return;
	}

	// Keep one actionable warning per guild/reason without flooding hourly retries.
	pendingBoardWarnings.delete(guildId);
	pendingBoardWarnings.set(guildId, reason);
	if (pendingBoardWarnings.size > MAX_PENDING_BOARD_WARNINGS) {
		pendingBoardWarnings.delete(pendingBoardWarnings.keys().next().value);
	}
	warn(`Birthday board refresh remains queued for guild ${guildId}: ${reason}.`);
}

function logPendingBoardRecovery(guildId) {
	if (pendingBoardWarnings.delete(guildId)) {
		info(`Birthday board refresh completed after an unavailable destination for guild ${guildId}.`);
	}
}

function serializeBirthdayBoardWork(guildId, operation) {
	// Board replacement, membership edits, and cleanup must not race for one guild.
	const previous = boardWorkTails.get(guildId) || Promise.resolve();
	const result = previous.then(operation);
	const settled = result.catch(() => null);
	boardWorkTails.set(guildId, settled);
	void settled.then(() => {
		if (boardWorkTails.get(guildId) === settled) {
			boardWorkTails.delete(guildId);
		}
	});
	return result;
}

function getBirthdayBoardRefreshAction(config, entries, existingMessage, options = {}) {
	if (!config.boardOnlyWhenUpcoming) {
		return options.inPlace && existingMessage?.edit ? `edit` : `replace`;
	}

	if (!entries.length && !options.hadBirthdayYesterday) {
		return `remove`;
	}

	if (options.inPlace && existingMessage?.edit) {
		return `edit`;
	}

	if (options.scheduled) {
		return `replace`;
	}

	return existingMessage?.edit ? `edit` : `replace`;
}

async function hadBirthdayYesterday(config, now) {
	const yesterday = now.minus({ days: 1 }).startOf(`day`);
	const birthdays = await getDbObjects().BirthdayUsers.findAll({
		attributes: [`month`, `day`],
		raw: true,
		where: { guildId: config.guildId, leftAt: null },
	});

	// Resolve dates through the same leap-day rule used for the upcoming board.
	return birthdays.some(birthday => getNextBirthdayDate(yesterday, birthday).hasSame(yesterday, `day`));
}

async function deleteBirthdayBoardMessage(message) {
	if (!message) {
		return;
	}
	try {
		await message.delete();
	} catch (err) {
		// Discord can confirm the message was already removed by another actor.
		if (Number(err?.code) !== 10008) {
			throw err;
		}
	}
}

async function deleteRetiredBirthdayBoardMessage(client, retiredMessage) {
	const guild = await getBirthdayGuild(client, retiredMessage.guildId);
	if (!guild) {
		return false;
	}
	let channel;
	try {
		channel = guild.channels.cache.get(retiredMessage.channelId) ||
			await guild.channels.fetch(retiredMessage.channelId);
	} catch (err) {
		if (Number(err?.code) !== 10003) {
			throw err;
		}
		// A confirmed deleted channel also confirms its board is gone.
		await retiredMessage.destroy();
		return true;
	}
	if (!channel?.messages?.fetch) {
		return false;
	}
	let message;
	try {
		message = await channel.messages.fetch(retiredMessage.messageId);
	} catch (err) {
		if (Number(err?.code) !== 10008) {
			throw err;
		}
	}
	await deleteBirthdayBoardMessage(message);
	await retiredMessage.destroy();
	return true;
}

async function refreshBirthdayBoardUnlocked(client, config, now, options = {}) {
	const channelId = getBirthdayChannelId(config, `board`);

	if (!channelId) {
		if (options.pending) {
			warnPendingBoardUnavailable(config.guildId, `no board channel is configured`);
		}
		return `unavailable`;
	}

	const guild = await getBirthdayGuild(client, config.guildId);

	if (!guild) {
		if (options.pending) {
			warnPendingBoardUnavailable(config.guildId, `guild is unavailable`);
		}
		return `unavailable`;
	}

	const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);

	if (!channel?.send) {
		if (options.pending) {
			warnPendingBoardUnavailable(config.guildId, `channel ${channelId} is unavailable`);
		} else {
			warn(`Skipping birthday board refresh for guild ${config.guildId}; channel ${channelId} is unavailable`);
		}
		return `unavailable`;
	}

	const entries = await getUpcomingBirthdayEntries(guild, config, { now });
	const birthdayYesterday = config.boardOnlyWhenUpcoming && !entries.length ?
		await hadBirthdayYesterday(config, now) :
		false;
	let existingMessage = null;
	if (config.boardMessageId) {
		try {
			existingMessage = await channel.messages.fetch(config.boardMessageId);
		} catch (err) {
			// Only a confirmed Discord 404 means the stored board ID can be replaced.
			// Permission, network, and rate-limit errors leave the ID intact for retry.
			if (Number(err?.code) !== 10008) {
				throw err;
			}
		}
	}
	const refreshAction = getBirthdayBoardRefreshAction(config, entries, existingMessage, {
		hadBirthdayYesterday: birthdayYesterday,
		inPlace: options.inPlace,
		scheduled: options.scheduled,
	});

	// Card changes edit the current board; the scheduled refresh posts a fresh one.
	if (refreshAction === `remove`) {
		await deleteBirthdayBoardMessage(existingMessage);

		await config.update({
			boardMessageId: null,
			...(options.scheduled ? { lastBoardPostDate: now.toISODate() } : {}),
		});
		return `removed`;
	}

	const payload = await buildBirthdayBoardPayload(guild, config, { entries, now });

	if (refreshAction === `edit`) {
		await existingMessage.edit(payload);
		return `updated`;
	}

	const message = await channel.send(payload);
	try {
		// Save the replacement and the old message's cleanup job atomically. A
		// failed send leaves the previous board visible, and a failed delete retries.
		await getDbObjects().sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, async transaction => {
			await config.update({
				boardMessageId: message.id,
				...(options.scheduled ? { lastBoardPostDate: now.toISODate() } : {}),
			}, { transaction });
			if (existingMessage) {
				await getDbObjects().BirthdayBoardRetiredMessages.create({
					guildId: config.guildId,
					channelId,
					messageId: existingMessage.id,
				}, { transaction });
			}
		});
	} catch (err) {
		await deleteBirthdayBoardMessage(message).catch(deleteError =>
			error(`Could not remove an unsaved birthday board ${message.id}:`, deleteError));
		throw err;
	}
	if (existingMessage) {
		try {
			const retired = await getDbObjects().BirthdayBoardRetiredMessages.findByPk(existingMessage.id);
			if (retired) {
				await deleteRetiredBirthdayBoardMessage(client, retired);
			}
		} catch (err) {
			warn(`Could not remove old birthday board ${existingMessage.id}; it remains queued for retry:`, err);
		}
	}

	return `posted`;
}

function refreshBirthdayBoard(client, config, now, options = {}) {
	return serializeBirthdayBoardWork(config.guildId, async () => {
		const currentConfig = await getDbObjects().BirthdayConfigs.findByPk(config.guildId);
		if (!currentConfig) {
			return `unavailable`;
		}
		if (options.scheduled && currentConfig.lastBoardPostDate === now.toISODate()) {
			return `up-to-date`;
		}
		return refreshBirthdayBoardUnlocked(client, currentConfig, now, options);
	});
}

async function markBirthdayBoardDirty(guildId, transaction) {
	// This revision is committed with membership/card changes. A process restart
	// cannot lose a board update that Discord did not confirm.
	await getDbObjects().BirthdayConfigs.increment(`boardRevision`, {
		by: 1,
		transaction,
		where: { guildId },
	});
}

function refreshPendingBirthdayBoard(client, guildId) {
	return serializeBirthdayBoardWork(guildId, async () => {
		const config = await getDbObjects().BirthdayConfigs.findByPk(guildId);
		if (!config || config.boardRevision <= config.boardPublishedRevision) {
			return true;
		}
		const revision = config.boardRevision;
		const now = DateTime.now().setZone(config.timezone);
		if (!now.isValid) {
			warnPendingBoardUnavailable(guildId, `configured timezone is invalid`);
			return false;
		}
		const outcome = await refreshBirthdayBoardUnlocked(client, config, now, { inPlace: true, pending: true });
		if (outcome === `unavailable`) {
			return false;
		}
		// A later membership change advances boardRevision again. Mark only the
		// revision actually rendered so that later work remains pending.
		await getDbObjects().BirthdayConfigs.update({ boardPublishedRevision: revision }, {
			where: { guildId, boardPublishedRevision: { [Op.lt]: revision } },
		});
		logPendingBoardRecovery(guildId);
		return true;
	});
}

async function retryPendingBirthdayBoardWork(client) {
	const [configs, retiredMessages] = await Promise.all([
		getDbObjects().BirthdayConfigs.findAll({
			attributes: [`guildId`, `boardRevision`, `boardPublishedRevision`], raw: true,
		}),
		getDbObjects().BirthdayBoardRetiredMessages.findAll(),
	]);
	for (const config of configs) {
		if (config.boardRevision <= config.boardPublishedRevision) {
			continue;
		}
		try {
			await refreshPendingBirthdayBoard(client, config.guildId);
		} catch (err) {
			warn(`Could not finish birthday board refresh for guild ${config.guildId}:`, err);
		}
	}
	for (const retiredMessage of retiredMessages) {
		try {
			await serializeBirthdayBoardWork(retiredMessage.guildId, () =>
				deleteRetiredBirthdayBoardMessage(client, retiredMessage));
		} catch (err) {
			warn(`Could not remove retired birthday board ${retiredMessage.messageId}:`, err);
		}
	}
}

async function refreshBirthdayBoardsForUser(client, userId) {
	const birthdays = await getDbObjects().BirthdayUsers.findAll({
		attributes: [`guildId`],
		raw: true,
		where: { userId, leftAt: null },
	});
	const guildIds = [...new Set(birthdays.map(birthday => birthday.guildId))];

	if (!guildIds.length) {
		return 0;
	}

	const configs = await getDbObjects().BirthdayConfigs.findAll({
		where: { guildId: { [Op.in]: guildIds } },
	});
	const results = await Promise.all(configs.map(async config => {
		const now = DateTime.now().setZone(config.timezone);

		if (!now.isValid) {
			return false;
		}

		return refreshBirthdayBoard(client, config, now).catch(err => {
			warn(`Failed to refresh birthday board after global card update for guild ${config.guildId}:`, err);
			return false;
		});
	}));

	return results.filter(outcome => outcome === `updated` || outcome === `posted`).length;
}

function isBirthdayVisibleOnBoard(birthday, now) {
	const daysAway = Math.floor(getNextBirthdayDate(now, birthday).diff(now.startOf(`day`), `days`).days);
	return daysAway >= 0 && daysAway <= UPCOMING_BIRTHDAY_DAYS;
}

async function refreshBirthdayBoardForDisplayNameChange(client, guildId, userId) {
	const config = await getDbObjects().BirthdayConfigs.findByPk(guildId);
	if (!config?.boardMessageId || !config.timezone) {
		return false;
	}
	const birthday = await getDbObjects().BirthdayUsers.findOne({
		raw: true,
		where: { guildId, userId, leftAt: null },
	});
	if (!birthday) {
		return false;
	}
	const now = DateTime.now().setZone(config.timezone);
	if (!now.isValid || !isBirthdayVisibleOnBoard(birthday, now)) {
		return false;
	}
	const outcome = await refreshBirthdayBoard(client, config, now, { inPlace: true }).catch(err => {
		warn(`Failed to refresh birthday board after display-name change in guild ${guildId}:`, err);
		return null;
	});
	return outcome === `updated` || outcome === `posted`;
}

async function refreshBirthdayBoardsForUserDisplayNameChange(client, userId) {
	const birthdays = await getDbObjects().BirthdayUsers.findAll({
		raw: true,
		where: { userId, leftAt: null },
	});
	if (!birthdays.length) {
		return 0;
	}
	const birthdayByGuild = new Map(birthdays.map(birthday => [birthday.guildId, birthday]));
	const configs = await getDbObjects().BirthdayConfigs.findAll({
		where: {
			boardMessageId: { [Op.ne]: null },
			guildId: { [Op.in]: [...birthdayByGuild.keys()] },
		},
	});
	const results = await Promise.all(configs.map(async config => {
		const birthday = birthdayByGuild.get(config.guildId);
		const now = DateTime.now().setZone(config.timezone || ``);
		if (!birthday || !now.isValid || !isBirthdayVisibleOnBoard(birthday, now)) {
			return false;
		}
		return refreshBirthdayBoard(client, config, now, { inPlace: true }).catch(err => {
			warn(`Failed to refresh birthday board after username change in guild ${config.guildId}:`, err);
			return false;
		});
	}));
	return results.filter(outcome => outcome === `updated` || outcome === `posted`).length;
}

async function refreshBirthdayBoardForMembership(client, guildId) {
	await refreshPendingBirthdayBoard(client, guildId);
}

module.exports = {
	getBirthdayBoardRefreshAction,
	markBirthdayBoardDirty,
	refreshBirthdayBoard,
	refreshBirthdayBoardForDisplayNameChange,
	refreshBirthdayBoardForMembership,
	refreshBirthdayBoardsForUser,
	refreshBirthdayBoardsForUserDisplayNameChange,
	retryPendingBirthdayBoardWork,
};
