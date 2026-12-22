// Validation and rewriting for guild-configured embed-provider host mappings.
const { URL } = require(`node:url`);
const { isIP } = require(`node:net`);

const MAX_FIXED_LINKS = 5;
const URL_PATTERN = /https?:\/\/[^\s<>|]+/giu;
const SPOILER_PATTERN = /\|\|[\s\S]*?\|\|/gu;
const TRAILING_PUNCTUATION = /[.,!?;:|\]]+$/u;
const INSTAGRAM_MEDIA_PATH_PATTERN = /^\/(?:(?:p|reel|reels|tv|stories|share)\/|[^/]+\/(?:p|reel|reels)\/)/iu;
const RECOMMENDED_FIX_RULES = [
	{ sourceDomain: `instagram.com`, targetDomain: `www.kkinstagram.com` },
	{ sourceDomain: `tiktok.com`, targetDomain: `kktiktok.com` },
];

function hasHttpUrl(content) {
	return typeof content === `string` && /https?:\/\//iu.test(content);
}

function normalizeDomain(value) {
	const input = String(value || ``).trim().toLowerCase().replace(/\.+$/u, ``);

	if (!input || input.includes(`/`) || input.includes(`@`) || input.includes(`:`)) {
		return null;
	}

	try {
		const url = new URL(`https://${input}`);
		return url.hostname === input && url.hostname.includes(`.`) && !isIP(url.hostname) ? url.hostname : null;
	} catch {
		return null;
	}
}

function normalizeWhitelistUrl(value) {
	const raw = String(value || ``).trim();
	if (!raw || /\s/u.test(raw)) {
		return null;
	}

	let parsed;
	try {
		parsed = new URL(/^https?:\/\//iu.test(raw) ? raw : `https://${raw}`);
	} catch {
		return null;
	}

	if (![`http:`, `https:`].includes(parsed.protocol)) {
		return null;
	}

	const host = parsed.hostname.toLowerCase().replace(/^www\./u, ``).replace(/\.+$/u, ``);
	if (!host || !host.includes(`.`) || isIP(host)) {
		return null;
	}

	const pathname = parsed.pathname.replace(/\/+$/u, ``).toLowerCase();
	return {
		host,
		normalized: `${host}${pathname}`,
		path: pathname,
	};
}

function parseWhitelistUrlEntries(whitelistUrls = []) {
	const parsed = [];
	for (const entry of whitelistUrls) {
		const target = typeof entry === `string` ? entry : entry?.target;
		const normalized = normalizeWhitelistUrl(target);
		if (normalized) {
			parsed.push(normalized);
		}
	}
	return parsed;
}

function isUrlWhitelisted(url, parsedWhitelist = []) {
	if (!parsedWhitelist.length) {
		return false;
	}

	const host = url.hostname.toLowerCase().replace(/^www\./u, ``).replace(/\.+$/u, ``);
	const pathname = url.pathname.replace(/\/+$/u, ``).toLowerCase();

	return parsedWhitelist.some(entry => {
		const hostMatches = host === entry.host || host.endsWith(`.${entry.host}`);
		if (!hostMatches) {
			return false;
		}
		if (!entry.path) {
			return true;
		}
		return pathname === entry.path || pathname.startsWith(`${entry.path}/`);
	});
}

function trimUrlCandidate(candidate) {
	let value = candidate.replace(TRAILING_PUNCTUATION, ``);
	while (value.endsWith(`)`) && (value.match(/\)/gu) || []).length > (value.match(/\(/gu) || []).length) {
		value = value.slice(0, -1);
	}
	return value;
}

function findRule(hostname, rules) {
	const host = hostname.toLowerCase();
	return rules.find(rule => host === rule.sourceDomain || host.endsWith(`.${rule.sourceDomain}`)) || null;
}

function isInstagramToKkInstagramRule(rule) {
	return /(?:^|\.)instagram\.com$/u.test(rule.sourceDomain) &&
		/^(?:www\.)?kkinstagram\.com$/u.test(rule.targetDomain);
}

function isInstagramMediaPath(pathname) {
	return INSTAGRAM_MEDIA_PATH_PATTERN.test(String(pathname || ``));
}

function getSpoilerRanges(content) {
	const ranges = [];
	for (const match of content.matchAll(SPOILER_PATTERN)) {
		ranges.push([match.index, match.index + match[0].length]);
	}
	return ranges;
}

function isOffsetInsideRanges(offset, ranges) {
	return ranges.some(([start, end]) => offset >= start && offset < end);
}

function fixSocialUrl(value, rules = [], { whitelistUrls = [] } = {}) {
	let url;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (![`http:`, `https:`].includes(url.protocol)) {
		return null;
	}

	const rule = findRule(url.hostname, rules);
	if (!rule) {
		return null;
	}

	// KKInstagram only supports posts, reels, stories, and share links; bare profile
	// links fail to embed or link back cleanly, so leave them untouched by default.
	if (isInstagramToKkInstagramRule(rule) && !isInstagramMediaPath(url.pathname)) {
		return null;
	}

	const parsedWhitelist = parseWhitelistUrlEntries(whitelistUrls);
	if (isUrlWhitelisted(url, parsedWhitelist)) {
		return null;
	}

	url.protocol = `https:`;
	url.username = ``;
	url.password = ``;
	url.port = ``;
	url.hostname = rule.targetDomain;
	url.search = ``;
	url.hash = ``;

	return { platform: rule.sourceDomain, url: url.toString() };
}

function extractFixedSocialLinks(content, rules, { limit = MAX_FIXED_LINKS, whitelistUrls = [] } = {}) {
	if (!content || !rules?.length || limit <= 0) {
		return [];
	}
	const results = [];
	const seen = new Set();
	const spoilerRanges = getSpoilerRanges(content);

	for (const match of content.matchAll(URL_PATTERN)) {
		if (isOffsetInsideRanges(match.index, spoilerRanges)) {
			continue;
		}
		const fixed = fixSocialUrl(trimUrlCandidate(match[0]), rules, { whitelistUrls });
		if (!fixed || seen.has(fixed.url)) {
			continue;
		}
		seen.add(fixed.url);
		results.push(fixed);
		if (results.length >= limit) {
			break;
		}
	}
	return results;
}

function formatFixedSocialLinks(links) {
	return links.map(link => link.url).join(`\n`);
}

function rewriteInstagramShare(content, rules, { whitelistUrls = [] } = {}) {
	const instagramRules = rules.filter(isInstagramToKkInstagramRule);
	if (!instagramRules.length) {
		return null;
	}

	const spoilerRanges = getSpoilerRanges(content);
	let changed = false;
	const rewritten = content.replaceAll(URL_PATTERN, (candidate, offset) => {
		if (isOffsetInsideRanges(offset, spoilerRanges)) {
			return candidate;
		}
		const url = trimUrlCandidate(candidate);
		const fixed = fixSocialUrl(url, instagramRules, { whitelistUrls });
		if (!fixed) {
			return candidate;
		}
		changed = true;
		return fixed.url + candidate.slice(url.length);
	});
	return changed ? rewritten : null;
}

function buildFixedSocialLinks(content, rules, options) {
	const links = extractFixedSocialLinks(content, rules, options);
	return { content: formatFixedSocialLinks(links), links };
}

module.exports = {
	MAX_FIXED_LINKS,
	RECOMMENDED_FIX_RULES,
	buildFixedSocialLinks,
	extractFixedSocialLinks,
	fixSocialUrl,
	formatFixedSocialLinks,
	hasHttpUrl,
	isInstagramMediaPath,
	normalizeDomain,
	normalizeWhitelistUrl,
	rewriteInstagramShare,
};
