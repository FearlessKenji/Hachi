// Runtime logging and crash-handler helpers.
//
// Bot code uses these wrappers instead of console.* so logs land in predictable
// files that HachiGen can read and trim.
const { dateToString } = require(`./dateToString.js`);
const { redactSecretText } = require(`../config/secretEncryption.js`);
const path = require(`node:path`);
const fs = require(`node:fs`);
const tar = require(`tar`);

const baseLogsFolder = path.join(__dirname, `../logs`);
const LOG_ARCHIVE_AFTER_DAYS = 1;
const LOG_DELETE_ARCHIVES_AFTER_DAYS = 30;
const LOG_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MS_IN_DAY = 86400000;

const LOG_LEVELS = {
	DEBUG: 0,
	INFO: 1,
	WARNING: 2,
	ERROR: 3,
};

let currentLogLevel = LOG_LEVELS.INFO;
let cleanupInterval = null;
let cleanupPromise = null;
let crashHandlersInitialized = false;
let handlingUncaughtException = false;
let ensuredFolderPath = null;

function getDateFolder() {
	const date = new Date().toISOString().split(`T`)[0];

	return path.join(baseLogsFolder, date);
}

function getLogPaths() {
	const folder = getDateFolder();

	return {
		folder,
		raw: path.join(folder, `raw.log`),
		structured: path.join(folder, `structured.log`),
		structuredPretty: path.join(folder, `structured.pretty.log`),
		crash: path.join(folder, `crash.log`),
	};
}

function ensureLogs(paths = getLogPaths()) {
	const { folder, raw, structured, structuredPretty, crash } = paths;

	// Avoid 6 synchronous existsSync syscalls on every log line while still
	// creating the directory cleanly across UTC midnight rollovers or test resets.
	if (ensuredFolderPath === folder && fs.existsSync(folder)) {
		return paths;
	}

	let createdDateFolder = false;

	if (!fs.existsSync(baseLogsFolder)) {
		fs.mkdirSync(baseLogsFolder, { recursive: true });
	}

	if (!fs.existsSync(folder)) {
		fs.mkdirSync(folder, { recursive: true });
		createdDateFolder = true;
	}

	if (!fs.existsSync(raw)) {
		fs.writeFileSync(raw, `=== RAW LOG START ===\n`, { mode: 0o600 });
	}

	if (!fs.existsSync(structured)) {
		fs.writeFileSync(structured, ``, { mode: 0o600 });
	}

	if (!fs.existsSync(structuredPretty)) {
		fs.writeFileSync(structuredPretty, ``, { mode: 0o600 });
	}

	if (!fs.existsSync(crash)) {
		fs.writeFileSync(crash, `=== CRASH LOG START ===\n`, { mode: 0o600 });
	}

	ensuredFolderPath = folder;

	if (createdDateFolder) {
		runLogCleanup();
	}

	return paths;
}

function safeJsonStringify(value, space = 0) {
	const seen = new WeakSet();
	return JSON.stringify(value, (_key, item) => {
		if (typeof item === `bigint`) {
			return item.toString();
		}
		if (typeof item === `string`) {
			return redactSecretText(item);
		}
		if (item && typeof item === `object`) {
			if (seen.has(item)) {
				return `[circular]`;
			}
			seen.add(item);
		}
		return item;
	}, space);
}

function safeStringify(value) {
	if (typeof value === `string`) {
		return redactSecretText(value);
	}

	if (value instanceof Error) {
		return redactSecretText(value.message || value.name);
	}

	try {
		return safeJsonStringify(value);
	} catch {
		return redactSecretText(String(value));
	}
}

function isOptionsObject(value) {
	if (!value || value instanceof Error || Array.isArray(value)) {
		return false;
	}

	if (typeof value !== `object`) {
		return false;
	}

	return [`level`, `module`, `includeStructured`, `meta`].some(key => Object.prototype.hasOwnProperty.call(value, key));
}

function normalizeOptions(options) {
	if (!options) {
		return {};
	}

	if (typeof options === `string`) {
		return { meta: { detail: options } };
	}

	if (typeof options === `object` && !Array.isArray(options)) {
		return options;
	}

	return { meta: { detail: safeStringify(options) } };
}

function toError(value) {
	if (!value) {
		return null;
	}

	if (value instanceof Error) {
		return value;
	}

	return new Error(safeStringify(value));
}

function getErrorFile(err) {
	if (!err?.stack) {
		return `unknown`;
	}

	const lines = err.stack.split(`\n`);

	for (const line of lines) {
		const match =
			line.match(/\((.*?\.js):\d+:\d+\)/) ||
			line.match(/at (.*?\.js):\d+:\d+/);

		if (match) {
			return path.basename(match[1]);
		}
	}

	return `unknown`;
}

function getErrorLocation(err) {
	if (!err?.stack) {
		return null;
	}

	const lines = err.stack.split(`\n`);

	for (const line of lines) {
		const match =
			line.match(/\((.*?\.js):(\d+):(\d+)\)/) ||
			line.match(/at (.*?\.js):(\d+):(\d+)/);

		if (match) {
			return `${path.basename(match[1])}:${match[2]}:${match[3]}`;
		}
	}

	return null;
}

function getHumanMessageFromJson(value) {
	try {
		const parsed = JSON.parse(value);

		if (!parsed || typeof parsed !== `object`) {
			return null;
		}

		for (const key of [`message`, `error`, `title`, `detail`]) {
			if (typeof parsed[key] === `string` && parsed[key].trim()) {
				return parsed[key].trim();
			}
		}
	} catch {
		return null;
	}

	return null;
}

function simplifyErrorMessage(message) {
	if (!message) {
		return message;
	}

	const httpMatch = message.match(/^(HTTP\s+\d+)\s+-\s+(.+)$/s);

	if (httpMatch) {
		const humanMessage = getHumanMessageFromJson(httpMatch[2]);

		if (humanMessage) {
			return `${httpMatch[1]} - ${humanMessage}`;
		}
	}

	const humanMessage = getHumanMessageFromJson(message);

	return humanMessage || message;
}

function cleanError(err, seen = new WeakSet()) {
	if (!err) {
		return null;
	}

	if (typeof err === `object`) {
		if (seen.has(err)) {
			return { name: `Error`, message: `[circular]`, file: `unknown`, stack: null, cause: null };
		}
		seen.add(err);
	}

	const cause = err.cause instanceof Error ?
		cleanError(err.cause, seen) :
		err.cause ? safeStringify(err.cause) : null;

	return {
		name: err.name || `Error`,
		message: redactSecretText(err.message || String(err)),
		file: getErrorFile(err),
		stack: err.stack ? redactSecretText(err.stack) : null,
		cause,
	};
}

function combineErrors(primary, secondary) {
	const primaryError = toError(primary);
	const secondaryError = toError(secondary);

	if (!primaryError) {
		return secondaryError;
	}

	if (!secondaryError) {
		return primaryError;
	}

	const combined = new Error(`${primaryError.message}; ${secondaryError.message}`);
	combined.name = `CombinedError`;
	combined.stack = [
		primaryError.stack || primaryError.message,
		``,
		`Secondary error:`,
		secondaryError.stack || secondaryError.message,
	].join(`\n`);
	combined.cause = secondaryError;

	return combined;
}

function normalizeLogInput(message, err, options) {
	const normalizedOptions = normalizeOptions(options);
	let normalizedMessage = message;
	let normalizedError = toError(err);

	if (message instanceof Error && err) {
		normalizedError = combineErrors(message, err);
		normalizedMessage = message.message;
	} else if (message instanceof Error) {
		normalizedError = message;
		normalizedMessage = message.message;
	}

	return {
		err: normalizedError,
		message: safeStringify(normalizedMessage),
		options: normalizedOptions,
	};
}

function formatRawLog({ timestamp, level, moduleName, message, err, meta }) {
	let rawText = `[${timestamp}] [${level}]`;

	if (moduleName) {
		rawText += ` [${moduleName}]`;
	}

	rawText += ` ${message}`;

	if (meta) {
		rawText += `\nmeta: ${safeStringify(meta)}`;
	}

	if (err) {
		rawText += `\nerror: ${redactSecretText(err.message || String(err))}`;

		if (err.cause) {
			rawText += `\ncause: ${safeStringify(err.cause)}`;
		}

		if (err.stack) {
			rawText += `\n${redactSecretText(err.stack)}`;
		}
	}

	return `${rawText}\n`;
}

function formatConsoleLog({ timestamp, level, moduleName, message, err, meta }) {
	const lines = [];
	let header = `[${timestamp}] [${level}]`;

	if (moduleName) {
		header += ` [${moduleName}]`;
	}

	header += ` ${message}`;
	lines.push(header);

	if (meta) {
		lines.push(`meta: ${safeStringify(meta)}`);
	}

	if (err) {
		const name = err.name || `Error`;
		const summary = redactSecretText(simplifyErrorMessage(err.message || String(err)));
		const location = getErrorLocation(err);
		const locationText = location ? ` (${location})` : ``;

		lines.push(`${name}: ${summary}${locationText}`);

		if (err.cause) {
			lines.push(`Caused by: ${safeStringify(err.cause)}`);
		}
	}

	return lines.join(`\n`);
}

function writeStructuredLog(structuredPath, entry) {
	fs.appendFileSync(structuredPath, `${safeJsonStringify(entry)}\n`);
}

function writePrettyStructuredLog(structuredPrettyPath, entry) {
	fs.appendFileSync(structuredPrettyPath, `${safeJsonStringify(entry, 2)}\n`);
}

function writeCrashDump(type, err) {
	// Crash paths use synchronous writes because an uncaught exception can end
	// the process before an asynchronous logger flushes its last entry.
	try {
		const { crash } = ensureLogs();
		const timestamp = dateToString(Date.now());
		const normalizedError = toError(err);
		const crashText = [
			``,
			`[CRASH] [${type}] [${timestamp}]`,
			`Message: ${redactSecretText(normalizedError?.message || safeStringify(err))}`,
			normalizedError?.stack ? `Stack:\n${redactSecretText(normalizedError.stack)}` : null,
			normalizedError?.cause ? `Cause:\n${safeStringify(normalizedError.cause)}` : null,
			``,
		].filter(line => line !== null).join(`\n`);

		fs.appendFileSync(crash, `${crashText}\n`);
	} catch (logErr) {
		console.error(`[LOGGER] Failed to write crash dump:`, logErr);
	}
}

function parseLogDateName(name) {
	const match = name.match(/^(\d{4})-(\d{2})-(\d{2})(?:\.tar\.gz)?$/);

	if (!match) {
		return null;
	}

	// Archive names carry a .tar.gz suffix; parse only the matched date so
	// retention treats a folder and its archive as the same calendar day.
	const [, year, month, day] = match;
	const date = new Date(`${year}-${month}-${day}T00:00:00.000Z`);

	if (Number.isNaN(date.getTime()) ||
		date.getUTCFullYear() !== Number(year) ||
		date.getUTCMonth() + 1 !== Number(month) ||
		date.getUTCDate() !== Number(day)) {
		return null;
	}

	return date;
}

function getAgeDays(date, now) {
	return (now - date.getTime()) / MS_IN_DAY;
}

async function compressFolderToTarGz(folderPath, outputPath) {
	// Build beside the destination, then rename only a complete archive into
	// place. The source folder stays available when compression fails.
	const tempPath = `${outputPath}.tmp`;

	try {
		if (fs.existsSync(tempPath)) {
			fs.rmSync(tempPath, { force: true });
		}

		await tar.c(
			{
				gzip: true,
				file: tempPath,
				cwd: folderPath,
			},
			[`.`],
		);

		fs.renameSync(tempPath, outputPath);

		return true;
	} catch (err) {
		if (fs.existsSync(tempPath)) {
			fs.rmSync(tempPath, { force: true });
		}

		console.error(`[LOGGER] Compression failed:`, err);
		return false;
	}
}

async function cleanupOldLogs() {
	// Retain recent daily folders, archive older ones, and remove aged archives.
	// Date parsing is shared so both retention stages use the same UTC day.
	if (!fs.existsSync(baseLogsFolder)) {
		return;
	}

	const entries = fs.readdirSync(baseLogsFolder, { withFileTypes: true });
	const now = Date.now();

	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}

		const folderDate = parseLogDateName(entry.name);

		if (!folderDate) {
			continue;
		}

		if (getAgeDays(folderDate, now) < LOG_ARCHIVE_AFTER_DAYS) {
			continue;
		}

		const folderPath = path.join(baseLogsFolder, entry.name);
		const archivePath = path.join(
			baseLogsFolder,
			`${entry.name}.tar.gz`,
		);

		if (fs.existsSync(archivePath)) {
			// Skip deleting the folder if an archive already exists so newer logs are not discarded.
			continue;
		}

		const compressed = await compressFolderToTarGz(folderPath, archivePath);

		if (!compressed) {
			continue;
		}

		fs.rmSync(folderPath, { recursive: true, force: true });
	}

	const archiveEntries = fs.readdirSync(baseLogsFolder, { withFileTypes: true });

	for (const entry of archiveEntries) {
		if (!entry.isFile() || !entry.name.endsWith(`.tar.gz`)) {
			continue;
		}

		const archiveDate = parseLogDateName(entry.name);

		if (!archiveDate || getAgeDays(archiveDate, now) < LOG_DELETE_ARCHIVES_AFTER_DAYS) {
			continue;
		}

		fs.rmSync(path.join(baseLogsFolder, entry.name), { force: true });
	}
}

function runLogCleanup() {
	if (cleanupPromise) {
		return cleanupPromise;
	}

	cleanupPromise = cleanupOldLogs()
		.catch(err => {
			console.error(`[LOGGER] Cleanup error:`, err);
		})
		.finally(() => {
			cleanupPromise = null;
		});

	return cleanupPromise;
}

function startLogCleanup({ runImmediately = false } = {}) {
	if (cleanupInterval) {
		return cleanupInterval;
	}

	if (runImmediately) {
		runLogCleanup();
	}

	cleanupInterval = setInterval(() => {
		runLogCleanup();
	}, LOG_CLEANUP_INTERVAL_MS);
	cleanupInterval.unref?.();

	return cleanupInterval;
}

function stopLogCleanup() {
	if (cleanupInterval) {
		clearInterval(cleanupInterval);
		cleanupInterval = null;
	}

	return cleanupPromise || Promise.resolve();
}

function getNumericLevel(level) {
	return LOG_LEVELS[typeof level === `string` ? level.toUpperCase() : ``] ?? LOG_LEVELS.INFO;
}

function setLogLevel(level) {
	const levelUpper = typeof level === `string` ? level.toUpperCase() : ``;

	if (!Object.prototype.hasOwnProperty.call(LOG_LEVELS, levelUpper)) {
		throw new Error(`Unknown log level: ${level}`);
	}

	currentLogLevel = LOG_LEVELS[levelUpper];
}

function writeLog(message, err = null, options = {}) {
	let effectiveErr = err;
	let effectiveOptions = options;

	if (arguments.length === 2 && isOptionsObject(err)) {
		effectiveOptions = err;
		effectiveErr = null;
	}

	const normalized = normalizeLogInput(message, effectiveErr, effectiveOptions);
	const {
		includeStructured = true,
		level = normalized.err ? `ERROR` : `INFO`,
		meta = null,
		module: moduleName = null,
	} = normalized.options;
	const levelUpper = typeof level === `string` ? level.toUpperCase() : `INFO`;
	const numericLevel = getNumericLevel(levelUpper);

	if (numericLevel < currentLogLevel) {
		return null;
	}

	const timestamp = dateToString(Date.now());
	const rawText = formatRawLog({
		err: normalized.err,
		level: levelUpper,
		message: normalized.message,
		meta,
		moduleName,
		timestamp,
	});
	const consoleText = formatConsoleLog({
		err: normalized.err,
		level: levelUpper,
		message: normalized.message,
		meta,
		moduleName,
		timestamp,
	});

	try {
		// Capture one UTC date snapshot so writes never split across a midnight rollover.
		const { raw, structured, structuredPretty } = ensureLogs(getLogPaths());

		fs.appendFileSync(raw, rawText);

		if (includeStructured) {
			const structuredEntry = {
				timestamp,
				level: levelUpper,
				module: moduleName,
				message: normalized.message,
				meta,
				error: cleanError(normalized.err),
			};

			writeStructuredLog(structured, structuredEntry);
			writePrettyStructuredLog(structuredPretty, structuredEntry);
		}
	} catch (logErr) {
		console.error(`[LOGGER] Failed to write log file:`, logErr);
	}

	if (numericLevel >= LOG_LEVELS.ERROR) {
		console.error(consoleText);
	} else if (numericLevel >= LOG_LEVELS.WARNING) {
		console.warn(consoleText);
	} else {
		console.log(consoleText);
	}

	return rawText.trim();
}

function info(message, options = {}) {
	return writeLog(message, null, { ...normalizeOptions(options), level: `INFO` });
}

function warn(message, errorOrOptions = {}, options = {}) {
	// Warning callers often have a retryable Error. Keep its stack while
	// preserving the existing warn(message, options) call shape.
	const warningError = errorOrOptions instanceof Error ? errorOrOptions : null;
	const warningOptions = warningError ? options : errorOrOptions;
	return writeLog(message, warningError, { ...normalizeOptions(warningOptions), level: `WARNING` });
}

function error(message, err = null, options = {}) {
	return writeLog(message, err, { ...normalizeOptions(options), level: `ERROR` });
}

function debug(message, options = {}) {
	return writeLog(message, null, { ...normalizeOptions(options), level: `DEBUG` });
}

function initCrashHandlers() {
	// Uncaught exceptions exit after a short synchronous dump. Unhandled
	// rejections are recorded without forcing a process restart.
	if (crashHandlersInitialized) {
		return;
	}

	crashHandlersInitialized = true;

	process.on(`uncaughtException`, (err) => {
		if (handlingUncaughtException) {
			return;
		}
		handlingUncaughtException = true;
		writeLog(`Uncaught Exception`, err, { module: `crash-handler` });
		writeCrashDump(`uncaughtException`, err);

		process.exit(1);
	});

	process.on(`unhandledRejection`, (reason) => {
		const err = reason instanceof Error ?
			reason :
			new Error(safeStringify(reason));

		writeLog(`Unhandled Rejection`, err, { module: `crash-handler` });
		writeCrashDump(`unhandledRejection`, err);
	});
}

module.exports = {
	cleanupOldLogs,
	debug,
	error,
	info,
	initCrashHandlers,
	setLogLevel,
	startLogCleanup,
	stopLogCleanup,
	warn,
	writeLog,
};
