import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { signRegen, verifyRegenSignature, verifyShopifyHmac } from '../src/signatures.ts';

describe('Shopify webhook HMAC', () => {
  const secret = 'shpss_test_secret';
  const body = Buffer.from(JSON.stringify({ id: 1, admin_graphql_api_id: 'gid://shopify/Order/1' }));
  const header = createHmac('sha256', secret).update(body).digest('base64');

  test('accepts the signature Shopify computes over the raw body', () => {
    assert.equal(verifyShopifyHmac(body, header, secret), true);
  });
  test('rejects an altered body, wrong secret, or missing header', () => {
    const altered = Buffer.from(body);
    altered[5] ^= 1;
    assert.equal(verifyShopifyHmac(altered, header, secret), false);
    assert.equal(verifyShopifyHmac(body, header, 'other'), false);
    assert.equal(verifyShopifyHmac(body, undefined, secret), false);
    assert.equal(verifyShopifyHmac(body, header, ''), false);
  });
});

describe('Regen webhook signature', () => {
  const secret = 'whsec_test';
  const body = Buffer.from(JSON.stringify({ id: 'evt_1', event: 'order.shipped', data: { order: { externalId: 'UW-1' } } }));
  const ts = '1766300000';
  const sig = signRegen(secret, ts, body);

  test('signature is v1=hex(HMAC-SHA256(secret, "{timestamp}.{raw body}"))', () => {
    const expected = createHmac('sha256', secret).update(`${ts}.${body.toString()}`).digest('hex');
    assert.equal(sig, `v1=${expected}`);
  });
  test('accepts a valid signature inside the 5 minute window', () => {
    assert.deepEqual(verifyRegenSignature({ rawBody: body, timestamp: ts, signature: sig, secret, nowSec: 1766300000 + 299 }), { ok: true });
  });
  test('rejects a body altered by one byte', () => {
    const altered = Buffer.from(body);
    altered[altered.length - 3] ^= 1;
    assert.deepEqual(verifyRegenSignature({ rawBody: altered, timestamp: ts, signature: sig, secret, nowSec: 1766300000 }), {
      ok: false,
      reason: 'bad_signature',
    });
  });
  test('rejects timestamps older (or newer) than 5 minutes, even with a valid signature', () => {
    assert.equal(verifyRegenSignature({ rawBody: body, timestamp: ts, signature: sig, secret, nowSec: 1766300000 + 301 }).ok, false);
    assert.equal(verifyRegenSignature({ rawBody: body, timestamp: ts, signature: sig, secret, nowSec: 1766300000 - 301 }).ok, false);
  });
  test('rejects a re-signed timestamp that does not match the signature, and missing headers', () => {
    assert.equal(verifyRegenSignature({ rawBody: body, timestamp: '1766300001', signature: sig, secret, nowSec: 1766300000 }).ok, false);
    assert.equal(verifyRegenSignature({ rawBody: body, timestamp: undefined, signature: sig, secret }).ok, false);
    assert.equal(verifyRegenSignature({ rawBody: body, timestamp: ts, signature: 'v1=deadbeef', secret, nowSec: 1766300000 }).ok, false);
  });
  test('accepts any one of several comma-separated signatures (secret rotation)', () => {
    const header = `v1=${'0'.repeat(64)}, ${sig}`;
    assert.equal(verifyRegenSignature({ rawBody: body, timestamp: ts, signature: header, secret, nowSec: 1766300000 }).ok, true);
  });
});
