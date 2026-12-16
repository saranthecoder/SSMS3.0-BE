/**
 * Bounded In-Memory TTL + Singleflight Coalescing Cache
 *
 * Prevents burst traffic (e.g., 100+ students loading the same rules/config/leaderboard endpoint simultaneously)
 * from fanning out into redundant identical MongoDB queries on low-memory containers.
 */

const DEFAULT_MAX_ENTRIES = 300;
const cacheStore = new Map();
const inFlightStore = new Map();

const evictOldestIfNeeded = (maxEntries = DEFAULT_MAX_ENTRIES) => {
  while (cacheStore.size >= maxEntries) {
    const oldestKey = cacheStore.keys().next().value;
    if (oldestKey === undefined) break;
    cacheStore.delete(oldestKey);
  }
};

/**
 * Returns a cached value if fresh, shares an in-flight promise if concurrent callers request the same key,
 * or computes and caches the value for `ttlMs`. Errors are never cached.
 */
const coalesceCached = async (key, ttlMs, fn, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) => {
  const strKey = String(key || '');
  const now = Date.now();
  const cached = cacheStore.get(strKey);
  if (cached && now < cached.expiresAt) {
    return cached.value;
  }
  if (cached) {
    cacheStore.delete(strKey);
  }

  if (inFlightStore.has(strKey)) {
    return inFlightStore.get(strKey);
  }

  const promise = (async () => {
    try {
      const value = await fn();
      if (ttlMs > 0) {
        evictOldestIfNeeded(maxEntries);
        cacheStore.set(strKey, { value, expiresAt: Date.now() + ttlMs });
      }
      return value;
    } finally {
      inFlightStore.delete(strKey);
    }
  })();

  inFlightStore.set(strKey, promise);
  return promise;
};

const invalidateCacheKey = (key) => {
  const strKey = String(key || '');
  cacheStore.delete(strKey);
};

const invalidateCachePrefix = (prefix) => {
  const strPrefix = String(prefix || '');
  for (const k of cacheStore.keys()) {
    if (k.startsWith(strPrefix)) {
      cacheStore.delete(k);
    }
  }
};

const clearAllCache = () => {
  cacheStore.clear();
  inFlightStore.clear();
};

module.exports = {
  coalesceCached,
  invalidateCacheKey,
  invalidateCachePrefix,
  clearAllCache
};
