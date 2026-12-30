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
		// Use a non-colliding internal field name so standard Map-like methods
		// such as entries(), keys(), and values() work cleanly on callers.
		this.records = new Map();
		this.sweepTimer = null;
	}

	ensureSweepTimer() {
		if (this.sweepTimer) {
			return;
		}

		this.sweepTimer = setInterval(() => {
			this.prune();
			if (!this.records.size) {
				clearInterval(this.sweepTimer);
				this.sweepTimer = null;
			}
		}, Math.min(SWEEP_INTERVAL_MS, this.ttlMs));
		this.sweepTimer.unref?.();
	}

	prune(now = Date.now()) {
		for (const [key, record] of this.records) {
			if (now >= record.expiresAt) {
				this.records.delete(key);
			}
		}
	}

	set(key, value, ttlMs = this.ttlMs) {
		const now = Date.now();
		this.prune(now);

		// Refresh insertion order for existing keys so oldest entries evict first.
		if (this.records.has(key)) {
			this.records.delete(key);
		}

		while (this.records.size >= this.maxEntries) {
			const oldestKey = this.records.keys().next().value;
			if (oldestKey === undefined) {
				break;
			}
			this.records.delete(oldestKey);
		}

		const effectiveTtl = Math.max(1_000, Number(ttlMs) || this.ttlMs);
		this.records.set(key, {
			expiresAt: now + effectiveTtl,
			value,
		});
		this.ensureSweepTimer();
		return this;
	}

	get(key) {
		const record = this.records.get(key);
		if (!record) {
			return undefined;
		}

		if (Date.now() >= record.expiresAt) {
			this.records.delete(key);
			return undefined;
		}

		return record.value;
	}

	has(key) {
		return this.get(key) !== undefined;
	}

	delete(key) {
		return this.records.delete(key);
	}

	clear() {
		this.records.clear();
		if (this.sweepTimer) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = null;
		}
	}

	keys() {
		this.prune();
		return Array.from(this.records.keys())[Symbol.iterator]();
	}

	values() {
		this.prune();
		return Array.from(this.records.values(), record => record.value);
	}

	entries() {
		this.prune();
		const pairs = Array.from(this.records.entries(), ([key, record]) => [key, record.value]);
		return pairs[Symbol.iterator]();
	}

	[Symbol.iterator]() {
		return this.entries();
	}

	get size() {
		this.prune();
		return this.records.size;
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
