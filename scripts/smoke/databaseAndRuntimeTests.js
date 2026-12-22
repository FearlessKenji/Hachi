// Smoke tests for SQLite/SQLCipher database integrity, OAuth, secrets, logging, crons, and shutdown.
const fs = require(`node:fs`);
const os = require(`node:os`);
const path = require(`node:path`);
const { setImmediate: waitImmediate } = require(`node:timers/promises`);
const { URLSearchParams } = require(`node:url`);
const {
	assert,
	projectRoot,
	readJson,
	requireFresh,
	resolveProject,
	restoreEnvValue,
	spawnNode,
} = require(`./harness.js`);

function validateDatabaseModels() {
	const dbObjects = requireFresh(`database`, `dbObjects.js`);
	const { EXPECTED_SCHEMA } = requireFresh(`database`, `dbAudit.js`);
	const exportedModels = Object.entries(dbObjects)
		.filter(([, value]) => value?.rawAttributes);
	const modelByTable = new Map(exportedModels.map(([, model]) => [model.tableName, model]));

	assert(dbObjects.sequelize, `dbObjects.js does not export sequelize.`);
	assert(exportedModels.length > 0, `dbObjects.js did not export any Sequelize models.`);

	for (const tableSpec of EXPECTED_SCHEMA) {
		const model = modelByTable.get(tableSpec.name);

		assert(model, `No Sequelize model is registered for expected table ${tableSpec.name}.`);

		for (const columnSpec of tableSpec.columns) {
			assert(model.rawAttributes[columnSpec.name], `${tableSpec.name} model is missing ${columnSpec.name}.`);
		}

		assert(model.primaryKeyAttributes.length > 0, `${tableSpec.name} model does not declare a primary key.`);
	}

	assert(Object.keys(dbObjects.Servers.associations).length > 0, `Servers model has no associations.`);
	assert(Object.keys(dbObjects.RaidIncidents.associations).length > 0, `RaidIncidents model has no associations.`);
	assert(Object.keys(dbObjects.TwitchRoleConfigs.associations).length > 0, `TwitchRoleConfigs model has no associations.`);
	assert(Object.keys(dbObjects.PendingStreamVods.associations).length > 0,
		`PendingStreamVods model is not tied to configured stream channels.`);
	assert(Object.keys(dbObjects.KickLiveSessions.associations).length > 0 &&
		dbObjects.KickLiveSessions.primaryKeyAttributes.join(`,`) === `channelId`,
	`Each Kick channel should have one durable exact live-start record.`);
	assert(dbObjects.PendingStreamVods.options.indexes.some(index =>
		index.unique && index.fields.join(`,`) === `messageId`),
	`Pending replay rows must be unique per Discord announcement.`);

	return dbObjects;
}

async function validateReusableChannelIds() {
	const Sequelize = require(`sequelize`);
	const { createBetterSqliteSequelizeModule } = requireFresh(`database`, `sqlcipherSqlite3.js`);
	const dialectModule = createBetterSqliteSequelizeModule({ encrypted: false });
	const { findReusableChannelId } = requireFresh(`database`, `channelIds.js`);
	const database = new Sequelize({ dialect: `sqlite`, dialectModule, storage: `:memory:`, logging: false });

	try {
		for (const table of [`channels`, `streamChannelIdentities`, `kickLiveSessions`, `pendingStreamVods`]) {
			const column = table === `channels` ? `id` : `channelId`;
			await database.query(`CREATE TABLE ${table} (${column} INTEGER NOT NULL)`);
		}
		await database.query(`INSERT INTO channels (id) VALUES (1), (3)`);
		// Simulate an orphan left by an older cleanup. Its ID must never be reused
		// for a different streamer until the child record is repaired or removed.
		await database.query(`INSERT INTO streamChannelIdentities (channelId) VALUES (2)`);
		await database.transaction({ type: Sequelize.Transaction.TYPES.IMMEDIATE }, async transaction => {
			assert(await findReusableChannelId(database, transaction) === 4,
				`An orphaned stream identity did not reserve its former channel ID.`);
			await database.query(`DELETE FROM streamChannelIdentities WHERE channelId = 2`, { transaction });
			assert(await findReusableChannelId(database, transaction) === 2,
				`A safe gap was not reused for a new streamer.`);
		});
	} finally {
		await database.close();
	}
}

async function validateOneOpenModmailTicketIndex() {
	const Sequelize = require(`sequelize`);
	const { createBetterSqliteSequelizeModule } = requireFresh(`database`, `sqlcipherSqlite3.js`);
	const dialectModule = createBetterSqliteSequelizeModule({ encrypted: false });
	const { ensureOneOpenModmailTicketIndex } = requireFresh(`database`, `dbInit.js`);
	const database = new Sequelize({ dialect: `sqlite`, dialectModule, storage: `:memory:`, logging: false });

	try {
		await database.query(`CREATE TABLE modmailTickets (id INTEGER PRIMARY KEY, guildId TEXT, openerId TEXT, status TEXT)`);
		await database.query(`INSERT INTO modmailTickets (guildId, openerId, status) VALUES ('guild', 'member', 'open')`);
		await ensureOneOpenModmailTicketIndex(database);
		let duplicateRejected = false;
		try {
			await database.query(`INSERT INTO modmailTickets (guildId, openerId, status) VALUES ('guild', 'member', 'open')`);
		} catch (error) {
			duplicateRejected = error.name === `SequelizeUniqueConstraintError`;
		}
		assert(duplicateRejected, `The database accepted a second open ticket for the same member.`);

		await database.query(`DROP INDEX modmailTicketsOneOpenPerUser`);
		await database.query(`INSERT INTO modmailTickets (guildId, openerId, status) VALUES ('guild', 'member', 'open')`);
		await ensureOneOpenModmailTicketIndex(database);
		const [indexes] = await database.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'modmailTicketsOneOpenPerUser'`);
		const [tickets] = await database.query(`SELECT id FROM modmailTickets WHERE guildId = 'guild' AND openerId = 'member' AND status = 'open'`);
		assert(indexes.length === 0 && tickets.length === 2,
			`The index installer altered or blocked legacy duplicate open tickets.`);
	} finally {
		await database.close();
	}
}

async function auditIsolatedDatabase() {
	const BetterSqlite3 = require(`better-sqlite3-multiple-ciphers`);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-schema-audit-`));
	const dbPath = path.join(tempDir, `audit.sqlite`);

	try {
		const database = new BetterSqlite3(dbPath);
		database.close();

		// Build and inspect a disposable schema. Smoke testing must never open an
		// installation's database, even when no journal sidecars are visible.
		const { applyMigration, auditDatabase } = requireFresh(`database`, `dbAudit.js`);
		const migration = await applyMigration({ dbPath });
		const audit = await auditDatabase({ dbPath });
		assert(migration.ok && audit.status === `ok`,
			`Isolated database audit status is ${audit.status}: ${audit.detail}`);

		// A schema rebuild must restore the partial open-ticket guard. Closed
		// tickets from one member are valid and must not block that repair.
		const { openToolDatabase } = requireFresh(`database`, `dbToolConnection.js`);
		const toolDatabase = await openToolDatabase({ dbPath, readonly: false, root: projectRoot });
		try {
			await toolDatabase.exec(`
				INSERT INTO servers (guildId) VALUES ('guild');
				INSERT INTO modmailTickets (guildId, ticketNumber, openerId, status, openedAt)
				VALUES ('guild', 1, 'member', 'closed', '2026-01-01');
				INSERT INTO modmailTickets (guildId, ticketNumber, openerId, status, openedAt)
				VALUES ('guild', 2, 'member', 'closed', '2026-01-02');
				DROP INDEX modmailTicketsOneOpenPerUser;
			`);
		} finally {
			await toolDatabase.close();
		}
		const drift = await auditDatabase({ dbPath });
		assert(drift.safeIssues.some(issue => issue.id === `modmailTickets:modmailTicketsOneOpenPerUser:index-mismatch`) &&
			!drift.forceIssues.some(issue => issue.table === `modmailTickets`),
		`Audit did not identify the missing partial Modmail index as a safe repair.`);
		const repaired = await applyMigration({ dbPath });
		assert(repaired.ok, `The partial Modmail index was not repaired by migration.`);
		const verifiedDatabase = await openToolDatabase({ dbPath, readonly: true, root: projectRoot });
		try {
			const index = await verifiedDatabase.get(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'modmailTicketsOneOpenPerUser'`);
			const ticketCount = await verifiedDatabase.get(`SELECT COUNT(*) AS count FROM modmailTickets WHERE guildId = 'guild' AND openerId = 'member'`);
			assert(index?.sql?.includes(`WHERE "status" = 'open'`) && Number(ticketCount.count) === 2,
				`Migration lost the open-ticket predicate or existing closed tickets.`);
		} finally {
			await verifiedDatabase.close();
		}
	} finally {
		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

function validateConfigCheckInIsolatedFixture() {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-config-check-`));
	const configPath = path.join(tempDir, `config`, `config.json`);
	const config = readJson(`config`, `blank.json`);
	const configCheckPath = resolveProject(`config`, `configCheck.js`);
	const fixtureEnvironment = {
		TOKEN: `smoke-token`,
		clientId: `smoke-client-id`,
		HACHI_DB_ENCRYPTION: `encrypted`,
		HACHI_DB_KEY: `smoke-db-key`,
		HACHI_SECRETS_ENCRYPTION: `encrypted`,
		HACHI_SECRETS_KEY: `smoke-secret-key`,
		kickClientId: `smoke-kick-client-id`,
		kickSecret: `smoke-kick-secret`,
		twitchClientId: `smoke-twitch-client-id`,
		twitchSecret: `smoke-twitch-secret`,
	};
	config.botOwners = [`111111111111111111`];
	config.guildIds = [`222222222222222222`];

	try {
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(configPath, `${JSON.stringify(config)}\n`);
		const runConfigCheck = () => spawnNode([`-e`, `require(${JSON.stringify(configCheckPath)})`], {
			cwd: tempDir,
			env: fixtureEnvironment,
		});
		const validResult = runConfigCheck();
		assert(validResult.status === 0, `configCheck failed on an isolated fixture:\n${validResult.stdout}${validResult.stderr}`);

		config.twitchCron = `invalid cron expression`;
		fs.writeFileSync(configPath, `${JSON.stringify(config)}\n`);
		const invalidResult = runConfigCheck();
		assert(invalidResult.status === 78 && `${invalidResult.stdout}${invalidResult.stderr}`.includes(`twitchCron`),
			`configCheck did not identify an invalid configured cron expression.`);
	} finally {
		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateProviderAppTokenRequests() {
	const previousFetch = global.fetch;
	const capturedRequests = [];
	const { fetchAuthToken } = requireFresh(`auth`, `fetchAuthToken.js`);
	const providers = [
		{ provider: `Twitch`, tokenUrl: `https://id.twitch.tv/oauth2/token` },
		{ provider: `Kick`, tokenUrl: `https://id.kick.com/oauth/token` },
	];

	try {
		global.fetch = async (url, options) => {
			capturedRequests.push({ url, options });
			return { ok: true, json: async () => ({ access_token: `smoke-app-token` }) };
		};

		for (const { provider, tokenUrl } of providers) {
			const token = await fetchAuthToken({
				provider,
				tokenUrl,
				clientID: `client id`,
				clientSecret: `secret+with&symbols`,
			});
			assert(token === `smoke-app-token`, `${provider} app-token response was not accepted.`);
		}

		for (const [index, request] of capturedRequests.entries()) {
			const provider = providers[index];
			const form = new URLSearchParams(request.options.body);
			assert(request.url === provider.tokenUrl && !String(request.url).includes(`secret`),
				`${provider.provider} token credentials appeared in the request URL.`);
			assert(request.options.method === `POST` &&
				request.options.headers?.[`Content-Type`] === `application/x-www-form-urlencoded`,
			`${provider.provider} token request did not use a form-encoded POST.`);
			assert(request.options.signal instanceof globalThis.AbortSignal,
				`${provider.provider} token request did not include a timeout signal.`);
			assert(form.get(`client_id`) === `client id` &&
				form.get(`client_secret`) === `secret+with&symbols` &&
				form.get(`grant_type`) === `client_credentials`,
			`${provider.provider} token request did not preserve client credentials in the form body.`);
		}
	} finally {
		global.fetch = previousFetch;
	}
}

async function validateDurableOAuthAttemptBudget() {
	const Sequelize = require(`sequelize`);
	const dialectModule = requireFresh(`database`, `sqlcipherSqlite3.js`);
	const dbObjects = require(resolveProject(`database`, `dbObjects.js`));
	const originalRegistry = {
		AuthRequestAttempts: dbObjects.AuthRequestAttempts,
		sequelize: dbObjects.sequelize,
	};
	const originalKey = process.env.HACHI_DB_KEY;
	const originalKeyFile = process.env.HACHI_DB_KEY_FILE;
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-oauth-budget-`));
	const databasePath = path.join(tempDir, `attempts.sqlite`);
	const budgetPath = resolveProject(`auth`, `authAttemptBudget.js`);
	let database;
	try {
		process.env.HACHI_DB_KEY = `smoke-oauth-budget-${Date.now()}`;
		delete process.env.HACHI_DB_KEY_FILE;
		database = new Sequelize(`database`, ``, ``, {
			dialect: `sqlite`, dialectModule, logging: false, storage: databasePath,
		});
		dbObjects.AuthRequestAttempts = require(resolveProject(`database`, `models`, `authRequestAttempts.js`))(
			database, Sequelize.DataTypes,
		);
		dbObjects.sequelize = database;
		await database.sync();
		const budget = requireFresh(`auth`, `authAttemptBudget.js`);
		const attemptTime = new Date(`2026-11-08T12:00:00.000Z`);
		const reservations = await Promise.all(Array.from({ length: 7 }, () =>
			budget.reserveAuthAttempt(`Twitch`, attemptTime)));
		assert(reservations.filter(result => result.allowed).length === 6 &&
			reservations.filter(result => !result.allowed).length === 1,
		`Concurrent OAuth requests exceeded six attempts in one rolling hour.`);
		const restartedBudget = requireFresh(`auth`, `authAttemptBudget.js`);
		assert(!(await restartedBudget.reserveAuthAttempt(`Twitch`, attemptTime)).allowed &&
			(await restartedBudget.reserveAuthAttempt(`Kick`, attemptTime)).allowed,
		`OAuth retry budget was lost on restart or mixed independent providers.`);
		assert((await restartedBudget.reserveAuthAttempt(`Twitch`, new Date(attemptTime.getTime() + 60 * 60 * 1000 + 1))).allowed,
			`Expired OAuth attempts still blocked a later rolling hour.`);
	} finally {
		delete require.cache[require.resolve(budgetPath)];
		Object.assign(dbObjects, originalRegistry);
		if (database) {
			await database.close().catch(() => null);
		}
		restoreEnvValue(`HACHI_DB_KEY`, originalKey);
		restoreEnvValue(`HACHI_DB_KEY_FILE`, originalKeyFile);
		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateUnauthorizedAppTokenRecovery() {
	const authTokens = require(resolveProject(`auth`, `authTokens.js`));
	const budget = require(resolveProject(`auth`, `authAttemptBudget.js`));
	const tokenRequester = require(resolveProject(`auth`, `fetchAuthToken.js`));
	const logger = require(resolveProject(`utils`, `writeLog.js`));
	const refreshPath = resolveProject(`auth`, `refreshAuthTokens.js`);
	const providerFetchPath = resolveProject(`modules`, `providerFetch.js`);
	const original = {
		fetch: global.fetch,
		invalidateAuthToken: authTokens.invalidateAuthToken,
		updateAuthTokens: authTokens.updateAuthTokens,
		reserveAuthAttempt: budget.reserveAuthAttempt,
		fetchAuthToken: tokenRequester.fetchAuthToken,
		info: logger.info,
		warn: logger.warn,
	};
	let currentToken = `rejected-token`;
	let requestCount = 0;
	let resolveTokenRequest;
	const recoveryMessages = [];
	try {
		logger.info = message => recoveryMessages.push(message);
		logger.warn = () => null;
		authTokens.invalidateAuthToken = (_key, rejectedToken) => {
			if (currentToken !== rejectedToken) {
				return false;
			}
			currentToken = null;
			return true;
		};
		authTokens.updateAuthTokens = values => {
			currentToken = values.twitchAuthToken;
		};
		budget.reserveAuthAttempt = async () => ({ allowed: true, waitMs: 0 });
		tokenRequester.fetchAuthToken = async () => {
			requestCount++;
			return new Promise(resolve => {
				resolveTokenRequest = resolve;
			});
		};
		const refresh = requireFresh(`auth`, `refreshAuthTokens.js`);
		const { fetchProviderApi } = requireFresh(`modules`, `providerFetch.js`);
		global.fetch = async () => ({ status: 401 });
		const requestOptions = {
			appTokenProvider: `Twitch`,
			headers: { Authorization: `Bearer rejected-token` },
		};
		await Promise.all([
			fetchProviderApi(`https://example.com/first`, requestOptions),
			fetchProviderApi(`https://example.com/second`, requestOptions),
		]);
		await waitImmediate();
		assert(currentToken === null && requestCount === 1 && typeof resolveTokenRequest === `function`,
			`Parallel app-token 401 responses did not trigger one deduplicated refresh.`);
		const recovery = refresh.updateTwitch();
		resolveTokenRequest(`replacement-token`);
		await recovery;
		assert(currentToken === `replacement-token`, `OAuth recovery did not install its replacement token.`);
		assert(recoveryMessages.length === 1 && /Twitch OAuth.*recovered/iu.test(recoveryMessages[0]),
			`A deduplicated 401 recovery did not log exactly one token recovery.`);
		await fetchProviderApi(`https://example.com/stale`, requestOptions);
		global.fetch = async () => ({ status: 503 });
		await fetchProviderApi(`https://example.com/unavailable`, {
			appTokenProvider: `Twitch`, headers: { Authorization: `Bearer replacement-token` },
		});
		assert(currentToken === `replacement-token` && requestCount === 1,
			`A stale 401 or provider 5xx invalidated a newer app token.`);
	} finally {
		Reflect.set(global, `fetch`, original.fetch);
		authTokens.invalidateAuthToken = original.invalidateAuthToken;
		authTokens.updateAuthTokens = original.updateAuthTokens;
		budget.reserveAuthAttempt = original.reserveAuthAttempt;
		tokenRequester.fetchAuthToken = original.fetchAuthToken;
		logger.info = original.info;
		logger.warn = original.warn;
		delete require.cache[require.resolve(refreshPath)];
		delete require.cache[require.resolve(providerFetchPath)];
	}
}

function validateSecretEncryptionHelpers() {
	const secrets = requireFresh(`config`, `secretEncryption.js`);
	const key = secrets.generateSecretKey();
	const encrypted = secrets.encryptSecretValue(`TOKEN`, `smoke-token-value`, key);
	const env = {
		HACHI_SECRETS_ENCRYPTION: `encrypted`,
		HACHI_SECRETS_KEY: key,
		TOKEN: encrypted,
	};

	assert(secrets.isEncryptedValue(encrypted), `Encrypted secret does not use the expected envelope prefix.`);
	assert(secrets.decryptSecretValue(`TOKEN`, encrypted, key) === `smoke-token-value`, `Encrypted secret did not decrypt to the original value.`);

	const metadata = secrets.decryptEnvSecrets(env, { fields: [`TOKEN`] });
	assert(env.TOKEN === `smoke-token-value`, `decryptEnvSecrets did not replace encrypted process env value.`);
	assert(metadata.decryptedFields.includes(`TOKEN`), `decryptEnvSecrets did not report TOKEN as decrypted.`);
	assert(secrets.redactSecretText(`TOKEN="smoke-token-value"`).includes(`[redacted]`), `Secret redaction did not redact TOKEN assignment.`);
}

function adapterRun(database, sql, params = []) {
	return new Promise((resolve, reject) => {
		database.run(sql, params, function onRun(error) {
			if (error) {
				reject(error);
				return;
			}

			resolve(this);
		});
	});
}

function adapterGet(database, sql, params = []) {
	return new Promise((resolve, reject) => {
		database.get(sql, params, (error, row) => {
			if (error) {
				reject(error);
				return;
			}

			resolve(row);
		});
	});
}

function adapterClose(database) {
	return new Promise((resolve, reject) => {
		database.close(error => {
			if (error) {
				reject(error);
				return;
			}

			resolve();
		});
	});
}

async function validateSqlcipherAdapterBindNormalization() {
	const dialectModule = requireFresh(`database`, `sqlcipherSqlite3.js`);
	const { databaseFileStatus } = requireFresh(`database`, `dbEncryption.js`);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-adapter-bind-`));
	const dbPath = path.join(tempDir, `adapter.sqlite`);
	const previousKey = process.env.HACHI_DB_KEY;
	const previousKeyFile = process.env.HACHI_DB_KEY_FILE;
	let database = null;

	try {
		const initialDate = new Date(`2026-07-13T12:00:00.000Z`);
		const updatedDate = new Date(`2026-07-13T12:05:00.000Z`);
		process.env.HACHI_DB_KEY = `smoke-adapter-${Date.now()}`;
		delete process.env.HACHI_DB_KEY_FILE;

		database = new dialectModule.Database(dbPath);
		await adapterRun(database, `CREATE TABLE sample (id INTEGER PRIMARY KEY, isLive INTEGER NOT NULL, checkedAt TEXT, note TEXT)`);
		await adapterRun(database, `INSERT INTO sample (isLive, checkedAt, note) VALUES ($isLive, :checkedAt, @note)`, {
			$isLive: true,
			':checkedAt': initialDate,
			'@note': `named`,
		});
		await adapterRun(database, `UPDATE sample SET isLive = ?, checkedAt = ? WHERE note = ?`, [false, updatedDate, `named`]);
		const row = await adapterGet(database, `SELECT isLive, checkedAt, note FROM sample WHERE note = $note`, { $note: `named` });

		assert(row?.isLive === 0, `SQLCipher adapter did not normalize a boolean bind value.`);
		assert(row?.checkedAt === updatedDate.toISOString(), `SQLCipher adapter did not normalize a Date bind value.`);
		assert(row?.note === `named`, `SQLCipher adapter did not normalize named bind prefixes.`);
		await adapterClose(database);
		database = null;

		const status = databaseFileStatus(dbPath);
		assert(status.encryptedLikely, `SQLCipher adapter bind test database was created with a plain SQLite header.`);
	} finally {
		if (database) {
			await adapterClose(database).catch(() => null);
		}

		restoreEnvValue(`HACHI_DB_KEY`, previousKey);
		restoreEnvValue(`HACHI_DB_KEY_FILE`, previousKeyFile);

		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateEncryptedSequelizeRuntime() {
	const Sequelize = require(`sequelize`);
	const dialectModule = requireFresh(`database`, `sqlcipherSqlite3.js`);
	const { databaseFileStatus } = requireFresh(`database`, `dbEncryption.js`);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-runtime-cipher-`));
	const dbPath = path.join(tempDir, `runtime.sqlite`);
	const previousKey = process.env.HACHI_DB_KEY;
	const previousKeyFile = process.env.HACHI_DB_KEY_FILE;
	let sequelize = null;
	let reopened = null;

	try {
		process.env.HACHI_DB_KEY = `smoke-runtime-${Date.now()}`;
		delete process.env.HACHI_DB_KEY_FILE;

		sequelize = new Sequelize(`database`, ``, ``, {
			dialect: `sqlite`,
			dialectModule,
			logging: false,
			storage: dbPath,
		});
		const Sample = sequelize.define(`sample`, {
			value: {
				allowNull: false,
				type: Sequelize.STRING,
			},
			isLive: {
				allowNull: false,
				defaultValue: false,
				type: Sequelize.BOOLEAN,
			},
			checkedAt: {
				allowNull: true,
				type: Sequelize.DATE,
			},
		}, { timestamps: false });
		await sequelize.sync();
		const liveRow = await Sample.create({ checkedAt: new Date(`2026-07-13T10:00:00.000Z`), isLive: true, value: `ok` });
		await liveRow.update({ checkedAt: new Date(`2026-07-13T10:01:00.000Z`), isLive: false });
		await sequelize.transaction(async transaction => {
			await Sample.create({ isLive: true, value: `tx` }, { transaction });
		});
		await sequelize.close();
		sequelize = null;

		const status = databaseFileStatus(dbPath);
		assert(status.encryptedLikely, `Encrypted runtime test database was created with a plain SQLite header.`);

		reopened = new Sequelize(`database`, ``, ``, {
			dialect: `sqlite`,
			dialectModule,
			logging: false,
			storage: dbPath,
		});
		const ReopenedSample = reopened.define(`sample`, {
			value: {
				allowNull: false,
				type: Sequelize.STRING,
			},
			isLive: {
				allowNull: false,
				defaultValue: false,
				type: Sequelize.BOOLEAN,
			},
			checkedAt: {
				allowNull: true,
				type: Sequelize.DATE,
			},
		}, { timestamps: false });
		const row = await ReopenedSample.findOne({ where: { value: `ok` } });
		const transactionRow = await ReopenedSample.findOne({ where: { value: `tx` } });

		assert(row?.get(`value`) === `ok`, `Encrypted runtime database did not reopen through Sequelize.`);
		assert(row?.get(`isLive`) === false, `Encrypted runtime boolean update did not persist.`);
		assert(row?.get(`checkedAt`) instanceof Date, `Encrypted runtime Date bind did not persist as a Date value.`);
		assert(transactionRow?.get(`value`) === `tx`, `Encrypted runtime transaction row did not persist.`);
		assert(transactionRow?.get(`isLive`) === true, `Encrypted runtime transaction boolean did not persist.`);
	} finally {
		if (sequelize) {
			await sequelize.close().catch(() => null);
		}

		if (reopened) {
			await reopened.close().catch(() => null);
		}

		restoreEnvValue(`HACHI_DB_KEY`, previousKey);
		restoreEnvValue(`HACHI_DB_KEY_FILE`, previousKeyFile);

		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateSqliteForcedConnectionCleanup() {
	const Sequelize = require(`sequelize`);
	const dialectModule = requireFresh(`database`, `sqlcipherSqlite3.js`);
	const { installSqliteConnectionCleanup } = requireFresh(`database`, `sqliteConnectionCleanup.js`);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-forced-sqlite-cleanup-`));
	const dbPath = path.join(tempDir, `runtime.sqlite`);
	const previousKey = process.env.HACHI_DB_KEY;
	const previousKeyFile = process.env.HACHI_DB_KEY_FILE;
	let database = null;

	try {
		process.env.HACHI_DB_KEY = `smoke-forced-cleanup-${Date.now()}`;
		delete process.env.HACHI_DB_KEY_FILE;
		database = new Sequelize(`database`, ``, ``, {
			dialect: `sqlite`,
			dialectModule,
			logging: false,
			storage: dbPath,
		});
		installSqliteConnectionCleanup(database);
		await database.query(`CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)`);

		// Simulate Sequelize's failed-COMMIT cleanup with an uncommitted writer.
		// Closing that connection must release its file lock and roll back the row.
		const transactionId = `smoke-failed-commit`;
		const writer = await database.connectionManager.getConnection({ uuid: transactionId });
		writer.uuid = transactionId;
		await adapterRun(writer, `BEGIN IMMEDIATE TRANSACTION`);
		await adapterRun(writer, `INSERT INTO sample (value) VALUES (?)`, [`uncommitted`]);
		await database.connectionManager.destroyConnection(writer);

		assert(writer.open === false, `Failed SQLite transaction connection remained open.`);
		assert(!database.connectionManager.connections[transactionId],
			`Failed SQLite transaction connection remained cached.`);
		const rows = await database.query(`SELECT COUNT(*) AS count FROM sample`, {
			type: Sequelize.QueryTypes.SELECT,
		});
		assert(Number(rows[0]?.count) === 0, `Failed SQLite transaction was not rolled back on forced cleanup.`);
	} finally {
		if (database) {
			await database.close().catch(() => null);
		}
		restoreEnvValue(`HACHI_DB_KEY`, previousKey);
		restoreEnvValue(`HACHI_DB_KEY_FILE`, previousKeyFile);
		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateDatabaseEncryptionConversion() {
	const BetterSqlite3 = require(`better-sqlite3-multiple-ciphers`);
	const {
		convertPlainDatabaseToEncrypted,
		databaseFileStatus,
		describeDatabaseBackup,
		openSqlCipherDatabase,
		rekeyEncryptedDatabase,
		rotateDatabaseBackups,
		writeDatabaseBackupMetadata,
	} = requireFresh(`database`, `dbEncryption.js`);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-convert-cipher-`));
	const plainPath = path.join(tempDir, `plain.sqlite`);
	const encryptedPath = path.join(tempDir, `encrypted.sqlite`);
	const backupDir = path.join(tempDir, `backups`);
	const encryptedBackupPath = path.join(backupDir, `encrypted-backup.sqlite`);
	const plaintextBackupPath = path.join(backupDir, `plaintext-backup.sqlite`);
	const key = `smoke-convert-${Date.now()}`;

	try {
		const db = new BetterSqlite3(plainPath);
		try {
			db.exec(
				`CREATE TABLE sample (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL);
				INSERT INTO sample (value) VALUES ('ok');
				PRAGMA user_version = 23;`,
			);
		} finally {
			db.close();
		}

		const result = convertPlainDatabaseToEncrypted({
			key,
			root: projectRoot,
			sourcePath: plainPath,
			targetPath: encryptedPath,
		});

		assert(result.rowsCopied === 1, `Encrypted conversion copied ${result.rowsCopied} rows instead of 1.`);
		assert(databaseFileStatus(encryptedPath).encryptedLikely, `Encrypted conversion output has a plain SQLite header.`);

		const encryptedDb = openSqlCipherDatabase({
			dbPath: encryptedPath,
			key,
			readonly: true,
			root: projectRoot,
		});
		const row = encryptedDb.prepare(`SELECT value FROM sample WHERE id = 1`).get();
		const userVersion = encryptedDb.pragma(`user_version`, { simple: true });
		encryptedDb.close();

		assert(row?.value === `ok`, `Encrypted conversion did not preserve row data.`);
		assert(userVersion === 23, `Encrypted conversion did not preserve user_version.`);

		rekeyEncryptedDatabase({
			dbPath: encryptedPath,
			newKey: `${key}-rotated`,
			oldKey: key,
			root: projectRoot,
		});

		const rekeyedDb = openSqlCipherDatabase({
			dbPath: encryptedPath,
			key: `${key}-rotated`,
			readonly: true,
			root: projectRoot,
		});
		const rekeyedRow = rekeyedDb.prepare(`SELECT value FROM sample WHERE id = 1`).get();
		rekeyedDb.close();

		assert(rekeyedRow?.value === `ok`, `Encrypted rekey did not preserve row data.`);

		fs.mkdirSync(backupDir, { recursive: true });
		fs.copyFileSync(encryptedPath, encryptedBackupPath);
		fs.copyFileSync(plainPath, plaintextBackupPath);
		writeDatabaseBackupMetadata({
			backupPath: encryptedBackupPath,
			key: `${key}-rotated`,
			reason: `smoke`,
			root: tempDir,
			source: `smoke`,
		});

		assert(
			describeDatabaseBackup({ backupPath: encryptedBackupPath, currentKey: `${key}-rotated` }).status === `current-key`,
			`Encrypted backup metadata did not match the current key.`,
		);

		const backupRotation = rotateDatabaseBackups({
			backupDir,
			includePlaintext: true,
			newKey: `${key}-backup-rotated`,
			oldKey: `${key}-rotated`,
			root: projectRoot,
			source: `smoke`,
		});

		assert(backupRotation.rekeyed === 1, `Backup rotation rekeyed ${backupRotation.rekeyed} encrypted backups instead of 1.`);
		assert(backupRotation.converted === 1, `Backup rotation encrypted ${backupRotation.converted} plaintext backups instead of 1.`);

		for (const backupPath of [encryptedBackupPath, plaintextBackupPath]) {
			const backupDb = openSqlCipherDatabase({
				dbPath: backupPath,
				key: `${key}-backup-rotated`,
				readonly: true,
				root: projectRoot,
			});
			const backupRow = backupDb.prepare(`SELECT value FROM sample WHERE id = 1`).get();
			backupDb.close();

			assert(backupRow?.value === `ok`, `Backup rotation did not preserve row data for ${path.basename(backupPath)}.`);
			assert(
				describeDatabaseBackup({ backupPath, currentKey: `${key}-backup-rotated` }).status === `current-key`,
				`Backup rotation did not write current-key metadata for ${path.basename(backupPath)}.`,
			);
		}
	} finally {
		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateToolDatabaseConnectionPromises() {
	const {
		openSqlCipherDatabase,
	} = requireFresh(`database`, `dbEncryption.js`);
	const {
		all,
		closeDatabase,
		exec,
		get,
		openToolDatabase,
	} = requireFresh(`database`, `dbToolConnection.js`);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `hachi-tool-db-`));
	const dbPath = path.join(tempDir, `database.sqlite`);
	const key = `smoke-tool-${Date.now()}`;
	let toolDb = null;

	try {
		const setupDb = openSqlCipherDatabase({
			dbPath,
			fileMustExist: false,
			key,
			root: projectRoot,
		});
		setupDb.exec(`CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)`);
		setupDb.close();

		fs.writeFileSync(path.join(tempDir, `.env`), `HACHI_DB_KEY=${key}\n`, `utf8`);

		toolDb = await openToolDatabase({
			dbPath,
			envPath: path.join(tempDir, `.env`),
			root: projectRoot,
		});
		const execResult = exec(toolDb, `INSERT INTO sample (value) VALUES ('ok')`);

		assert(typeof execResult?.then === `function`, `Encrypted tool database exec() did not return a Promise.`);
		await execResult;
		await exec(toolDb, `BEGIN IMMEDIATE TRANSACTION`);
		await exec(toolDb, `ROLLBACK`).catch(() => null);

		const row = await get(toolDb, `SELECT value FROM sample WHERE id = ?`, [1]);

		assert(row?.value === `ok`, `Encrypted tool database get() did not read inserted data.`);

		const allResult = all(toolDb, `SELECT value FROM sample ORDER BY id`);

		assert(typeof allResult?.then === `function`, `Encrypted tool database all() did not return a Promise.`);
		assert((await allResult)[0]?.value === `ok`, `Encrypted tool database all() did not read inserted data.`);

		const closeResult = closeDatabase(toolDb);

		assert(typeof closeResult?.then === `function`, `Encrypted tool database close() did not return a Promise.`);
		await closeResult;
		toolDb = null;
	} finally {
		if (toolDb) {
			await closeDatabase(toolDb).catch(() => null);
		}

		fs.rmSync(tempDir, { force: true, recursive: true });
	}
}

async function validateLogArchiveRetention() {
	const { cleanupOldLogs } = requireFresh(`utils`, `writeLog.js`);
	const logsPath = resolveProject(`logs`);
	const oldDate = new Date(Date.now() - 35 * 86400000).toISOString().slice(0, 10);
	const recentDate = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
	const archiveNames = [`${oldDate}.tar.gz`, `${recentDate}.tar.gz`, `2026-02-30.tar.gz`];
	const previousExistsSync = fs.existsSync;
	const previousReaddirSync = fs.readdirSync;
	const previousRmSync = fs.rmSync;
	const removedArchives = [];

	try {
		// Redirect only the logger's archive listing. A smoke test must not
		// alter an installation's actual logs or depend on their age.
		Reflect.set(fs, `existsSync`, filePath => filePath === logsPath || previousExistsSync(filePath));
		Reflect.set(fs, `readdirSync`, (directory, options) => directory === logsPath ?
			archiveNames.map(name => ({ name, isDirectory: () => false, isFile: () => true })) :
			previousReaddirSync(directory, options));
		Reflect.set(fs, `rmSync`, (target, options) => {
			if (path.dirname(target) === logsPath) {
				removedArchives.push(path.basename(target));
				return;
			}
			previousRmSync(target, options);
		});
		await cleanupOldLogs();
		assert(removedArchives.join(`,`) === `${oldDate}.tar.gz`,
			`Archive retention did not remove only the old, valid-date archive.`);
	} finally {
		Reflect.set(fs, `existsSync`, previousExistsSync);
		Reflect.set(fs, `readdirSync`, previousReaddirSync);
		Reflect.set(fs, `rmSync`, previousRmSync);
	}
}

function validateWarningErrorLogging() {
	const logsPath = resolveProject(`logs`);
	const originalExistsSync = fs.existsSync;
	const originalAppendFileSync = fs.appendFileSync;
	const originalConsoleWarn = console.warn;
	const structuredEntries = [];

	try {
		// Keep the logger's writes in memory; smoke checks must never touch
		// a running installation's log files.
		Reflect.set(fs, `existsSync`, filePath =>
			(typeof filePath === `string` && (filePath === logsPath || filePath.startsWith(`${logsPath}${path.sep}`))) ||
			originalExistsSync(filePath));
		Reflect.set(fs, `appendFileSync`, (filePath, content, options) => {
			if (filePath === path.join(logsPath, new Date().toISOString().slice(0, 10), `structured.log`)) {
				structuredEntries.push(JSON.parse(content));
				return;
			}
			if (typeof filePath === `string` && filePath.startsWith(`${logsPath}${path.sep}`)) {
				return;
			}
			originalAppendFileSync(filePath, content, options);
		});
		console.warn = () => null;
		const logger = requireFresh(`utils`, `writeLog.js`);
		logger.warn(`Birthday board update failed.`, new Error(`database is locked`));
		logger.warn(`Birthday board retry queued.`, { module: `birthday`, meta: { guildId: `123` } });
		assert(structuredEntries.length === 2 &&
			structuredEntries[0].level === `WARNING` &&
			structuredEntries[0].error?.message === `database is locked` &&
			structuredEntries[0].error?.stack?.includes(`validateWarningErrorLogging`),
		`Warning logger lost an Error's message or stack.`);
		assert(structuredEntries[1].error === null && structuredEntries[1].module === `birthday` &&
			structuredEntries[1].meta?.guildId === `123`,
		`Warning logger no longer accepts module and metadata options.`);
	} finally {
		Reflect.set(fs, `existsSync`, originalExistsSync);
		Reflect.set(fs, `appendFileSync`, originalAppendFileSync);
		console.warn = originalConsoleWarn;
	}
}

function validateCronSchedulesAndErrors() {
	const logger = require(resolveProject(`utils`, `writeLog.js`));
	const originalError = logger.error;
	const recordedErrors = [];
	const config = readJson(`config`, `config.json`);
	const cronPath = resolveProject(`utils`, `crons.js`);

	try {
		logger.error = (message, err, options) => recordedErrors.push({ message, err, options });
		const createCronJobs = requireFresh(`utils`, `crons.js`);
		const jobs = createCronJobs({});
		for (const [name, field] of [
			[`Twitch`, `twitchCron`],
			[`Kick`, `kickCron`],
			[`Birthday`, `birthdayCron`],
			[`Status`, `statusCron`],
			[`Auth`, `authCron`],
		]) {
			assert(jobs[name]?.cronTime?.source === config[field],
				`${name} bot job no longer runs at its configured cron time.`);
		}
		assert(jobs.BirthdayMaintenance?.cronTime?.source === `7 * * * *` &&
			jobs.Modmail?.cronTime?.source === `17 * * * *`,
		`Birthday and Modmail maintenance are not staggered away from the top of the hour.`);
		for (const [name, job] of Object.entries(jobs)) {
			assert(typeof job.errorHandler === `function`, `${name} cron errors bypass the Hachi logger.`);
			const failure = new Error(`smoke ${name} failure`);
			job.errorHandler(failure);
			const entry = recordedErrors.at(-1);
			const expectedName = name === `BirthdayMaintenance` ? `Birthday maintenance` : name;
			assert(entry?.message?.includes(expectedName) && entry.err === failure && entry.options?.module === `cron`,
				`${name} cron errors lack the job name, original error, or cron module.`);
		}
	} finally {
		logger.error = originalError;
		delete require.cache[require.resolve(cronPath)];
	}
}

function validateSqliteBusyRetryConfiguration() {
	const { sequelize } = require(resolveProject(`database`, `dbObjects.js`));
	const retry = sequelize.options.retry;
	const matches = message => retry.match?.some(pattern => pattern.test(message));
	assert(Number.isInteger(retry.max) && retry.max > 0 && retry.max <= 3 &&
		matches(`SQLITE_BUSY: database is locked`) && matches(`database is locked`) &&
		!matches(`permission denied`),
	`SQLCipher lock failures must have a narrow, bounded Sequelize retry.`);
}

async function validateGracefulShutdownDrain() {
	const { drainAndCloseRuntime } = requireFresh(`utils`, `gracefulShutdown.js`);
	const calls = [];
	const logger = {
		info: () => null,
		error: () => null,
		warn: message => calls.push(message),
	};
	let finishEvent;
	const activeEvent = new Promise(resolve => {
		finishEvent = resolve;
	});
	let finishCron;
	const cronCompletion = new Promise(resolve => {
		finishCron = resolve;
	});
	const common = {
		client: { destroy: async () => { calls.push(`discord closed`); } },
		cronJobs: { Birthday: { stop: () => {
			calls.push(`cron stopped`);
			return cronCompletion;
		} } },
		logger,
		replayWaiters: [() => Promise.resolve()],
		stopAuthRefresh: () => Promise.resolve(),
		stopEventSub: () => Promise.resolve(),
		stopReadyTasks: () => Promise.resolve(),
		stopLogCleanup: () => null,
	};
	const completed = drainAndCloseRuntime({
		...common,
		activeEvents: new Set([activeEvent]),
		database: { close: async () => { calls.push(`database closed`); } },
		drainTimeoutMs: 100,
	});
	await Promise.resolve();
	assert(!calls.includes(`database closed`), `Shutdown closed SQLite while a Discord event was active.`);
	finishEvent();
	await Promise.resolve();
	assert(!calls.includes(`database closed`), `Shutdown closed SQLite while a cron callback was active.`);
	finishCron();
	const result = await completed;
	assert(result.drained && calls.indexOf(`database closed`) > calls.indexOf(`cron stopped`) &&
		calls.indexOf(`discord closed`) > calls.indexOf(`database closed`),
	`Shutdown did not drain jobs and close SQLite before Discord.`);

	const timedOutCalls = [];
	const stalledEvent = new Promise(resolve => {
		// Keep the event pending to exercise the bounded shutdown path.
		void resolve;
	});
	const timedOut = await drainAndCloseRuntime({
		...common,
		activeEvents: new Set([stalledEvent]),
		client: { destroy: async () => { timedOutCalls.push(`discord closed`); } },
		database: { close: async () => { timedOutCalls.push(`database closed`); } },
		drainTimeoutMs: 10,
	});
	assert(!timedOut.drained && !timedOutCalls.includes(`database closed`) &&
		timedOutCalls.includes(`discord closed`) && calls.some(message => message.includes(`timed out`)),
	`Shutdown should leave SQLite open for process exit when active work exceeds its drain limit.`);
}

module.exports = {
	auditIsolatedDatabase,
	validateConfigCheckInIsolatedFixture,
	validateCronSchedulesAndErrors,
	validateDatabaseEncryptionConversion,
	validateDatabaseModels,
	validateDurableOAuthAttemptBudget,
	validateEncryptedSequelizeRuntime,
	validateGracefulShutdownDrain,
	validateLogArchiveRetention,
	validateOneOpenModmailTicketIndex,
	validateProviderAppTokenRequests,
	validateReusableChannelIds,
	validateSecretEncryptionHelpers,
	validateSqlcipherAdapterBindNormalization,
	validateSqliteBusyRetryConfiguration,
	validateSqliteForcedConnectionCleanup,
	validateToolDatabaseConnectionPromises,
	validateUnauthorizedAppTokenRecovery,
	validateWarningErrorLogging,
};
