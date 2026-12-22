// Bounded, TTL-evicting in-memory store for short-lived Discord interaction drafts.
//
// Interactive setup panels, modals, and confirmation prompts keep temporary UI
// state between Discord component clicks. Expiring abandoned entries and capping
// total size prevents unbounded memory growth on long-running bots.
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 500;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

class PendingSessionStore {
	constructor({ ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
		this.ttlMs = Math.max(1_000, Number(ttlMs) || DEFAULT_TTL_MS);
		this.maxEntries = Math.max(10, Number(maxEntries) || DEFAULT_MAX_ENTRIES);
		this.entries = new Map();
		this.sweepTimer = null;
	}

	ensureSweepTimer() {
		if (this.sweepTimer) {
			return;
		}

		this.sweepTimer = setInterval(() => {
			this.prune();
			if (!this.entries.size) {
				clearInterval(this.sweepTimer);
				this.sweepTimer = null;
			}
		}, Math.min(SWEEP_INTERVAL_MS, this.ttlMs));
		this.sweepTimer.unref?.();
	}

	prune(now = Date.now()) {
		for (const [key, record] of this.entries) {
			if (now >= record.expiresAt) {
				this.entries.delete(key);
			}
		}
	}

	set(key, value, ttlMs = this.ttlMs) {
		const now = Date.now();
		this.prune(now);

		// Refresh insertion order for existing keys so oldest entries evict first.
		if (this.entries.has(key)) {
			this.entries.delete(key);
		}

		while (this.entries.size >= this.maxEntries) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey === undefined) {
				break;
			}
			this.entries.delete(oldestKey);
		}

		const effectiveTtl = Math.max(1_000, Number(ttlMs) || this.ttlMs);
		this.entries.set(key, {
			expiresAt: now + effectiveTtl,
			value,
		});
		this.ensureSweepTimer();
		return this;
	}

	get(key) {
		const record = this.entries.get(key);
		if (!record) {
			return undefined;
		}

		if (Date.now() >= record.expiresAt) {
			this.entries.delete(key);
			return undefined;
		}

		return record.value;
	}

	has(key) {
		return this.get(key) !== undefined;
	}

	delete(key) {
		return this.entries.delete(key);
	}

	clear() {
		this.entries.clear();
		if (this.sweepTimer) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = null;
		}
	}

	values() {
		this.prune();
		return Array.from(this.entries.values(), record => record.value);
	}

	[Symbol.iterator]() {
		this.prune();
		const pairs = Array.from(this.entries.entries(), ([key, record]) => [key, record.value]);
		return pairs[Symbol.iterator]();
	}

	get size() {
		this.prune();
		return this.entries.size;
	}
}

function createPendingSessionStore(options) {
	return new PendingSessionStore(options);
}

module.exports = {
	DEFAULT_MAX_ENTRIES,
	DEFAULT_TTL_MS,
	PendingSessionStore,
	createPendingSessionStore,
};
