const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createLoadShedder, isHeavyEndpoint, isExemptFromShedding } = require('../middleware/loadShedder');
const { getLocalExecutionCapacity } = require('./codeExecutionService');
const {
  coalesceCached,
  invalidateCachePrefix,
  clearAllCache,
  createManagedCache,
  sweepExpiredCaches,
  trimAllCaches,
  getCacheRegistryStats
} = require('./responseCache');

const makeMockReq = ({ method = 'GET', url = '/api/tasks', origin = 'https://ssms.saranv.in', userId = 'u1' } = {}) => ({
  method,
  originalUrl: url,
  path: url.split('?')[0],
  headers: { origin, 'x-user-id': userId },
  ip: '127.0.0.1'
});

const makeMockRes = () => {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.body = null;
  res.setHeader = (k, v) => {
    res.headers[k] = v;
  };
  res.getHeader = (k) => res.headers[k];
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.body = payload;
    res.emit('finish');
    return res;
  };
  return res;
};

test('loadShedder exempts health probes and OPTIONS even under memory pressure', () => {
  assert.equal(isExemptFromShedding('GET', '/api/health/ready'), true);
  assert.equal(isExemptFromShedding('GET', '/api/traffic/public-config'), true);
  assert.equal(isExemptFromShedding('OPTIONS', '/api/tasks'), true);
  assert.equal(isHeavyEndpoint('/api/code/run'), true);
  assert.equal(isHeavyEndpoint('/api/analytics/dashboard'), true);
  assert.equal(isHeavyEndpoint('/api/tasks'), false);

  const mw = createLoadShedder({ maxRssMb: 300, getMemoryRssMb: () => 450 });
  let probeNextCalled = false;
  mw(makeMockReq({ url: '/api/health/live' }), makeMockRes(), () => { probeNextCalled = true; });
  assert.equal(probeNextCalled, true);

  // Regular API traffic receives clean CORS 503 with Retry-After instead of crashing container
  const res = makeMockRes();
  let appNextCalled = false;
  mw(makeMockReq({ url: '/api/tasks' }), res, () => { appNextCalled = true; });
  assert.equal(appNextCalled, false);
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://ssms.saranv.in');
  assert.equal(res.body.overloaded, true);
});

test('loadShedder caps heavy endpoints and releases slots when aborted client sockets close', () => {
  const mw = createLoadShedder({
    maxRssMb: 900,
    maxInflight: 50,
    maxHeavyInflight: 1,
    getMemoryRssMb: () => 120
  });

  const firstRes = makeMockRes();
  let firstAllowed = false;
  mw(makeMockReq({ url: '/api/code/submit' }), firstRes, () => { firstAllowed = true; });
  assert.equal(firstAllowed, true);
  assert.equal(mw.getStats().activeHeavyRequests, 1);

  const secondRes = makeMockRes();
  let secondAllowed = false;
  mw(makeMockReq({ url: '/api/analytics/leaderboard' }), secondRes, () => { secondAllowed = true; });
  assert.equal(secondAllowed, false);
  assert.equal(secondRes.statusCode, 503);

  // Simulate aborted client socket closing without finishing
  firstRes.emit('close');
  assert.equal(mw.getStats().activeHeavyRequests, 0);
  assert.equal(mw.getStats().activeRequests, 0);

  const thirdRes = makeMockRes();
  let thirdAllowed = false;
  mw(makeMockReq({ url: '/api/code/run' }), thirdRes, () => { thirdAllowed = true; });
  assert.equal(thirdAllowed, true);
  thirdRes.emit('finish');
  assert.equal(mw.getStats().activeHeavyRequests, 0);
});

test('getLocalExecutionCapacity offloads local code execution when RSS reaches memory threshold', () => {
  const tight = getLocalExecutionCapacity(420);
  assert.equal(tight.allowed, false);
  assert.equal(tight.reason, 'memory_pressure');

  const safe = getLocalExecutionCapacity(140);
  assert.equal(safe.allowed, true);
  assert.equal(safe.reason, 'ok');
});

test('coalesceCached deduplicates concurrent identical requests and avoids caching failures', async () => {
  clearAllCache();
  let calls = 0;

  const parallelResults = await Promise.all(
    Array.from({ length: 20 }, () =>
      coalesceCached('hot:rules:global', 5000, async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { version: 1, batch: 'all' };
      })
    )
  );

  assert.equal(calls, 1, 'All 20 concurrent requests should share 1 upstream call');
  assert.equal(parallelResults.length, 20);
  assert.deepEqual(parallelResults[0], { version: 1, batch: 'all' });

  // Second wave hits warm TTL cache
  const cachedHit = await coalesceCached('hot:rules:global', 5000, async () => {
    calls += 1;
    return { version: 2 };
  });
  assert.equal(calls, 1);
  assert.equal(cachedHit.version, 1);

  // Prefix invalidation clears cleanly
  invalidateCachePrefix('hot:rules:');
  const freshHit = await coalesceCached('hot:rules:global', 5000, async () => {
    calls += 1;
    return { version: 3 };
  });
  assert.equal(calls, 2);
  assert.equal(freshHit.version, 3);

  // Failed promises are never cached
  let errCalls = 0;
  await assert.rejects(
    () => coalesceCached('hot:fail', 5000, async () => {
      errCalls += 1;
      throw new Error('transient');
    }),
    /transient/
  );
  const recovered = await coalesceCached('hot:fail', 5000, async () => {
    errCalls += 1;
    return 'ok';
  });
  assert.equal(errCalls, 2);
  assert.equal(recovered, 'ok');
});

test('createManagedCache enforces entry/byte bounds, sweeps TTL entries, and clears on aggressive trim', () => {
  const testCache = createManagedCache('testBoundedCache', {
    maxEntries: 3,
    defaultTtlMs: 500,
    maxBytes: 1024
  });
  testCache.clear();

  const now = Date.now();
  testCache.set('k1', { data: 'a', timestamp: now - 1000 }); // already expired
  testCache.set('k2', { data: 'b', timestamp: now });
  testCache.set('k3', { data: 'c', timestamp: now });
  assert.equal(testCache.size, 2, 'Expired entry k1 should be pruned on set');

  testCache.set('k4', { data: 'd', timestamp: now });
  testCache.set('k5', { data: 'e', timestamp: now });
  assert.equal(testCache.size, 3, 'Should remain capped at maxEntries=3');
  assert.equal(testCache.has('k2'), false, 'Oldest LRU entry k2 should be evicted');

  // Huge payload exceeding >50% of maxBytes should not pin memory
  testCache.set('huge', { data: 'x'.repeat(2000), timestamp: now });
  assert.equal(testCache.has('huge'), false);

  sweepExpiredCaches(now + 2000);
  assert.equal(testCache.size, 0, 'sweepExpiredCaches should evict expired entries');

  testCache.set('active', { data: 'hello', timestamp: Date.now() });
  assert.equal(testCache.size, 1);
  trimAllCaches({ aggressive: true });
  assert.equal(testCache.size, 0, 'Aggressive watchdog trim clears managed caches');
  assert.ok(getCacheRegistryStats().totalWatchdogTrims >= 1);
});
