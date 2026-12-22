#!/usr/bin/env node

// Guard the release boundary with the metadata that will ship in the tag.
// Editorial patch-note claims still require the manual audit in AGENTS.md.
const fs = require(`node:fs`);
const path = require(`node:path`);

function readJson(root, relativePath) {
	return JSON.parse(fs.readFileSync(path.join(root, relativePath), `utf8`));
}

function hasVersionHeading(content, marker, version) {
	return content.split(/\r?\n/u).some(line =>
		line === `${marker} v${version}` || line.startsWith(`${marker} v${version} - `));
}

function parseSemverTuple(version) {
	const match = String(version || ``).match(/^(\d+)\.(\d+)\.(\d+)/u);
	return match ? match.slice(1).map(Number) : null;
}

function compareSemver(left, right) {
	const a = parseSemverTuple(left);
	const b = parseSemverTuple(right);
	if (!a || !b) {
		return 0;
	}
	for (let index = 0; index < 3; index += 1) {
		if (a[index] !== b[index]) {
			return a[index] - b[index];
		}
	}
	return 0;
}

function validateReleaseMetadata(tag, root = path.resolve(__dirname, `..`)) {
	const packageJson = readJson(root, `package.json`);
	const lock = readJson(root, `package-lock.json`);
	const version = String(packageJson.version || ``);
	const expectedTag = `hachi-v${version}`;

	if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)) {
		throw new Error(`package.json does not contain a valid release version.`);
	}
	if (tag !== expectedTag) {
		throw new Error(`Release tag ${tag || `(missing)`} must match package.json version: ${expectedTag}.`);
	}
	if (lock.version !== version || lock.packages?.[``]?.version !== version) {
		throw new Error(`package-lock.json root versions must match package.json version ${version}.`);
	}

	const changelog = fs.readFileSync(path.join(root, `CHANGELOG.md`), `utf8`);
	const patchNotes = fs.readFileSync(path.join(root, `docs`, `patch-notes.md`), `utf8`);
	if (!hasVersionHeading(changelog, `##`, version)) {
		throw new Error(`CHANGELOG.md is missing a v${version} release section.`);
	}

	// Internal-only releases (refactors, tests, tooling) intentionally omit a
	// user-facing section in docs/patch-notes.md so /announce does not broadcast
	// empty maintenance notes. Still block unpromoted "# Unreleased" sections or
	// patch notes claiming a version newer than package.json.
	if (/^#\s+Unreleased(?:\s|$)/imu.test(patchNotes)) {
		throw new Error(`docs/patch-notes.md still contains an Unreleased section; promote it to v${version} or remove it before release.`);
	}
	const latestPatchMatch = patchNotes.match(/^#\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$)/mu);
	if (!latestPatchMatch) {
		throw new Error(`docs/patch-notes.md does not contain any release section.`);
	}
	if (compareSemver(latestPatchMatch[1], version) > 0) {
		throw new Error(`docs/patch-notes.md latest release v${latestPatchMatch[1]} is newer than package.json version ${version}.`);
	}

	return { tag: expectedTag, version };
}

if (require.main === module) {
	try {
		const { tag, version } = validateReleaseMetadata(process.argv[2]);
		console.log(`Validated ${tag} metadata for Hachi v${version}.`);
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}

module.exports = { validateReleaseMetadata };
