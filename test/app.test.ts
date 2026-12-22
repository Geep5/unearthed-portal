import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { createApp } from '../src/app.ts';
import type { Hono } from 'hono';
import { createUser } from '../src/auth.ts';
import { createIntake, parseIntakePayload } from '../src/intake.ts';
import { approve, getReview, ingestOrder } from '../src/reviews.ts';
import { signRegen } from '../src/signatures.ts';
import { upsertSkuMapping } from '../src/skumap.ts';
import { makeDeps, order } from './helpers.ts';

const SHOPIFY_SECRET = 'shopify-secret';
const REGEN_SECRET = 'regen-secret';
const ORIGIN = 'https://unearthed-wellness.com';

function setup(paymentMode: 'card' | 'zelle' = 'card') {
  const ctx = makeDeps({ paymentMode });
  const app = createApp({
    deps: ctx.deps,
    production: false,
    publicUrl: 'http://localhost:8080',
    allowedOrigins: [ORIGIN],
    shopifyWebhookSecret: SHOPIFY_SECRET,
    regenWebhookSecret: REGEN_SECRET,
    shopifyOrdersSince: null,
    intakeRateLimit: { max: 3, windowMs: 60_000 },
    trustProxy: true,
  });
  return { ...ctx, app };
}

const intakeBody = JSON.stringify({ productHandle: 'bpc-157', variantId: '111', answers: { state: 'Texas', dob: '1980-01-01' } });

describe('POST /api/intake', () => {
  test('stores the intake and returns an id, with CORS for the store origin', async () => {
    const { app } = setup();
    const pre = await app.request('/api/intake', {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
    const res = await app.request('/api/intake', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'fly-client-ip': '1.1.1.1' },
      body: intakeBody,
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.match(((await res.json()) as { intakeId: string }).intakeId, /^in_/);
  });
  test('rejects other origins, invalid bodies, and rate-limits per IP', async () => {
    const { app } = setup();
    const post = (headers: Record<string, string>, body = intakeBody) =>
      app.request('/api/intake', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    assert.equal((await post({ origin: 'https://evil.example', 'fly-client-ip': '2.2.2.2' })).status, 403);
    assert.equal((await post({ origin: ORIGIN, 'fly-client-ip': '3.3.3.3' }, '{"answers":[]}')).status, 400);
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await post({ origin: ORIGIN, 'fly-client-ip': '4.4.4.4' })).status);
    assert.deepEqual(statuses, [201, 201, 201, 429]);
    assert.equal((await post({ origin: ORIGIN, 'fly-client-ip': '5.5.5.5' })).status, 201);
  });
});

describe('POST /webhooks/shopify/orders-create', () => {
  test('rejects a bad HMAC and creates the case for a valid one (deduped by webhook id)', async () => {
    const { app, shopify, deps } = setup();
    const o = order();
    shopify.orders.set(o.id, o);
    const body = JSON.stringify({ id: 5001, admin_graphql_api_id: o.id });
    const hmac = createHmac('sha256', SHOPIFY_SECRET).update(body).digest('base64');
    const send = (h: string) =>
      app.request('/webhooks/shopify/orders-create', { method: 'POST', headers: { 'x-shopify-hmac-sha256': h, 'x-shopify-webhook-id': 'w1' }, body });
    assert.equal((await send('bad')).status, 401);
    assert.equal(getReview(deps, 1), null);
    assert.equal((await send(hmac)).status, 200);
    assert.equal(getReview(deps, 1)?.orderName, '#1001');
    assert.equal(await (await send(hmac)).text(), 'duplicate');
  });
});

describe('POST /webhooks/regen', () => {
  test('verifies signature and timestamp, dedupes on X-Webhook-Id', async () => {
    const { app } = setup();
    const body = JSON.stringify({ id: 'evt_1', event: 'ping', createdAt: new Date().toISOString(), data: {} });
    const ts = String(Math.floor(Date.now() / 1000));
    const send = (headers: Record<string, string>, b = body) => app.request('/webhooks/regen', { method: 'POST', headers, body: b });
    const good = { 'x-webhook-id': 'evt_1', 'x-webhook-event': 'ping', 'x-webhook-timestamp': ts, 'x-webhook-signature': signRegen(REGEN_SECRET, ts, body) };
    assert.equal((await send(good, body.replace('ping', 'pinG'))).status, 401);
    const old = String(Number(ts) - 600);
    assert.equal((await send({ ...good, 'x-webhook-timestamp': old, 'x-webhook-signature': signRegen(REGEN_SECRET, old, body) })).status, 401);
    const ok = await send(good);
    assert.equal(ok.status, 200);
    assert.deepEqual(await (await send(good)).json(), { ok: true, duplicate: true });
  });
});

describe('admin portal auth', () => {
  async function loginForm(app: Hono) {
    const page = await app.request('/login');
    const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0];
    const csrf = /name="_csrf" value="([^"]+)"/.exec(await page.text())?.[1] ?? '';
    return { cookie, csrf };
  }
  const post = (app: Hono, path: string, cookie: string, fields: Record<string, string>) =>
    app.request(path, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', 'fly-client-ip': '9.9.9.9' }, body: new URLSearchParams(fields) });

  test('login with CSRF, session cookie, and CSRF-protected decisions', async () => {
    const { app, deps } = setup();
    await createUser(deps.db, { email: 'dr@unearthed.test', name: 'Dr Test', role: 'medical_director', password: 'a-long-password-123' });
    assert.equal((await app.request('/admin')).status, 302);

    const f = await loginForm(app);
    assert.equal((await post(app, '/login', f.cookie, { email: 'dr@unearthed.test', password: 'a-long-password-123', _csrf: 'wrong' })).status, 400);
    const res = await post(app, '/login', f.cookie, { email: 'dr@unearthed.test', password: 'a-long-password-123', _csrf: f.csrf });
    assert.equal(res.status, 303);
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('uwp_session='));
    assert.ok(setCookie && /HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie));
    const session = setCookie.split(';')[0];

    const queue = await app.request('/admin', { headers: { cookie: session } });
    assert.equal(queue.status, 200);
    const csrf = /name="_csrf" value="([^"]+)"/.exec(await queue.text())?.[1];
    assert.ok(csrf);
    assert.equal((await post(app, '/admin/reviews/1/deny', session, { note: 'x' })).status, 403, 'missing CSRF token');
    assert.equal((await post(app, '/admin/reviews/1/deny', session, { note: 'x', _csrf: csrf })).status, 404, 'token accepted; case does not exist');
  });

  test('locks the account after 5 failed attempts, even for the right password', async () => {
    const { app, deps } = setup();
    await createUser(deps.db, { email: 'admin@unearthed.test', name: 'Admin', role: 'admin', password: 'a-long-password-123' });
    for (let i = 0; i < 5; i++) {
      const f = await loginForm(app);
      await post(app, '/login', f.cookie, { email: 'admin@unearthed.test', password: 'nope-nope-nope', _csrf: f.csrf });
    }
    const f = await loginForm(app);
    const res = await post(app, '/login', f.cookie, { email: 'admin@unearthed.test', password: 'a-long-password-123', _csrf: f.csrf });
    assert.equal(res.status, 401);
    assert.match(await res.text(), /temporarily locked/);
  });

  test('admins cannot approve or deny', async () => {
    const { app, deps } = setup();
    await createUser(deps.db, { email: 'admin@unearthed.test', name: 'Admin', role: 'admin', password: 'a-long-password-123' });
    const f = await loginForm(app);
    const res = await post(app, '/login', f.cookie, { email: 'admin@unearthed.test', password: 'a-long-password-123', _csrf: f.csrf });
    const session = res.headers.getSetCookie().find((c) => c.startsWith('uwp_session='))!.split(';')[0];
    const csrf = /name="_csrf" value="([^"]+)"/.exec(await (await app.request('/admin', { headers: { cookie: session } })).text())![1];
    assert.equal((await post(app, '/admin/reviews/1/approve', session, { note: 'x', _csrf: csrf })).status, 403);
  });

  test('zelle: the Awaiting payment tab lists the order, and an admin can record the payment', async () => {
    const { app, deps, regen, shopify } = setup('zelle');
    upsertSkuMapping(deps.db, { variantId: '111', label: 'BPC-157', regenSku: '36', quantity: 1 }, 'admin');
    const intakeId = createIntake(deps.db, deps.key, parseIntakePayload({ productHandle: 'bpc-157', answers: { state: 'Texas' } }));
    const o = order({ intakeId, financialStatus: 'PENDING' });
    shopify.orders.set(o.id, o);
    ingestOrder(deps, o, 'test');
    await approve(deps, { id: null, label: 'dr@unearthed.test' }, 1, 'ok');

    await createUser(deps.db, { email: 'admin@unearthed.test', name: 'Admin', role: 'admin', password: 'a-long-password-123' });
    const f = await loginForm(app);
    const res = await post(app, '/login', f.cookie, { email: 'admin@unearthed.test', password: 'a-long-password-123', _csrf: f.csrf });
    const session = res.headers.getSetCookie().find((c) => c.startsWith('uwp_session='))!.split(';')[0];
    const page = await (await app.request('/admin?tab=payment', { headers: { cookie: session } })).text();
    assert.match(page, /class="active" aria-current="page">Awaiting payment <span class="count">1<\/span>/);
    assert.match(page, /#1001/);
    assert.match(page, /\$149\.00/);
    assert.match(page, /5 days left/);
    const csrf = /name="_csrf" value="([^"]+)"/.exec(page)![1];

    const paid = await post(app, '/admin/reviews/1/payment', session, { amount: '149.00', note: 'conf 42', _csrf: csrf });
    assert.equal(paid.status, 303);
    assert.equal(paid.headers.get('location'), '/admin/reviews/1?done=paid');
    assert.equal(getReview(deps, 1)?.status, 'approved');
    assert.deepEqual(shopify.markedPaid, [o.id]);
    assert.equal(regen.requests.length, 1);
  });
});
