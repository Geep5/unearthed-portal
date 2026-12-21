import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { parseKey } from '../src/config.ts';
import { decrypt, encrypt, hashPassword, verifyPassword } from '../src/crypto.ts';
import { openDb } from '../src/db.ts';
import { createIntake, getIntake, parseIntakePayload } from '../src/intake.ts';

describe('AES-256-GCM encryption at rest', () => {
  const key = randomBytes(32);

  test('round-trips and uses a fresh IV each time', () => {
    const a = encrypt(key, 'Cancer (any type)', 'intake:in_1');
    const b = encrypt(key, 'Cancer (any type)', 'intake:in_1');
    assert.notEqual(a, b);
    assert.equal(decrypt(key, a, 'intake:in_1'), 'Cancer (any type)');
  });
  test('fails with the wrong key, wrong AAD (row binding), or tampered ciphertext', () => {
    const env = encrypt(key, 'secret answers', 'intake:in_1');
    assert.throws(() => decrypt(randomBytes(32), env, 'intake:in_1'));
    assert.throws(() => decrypt(key, env, 'intake:in_2'));
    const raw = Buffer.from(env.slice(3), 'base64url');
    raw[raw.length - 1] ^= 1;
    assert.throws(() => decrypt(key, `v1.${raw.toString('base64url')}`, 'intake:in_1'));
  });
  test('parses the key from hex or base64 and rejects wrong lengths', () => {
    const k = randomBytes(32);
    assert.deepEqual(parseKey(k.toString('hex')), k);
    assert.deepEqual(parseKey(k.toString('base64')), k);
    assert.throws(() => parseKey(randomBytes(16).toString('hex')));
  });
  test('intake answers are stored encrypted and read back intact', () => {
    const db = openDb(':memory:');
    const payload = parseIntakePayload({
      productHandle: 'bpc-157',
      variantId: '68207340912810',
      answers: { state: 'Texas', conditions: ['Cancer (any type)'], c1: true, weight: 180 },
      contact: { email: 'pat@example.com' },
    });
    const id = createIntake(db, key, payload);
    assert.match(id, /^in_[A-Za-z0-9_-]{24}$/);
    const row = db.prepare('SELECT payload_enc FROM intakes WHERE id = ?').get(id) as { payload_enc: string };
    assert.ok(!row.payload_enc.includes('Cancer') && !row.payload_enc.includes('pat@example.com'));
    const back = getIntake(db, key, id);
    assert.deepEqual(back?.answers, payload.answers);
    assert.equal(back?.contact.email, 'pat@example.com');
  });
});

describe('password hashing', () => {
  test('verifies the right password only', async () => {
    const h = await hashPassword('correct horse battery staple');
    assert.match(h, /^scrypt\$/);
    assert.equal(await verifyPassword('correct horse battery staple', h), true);
    assert.equal(await verifyPassword('correct horse battery stapl', h), false);
  });
});
