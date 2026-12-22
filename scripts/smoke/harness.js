// Shared smoke-test harness, assertions, fixture helpers, and module reloading.
const childProcess = require(`node:child_process`);
const fs = require(`node:fs`);
const path = require(`node:path`);

const projectRoot = path.resolve(__dirname, `..`, `..`);
process.chdir(projectRoot);

const results = {
	failed: 0,
	passed: 0,
	warned: 0,
};

function relative(filePath) {
	return path.relative(projectRoot, filePath).replace(/\\/gu, `/`);
}

function resolveProject(...parts) {
	return path.join(projectRoot, ...parts);
}

function readJson(...parts) {
	const filePath = resolveProject(...parts);
	return JSON.parse(fs.readFileSync(filePath, `utf8`));
}

function requireFresh(...parts) {
	const filePath = resolveProject(...parts);
	const resolvedPath = require.resolve(filePath);
	delete require.cache[resolvedPath];
	// When reloading a facade (e.g. utils/birthdays.js or utils/raidProtection.js),
	// also clear any sibling directory submodules so module-level state resets cleanly.
	const dirBase = resolvedPath.replace(/\.js$/u, ``);
	const childPrefixes = [
		`${dirBase}${path.sep}`,
		...(path.basename(resolvedPath) === `raidProtection.js` ? [`${path.join(path.dirname(resolvedPath), `raid`)}${path.sep}`] : []),
	];
	for (const cacheKey of Object.keys(require.cache)) {
		if (childPrefixes.some(prefix => cacheKey.startsWith(prefix))) {
			delete require.cache[cacheKey];
		}
	}
	return require(resolvedPath);
}

function assert(condition, message) {
	if (!condition) {
		throw new Error(message);
	}
}

function warn(message) {
	results.warned += 1;
	console.log(`[warn] ${message}`);
}

function parseVersion(version) {
	const match = String(version).match(/(\d+)\.(\d+)\.(\d+)/u);

	if (!match) {
		return null;
	}

	return match.slice(1).map(Number);
}

function versionAtLeast(actual, minimum) {
	const actualParts = parseVersion(actual);
	const minimumParts = parseVersion(minimum);

	if (!actualParts || !minimumParts) {
		return false;
	}

	for (let index = 0; index < 3; index += 1) {
		if (actualParts[index] > minimumParts[index]) {
			return true;
		}

		if (actualParts[index] < minimumParts[index]) {
			return false;
		}
	}

	return true;
}

function listFiles(directory, predicate = () => true) {
	if (!fs.existsSync(directory)) {
		return [];
	}

	const files = [];

	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const fullPath = path.join(directory, entry.name);

		if (entry.isDirectory()) {
			files.push(...listFiles(fullPath, predicate));
		} else if (predicate(fullPath)) {
			files.push(fullPath);
		}
	}

	return files;
}

function spawnNode(args, options = {}) {
	return childProcess.spawnSync(process.execPath, args, {
		cwd: projectRoot,
		encoding: `utf8`,
		...options,
		env: {
			...process.env,
			...(options.env || {}),
		},
	});
}

function runGit(args) {
	return childProcess.spawnSync(`git`, args, {
		cwd: projectRoot,
		encoding: `utf8`,
	});
}

async function test(name, fn) {
	try {
		await fn();
		results.passed += 1;
		console.log(`[pass] ${name}`);
	} catch (error) {
		results.failed += 1;
		console.error(`[fail] ${name}`);
		console.error(`       ${error.message}`);
	}
}

function restoreEnvValue(key, value) {
	if (value === undefined) {
		delete process.env[key];
		return;
	}

	process.env[key] = value;
}

module.exports = {
	assert,
	listFiles,
	parseVersion,
	projectRoot,
	readJson,
	relative,
	requireFresh,
	resolveProject,
	restoreEnvValue,
	results,
	runGit,
	spawnNode,
	test,
	versionAtLeast,
	warn,
};
