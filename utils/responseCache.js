/**
 * Bounded, byte-aware in-memory response cache + central memory-pressure eviction registry.
 * Keeps single-container Node RSS well within 512 MB Render bounds by enforcing:
 *   1. Strict entry-count AND approximate payload byte-size caps.
 *   2. Periodic 60-second expired-entry sweeps (.unref()).
 *   3. Emergency `trimAllCaches({ aggressive })` invoked by the Memory Watchdog.
 */

const DEFAULT_MAX_ENTRIES = Number(process.env.RESPONSE_CACHE_MAX_ENTRIES) || 160;
const DEFAULT_MAX_BYTES = Number(process.env.RESPONSE_CACHE_MAX_BYTES) || 20 * 1024 * 1024; // 20 MB total

const cacheStore = new Map();
const inFlightStore = new Map();
let cacheStoreBytes = 0;

const managedRegistry = new Map(); // name -> { getSize, pruneFn, clearFn }
let lastWatchdogTrimAt = null;
let totalWatchdogTrims = 0;

const estimatePayloadBytes = (value) => {
  if (value === null || value === undefined) return 8;
  const type = typeof value;
  if (type === 'string') return Buffer.byteLength(value, 'utf8') + 16;
  if (type === 'number' || type === 'boolean') return 16;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 1024;
  }
};

const removeCacheStoreEntry = (key) => {
  const existing = cacheStore.get(key);
  if (!existing) return;
  cacheStoreBytes = Math.max(0, cacheStoreBytes - (existing.approxBytes || 0));
  cacheStore.delete(key);
};

const pruneCacheStore = (now = Date.now(), maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES) => {
  for (const [key, entry] of cacheStore.entries()) {
    if (!entry || entry.expiresAt <= now) {
      removeCacheStoreEntry(key);
    }
  }
  while (cacheStore.size > maxEntries || (cacheStoreBytes > maxBytes && cacheStore.size > 0)) {
    const oldestKey = cacheStore.keys().next().value;
    if (oldestKey === undefined) break;
    removeCacheStoreEntry(oldestKey);
  }
};

/**
 * Registers an external module cache with the central memory-pressure sweep registry.
 */
const registerManagedCache = (name, handlers = {}) => {
  if (!name) return;
  managedRegistry.set(String(name), {
    getSize: typeof handlers.getSize === 'function' ? handlers.getSize : () => 0,
    pruneFn: typeof handlers.pruneFn === 'function' ? handlers.pruneFn : () => 0,
    clearFn: typeof handlers.clearFn === 'function' ? handlers.clearFn : () => {}
  });
};

/**
 * Creates a bounded LRU/TTL Map-compatible cache automatically enrolled in periodic
 * expiration sweeps and emergency memory-pressure clears.
 */
const createManagedCache = (
  name,
  {
    maxEntries = 100,
    defaultTtlMs = 30000,
    maxBytes = 8 * 1024 * 1024
  } = {}
) => {
  const store = new Map();
  let totalBytes = 0;

  const deleteEntry = (key) => {
    const existing = store.get(key);
    if (!existing) return false;
    totalBytes = Math.max(0, totalBytes - (existing._bytes || 0));
    return store.delete(key);
  };

  const prune = (now = Date.now()) => {
    let removed = 0;
    for (const [k, entry] of store.entries()) {
      const ttl = Number(entry?.ttlMs ?? defaultTtlMs);
      const ts = Number(entry?.timestamp ?? entry?.cachedAt ?? 0);
      if (!entry || (ttl > 0 && ts > 0 && (now - ts) >= ttl)) {
        deleteEntry(k);
        removed += 1;
      }
    }
    while (store.size > maxEntries || (totalBytes > maxBytes && store.size > 0)) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      deleteEntry(oldestKey);
      removed += 1;
    }
    return removed;
  };

  const api = {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      // Refresh LRU insertion position on read
      store.delete(key);
      store.set(key, entry);
      return entry;
    },
    has(key) {
      return store.has(key);
    },
    set(key, entryObj, ttlOverrideMs = null) {
      deleteEntry(key);
      const bytes = estimatePayloadBytes(entryObj);
      const wrapped = {
        ...entryObj,
        timestamp: entryObj?.timestamp ?? entryObj?.cachedAt ?? Date.now(),
        ttlMs: ttlOverrideMs ?? entryObj?.ttlMs ?? defaultTtlMs,
        _bytes: bytes
      };
      // Skip storing single oversized item that exceeds 50% of this cache's entire byte budget
      if (bytes > Math.max(64 * 1024, Math.floor(maxBytes * 0.5))) {
        return api;
      }
      store.set(key, wrapped);
      totalBytes += bytes;
      prune(Date.now());
      return api;
    },
    delete(key) {
      return deleteEntry(key);
    },
    clear() {
      store.clear();
      totalBytes = 0;
    },
    keys() {
      return store.keys();
    },
    get size() {
      return store.size;
    },
    get bytes() {
      return totalBytes;
    }
  };

  registerManagedCache(name, {
    getSize: () => store.size,
    pruneFn: (now) => prune(now),
    clearFn: () => api.clear()
  });

  return api;
};

const sweepExpiredCaches = (now = Date.now()) => {
  pruneCacheStore(now);
  for (const handlers of managedRegistry.values()) {
    try {
      handlers.pruneFn(now);
    } catch {}
  }
};

const trimAllCaches = ({ aggressive = false } = {}) => {
  const now = Date.now();
  if (aggressive) {
    cacheStore.clear();
    cacheStoreBytes = 0;
    for (const handlers of managedRegistry.values()) {
      try {
        handlers.clearFn();
      } catch {}
    }
    lastWatchdogTrimAt = new Date(now).toISOString();
    totalWatchdogTrims += 1;
    return;
  }
  sweepExpiredCaches(now);
};

const getCacheRegistryStats = () => {
  const caches = {
    responseCache: {
      entries: cacheStore.size,
      approxMb: Number((cacheStoreBytes / (1024 * 1024)).toFixed(2)),
      inFlight: inFlightStore.size
    }
  };
  let totalEntries = cacheStore.size;
  for (const [name, handlers] of managedRegistry.entries()) {
    const count = Number(handlers.getSize() || 0);
    caches[name] = { entries: count };
    totalEntries += count;
  }
  return {
    totalEntries,
    caches,
    totalWatchdogTrims,
    lastWatchdogTrimAt
  };
};

// Periodic sweep so stale user/batch keys are freed even if never accessed again
const cacheSweepTimer = setInterval(() => {
  sweepExpiredCaches(Date.now());
}, 60 * 1000);
if (typeof cacheSweepTimer.unref === 'function') {
  cacheSweepTimer.unref();
}

const coalesceCached = async (
  key,
  ttlMs,
  fn,
  { maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES } = {}
) => {
  const now = Date.now();
  const cached = cacheStore.get(key);
  if (cached && cached.expiresAt > now) {
    // Move to most-recently-used position
    cacheStore.delete(key);
    cacheStore.set(key, cached);
    return cached.value;
  }

  if (inFlightStore.has(key)) {
    return inFlightStore.get(key);
  }

  const promise = (async () => {
    try {
      const value = await fn();
      const approxBytes = estimatePayloadBytes(value);
      // Do not pin huge individual blobs (> 4 MB) into the shared response cache
      if (approxBytes <= Math.floor(maxBytes * 0.25)) {
        removeCacheStoreEntry(key);
        cacheStore.set(key, {
          value,
          expiresAt: Date.now() + ttlMs,
          approxBytes
        });
        cacheStoreBytes += approxBytes;
        pruneCacheStore(Date.now(), maxEntries, maxBytes);
      }
      return value;
    } finally {
      inFlightStore.delete(key);
    }
  })();

  inFlightStore.set(key, promise);
  return promise;
};

const invalidateCacheKey = (key) => {
  removeCacheStoreEntry(key);
  inFlightStore.delete(key);
};

const invalidateCachePrefix = (prefix) => {
  for (const key of cacheStore.keys()) {
    if (String(key).startsWith(prefix)) {
      removeCacheStoreEntry(key);
    }
  }
  for (const key of inFlightStore.keys()) {
    if (String(key).startsWith(prefix)) {
      inFlightStore.delete(key);
    }
  }
};

const clearAllCache = () => {
  trimAllCaches({ aggressive: true });
  inFlightStore.clear();
};

module.exports = {
  coalesceCached,
  invalidateCacheKey,
  invalidateCachePrefix,
  clearAllCache,
  createManagedCache,
  registerManagedCache,
  sweepExpiredCaches,
  trimAllCaches,
  getCacheRegistryStats
};
