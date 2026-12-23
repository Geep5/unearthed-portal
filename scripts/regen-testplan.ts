// Runs Regen's channel go-live test plan against STAGING and writes docs/regen-testplan-report.md.
//   REGEN_API_KEY=… REGEN_WEBHOOK_SECRET=… npm run regen:testplan
// (REGEN_STAGING_KEY / REGEN_STAGING_WEBHOOK_SECRET are accepted too.) Secrets are never printed.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { LogMailer } from '../src/email.ts';
import { RegenClient, RegenError, type RegenOrder, type RegenOrderRequest, type RegenResponse } from '../src/regen.ts';
import { ShopifyClient } from '../src/shopify.ts';
import { signRegen } from '../src/signatures.ts';

const baseUrl = process.env.REGEN_BASE_URL || 'https://staging.regentherapy.com/api/channel/v1';
const apiKey = process.env.REGEN_API_KEY || process.env.REGEN_STAGING_KEY;
const webhookSecret = process.env.REGEN_WEBHOOK_SECRET || process.env.REGEN_STAGING_WEBHOOK_SECRET;
if (!apiKey || !webhookSecret) {
  console.error('Set REGEN_API_KEY and REGEN_WEBHOOK_SECRET (staging values).');
  process.exit(1);
}
if (!/staging/.test(baseUrl)) {
  console.error(`Refusing to run the test plan against a non-staging URL: ${baseUrl}`);
  process.exit(1);
}

const regen = new RegenClient({ baseUrl, apiKey });
const runId = `UW-TEST-${Date.now()}`;
const startedAt = new Date();

interface StepResult {
  n: string;
  name: string;
  expected: string;
  actual: string;
  pass: boolean | null; // null = manual
  evidence?: unknown;
}
const results: StepResult[] = [];

type Outcome = { status: number; headers: Headers | null; body: unknown; code: string | null };

async function call(method: string, path: string, body?: unknown): Promise<Outcome> {
  try {
    const res: RegenResponse<unknown> = await regen.request(method, path, body);
    return { status: res.status, headers: res.headers, body: res.body, code: null };
  } catch (err) {
    if (err instanceof RegenError) return { status: err.status, headers: null, body: { code: err.code, message: err.message, details: err.details }, code: err.code };
    throw err;
  }
}

function record(r: StepResult) {
  results.push(r);
  const mark = r.pass === null ? 'MANUAL' : r.pass ? 'PASS' : 'FAIL';
  console.log(`${mark.padEnd(6)} ${r.n}. ${r.name} — ${r.actual}`);
}

function order(n: number, over: Partial<RegenOrderRequest> = {}): RegenOrderRequest {
  return {
    externalId: `${runId}-${n}`,
    placedAt: new Date().toISOString(),
    buyer: { externalId: 'uw-test-buyer-1', name: 'Test Buyer (Unearthed QA)', email: 'qa+regen@unearthed-wellness.com', phone: '+15125550100', verified: true },
    shipTo: { name: 'Test Buyer', line1: '100 Congress Ave', line2: 'Suite 100', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US', phone: '+15125550100' },
    lines: [{ sku: '102', quantity: 1 }],
    notes: 'Unearthed Wellness integration test order — do not fulfil.',
    ...over,
  };
}

const orderSummary = (o: unknown) => {
  const x = o as RegenOrder & { totals?: unknown; lines?: unknown };
  return { externalId: x.externalId, status: x.status, statusReason: x.statusReason, orderReference: x.orderReference, lines: x.lines, totals: x.totals, fulfillment: x.fulfillment, updatedAt: x.updatedAt };
};

// 1. Products
{
  const r = await call('GET', '/products?limit=500');
  const data = (r.body as { data?: { sku: string; name: string; price: number; active: boolean; quantityAvailable: number | null }[] }).data ?? [];
  record({
    n: '1',
    name: 'List products (GET /products)',
    expected: '200 with the product list',
    actual: `${r.status}, ${data.length} products`,
    pass: r.status === 200 && data.length > 0,
    evidence: data.map((p) => ({ sku: p.sku, name: p.name, price: p.price, active: p.active, quantityAvailable: p.quantityAvailable })),
  });
}

// 2. Shipping restrictions
let restrictions: { sku: string; restrictedStates: string[] }[] = [];
{
  const r = await call('GET', '/shipping-restrictions');
  restrictions = (r.body as { data?: typeof restrictions }).data ?? [];
  record({
    n: '2',
    name: 'Shipping restrictions (GET /shipping-restrictions)',
    expected: '200 with SKU → restricted states',
    actual: `${r.status}, ${restrictions.length} restricted SKUs`,
    pass: r.status === 200,
    evidence: r.body,
  });
}

// 3. Create order
const first = order(1);
let firstStatus = 'unknown';
{
  const r = await call('POST', '/orders', first);
  firstStatus = (r.body as RegenOrder).status ?? r.code ?? 'unknown';
  record({
    n: '3',
    name: `Create order ${first.externalId} (POST /orders)`,
    expected: '201 with a status',
    actual: `${r.status}, status=${(r.body as RegenOrder).status}`,
    pass: r.status === 201 && typeof (r.body as RegenOrder).status === 'string',
    evidence: { request: first, response: orderSummary(r.body) },
  });
}

// 4. Idempotent replay
{
  const r = await call('POST', '/orders', first);
  const replay = r.headers?.get('idempotent-replay');
  record({
    n: '4',
    name: `Resend the same order ${first.externalId}`,
    expected: '200 with Idempotent-Replay: true, same order',
    actual: `${r.status}, Idempotent-Replay: ${replay ?? '(absent)'}`,
    pass: r.status === 200 && replay === 'true' && (r.body as RegenOrder).externalId === first.externalId,
    evidence: orderSummary(r.body),
  });
}

// 5. Unknown SKU
{
  const req = order(2, { lines: [{ sku: 'UW-NO-SUCH-SKU', quantity: 1 }] });
  const r = await call('POST', '/orders', req);
  record({
    n: '5',
    name: `Unknown SKU (${req.externalId})`,
    expected: '422 INVALID_LINES',
    actual: `${r.status} ${r.code ?? ''}`,
    pass: r.status === 422 && r.code === 'INVALID_LINES',
    evidence: r.body,
  });
}

// 6. Missing buyer.verified
{
  const req = order(3);
  const { verified: _omit, ...buyer } = req.buyer;
  const r = await call('POST', '/orders', { ...req, buyer });
  record({
    n: '6',
    name: `Missing buyer.verified (${req.externalId})`,
    expected: '400 INVALID_INPUT',
    actual: `${r.status} ${r.code ?? ''}`,
    pass: r.status === 400 && r.code === 'INVALID_INPUT',
    evidence: r.body,
  });
}

// 7. Create then cancel
const cancelReq = order(4);
{
  const created = await call('POST', '/orders', cancelReq);
  const r = await call('POST', `/orders/${encodeURIComponent(cancelReq.externalId)}/cancel`);
  record({
    n: '7',
    name: `Create then cancel (${cancelReq.externalId})`,
    expected: 'create 201, cancel 200 with status cancelled',
    actual: `create ${created.status}; cancel ${r.status}, status=${(r.body as RegenOrder).status ?? r.code}`,
    pass: created.status === 201 && r.status === 200 && (r.body as RegenOrder).status === 'cancelled',
    evidence: orderSummary(r.body),
  });
}

// 8. Poll updatedSince
{
  const since = new Date(startedAt.getTime() - 60_000).toISOString();
  const r = await call('GET', `/orders?${new URLSearchParams({ updatedSince: since, limit: '200' })}`);
  const data = ((r.body as { data?: RegenOrder[] }).data ?? []).filter((o) => o.externalId.startsWith(runId));
  const ids = data.map((o) => o.externalId).sort();
  const want = [first.externalId, cancelReq.externalId].sort();
  record({
    n: '8',
    name: `Poll GET /orders?updatedSince=${since}`,
    expected: `200 listing this run's orders (${want.join(', ')}) with current status`,
    actual: `${r.status}, this run's orders: ${data.map((o) => `${o.externalId}=${o.status}`).join(', ') || 'none'}`,
    pass: r.status === 200 && want.every((id) => ids.includes(id)) && data.find((o) => o.externalId === cancelReq.externalId)?.status === 'cancelled',
    evidence: data.map(orderSummary),
  });
}

// 9. Manual: shipping progression
record({
  n: '9',
  name: 'Ask Regen to move a test order to shipped, then delivered',
  expected: 'Regen staff move the order; we receive order.shipped / order.delivered webhooks and see it via polling',
  actual: `Manual. Send Regen this externalId: ${first.externalId} (status now ${firstStatus}; accept it, then ship and deliver). Cancelled for reference: ${cancelReq.externalId}.`,
  pass: null,
});

// 10. Local webhook signature verification (through the portal's real handler, in-memory DB, no network)
{
  const deps = {
    db: openDb(':memory:'),
    key: randomBytes(32),
    shopify: new ShopifyClient({ shop: 'unused.myshopify.com', clientId: 'unused', clientSecret: 'unused', apiVersion: '2026-10' }),
    regen,
    mailer: new LogMailer({ from: 'unused' }),
    externalIdPrefix: 'UW-',
    payment: {
      mode: 'card' as const,
      zelleRecipient: 'unused',
      zelleDisplayName: 'unused',
      windowDays: 5,
      reminderDays: 3,
      storeUrl: 'https://unearthed-wellness.com',
    },
    notify: { emails: [], portalBaseUrl: 'http://localhost:8080' },
    blockedShipStates: ['AL', 'MS', 'SC'],
    log: () => {},
  };
  const app = createApp({
    deps,
    production: false,
    publicUrl: 'http://localhost:8080',
    allowedOrigins: [],
    shopifyWebhookSecret: 'unused',
    regenWebhookSecret: webhookSecret,
    shopifyOrdersSince: null,
    intakeRateLimit: { max: 1, windowMs: 1000 },
    trustProxy: false,
  });
  const body = JSON.stringify({
    id: `evt_${runId}`,
    event: 'order.shipped',
    createdAt: new Date().toISOString(),
    data: { order: { externalId: first.externalId, status: 'accepted', updatedAt: new Date().toISOString(), fulfillment: { status: 'shipped', carrier: 'USPS', trackingNumber: '9400100000000000000000', trackingUrl: null } } },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = (id: string, sig: string, t = ts) => ({ 'x-webhook-id': id, 'x-webhook-event': 'order.shipped', 'x-webhook-timestamp': t, 'x-webhook-signature': sig, 'content-type': 'application/json' });
  const valid = await app.request('/webhooks/regen', { method: 'POST', headers: headers('evt-a', signRegen(webhookSecret, ts, body)), body });
  const altered = Buffer.from(body);
  altered[altered.length - 5] ^= 1;
  const tampered = await app.request('/webhooks/regen', { method: 'POST', headers: headers('evt-b', signRegen(webhookSecret, ts, body)), body: altered });
  const oldTs = String(Number(ts) - 6 * 60);
  const stale = await app.request('/webhooks/regen', { method: 'POST', headers: headers('evt-c', signRegen(webhookSecret, oldTs, body), oldTs), body });
  const dup = await app.request('/webhooks/regen', { method: 'POST', headers: headers('evt-a', signRegen(webhookSecret, ts, body)), body });
  const dupBody = (await dup.json()) as { duplicate?: boolean };
  record({
    n: '10',
    name: 'Local webhook signature verification (POST /webhooks/regen on the portal, staging signing secret)',
    expected: 'valid → 2xx; body altered by 1 byte → 401; timestamp 6 min old → 401; same X-Webhook-Id again → deduped',
    actual: `valid ${valid.status}; 1-byte-altered ${tampered.status}; stale ${stale.status}; duplicate ${dup.status} duplicate=${dupBody.duplicate === true}`,
    pass: valid.status === 200 && tampered.status === 401 && stale.status === 401 && dup.status === 200 && dupBody.duplicate === true,
  });
  deps.db.close();
}

// 11. Statement
{
  const from = new Date(startedAt.getTime() - 24 * 60 * 60_000).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 24 * 60 * 60_000).toISOString().slice(0, 10);
  const r = await call('GET', `/statement?${new URLSearchParams({ from, to })}`);
  const text = JSON.stringify(r.body);
  record({
    n: '11',
    name: `Statement (GET /statement?from=${from}&to=${to})`,
    expected: '200 with orders, amounts, paid and outstanding',
    actual: `${r.status}${text.includes(first.externalId) ? `, includes ${first.externalId}` : ''}`,
    pass: r.status === 200,
    evidence: r.body,
  });
}

// Extra checks the portal relies on
{
  const restricted = restrictions.find((x) => x.restrictedStates.length);
  if (restricted) {
    const st = restricted.restrictedStates[0];
    const req = order(5, { lines: [{ sku: restricted.sku, quantity: 1 }], shipTo: { ...order(5).shipTo, city: 'Test', state: st, postalCode: '36104' } });
    const r = await call('POST', '/orders', req);
    record({
      n: 'X1',
      name: `Restricted state: SKU ${restricted.sku} to ${st} (${req.externalId})`,
      expected: '422 SHIPPING_STATE_RESTRICTED (the portal blocks these before calling Regen)',
      actual: `${r.status} ${r.code ?? (r.body as RegenOrder).status}`,
      pass: r.status === 422 && r.code === 'SHIPPING_STATE_RESTRICTED',
      evidence: r.body,
    });
  }
  const conflict = await call('POST', '/orders', { ...first, lines: [{ sku: '102', quantity: 2 }] });
  record({
    n: 'X2',
    name: `Different order under an existing externalId (${first.externalId})`,
    expected: '409 DUPLICATE_EXTERNAL_ID',
    actual: `${conflict.status} ${conflict.code ?? ''}`,
    pass: conflict.status === 409 && conflict.code === 'DUPLICATE_EXTERNAL_ID',
    evidence: conflict.body,
  });
  const got = await call('GET', `/orders/${encodeURIComponent(first.externalId)}`);
  record({
    n: 'X3',
    name: `Get order (GET /orders/${first.externalId})`,
    expected: '200 with the order',
    actual: `${got.status}, status=${(got.body as RegenOrder).status}, fulfillment=${(got.body as RegenOrder).fulfillment?.status ?? 'none'}`,
    pass: got.status === 200,
    evidence: orderSummary(got.body),
  });
}

// ---- report -----------------------------------------------------------------------
const automated = results.filter((r) => r.pass !== null);
const passed = automated.filter((r) => r.pass).length;
const md = [
  '# Regen Channel API go-live test plan: staging report',
  '',
  `- Run: \`${runId}\``,
  `- Started: ${startedAt.toISOString()}`,
  `- Base URL: ${baseUrl}`,
  `- Automated steps passed: **${passed}/${automated.length}**; manual steps: ${results.length - automated.length}`,
  '',
  '| # | Step | Expected | Actual | Result |',
  '|---|------|----------|--------|--------|',
  ...results.map((r) => `| ${r.n} | ${r.name.replace(/\|/g, '\\|')} | ${r.expected.replace(/\|/g, '\\|')} | ${r.actual.replace(/\|/g, '\\|')} | ${r.pass === null ? 'MANUAL' : r.pass ? 'PASS' : '**FAIL**'} |`),
  '',
  '## Manual step for Regen',
  '',
  `Please move test order **\`${first.externalId}\`** (currently \`${firstStatus}\`) on staging to \`accepted\`, then \`shipped\` (with a tracking number), then \`delivered\`,`,
  'so we can confirm the `order.shipped` / `order.fulfillment_updated` / `order.delivered` webhooks and polling end to end.',
  `Test orders created by this run: ${[first.externalId, cancelReq.externalId].map((x) => `\`${x}\``).join(', ')} (the others were rejected by validation, as intended).`,
  '',
  '## Evidence',
  '',
  ...results
    .filter((r) => r.evidence !== undefined)
    .flatMap((r) => [`### ${r.n}. ${r.name}`, '', '```json', JSON.stringify(r.evidence, null, 2), '```', '']),
].join('\n');

const out = new URL('../docs/regen-testplan-report.md', import.meta.url);
writeFileSync(out, md);
console.log(`\n${passed}/${automated.length} automated steps passed. Report: docs/regen-testplan-report.md`);
process.exitCode = passed === automated.length ? 0 : 1;
