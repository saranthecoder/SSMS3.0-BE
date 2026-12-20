const test = require('node:test');
const assert = require('node:assert/strict');
const { computeDailySrst, SRST_SLAB_AMOUNT, SRST_TAX_PER_SLAB } = require('./dailySrstHelper');

test('computeDailySrst charges 0 below 5 lakh', () => {
  assert.deepEqual(computeDailySrst(0), { previousBalance: 0, slabs: 0, taxAmount: 0, newBalance: 0 });
  assert.deepEqual(computeDailySrst(499999), { previousBalance: 499999, slabs: 0, taxAmount: 0, newBalance: 499999 });
});

test('computeDailySrst charges 10% (50,000) for every full 5 lakh slab', () => {
  assert.equal(SRST_SLAB_AMOUNT, 500000);
  assert.equal(SRST_TAX_PER_SLAB, 50000);

  assert.deepEqual(computeDailySrst(500000), { previousBalance: 500000, slabs: 1, taxAmount: 50000, newBalance: 450000 });
  assert.deepEqual(computeDailySrst(850000), { previousBalance: 850000, slabs: 1, taxAmount: 50000, newBalance: 800000 });
  assert.deepEqual(computeDailySrst(1000000), { previousBalance: 1000000, slabs: 2, taxAmount: 100000, newBalance: 900000 });
  assert.deepEqual(computeDailySrst(1750000), { previousBalance: 1750000, slabs: 3, taxAmount: 150000, newBalance: 1600000 });
});
