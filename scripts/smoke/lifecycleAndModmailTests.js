// Smoke tests for server lifecycle cleanup, birthday retention, Modmail, and patch-note delivery.
const { Buffer } = require(`node:buffer`);
const fs = require(`node:fs`);
const Module = require(`node:module`);
const os = require(`node:os`);
const path = require(`node:path`);
const {
	assert,
	requireFresh,
	resolveProject,
	restoreEnvValue,
} = require(`./harness.js`);

async function validateServerCleanupDependencyOrder() {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-server-cleanup-`));
	const databasePath = path.join(tempDir, `cleanup.sqlite`);
	const registryPath = resolveProject(`database`, `dbObjects.js`);
	const birthdayPath = resolveProject(`utils`, `birthdays.js`);
	const lifecyclePath = resolveProject(`utils`, `serverLifecycle.js`);
	const liveRegistry = require(registryPath);
	const originalRegistry = { ...liveRegistry };
	const originalEncryptionMode = process.env.HACHI_DB_ENCRYPTION;
	const originalKey = process.env.HACHI_DB_KEY;
	const originalKeyFile = process.env.HACHI_DB_KEY_FILE;
	const originalFileOperations = {
		lstat: fs.promises.lstat,
		mkdir: fs.promises.mkdir,
		readdir: fs.promises.readdir,
		rename: fs.promises.rename,
		rm: fs.promises.rm,
	};
	let isolatedRegistry;
	let evidenceLocation = `original`;
	let pendingDirectoryExists = false;
	let renameFailure = true;
	let purgeFailure = true;

	try {
		process.env.HACHI_DB_ENCRYPTION = `active`;
		process.env.HACHI_DB_KEY = `smoke-server-cleanup-${Date.now()}`;
		delete process.env.HACHI_DB_KEY_FILE;
		// Load the real model registry and all its foreign keys, changing only its
		// SQLite storage path to this disposable encrypted database.
		const fixtureModule = new Module(registryPath, module);
		fixtureModule.filename = registryPath;
		fixtureModule.paths = Module._nodeModulePaths(path.dirname(registryPath));
		const moduleRequire = fixtureModule.require.bind(fixtureModule);
		fixtureModule.require = request => {
			if (request !== `path`) {
				return moduleRequire(request);
			}
			const fixturePath = Object.create(path);
			fixturePath.join = (...parts) => {
				if (parts.at(-1) === `database.sqlite`) {
					return databasePath;
				}
				return path.join(...parts);
			};
			return fixturePath;
		};
		fixtureModule._compile(fs.readFileSync(registryPath, `utf8`), registryPath);
		isolatedRegistry = fixtureModule.exports;
		assert(isolatedRegistry.sequelize.options.storage === databasePath,
			`Server cleanup fixture did not isolate its database path.`);
		Object.assign(liveRegistry, isolatedRegistry);
		await isolatedRegistry.sequelize.sync();
		const expiredGuildId = `smoke-expired-guild`;
		const retainedGuildId = `smoke-retained-guild`;
		const now = new Date(`2026-11-08T12:00:00.000Z`);
		const leftAt = new Date(`2026-10-01T12:00:00.000Z`);
		await isolatedRegistry.Servers.bulkCreate([
			{ guildId: expiredGuildId, leftAt },
			{ guildId: retainedGuildId },
		]);
		await isolatedRegistry.BirthdayConfigs.bulkCreate([
			{ guildId: expiredGuildId, channelId: `old-board`, hour: 12, timezone: `UTC` },
			{ guildId: retainedGuildId, channelId: `new-board`, hour: 12, timezone: `UTC` },
		]);
		await isolatedRegistry.BirthdayUsers.bulkCreate([
			{ guildId: expiredGuildId, userId: `orphan`, month: 12, day: 1 },
			{ guildId: expiredGuildId, userId: `shared`, month: 12, day: 1 },
			{ guildId: retainedGuildId, userId: `shared`, month: 12, day: 1 },
		]);
		for (const userId of [`orphan`, `shared`]) {
			await isolatedRegistry.BirthdayCards.create({
				guildId: expiredGuildId, userId, year: 2026,
				url: `https://recocards.com/card/${userId}`, createdAt: now,
			});
		}
		await isolatedRegistry.BirthdayCards.bulkCreate([
			{
				guildId: expiredGuildId, userId: `legacy-orphan`, year: 2026,
				url: `https://recocards.com/card/legacy-orphan`, createdAt: now,
			},
			{
				guildId: null, deliveryGuildId: expiredGuildId, userId: `delivery-orphan`, year: 2026,
				url: `https://recocards.com/card/delivery-orphan`, createdAt: now,
			},
		]);
		const streamChannel = await isolatedRegistry.Channels.create({
			guildId: expiredGuildId, channelName: `smoke_streamer`, twitchNotif: true, kickNotif: true,
		});
		await isolatedRegistry.StreamChannelIdentities.create({
			channelId: streamChannel.id, provider: `twitch`, providerUserId: `streamer-id`, currentName: `smoke_streamer`,
		});
		await isolatedRegistry.PendingStreamVods.create({
			channelId: streamChannel.id, provider: `twitch`, discordChannelId: `alerts`,
			messageId: `old-alert`, endedAt: now,
		});
		await isolatedRegistry.KickLiveSessions.create({ channelId: streamChannel.id, messageId: `kick-alert`, startTime: now });
		await isolatedRegistry.AnnouncementDeliveryProgress.create({ guildId: expiredGuildId, progressJson: `{}` });
		await isolatedRegistry.LinkConfigs.create({ guildId: expiredGuildId });
		await isolatedRegistry.LinkFixRules.create({
			guildId: expiredGuildId, sourceDomain: `example.com`, targetDomain: `embed.example.com`, createdAt: now,
		});
		await isolatedRegistry.LinkBlockRules.create({ guildId: expiredGuildId, domain: `blocked.example`, createdAt: now });
		await isolatedRegistry.TwitchVerificationPanels.create({ guildId: expiredGuildId, channelId: `panel-channel` });
		await isolatedRegistry.ModmailTickets.create({
			guildId: expiredGuildId, ticketNumber: 1, openerId: `member`, openedAt: now,
		});
		const reactionPanel = await isolatedRegistry.ReactionRoleMessages.create({
			guildId: expiredGuildId, channelId: `role-channel`, messageId: `role-panel`, title: `Roles`, description: `Choose`,
		});
		await isolatedRegistry.ReactionRoleItems.create({
			guildId: expiredGuildId, reactionRoleMessageId: reactionPanel.id, roleId: `role`, label: `Role`,
		});
		const incident = await isolatedRegistry.RaidIncidents.create({
			guildId: expiredGuildId, triggerType: `joins`, startedAt: now,
		});
		await isolatedRegistry.RaidIncidentUsers.create({ incidentId: incident.id, guildId: expiredGuildId, userId: `member` });
		await isolatedRegistry.RaidIncidentMessages.create({
			incidentId: incident.id, guildId: expiredGuildId, messageId: `raid-message`,
			channelId: `raid-channel`, userId: `member`, createdAt: now,
		});
		await isolatedRegistry.RaidIncidentFiles.create({
			incidentId: incident.id, guildId: expiredGuildId, messageId: `raid-message`,
			attachmentId: `attachment`, filename: `evidence.txt`,
		});
		delete require.cache[require.resolve(birthdayPath)];
		const lifecycle = requireFresh(`utils`, `serverLifecycle.js`);
		const evidenceRoot = resolveProject(`data`, `evidence`);
		const pendingRoot = path.resolve(evidenceRoot, `.pending-delete`);
		const originalEvidencePath = path.resolve(evidenceRoot, expiredGuildId);
		const stagedEvidencePath = path.resolve(pendingRoot, expiredGuildId);
		const directoryStats = { isDirectory: () => true, isSymbolicLink: () => false };
		const missingDirectory = () => {
			const err = new Error(`Directory missing in isolated evidence fixture.`);
			err.code = `ENOENT`;
			throw err;
		};
		Reflect.set(fs.promises, `lstat`, async target => {
			if (target === evidenceRoot) {
				return directoryStats;
			}
			if (target === pendingRoot) {
				return pendingDirectoryExists ? directoryStats : missingDirectory();
			}
			if (target === originalEvidencePath) {
				return evidenceLocation === `original` ? directoryStats : missingDirectory();
			}
			if (target === stagedEvidencePath) {
				return evidenceLocation === `staged` ? directoryStats : missingDirectory();
			}
			return originalFileOperations.lstat(target);
		});
		Reflect.set(fs.promises, `mkdir`, async (target, options) => {
			if (target === pendingRoot) {
				pendingDirectoryExists = true;
				return;
			}
			return originalFileOperations.mkdir(target, options);
		});
		Reflect.set(fs.promises, `rename`, async (source, destination) => {
			if (source === originalEvidencePath && destination === stagedEvidencePath) {
				if (renameFailure) {
					throw new Error(`simulated evidence staging failure`);
				}
				evidenceLocation = `staged`;
				return;
			}
			if (source === stagedEvidencePath && destination === originalEvidencePath) {
				evidenceLocation = `original`;
				return;
			}
			return originalFileOperations.rename(source, destination);
		});
		Reflect.set(fs.promises, `readdir`, async (target, options) => {
			if (target === pendingRoot) {
				return evidenceLocation === `staged` ?
					[{ name: expiredGuildId, isDirectory: () => true }] :
					[];
			}
			return originalFileOperations.readdir(target, options);
		});
		Reflect.set(fs.promises, `rm`, async (target, options) => {
			if (target === stagedEvidencePath) {
				if (purgeFailure) {
					throw new Error(`simulated staged evidence purge failure`);
				}
				evidenceLocation = `removed`;
				return;
			}
			return originalFileOperations.rm(target, options);
		});
		let failed = false;
		try {
			await lifecycle.deleteExpiredLeftServers({ now });
		} catch (err) {
			failed = err.message === `simulated evidence staging failure`;
		}
		assert(failed && evidenceLocation === `original` && await isolatedRegistry.Servers.findByPk(expiredGuildId) &&
			await isolatedRegistry.BirthdayCards.count({ where: { userId: `orphan` } }) === 1 &&
			await isolatedRegistry.Channels.count({ where: { guildId: expiredGuildId } }) === 1,
		`Failed evidence staging did not roll back dependent rows and keep the master server ID.`);
		renameFailure = false;
		const removed = await lifecycle.deleteExpiredLeftServers({ now });
		assert(removed.deleted === 1 && !await isolatedRegistry.Servers.findByPk(expiredGuildId) &&
			await isolatedRegistry.Servers.findByPk(retainedGuildId) && evidenceLocation === `staged`,
		`Expired server cleanup did not remove only the departed master row.`);
		purgeFailure = false;
		await lifecycle.reconcileServerRows({
			guilds: { cache: new Map([[retainedGuildId, { id: retainedGuildId, name: `Retained guild` }]]) },
		}, { now });
		assert(evidenceLocation === `removed`, `Startup did not finish purging staged evidence after a committed deletion.`);
		assert(await isolatedRegistry.BirthdayCards.count({ where: { userId: [`orphan`, `legacy-orphan`, `delivery-orphan`] } }) === 0 &&
			(await isolatedRegistry.BirthdayCards.findOne({ where: { userId: `shared` } })).guildId === retainedGuildId &&
			await isolatedRegistry.LinkFixRules.count({ where: { guildId: expiredGuildId } }) === 0 &&
			await isolatedRegistry.ReactionRoleItems.count({ where: { guildId: expiredGuildId } }) === 0 &&
			await isolatedRegistry.PendingStreamVods.count({ where: { channelId: streamChannel.id } }) === 0,
		`Server cleanup left dependent rows behind or deleted a shared birthday card.`);

		await isolatedRegistry.Servers.create({ guildId: `smoke-rejoined-guild`, leftAt });
		await isolatedRegistry.LinkConfigs.create({ guildId: `smoke-rejoined-guild` });
		const originalFindAll = isolatedRegistry.Servers.findAll;
		Reflect.set(isolatedRegistry.Servers, `findAll`, async function findAllWithRejoin(options) {
			const rows = await originalFindAll.call(this, options);
			if (!options?.transaction && Array.isArray(rows) &&
				rows.some(row => row.guildId === `smoke-rejoined-guild`)) {
				await isolatedRegistry.Servers.update({ leftAt: null }, { where: { guildId: `smoke-rejoined-guild` } });
			}
			return rows;
		});
		try {
			const rejoined = await lifecycle.deleteExpiredLeftServers({ now });
			assert(rejoined.deleted === 0 && await isolatedRegistry.Servers.findByPk(`smoke-rejoined-guild`) &&
				await isolatedRegistry.LinkConfigs.findByPk(`smoke-rejoined-guild`),
			`A guild that rejoined before the cleanup transaction lost its master or child row.`);
		} finally {
			Reflect.set(isolatedRegistry.Servers, `findAll`, originalFindAll);
		}
		const leavingGuildId = `smoke-leaving-guild`;
		await isolatedRegistry.Servers.create({ guildId: leavingGuildId });
		await isolatedRegistry.BirthdayConfigs.create({
			guildId: leavingGuildId, channelId: `leaving-board`, hour: 12, timezone: `UTC`,
		});
		await isolatedRegistry.BirthdayUsers.bulkCreate([
			{ guildId: leavingGuildId, userId: `transfer-test`, month: 12, day: 1 },
			{ guildId: retainedGuildId, userId: `transfer-test`, month: 12, day: 1 },
		]);
		await isolatedRegistry.BirthdayCards.create({
			guildId: leavingGuildId, userId: `transfer-test`, year: 2026,
			url: `https://recocards.com/card/transfer-test`, createdAt: now,
		});
		const previousCardUpdate = isolatedRegistry.BirthdayCards.prototype.update;
		Reflect.set(isolatedRegistry.BirthdayCards.prototype, `update`, async () => {
			throw new Error(`simulated server card transfer failure`);
		});
		let leaveFailed = false;
		try {
			await lifecycle.markServerLeft({ id: leavingGuildId, name: `Leaving guild` }, { now });
		} catch (err) {
			leaveFailed = err.message === `simulated server card transfer failure`;
		} finally {
			Reflect.set(isolatedRegistry.BirthdayCards.prototype, `update`, previousCardUpdate);
		}
		assert(leaveFailed && !(await isolatedRegistry.Servers.findByPk(leavingGuildId)).leftAt &&
			(await isolatedRegistry.BirthdayCards.findOne({ where: { userId: `transfer-test` } })).guildId === leavingGuildId,
		`A failed server leave card transfer committed the leave timestamp or changed card ownership.`);
	} finally {
		for (const [operation, originalOperation] of Object.entries(originalFileOperations)) {
			Reflect.set(fs.promises, operation, originalOperation);
		}
		Object.assign(liveRegistry, originalRegistry);
		delete require.cache[require.resolve(birthdayPath)];
		delete require.cache[require.resolve(lifecyclePath)];
		if (isolatedRegistry?.sequelize) {
			await isolatedRegistry.sequelize.close().catch(() => null);
		}
		restoreEnvValue(`HACHI_DB_ENCRYPTION`, originalEncryptionMode);
		restoreEnvValue(`HACHI_DB_KEY`, originalKey);
		restoreEnvValue(`HACHI_DB_KEY_FILE`, originalKeyFile);
		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateBirthdayMemberRetention() {
	const Sequelize = require(`sequelize`);
	const dialectModule = requireFresh(`database`, `sqlcipherSqlite3.js`);
	const dbObjects = require(resolveProject(`database`, `dbObjects.js`));
	const { ensureBirthdayMemberLeaveColumn } = requireFresh(`database`, `dbInit.js`);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-birthday-retention-`));
	const dbPath = path.join(tempDir, `birthdays.sqlite`);
	const original = Object.fromEntries([
		`BirthdayBoardRetiredMessages`, `BirthdayCards`, `BirthdayConfigs`, `BirthdayUsers`, `Servers`, `sequelize`,
	].map(key => [key, dbObjects[key]]));
	const previousKey = process.env.HACHI_DB_KEY;
	const previousKeyFile = process.env.HACHI_DB_KEY_FILE;
	const birthdayPath = resolveProject(`utils`, `birthdays.js`);
	let database = null;

	try {
		process.env.HACHI_DB_KEY = `smoke-birthday-retention-${Date.now()}`;
		delete process.env.HACHI_DB_KEY_FILE;
		database = new Sequelize(`database`, ``, ``, {
			dialect: `sqlite`,
			dialectModule,
			logging: false,
			storage: dbPath,
		});
		for (const [key, fileName] of [
			[`Servers`, `servers.js`],
			[`BirthdayUsers`, `birthdayUsers.js`],
			[`BirthdayConfigs`, `birthdayConfigs.js`],
			[`BirthdayBoardRetiredMessages`, `birthdayBoardRetiredMessages.js`],
			[`BirthdayCards`, `birthdayCards.js`],
		]) {
			dbObjects[key] = require(resolveProject(`database`, `models`, fileName))(database, Sequelize.DataTypes);
		}
		dbObjects.sequelize = database;
		await database.query(`CREATE TABLE birthdayUsers (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			guildId VARCHAR(255) NOT NULL,
			userId VARCHAR(255) NOT NULL,
			month INTEGER NOT NULL,
			day INTEGER NOT NULL,
			lastUpcomingReminderDate VARCHAR(255),
			lastBirthdayAnnouncementDate VARCHAR(255)
		)`);
		await ensureBirthdayMemberLeaveColumn(database);
		await database.sync();
		assert((await database.getQueryInterface().describeTable(`birthdayUsers`)).leftAt,
			`Birthday membership retention column was not created.`);
		assert((await database.getQueryInterface().showIndex(`birthdayUsers`))
			.some(index => index.name === `birthdayUsersLeftAt`),
		`Birthday membership retention index was not created.`);
		const birthdays = requireFresh(`utils`, `birthdays.js`);
		const { DateTime } = require(`luxon`);
		const client = { guilds: { cache: new Map(), fetch: async () => null } };
		const userId = `birthday-member`;
		const year = new Date().getUTCFullYear() + 1;
		const boardGuild = {
			members: { cache: new Map([[userId, { displayName: `Birthday member` }]]) },
		};
		const boardNow = DateTime.fromISO(`${year}-11-20T12:00:00`, { zone: `UTC` });

		await dbObjects.Servers.bulkCreate([{ guildId: `first` }, { guildId: `second` }]);
		await dbObjects.BirthdayConfigs.bulkCreate([
			{ guildId: `first`, channelId: `board-first`, hour: 12, timezone: `UTC` },
			{ guildId: `second`, channelId: `board-second`, hour: 13, timezone: `UTC` },
		]);
		await dbObjects.BirthdayUsers.bulkCreate([
			{ guildId: `first`, userId, month: 12, day: 1 },
			{ guildId: `second`, userId, month: 12, day: 1 },
		]);
		await dbObjects.BirthdayCards.create({
			createdAt: new Date(),
			guildId: `first`,
			userId,
			year,
			url: `https://recocards.com/card/test`,
		});
		const firstLeave = new Date(`2026-11-01T12:00:00.000Z`);
		const originalCardUpdate = dbObjects.BirthdayCards.prototype.update;
		dbObjects.BirthdayCards.prototype.update = async () => {
			throw new Error(`simulated card transfer failure`);
		};
		let cardTransferFailed = false;
		try {
			await birthdays.markBirthdayMemberLeft(client, `first`, userId, { now: firstLeave });
		} catch (err) {
			cardTransferFailed = err.message === `simulated card transfer failure`;
		} finally {
			Reflect.set(dbObjects.BirthdayCards.prototype, `update`, originalCardUpdate);
		}
		assert(cardTransferFailed &&
			!(await dbObjects.BirthdayUsers.findOne({ where: { guildId: `first`, userId } })).leftAt &&
			(await dbObjects.BirthdayConfigs.findByPk(`first`)).boardRevision === 0,
		`A failed birthday-card transfer committed the departure or board revision.`);

		assert(await birthdays.markBirthdayMemberLeft(client, `first`, userId, { now: firstLeave }),
			`Leaving a server did not retain its birthday with a timestamp.`);
		assert((await dbObjects.BirthdayUsers.findOne({ where: { guildId: `first`, userId } })).leftAt,
			`Departed birthday was deleted before its grace period.`);
		assert((await dbObjects.BirthdayCards.findOne({ where: { userId, year } })).guildId === `second`,
			`Global card ownership did not transfer to the remaining server.`);
		const pendingBoard = await dbObjects.BirthdayConfigs.findByPk(`first`);
		assert(pendingBoard.boardRevision === 1 && pendingBoard.boardPublishedRevision === 0,
			`An unavailable Discord board did not retain its retryable membership revision.`);
		const boardMessages = new Map();
		let boardSendFails = true;
		let oldBoardDeleteFails = true;
		const boardChannel = {
			messages: { fetch: async messageId => boardMessages.get(messageId) || null },
			send: async () => {
				if (boardSendFails) {
					throw new Error(`simulated board send failure`);
				}
				const message = {
					id: `birthday-board-${boardMessages.size + 1}`,
					edit: async () => null,
					delete: async () => {
						if (oldBoardDeleteFails) {
							throw new Error(`simulated old board deletion failure`);
						}
						boardMessages.delete(message.id);
					},
				};
				boardMessages.set(message.id, message);
				return message;
			},
		};
		client.guilds.cache.set(`first`, {
			id: `first`, name: `First guild`,
			channels: { cache: new Map([[`board-first`, boardChannel]]), fetch: async () => boardChannel },
			members: { cache: new Map() },
		});
		await birthdays.retryPendingBirthdayBoardWork(client);
		assert((await dbObjects.BirthdayConfigs.findByPk(`first`)).boardPublishedRevision === 0,
			`A failed board send incorrectly cleared its pending revision.`);
		boardSendFails = false;
		await birthdays.retryPendingBirthdayBoardWork(client);
		const firstBoardConfig = await dbObjects.BirthdayConfigs.findByPk(`first`);
		assert(firstBoardConfig.boardPublishedRevision === firstBoardConfig.boardRevision &&
			firstBoardConfig.boardMessageId === `birthday-board-1`,
		`A successful board retry did not publish the pending revision.`);
		boardSendFails = true;
		let replacementFailed = false;
		try {
			await birthdays.refreshBirthdayBoard(client, firstBoardConfig, boardNow, { scheduled: true });
		} catch (err) {
			replacementFailed = err.message === `simulated board send failure`;
		}
		assert(replacementFailed && boardMessages.has(`birthday-board-1`) &&
			(await dbObjects.BirthdayConfigs.findByPk(`first`)).boardMessageId === `birthday-board-1`,
		`A failed scheduled board replacement removed the current board.`);
		boardSendFails = false;
		await birthdays.refreshBirthdayBoard(client, firstBoardConfig, boardNow, { scheduled: true });
		assert((await dbObjects.BirthdayConfigs.findByPk(`first`)).boardMessageId === `birthday-board-2` &&
			await dbObjects.BirthdayBoardRetiredMessages.count({ where: { guildId: `first` } }) === 1,
		`A replacement board was not saved before queuing failed old-board deletion.`);
		oldBoardDeleteFails = false;
		await birthdays.retryPendingBirthdayBoardWork(client);
		assert(await dbObjects.BirthdayBoardRetiredMessages.count({ where: { guildId: `first` } }) === 0 &&
			!boardMessages.has(`birthday-board-1`),
		`Retired birthday board cleanup did not retry after a deletion failure.`);
		client.guilds.cache.delete(`first`);
		assert((await birthdays.getUpcomingBirthdayEntries(boardGuild, {
			guildId: `first`, timezone: `UTC`,
		}, { now: boardNow })).length === 0,
		`A departed member remained on the server's upcoming birthday board.`);
		assert(await birthdays.markBirthdayMemberJoined(client, `first`, userId, {
			joinedAt: new Date(`2026-11-03T12:00:00.000Z`),
			now: new Date(`2026-11-10T12:00:00.000Z`),
		}), `A timely rejoin did not restore the saved birthday.`);
		assert(!(await dbObjects.BirthdayUsers.findOne({ where: { guildId: `first`, userId } })).leftAt,
			`A restored birthday still appeared departed.`);
		assert((await birthdays.getUpcomingBirthdayEntries(boardGuild, {
			guildId: `first`, timezone: `UTC`,
		}, { now: boardNow })).length === 1,
		`A timely rejoin did not restore the upcoming birthday board entry.`);
		await birthdays.markBirthdayMemberLeft(client, `first`, userId, {
			now: new Date(`2026-11-04T12:00:00.000Z`),
		});
		await birthdays.markBirthdayMemberLeft(client, `second`, userId, {
			now: new Date(`2026-11-05T12:00:00.000Z`),
		});
		await birthdays.purgeExpiredBirthdayDepartures({ now: new Date(`2026-11-11T12:00:00.000Z`) });
		assert(await dbObjects.BirthdayCards.count({ where: { userId, year } }) === 1,
			`A shared card was removed while another server's grace period remained.`);
		await birthdays.purgeExpiredBirthdayDepartures({ now: new Date(`2026-11-12T12:00:00.000Z`) });
		assert(await dbObjects.BirthdayUsers.count({ where: { userId } }) === 0,
			`Expired server-scoped birthdays were retained.`);
		assert(await dbObjects.BirthdayCards.count({ where: { userId, year } }) === 0,
			`The orphaned global card survived the last server's grace period.`);
		await dbObjects.BirthdayUsers.create({ guildId: `first`, userId: `late-member`, month: 12, day: 1 });
		await dbObjects.BirthdayCards.create({
			createdAt: new Date(),
			guildId: `first`,
			userId: `late-member`,
			year,
			url: `https://recocards.com/card/late`,
		});
		await birthdays.markBirthdayMemberLeft(client, `first`, `late-member`, {
			now: new Date(`2026-11-01T12:00:00.000Z`),
		});
		assert(!await birthdays.markBirthdayMemberJoined(client, `first`, `late-member`, {
			joinedAt: new Date(`2026-11-09T12:00:00.000Z`),
			now: new Date(`2026-11-09T12:00:00.000Z`),
		}), `A rejoin after seven days restored expired birthday data.`);
		assert(await dbObjects.BirthdayUsers.count({ where: { userId: `late-member` } }) === 0 &&
			await dbObjects.BirthdayCards.count({ where: { userId: `late-member` } }) === 0,
		`A late rejoin left expired birthday or card data behind.`);

		const batchUserIds = Array.from({ length: 110 }, (_, index) => `batch-member-${index}`);
		await dbObjects.BirthdayUsers.bulkCreate(batchUserIds.map(batchUserId => ({
			guildId: `first`, userId: batchUserId, month: 12, day: 1,
		})));
		const fetchSizes = [];
		client.guilds.cache.set(`first`, {
			channels: { cache: new Map(), fetch: async () => null },
			members: {
				cache: new Map(),
				fetch: async ({ user: userIds }) => {
					fetchSizes.push(userIds.length);
					return new Map(userIds.filter(id => id !== batchUserIds[0]).map(id => [id, { id, joinedAt: new Date() }]));
				},
			},
		});
		const verified = await birthdays.reconcileStoredBirthdayMemberships(client);
		assert(fetchSizes.join(`,`) === `100,10` && verified.left === 1 && verified.unverified === 0,
			`Birthday membership reconciliation did not batch requests or mark a confirmed absence.`);
		assert((await dbObjects.BirthdayUsers.findOne({ where: { guildId: `first`, userId: batchUserIds[0] } })).leftAt,
			`A confirmed absent birthday member was not suspended.`);
		client.guilds.cache.get(`first`).members.fetch = async () => {
			throw new Error(`temporary member gateway failure`);
		};
		const unverified = await birthdays.reconcileStoredBirthdayMemberships(client);
		assert(unverified.unverified === 110 &&
			!(await dbObjects.BirthdayUsers.findOne({ where: { guildId: `first`, userId: batchUserIds[1] } })).leftAt,
		`A failed member batch was treated as proof of departure.`);
	} finally {
		Object.assign(dbObjects, original);
		delete require.cache[require.resolve(birthdayPath)];
		if (database) {
			await database.close().catch(() => null);
		}
		restoreEnvValue(`HACHI_DB_KEY`, previousKey);
		restoreEnvValue(`HACHI_DB_KEY_FILE`, previousKeyFile);
		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

function validateModmailContracts() {
	const command = requireFresh(`commands`, `globalCommands`, `admin`, `modmail.js`);
	const { buildEntryPanel, getRoleIds, ticketName } = requireFresh(`utils`, `modmail.js`);
	const commandJson = command.data.toJSON();
	const panel = buildEntryPanel();
	const embed = panel.embeds[0].toJSON();
	const button = panel.components[0].components[0].toJSON();
	const roles = getRoleIds({
		allowedRoleIdsJson: JSON.stringify([`allowed`, `shared`]),
		pingRoleIdsJson: JSON.stringify([`ping`, `shared`]),
	});

	assert(commandJson.name === `modmail`, `Modmail command name is invalid.`);
	assert(commandJson.options.some(option => option.name === `setup`), `Modmail setup subcommand is missing.`);
	assert(commandJson.options.some(option => option.name === `status`), `Modmail status subcommand is missing.`);
	assert(embed.title === `Modmail`, `Modmail entry panel title changed unexpectedly.`);
	assert(embed.description === `To create a ticket, press 📩`, `Modmail entry panel description changed unexpectedly.`);
	assert(embed.footer?.text === `A moderator will respond when available.`, `Modmail entry panel footer changed unexpectedly.`);
	assert(button.custom_id === `modmail:create`, `Modmail create-ticket button is not persistently routable.`);
	assert(ticketName(1) === `ticket-0001`, `Modmail ticket numbering format is invalid.`);
	assert(roles.effectiveRoleIds.join(`,`) === `allowed,shared,ping`, `Ping roles were not merged into effective Modmail access.`);
}

async function validateModmailCreateConfirmation() {
	const { MessageFlags } = require(`discord.js`);
	const { ModmailConfigs, ModmailTickets, sequelize } = require(resolveProject(`database`, `dbObjects.js`));
	const modmailCommand = requireFresh(`commands`, `globalCommands`, `admin`, `modmail.js`);
	const original = {
		findConfig: ModmailConfigs.findByPk,
		findOne: ModmailTickets.findOne,
		createTicketRow: ModmailTickets.create,
		transaction: sequelize.transaction,
	};
	const guildId = `modmail-confirm-guild`;
	let config = {
		guildId,
		ticketCategoryId: `cat-1`,
		nextTicketNumber: 12,
		pingRoleIdsJson: JSON.stringify([`mod-role`]),
		allowedRoleIdsJson: JSON.stringify([]),
		increment: async () => { config.nextTicketNumber += 1; },
	};
	let openTicket = null;
	const createdChannels = [];
	const sentWelcomeMessages = [];
	const existingChannels = new Map([[`existing-ticket-chan`, { id: `existing-ticket-chan` }]]);
	const guild = {
		id: guildId,
		roles: { everyone: { id: guildId } },
		members: { me: { id: `bot-id` } },
		channels: {
			cache: existingChannels,
			fetch: async id => existingChannels.get(id) || null,
			create: async options => {
				const created = {
					id: `new-ticket-channel`,
					toString: () => `<#new-ticket-channel>`,
					send: async payload => { sentWelcomeMessages.push(payload); },
					delete: async () => null,
				};
				createdChannels.push(options);
				return created;
			},
		},
	};
	const makeInteraction = customId => {
		const calls = { deferredUpdate: false, edits: [], replies: [], updates: [] };
		return {
			calls,
			customId,
			guild,
			user: { id: `member-1`, tag: `Member#0001` },
			deferUpdate: async () => { calls.deferredUpdate = true; },
			editReply: async payload => { calls.edits.push(payload); },
			reply: async payload => { calls.replies.push(payload); },
			update: async payload => { calls.updates.push(payload); },
		};
	};

	try {
		ModmailConfigs.findByPk = async () => config;
		ModmailTickets.findOne = async () => openTicket;
		ModmailTickets.create = async values => {
			const row = {
				id: 99,
				...values,
				update: async patch => Object.assign(row, patch),
				destroy: async () => null,
			};
			return row;
		};
		sequelize.transaction = async (_options, task) => task({});

		// 1. With ping roles configured, prompt mentions pinging the mod team.
		const pingPrompt = makeInteraction(`modmail:create`);
		await modmailCommand.handleComponent(pingPrompt);
		const pingReply = pingPrompt.calls.replies[0];
		const pingButtons = pingReply?.components?.[0]?.toJSON?.()?.components || [];
		assert(pingReply?.flags === MessageFlags.Ephemeral &&
			/ping the mod team/iu.test(pingReply.content) &&
			pingButtons.map(btn => btn.custom_id).join(`,`) === `modmail:create-confirm,modmail:create-cancel` &&
			createdChannels.length === 0,
		`Modmail create button did not show an ephemeral ping confirmation before opening a ticket.`);

		// 2. Without ping roles configured, prompt omits any mention of pinging.
		config = {
			...config,
			pingRoleIdsJson: JSON.stringify([]),
			allowedRoleIdsJson: JSON.stringify([`access-only-role`]),
		};
		const silentPrompt = makeInteraction(`modmail:create`);
		await modmailCommand.handleComponent(silentPrompt);
		const silentReply = silentPrompt.calls.replies[0];
		assert(silentReply?.flags === MessageFlags.Ephemeral &&
			!/ping/iu.test(silentReply.content) &&
			/private channel/iu.test(silentReply.content),
		`Modmail create confirmation mentioned pinging when no ping roles were configured.`);

		// 3. Cancel updates the ephemeral prompt and clears buttons without creating a channel.
		const cancelInteraction = makeInteraction(`modmail:create-cancel`);
		await modmailCommand.handleComponent(cancelInteraction);
		assert(cancelInteraction.calls.updates.length === 1 &&
			cancelInteraction.calls.updates[0].components?.length === 0 &&
			createdChannels.length === 0,
		`Cancelling Modmail confirmation did not clear the confirmation prompt.`);

		// 4. Existing active open ticket skips confirmation and links directly to the ticket channel.
		openTicket = { id: 50, channelId: `existing-ticket-chan`, status: `open` };
		const existingPrompt = makeInteraction(`modmail:create`);
		await modmailCommand.handleComponent(existingPrompt);
		assert(existingPrompt.calls.replies.length === 1 &&
			existingPrompt.calls.replies[0].content.includes(`<#existing-ticket-chan>`) &&
			!existingPrompt.calls.replies[0].components?.length,
		`Modmail create prompt did not short-circuit when the member already had an open ticket.`);
		openTicket = null;

		// 5. Confirm defers the update, creates the ticket channel, sends the welcome message, and clears buttons.
		const confirmInteraction = makeInteraction(`modmail:create-confirm`);
		await modmailCommand.handleComponent(confirmInteraction);
		assert(confirmInteraction.calls.deferredUpdate &&
			createdChannels.length === 1 &&
			createdChannels[0].name === `ticket-0012` &&
			sentWelcomeMessages.length === 1 &&
			confirmInteraction.calls.edits.length === 1 &&
			confirmInteraction.calls.edits[0].content.includes(`<#new-ticket-channel>`) &&
			confirmInteraction.calls.edits[0].components?.length === 0,
		`Confirming Modmail creation did not create the ticket and clear confirmation buttons.`);
	} finally {
		ModmailConfigs.findByPk = original.findConfig;
		ModmailTickets.findOne = original.findOne;
		ModmailTickets.create = original.createTicketRow;
		sequelize.transaction = original.transaction;
	}
}

async function validateModmailTranscriptDelivery() {
	const { Collection, PermissionFlagsBits } = require(`discord.js`);
	const { ModmailConfigs, ModmailTickets } = require(resolveProject(`database`, `dbObjects.js`));
	const { handleTicketComponent } = requireFresh(`utils`, `modmail.js`);
	const originalFindTicket = ModmailTickets.findByPk;
	const originalCount = ModmailTickets.count;
	const originalFindConfig = ModmailConfigs.findByPk;
	const ticket = {
		id: 73,
		guildId: `transcript-guild`,
		channelId: `transcript-channel`,
		openerId: `opener`,
		ticketNumber: 73,
		openedAt: new Date(`2026-01-01T00:00:00.000Z`),
		status: `closed`,
		storedAt: null,
		transcript: null,
		update: async values => Object.assign(ticket, values),
	};
	let messageRows = [];
	const channel = {
		id: ticket.channelId,
		guild: { id: ticket.guildId, name: `Transcript guild` },
		messages: {
			fetch: async ({ before, limit }) => new Collection(messageRows
				.filter(message => !before || Number(message.id) < Number(before))
				.slice(0, limit)
				.map(message => [message.id, message])),
		},
	};
	const makeMessage = number => ({
		id: String(number),
		createdAt: new Date(`2026-01-01T00:00:00.000Z`),
		author: { id: `author`, tag: `Author` },
		content: `message-${number}`,
		attachments: new Collection(),
	});
	const createInteraction = attachmentSizeLimit => {
		const replies = [];
		return {
			attachmentSizeLimit,
			channel,
			guild: channel.guild,
			member: { permissions: { has: permission => permission === PermissionFlagsBits.Administrator } },
			user: { id: `staff` },
			replies,
			deferReply: async () => null,
			editReply: async payload => { replies.push(payload); },
			followUp: async payload => { replies.push(payload); },
			reply: async payload => { replies.push(payload); },
		};
	};
	const attachmentBytes = interaction => Buffer.concat(interaction.replies
		.filter(reply => reply.files?.length)
		.map(reply => reply.files[0].attachment));

	try {
		ModmailTickets.findByPk = async () => ticket;
		ModmailTickets.count = async () => 0;
		ModmailConfigs.findByPk = async () => ({ maxStoredTickets: 50 });

		messageRows = Array.from({ length: 150 }, (_, index) => makeMessage(150 - index));
		const pagedInteraction = createInteraction(16 * 1024 * 1024);
		await handleTicketComponent(pagedInteraction, ticket.id, `transcript`);
		const pagedText = attachmentBytes(pagedInteraction).toString(`utf8`);
		assert(pagedText.includes(`message-1`) && pagedText.includes(`message-150`) &&
			pagedText.indexOf(`message-1\n`) < pagedText.indexOf(`message-150`),
		`Modmail transcript pagination omitted or misordered messages after the first page.`);

		Object.assign(ticket, { transcript: `Legacy snapshot before later messages` });
		messageRows = [{ ...makeMessage(1), content: `é🌟`.repeat(750) }];
		const multipartInteraction = createInteraction(3072);
		await handleTicketComponent(multipartInteraction, ticket.id, `transcript`);
		const multipartFiles = multipartInteraction.replies.filter(reply => reply.files?.length);
		assert(multipartFiles.length > 1 &&
			attachmentBytes(multipartInteraction).toString(`utf8`).includes(messageRows[0].content) &&
			!attachmentBytes(multipartInteraction).toString(`utf8`).includes(ticket.transcript) &&
			multipartFiles.every(reply => !reply.files[0].attachment.toString(`utf8`).includes(`�`)),
		`Live Modmail transcript parts did not reconstruct as valid UTF-8 or used a stale snapshot.`);

		messageRows = [{ ...makeMessage(1), content: `é`.repeat(40_000) }];
		const tooManyParts = createInteraction(3072);
		await handleTicketComponent(tooManyParts, ticket.id, `transcript`);
		assert(tooManyParts.replies.length === 1 &&
			!tooManyParts.replies[0].files &&
			/more than 25 transcript attachments/u.test(tooManyParts.replies[0].content),
		`An oversized Modmail transcript sent partial files instead of a clear limit error.`);

		Object.assign(ticket, { storedAt: null, transcript: null });
		messageRows.splice(0, messageRows.length, { ...makeMessage(1), content: `compressible content `.repeat(15_000) });
		const storeInteraction = createInteraction(16 * 1024 * 1024);
		await handleTicketComponent(storeInteraction, ticket.id, `store`);
		assert(ticket.transcript?.startsWith(`hachi-gzip-v1:`) && ticket.status === `stored`,
			`Large Modmail transcript was not stored as a readable compressed snapshot.`);
		const storedInteraction = createInteraction(16 * 1024 * 1024);
		await handleTicketComponent(storedInteraction, ticket.id, `transcript`);
		assert(attachmentBytes(storedInteraction).toString(`utf8`).includes(messageRows[0].content),
			`A compressed Modmail transcript did not round-trip through download.`);

		// Verify /modmail stored retrieves a compressed transcript even after its Discord channel is deleted.
		const modmailCommand = requireFresh(`commands`, `globalCommands`, `admin`, `modmail.js`);
		const originalFindOne = ModmailTickets.findOne;
		const originalFindAll = ModmailTickets.findAll;
		const deletedChannelTicket = {
			...ticket,
			channelId: null,
			storedAt: new Date(`2026-01-02T00:00:00.000Z`),
		};
		try {
			ModmailTickets.findOne = async ({ where }) =>
				where.ticketNumber === deletedChannelTicket.ticketNumber ? deletedChannelTicket : null;
			ModmailTickets.findAll = async () => [deletedChannelTicket];

			let autocompleteChoices = null;
			await modmailCommand.autocomplete({
				guildId: deletedChannelTicket.guildId,
				memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
				options: { getFocused: () => ({ name: `number`, value: `73` }) },
				respond: async choices => { autocompleteChoices = choices; },
			});
			assert(autocompleteChoices?.length === 1 && autocompleteChoices[0].value === 73 &&
				autocompleteChoices[0].name.includes(`ticket-0073`),
			`/modmail stored autocomplete did not return matching stored ticket choices.`);

			const browseReplies = [];
			await modmailCommand.execute({
				guild: channel.guild,
				memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
				options: {
					getSubcommand: () => `stored`,
					getInteger: () => null,
				},
				reply: async payload => { browseReplies.push(payload); },
			});
			assert(browseReplies.length === 1 &&
				browseReplies[0].components?.[0]?.toJSON?.()?.components?.[0]?.custom_id === `modmail:stored:view`,
			`/modmail stored without a number did not include a select menu to download stored transcripts.`);

			const directLookupInteraction = {
				...createInteraction(16 * 1024 * 1024),
				memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
				options: {
					getSubcommand: () => `stored`,
					getInteger: () => 73,
				},
			};
			await modmailCommand.execute(directLookupInteraction);
			assert(attachmentBytes(directLookupInteraction).toString(`utf8`).includes(messageRows[0].content) &&
				directLookupInteraction.replies[0]?.content?.includes(`ticket-0073`),
			`/modmail stored <number> did not decode and deliver the stored transcript attachment.`);

			const selectLookupInteraction = {
				...createInteraction(16 * 1024 * 1024),
				customId: `modmail:stored:view`,
				memberPermissions: { has: flag => flag === PermissionFlagsBits.ManageGuild },
				values: [`73`],
			};
			await modmailCommand.handleComponent(selectLookupInteraction);
			assert(attachmentBytes(selectLookupInteraction).toString(`utf8`).includes(messageRows[0].content),
				`Selecting a ticket from /modmail stored did not deliver its stored transcript attachment.`);
		} finally {
			ModmailTickets.findOne = originalFindOne;
			ModmailTickets.findAll = originalFindAll;
		}
	} finally {
		ModmailTickets.findByPk = originalFindTicket;
		ModmailTickets.count = originalCount;
		ModmailConfigs.findByPk = originalFindConfig;
	}
}

async function validateStoredModmailReopenAndClose() {
	const { Collection, PermissionFlagsBits } = require(`discord.js`);
	const { ModmailConfigs, ModmailTickets, sequelize } = require(resolveProject(`database`, `dbObjects.js`));
	const { handleTicketComponent } = requireFresh(`utils`, `modmail.js`);
	const original = {
		findByPk: ModmailTickets.findByPk,
		findOne: ModmailTickets.findOne,
		update: ModmailTickets.update,
		findConfig: ModmailConfigs.findByPk,
		transaction: sequelize.transaction,
	};
	const ticket = {
		id: 74, guildId: `stored-guild`, channelId: `stored-channel`, openerId: `opener`,
		ticketNumber: 74, openedAt: new Date(`2026-01-01T00:00:00.000Z`),
		status: `stored`, storedAt: new Date(`2026-01-02T00:00:00.000Z`),
		transcript: `Old archived snapshot`, closedAt: new Date(`2026-01-02T00:00:00.000Z`),
	};
	const makeMessage = (id, content) => ({
		id: String(id), createdAt: new Date(`2026-01-01T00:00:00.000Z`),
		author: { id: `author`, tag: `Author` }, content, attachments: new Collection(),
	});
	const messages = [makeMessage(1, `original conversation`)];
	const sentControls = [];
	let overwriteRestorations = 0;
	let failedCloseUpdate = false;
	let failedClosedPanel = false;
	let failedReopenPanel = false;
	const priorOverwrite = { edit: async () => {
		overwriteRestorations++;
	} };
	const channel = {
		id: ticket.channelId,
		guild: { id: ticket.guildId, name: `Stored guild`, members: { fetch: async () => null } },
		permissionOverwrites: {
			cache: new Map([[ticket.openerId, priorOverwrite]]),
			edit: async () => null,
		},
		messages: {
			fetch: async ({ before, limit }) => new Collection(messages
				.filter(message => !before || Number(message.id) < Number(before))
				.slice(0, limit).map(message => [message.id, message])),
		},
		setName: async () => null,
		send: async payload => {
			if (failedReopenPanel && payload.content?.startsWith(`Ticket reopened`)) {
				throw new Error(`simulated reopened panel failure`);
			}
			if (failedClosedPanel && !payload.content) {
				throw new Error(`simulated closed panel failure`);
			}
			sentControls.push(payload);
		},
	};
	const createInteraction = () => {
		const replies = [];
		return {
			attachmentSizeLimit: 16 * 1024 * 1024,
			channel, guild: channel.guild,
			member: { permissions: { has: permission => permission === PermissionFlagsBits.Administrator } },
			user: { id: `staff` }, message: { edit: async () => null }, replies,
			deferUpdate: async () => null, deferReply: async () => null,
			editReply: async payload => { replies.push(payload); },
			followUp: async payload => { replies.push(payload); },
			reply: async payload => { replies.push(payload); },
		};
	};
	try {
		ModmailTickets.findByPk = async () => ticket;
		ModmailTickets.findOne = async () => null;
		ModmailTickets.update = async (values, options) => {
			if (failedCloseUpdate && values.status === `stored`) {
				throw new Error(`simulated ticket write failure`);
			}
			if (options.where.status !== ticket.status) {
				return [0];
			}
			Object.assign(ticket, values);
			return [1];
		};
		ModmailConfigs.findByPk = async () => ({ maxStoredTickets: 50 });
		sequelize.transaction = async (_options, task) => task({});
		await handleTicketComponent(createInteraction(), ticket.id, `open`);
		assert(ticket.status === `open` && ticket.transcript === null && sentControls.length === 1,
			`Reopening a stored ticket did not invalidate its snapshot or create Close controls.`);
		messages.unshift(makeMessage(2, `later conversation`));
		await handleTicketComponent(createInteraction(), ticket.id, `confirm-close`);
		assert(ticket.status === `stored` && ticket.transcript.includes(`later conversation`) && sentControls.length === 2,
			`Reclosing a stored ticket did not save its complete new history and closed controls.`);
		const download = createInteraction();
		await handleTicketComponent(download, ticket.id, `transcript`);
		assert(download.replies.some(reply => reply.files?.[0]?.attachment.toString(`utf8`).includes(`later conversation`)),
			`A reclosed stored ticket downloaded a stale transcript.`);
		failedReopenPanel = true;
		await handleTicketComponent(createInteraction(), ticket.id, `open`);
		assert(ticket.status === `stored` && ticket.transcript.includes(`later conversation`) &&
			overwriteRestorations === 1,
		`A failed reopened-panel send lost the archived transcript or left the opener's permissions changed.`);
		failedReopenPanel = false;
		await handleTicketComponent(createInteraction(), ticket.id, `open`);
		failedCloseUpdate = true;
		await handleTicketComponent(createInteraction(), ticket.id, `confirm-close`);
		assert(ticket.status === `open` && overwriteRestorations === 2,
			`A failed close database write did not restore the opener's prior permissions.`);
		failedCloseUpdate = false;
		failedClosedPanel = true;
		await handleTicketComponent(createInteraction(), ticket.id, `confirm-close`);
		assert(ticket.status === `open` && overwriteRestorations === 3,
			`A failed closed-panel send stranded the ticket in closed state or denied access.`);
	} finally {
		ModmailTickets.findByPk = original.findByPk;
		ModmailTickets.findOne = original.findOne;
		ModmailTickets.update = original.update;
		ModmailConfigs.findByPk = original.findConfig;
		sequelize.transaction = original.transaction;
	}
}

async function validateModmailCleanupRetry() {
	const { ModmailTickets } = requireFresh(`database`, `dbObjects.js`);
	const { cleanupClosedTickets } = requireFresh(`utils`, `modmail.js`);
	const previousFindAll = ModmailTickets.findAll;
	let deletionAttempts = 0;
	const ticket = {
		id: 7,
		guildId: `guild`,
		channelId: `ticket-channel`,
		status: `closed`,
		update: async values => Object.assign(ticket, values),
	};
	const channel = {
		delete: async () => {
			deletionAttempts += 1;
			if (deletionAttempts === 1) {
				throw Object.assign(new Error(`temporary permission failure`), { code: 50013 });
			}
		},
	};
	const guild = { channels: { fetch: async () => channel } };
	const client = { guilds: { cache: new Map([[`guild`, guild]]) } };

	try {
		ModmailTickets.findAll = async () => [ticket];
		assert(await cleanupClosedTickets(client) === 0 && ticket.status === `closed` && ticket.channelId === `ticket-channel`,
			`A failed Discord channel deletion retired the Modmail ticket.`);
		assert(await cleanupClosedTickets(client) === 1 && ticket.status === `deleted` && ticket.channelId === null,
			`A later successful deletion did not retire the retained Modmail ticket.`);
	} finally {
		ModmailTickets.findAll = previousFindAll;
	}
}

async function validateModmailEntryChannelCache() {
	const { ModmailConfigs } = requireFresh(`database`, `dbObjects.js`);
	const { enforceEntryChannel, invalidateEntryChannelCache } = requireFresh(`utils`, `modmail.js`);
	const previousFindByPk = ModmailConfigs.findByPk;
	const previousFindOne = ModmailConfigs.findOne;
	const guildId = `modmail-cache-smoke-guild`;
	let entryChannelId = `entry-one`;
	let entryChannelReads = 0;
	let panelChecks = 0;
	let deletedMessages = 0;
	const message = channelId => ({
		id: `member-message`,
		guild: { id: guildId },
		channel: { id: channelId },
		author: { id: `member` },
		client: { user: { id: `bot` } },
		delete: async () => { deletedMessages += 1; },
	});

	try {
		ModmailConfigs.findByPk = async () => {
			entryChannelReads += 1;
			return { entryChannelId };
		};
		ModmailConfigs.findOne = async ({ where }) => {
			panelChecks += 1;
			return where.entryChannelId === entryChannelId ? { panelMessageId: `panel` } : null;
		};

		assert(!await enforceEntryChannel(message(`general-one`)) &&
			!await enforceEntryChannel(message(`general-two`)) &&
			entryChannelReads === 1 && panelChecks === 0,
		`Ordinary guild messages should share the cached Modmail entry-channel lookup.`);

		entryChannelId = `entry-two`;
		invalidateEntryChannelCache(guildId);
		assert(await enforceEntryChannel(message(`entry-two`)) &&
			entryChannelReads === 2 && panelChecks === 1 && deletedMessages === 1,
		`A changed Modmail entry channel was not refreshed or enforced.`);

		// A change by another process can leave a positive cache entry until its
		// TTL expires. The current database row must still authorize deletion.
		entryChannelId = `entry-three`;
		assert(!await enforceEntryChannel(message(`entry-two`)) &&
			entryChannelReads === 2 && panelChecks === 2 && deletedMessages === 1,
		`A stale Modmail entry-channel cache entry deleted an unrelated message.`);
	} finally {
		ModmailConfigs.findByPk = previousFindByPk;
		ModmailConfigs.findOne = previousFindOne;
	}
}

async function validatePatchNotePartialDelivery() {
	const dbObjects = requireFresh(`database`, `dbObjects.js`);
	const announcements = requireFresh(`utils`, `announcements.js`);
	const patchNotesPath = resolveProject(`docs`, `patch-notes.md`);
	const document = `# v9.9.9 - Smoke release\n\n${`First detail. `.repeat(180)}\n\n${`Second detail. `.repeat(180)}\n`;
	const expectedChunks = announcements.formatPatchNotesMessages(announcements.parseLatestPatchNotes(document));
	assert(expectedChunks.length > 1, `The partial-delivery fixture needs multiple messages.`);

	const previousReadFileSync = fs.readFileSync;
	const previousFindOne = dbObjects.Servers.findOne;
	const previousUpdate = dbObjects.Servers.update;
	const previousFindByPk = dbObjects.AnnouncementDeliveryProgress.findByPk;
	const previousUpsert = dbObjects.AnnouncementDeliveryProgress.upsert;
	const previousDestroy = dbObjects.AnnouncementDeliveryProgress.destroy;
	const previousTransaction = dbObjects.sequelize.transaction;
	const settings = { guildId: `guild`, hachiAnnouncementChannelId: `updates`, hachiAnnouncementLastId: null };
	let checkpoint = null;
	let sendAttempts = 0;
	let secondSendIsAccepted = false;
	let recoveredMessageHasNonce = true;
	const deliveredPayloads = [];
	const fetchedMessages = new Map();
	const channel = {
		id: `updates`,
		client: { user: { id: `bot` } },
		isTextBased: () => true,
		permissionsFor: () => ({ has: () => true }),
		messages: { fetch: async () => fetchedMessages },
		send: async payload => {
			sendAttempts += 1;
			if (sendAttempts === 2) {
				if (secondSendIsAccepted) {
					deliveredPayloads.push(payload);
					fetchedMessages.set(`message-2`, {
						id: `message-2`,
						nonce: recoveredMessageHasNonce ? payload.nonce : null,
						content: payload.content,
						createdTimestamp: Date.now(),
						author: { id: `bot` },
					});
				}
				throw new Error(`simulated Discord send failure`);
			}
			deliveredPayloads.push(payload);
			return { id: `message-${deliveredPayloads.length}` };
		},
	};
	const guild = {
		id: `guild`,
		name: `Smoke Guild`,
		members: { me: { id: `bot` } },
		channels: { fetch: async () => channel },
	};
	const client = { guilds: { cache: new Map([[`guild`, guild]]) } };

	try {
		Reflect.set(fs, `readFileSync`, (filePath, ...args) => {
			if (typeof filePath === `string` && path.resolve(filePath) === patchNotesPath) {
				return document;
			}
			return previousReadFileSync(filePath, ...args);
		});
		dbObjects.Servers.findOne = async () => settings;
		dbObjects.Servers.update = async values => {
			Object.assign(settings, values);
			return [1];
		};
		dbObjects.AnnouncementDeliveryProgress.findByPk = async () => checkpoint && { progressJson: checkpoint };
		dbObjects.AnnouncementDeliveryProgress.upsert = async values => {
			checkpoint = values.progressJson;
		};
		dbObjects.AnnouncementDeliveryProgress.destroy = async () => {
			checkpoint = null;
		};
		dbObjects.sequelize.transaction = async callback => callback({});

		const failedAttempt = await announcements.sendLatestPatchNotesToGuild(client, `guild`);
		assert(!failedAttempt.ok && failedAttempt.sent === 1 && checkpoint &&
		JSON.parse(checkpoint).nextChunkIndex === 1 && settings.hachiAnnouncementLastId === null,
		`Partial patch-note delivery did not retain its first confirmed message.`);

		const retry = await announcements.sendLatestPatchNotesToGuild(client, `guild`);
		assert(retry.ok && retry.sent === expectedChunks.length - 1 &&
			deliveredPayloads.length === expectedChunks.length &&
			deliveredPayloads.map(payload => payload.content).join(`\n`) === expectedChunks.join(`\n`) &&
		settings.hachiAnnouncementLastId === `v9.9.9` && checkpoint === null,
		`Patch-note retry resent a confirmed chunk or failed to complete the release.`);

		// Only a message authored by Hachi can prove that an uncertain send landed.
		Reflect.set(settings, `hachiAnnouncementLastId`, null);
		sendAttempts = 0;
		deliveredPayloads.splice(0);
		fetchedMessages.clear();
		await announcements.sendLatestPatchNotesToGuild(client, `guild`);
		const pendingRun = JSON.parse(checkpoint);
		const spoofedNonce = require(`node:crypto`).createHash(`sha256`)
			.update(`${pendingRun.runId}:1`).digest(`base64url`).slice(0, 25);
		fetchedMessages.set(`other-user-message`, {
			id: `other-user-message`, nonce: spoofedNonce, author: { id: `other-user` },
			content: pendingRun.messages[1], createdTimestamp: Date.now(),
		});
		const ignoredSpoof = await announcements.sendLatestPatchNotesToGuild(client, `guild`);
		assert(ignoredSpoof.ok && ignoredSpoof.sent === expectedChunks.length - 1 && checkpoint === null,
			`A different author's nonce was mistaken for Hachi's patch-note delivery.`);

		// Discord can accept a send before the API call reports failure. A matching
		// nonce in channel history proves that chunk should be checkpointed, not resent.
		Reflect.set(settings, `hachiAnnouncementLastId`, null);
		sendAttempts = 0;
		deliveredPayloads.splice(0);
		fetchedMessages.clear();
		secondSendIsAccepted = true;
		await announcements.sendLatestPatchNotesToGuild(client, `guild`);
		const recoveredRetry = await announcements.sendLatestPatchNotesToGuild(client, `guild`);
		assert(recoveredRetry.ok && recoveredRetry.sent === expectedChunks.length - 2 &&
			deliveredPayloads.length === expectedChunks.length && checkpoint === null,
		`A previously accepted patch-note chunk was sent again despite a matching nonce in history.`);

		// If Discord omits that nonce, matching content alone cannot prove which
		// send produced it; keep the checkpoint for manual review.
		Reflect.set(settings, `hachiAnnouncementLastId`, null);
		sendAttempts = 0;
		deliveredPayloads.splice(0);
		fetchedMessages.clear();
		recoveredMessageHasNonce = false;
		await announcements.sendLatestPatchNotesToGuild(client, `guild`);
		const uncertainRetry = await announcements.sendLatestPatchNotesToGuild(client, `guild`);
		assert(!uncertainRetry.ok && uncertainRetry.message.includes(`manual review`) &&
			deliveredPayloads.length === 2 && checkpoint && settings.hachiAnnouncementLastId === null,
		`A nonce-free matching history message allowed an uncertain resend.`);
	} finally {
		Reflect.set(fs, `readFileSync`, previousReadFileSync);
		dbObjects.Servers.findOne = previousFindOne;
		dbObjects.Servers.update = previousUpdate;
		dbObjects.AnnouncementDeliveryProgress.findByPk = previousFindByPk;
		dbObjects.AnnouncementDeliveryProgress.upsert = previousUpsert;
		dbObjects.AnnouncementDeliveryProgress.destroy = previousDestroy;
		dbObjects.sequelize.transaction = previousTransaction;
	}
}

async function validatePatchNoteBroadcastSnapshot() {
	const dbObjects = requireFresh(`database`, `dbObjects.js`);
	const announcements = requireFresh(`utils`, `announcements.js`);
	const patchNotesPath = resolveProject(`docs`, `patch-notes.md`);
	const previousReadFileSync = fs.readFileSync;
	const previousFindAll = dbObjects.Servers.findAll;
	const previousFindOne = dbObjects.Servers.findOne;
	const previousFindByPk = dbObjects.AnnouncementDeliveryProgress.findByPk;
	let documentVersion = `9.9.9`;
	let documentReads = 0;
	let switchAfterFirstGuild = true;
	const client = {
		guilds: {
			cache: new Map(),
			fetch: async () => null,
		},
	};

	try {
		Reflect.set(fs, `readFileSync`, (filePath, ...args) => {
			if (typeof filePath === `string` && path.resolve(filePath) === patchNotesPath) {
				documentReads += 1;
				return `# v${documentVersion} - Smoke release\n\nBroadcast detail.\n`;
			}
			return previousReadFileSync(filePath, ...args);
		});
		dbObjects.Servers.findAll = async () => [
			{ guildId: `guild-one` },
			{ guildId: `guild-two` },
		];
		dbObjects.Servers.findOne = async () => {
			if (switchAfterFirstGuild) {
				documentVersion = `9.9.10`;
				switchAfterFirstGuild = false;
			}
			return { hachiAnnouncementChannelId: `updates`, hachiAnnouncementLastId: `v9.9.9` };
		};
		dbObjects.AnnouncementDeliveryProgress.findByPk = async () => null;

		const firstBroadcast = await announcements.broadcastLatestPatchNotes(client);
		assert(documentReads === 1 && firstBroadcast.length === 2 &&
			firstBroadcast.every(result => result.patchNoteId === `v9.9.9`),
		`A patch-note broadcast used different release documents for its guilds.`);

		const secondBroadcast = await announcements.broadcastLatestPatchNotes(client);
		assert(documentReads === 2 && secondBroadcast.length === 2 &&
			secondBroadcast.every(result => result.patchNoteId === `v9.9.10`),
		`The next patch-note broadcast did not load the updated release document.`);
	} finally {
		Reflect.set(fs, `readFileSync`, previousReadFileSync);
		dbObjects.Servers.findAll = previousFindAll;
		dbObjects.Servers.findOne = previousFindOne;
		dbObjects.AnnouncementDeliveryProgress.findByPk = previousFindByPk;
	}
}

module.exports = {
	validateBirthdayMemberRetention,
	validateModmailCleanupRetry,
	validateModmailContracts,
	validateModmailCreateConfirmation,
	validateModmailEntryChannelCache,
	validateModmailTranscriptDelivery,
	validatePatchNoteBroadcastSnapshot,
	validatePatchNotePartialDelivery,
	validateServerCleanupDependencyOrder,
	validateStoredModmailReopenAndClose,
};
