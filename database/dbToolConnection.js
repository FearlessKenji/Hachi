// Promise-based database connection helper for HachiGen tooling.
const { Buffer } = require(`node:buffer`);
const path = require(`node:path`);
const {
	databaseFileStatus,
	loadCipherDriver,
	openSqlCipherDatabase,
	readDatabaseKeyFromEnvFile,
} = require(`./dbEncryption.js`);

// HachiGen's database viewer and maintenance tools need one small query API that
// can read plaintext databases during conversion work and encrypted databases
// afterward. Runtime code should use Sequelize/dbObjects instead.
function normalizeBindableValue(value) {
	if (value === undefined) {
		return null;
	}

	if (typeof value === `boolean`) {
		return value ? 1 : 0;
	}

	if (value instanceof Date) {
		return value.toISOString();
	}

	return value;
}

function normalizeNamedParameters(params) {
	if (!params || typeof params !== `object` || Array.isArray(params) || Buffer.isBuffer(params)) {
		return params;
	}

	return Object.fromEntries(Object.entries(params).map(([key, value]) => [
		key.replace(/^[$:@]/u, ``),
		normalizeBindableValue(value),
	]));
}

function bind(statement, method, params = []) {
	const normalizedParams = normalizeNamedParameters(params);

	if (normalizedParams === null || normalizedParams === undefined) {
		return statement[method]();
	}

	if (Array.isArray(normalizedParams)) {
		return statement[method](...normalizedParams.map(normalizeBindableValue));
	}

	return statement[method](normalizedParams);
}

function wrapBetterSqliteHandle(handle, metadata) {
	return {
		...metadata,
		handle,
		async all(sql, params = []) {
			return bind(handle.prepare(sql), `all`, params);
		},
		async get(sql, params = []) {
			return bind(handle.prepare(sql), `get`, params) || null;
		},
		async exec(sql) {
			handle.exec(sql);
		},
		async close() {
			handle.close();
		},
	};
}

// Plain database support exists for migration and diagnostics only. Normal
// Hachi startup rejects plaintext databases in configCheck. Using the bundled
// better-sqlite3-multiple-ciphers driver avoids a duplicate sqlite3 addon.
async function openPlainDatabase({ dbPath, readonly = false, root = process.cwd() } = {}) {
	const Database = loadCipherDriver(path.resolve(root || `.`));
	const handle = new Database(dbPath, {
		fileMustExist: true,
		readonly: Boolean(readonly),
	});

	return wrapBetterSqliteHandle(handle, {
		encrypted: false,
		kind: `better-sqlite3`,
		status: databaseFileStatus(dbPath),
	});
}

// Encrypted tool connections use the same .env key lookup as runtime, but expose
// promise-friendly query helpers for renderer/database worker code.
function openEncryptedDatabase({
	dbPath,
	envPath = null,
	readonly = false,
	root = process.cwd(),
} = {}) {
	const resolvedRoot = path.resolve(root || `.`);
	const keyInfo = readDatabaseKeyFromEnvFile(envPath || path.join(resolvedRoot, `.env`), process.env, resolvedRoot);

	if (!String(keyInfo.key || ``).trim()) {
		throw new Error(`Database appears encrypted, but no HACHI_DB_KEY or readable HACHI_DB_KEY_FILE is configured.`);
	}

	const handle = openSqlCipherDatabase({
		dbPath,
		fileMustExist: true,
		key: keyInfo.key,
		readonly,
		root: resolvedRoot,
	});

	return wrapBetterSqliteHandle(handle, {
		encrypted: true,
		keySource: keyInfo.source,
		kind: `sqlcipher`,
		status: databaseFileStatus(dbPath),
	});
}

// Choose the connection type from the file header. This lets HachiGen inspect a
// pre-conversion plaintext database and an encrypted production database through
// the same helper surface.
async function openToolDatabase({
	dbPath,
	envPath = null,
	readonly = false,
	root = process.cwd(),
} = {}) {
	const status = databaseFileStatus(dbPath);

	if (status.encryptedLikely) {
		return openEncryptedDatabase({ dbPath, envPath, readonly, root });
	}

	return openPlainDatabase({ dbPath, readonly, root });
}

function all(db, sql, params = []) {
	return db.all(sql, params);
}

function get(db, sql, params = []) {
	return db.get(sql, params);
}

function exec(db, sql) {
	return db.exec(sql);
}

function closeDatabase(db) {
	return db.close();
}

module.exports = {
	all,
	closeDatabase,
	exec,
	get,
	openToolDatabase,
};
