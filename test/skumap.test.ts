import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { openDb } from '../src/db.ts';
import { mapOrderLines, restrictedSkus, upsertSkuMapping } from '../src/skumap.ts';

describe('SKU mapping', () => {
  const db = openDb(':memory:');
  upsertSkuMapping(db, { variantId: '111', label: 'BPC-157', regenSku: '36', quantity: 1 }, 'admin@x');
  upsertSkuMapping(db, { variantId: '222', label: 'BPC-157 double', regenSku: '36', quantity: 2 }, 'admin@x');
  upsertSkuMapping(db, { variantId: '333', label: 'Consult', regenSku: null, quantity: 1 }, 'admin@x');

  test('maps variants to SKUs, multiplies quantities and merges the same SKU', () => {
    const m = mapOrderLines(db, [
      { variantId: '111', productHandle: 'a', title: 'A', quantity: 1 },
      { variantId: '222', productHandle: 'b', title: 'B', quantity: 2 },
    ]);
    assert.deepEqual(m.lines, [{ sku: '36', quantity: 5 }]);
    assert.deepEqual(m.unmapped, []);
  });
  test('skips non-pharmacy items and custom (variant-less) lines, reports unmapped variants', () => {
    const m = mapOrderLines(db, [
      { variantId: '333', productHandle: 'general-consult', title: 'Consult', quantity: 1 },
      { variantId: '999', productHandle: 'x', title: 'Unknown', quantity: 1 },
      { variantId: null, productHandle: null, title: 'Consultation fee', quantity: 1 },
    ]);
    assert.deepEqual(m.lines, []);
    assert.deepEqual(m.skipped.map((l) => l.title), ['Consult', 'Consultation fee']);
    assert.deepEqual(m.unmapped.map((l) => l.title), ['Unknown']);
  });
  test('updates an existing mapping and validates input', () => {
    upsertSkuMapping(db, { variantId: '111', label: 'BPC-157', regenSku: '37', quantity: 1 }, 'admin@x');
    assert.deepEqual(mapOrderLines(db, [{ variantId: '111', productHandle: 'a', title: 'A', quantity: 1 }]).lines, [{ sku: '37', quantity: 1 }]);
    assert.throws(() => upsertSkuMapping(db, { variantId: 'gid://x', label: '', regenSku: '1', quantity: 1 }, 'a'));
    assert.throws(() => upsertSkuMapping(db, { variantId: '1', label: '', regenSku: '1', quantity: 0 }, 'a'));
  });
});

describe('state shipping restrictions', () => {
  const r = [
    { sku: '36', restrictedStates: ['AL', 'MS', 'SC'] },
    { sku: '39', restrictedStates: ['AL'] },
  ];
  test('returns the SKUs restricted for the state (case-insensitive)', () => {
    assert.deepEqual(restrictedSkus(r, ['36', '39', '102'], 'al'), ['36', '39']);
    assert.deepEqual(restrictedSkus(r, ['36', '39', '102'], 'MS'), ['36']);
    assert.deepEqual(restrictedSkus(r, ['36', '39', '102'], 'TX'), []);
  });
});
