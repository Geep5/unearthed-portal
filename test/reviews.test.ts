import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { createIntake, parseIntakePayload } from '../src/intake.ts';
import { RegenError } from '../src/regen.ts';
import {
  applyRegenOrder,
  approve,
  casesNeedingFulfillmentSync,
  clearRestrictionsCache,
  DecisionError,
  deny,
  getReview,
  ingestOrder,
  listAudit,
  syncFulfillment,
} from '../src/reviews.ts';
import { upsertSkuMapping } from '../src/skumap.ts';
import { makeDeps, order, regenOrder } from './helpers.ts';

const director = { id: null, label: 'dr@unearthed.test' };

function setup(over: Parameters<typeof order>[0] = {}) {
  const ctx = makeDeps();
  const { deps } = ctx;
  upsertSkuMapping(deps.db, { variantId: '111', label: 'BPC-157', regenSku: '36', quantity: 1 }, 'admin');
  const intakeId = createIntake(
    deps.db,
    deps.key,
    parseIntakePayload({ productHandle: 'bpc-157', answers: { state: 'Texas', dob: '1980-01-01', preg: 'No' } }),
  );
  const o = order({ intakeId, ...over });
  ctx.shopify.orders.set(o.id, o);
  const res = ingestOrder(deps, o, 'test');
  assert.ok('reviewId' in res);
  return { ...ctx, reviewId: res.reviewId, intakeId, order: o };
}

beforeEach(() => clearRestrictionsCache());

describe('order ingestion', () => {
  test('creates one pending case per order and links the intake', () => {
    const { deps, reviewId, intakeId, order: o } = setup();
    const r = getReview(deps, reviewId);
    assert.equal(r?.status, 'pending_review');
    assert.equal(r?.intakeId, intakeId);
    assert.equal(r?.flag, null);
    assert.deepEqual(ingestOrder(deps, o, 'test'), { reviewId, created: false });
    const linked = deps.db.prepare('SELECT order_id FROM intakes WHERE id = ?').get(intakeId) as { order_id: string };
    assert.equal(linked.order_id, o.id);
  });
  test('flags orders without an intake, and skips unpaid or cancelled ones', () => {
    const { deps } = makeDeps();
    const res = ingestOrder(deps, order({ id: 'gid://shopify/Order/9', intakeId: null }), 'test');
    assert.ok('reviewId' in res);
    assert.match(getReview(deps, res.reviewId)?.flag ?? '', /No intake/);
    assert.deepEqual(ingestOrder(deps, order({ id: 'gid://shopify/Order/10', financialStatus: 'PENDING' }), 'test'), {
      skipped: 'financial status PENDING',
    });
    assert.ok('skipped' in ingestOrder(deps, order({ id: 'gid://shopify/Order/11', cancelledAt: '2026-12-20T00:00:00Z' }), 'test'));
  });
  test('flags a questionnaire filled for a different product', () => {
    const { deps } = setup();
    const id = createIntake(deps.db, deps.key, parseIntakePayload({ productHandle: 'nad', answers: { state: 'Texas' } }));
    const res = ingestOrder(deps, order({ id: 'gid://shopify/Order/12', name: '#1002', intakeId: id }), 'test');
    assert.ok('reviewId' in res);
    assert.match(getReview(deps, res.reviewId)?.flag ?? '', /questionnaire was for "nad"/);
  });
});

describe('approve', () => {
  test('places the Regen order with a verified buyer and ship-to, marks approved, emails the customer', async () => {
    const { deps, regen, mailer, reviewId } = setup();
    await approve(deps, director, reviewId, 'Reviewed, appropriate.');
    assert.equal(regen.requests.length, 1);
    const req = regen.requests[0];
    assert.equal(req.externalId, 'UW-1001');
    assert.equal(req.buyer.verified, true);
    assert.equal(req.buyer.email, 'pat@example.com');
    assert.equal(req.buyer.name, 'Pat Lee');
    assert.deepEqual(req.lines, [{ sku: '36', quantity: 1 }]);
    assert.equal(req.shipTo.state, 'TX');
    assert.equal(req.shipTo.country, 'US');
    const r = getReview(deps, reviewId);
    assert.equal(r?.status, 'approved');
    assert.equal(r?.decisionNote, 'Reviewed, appropriate.');
    assert.equal(r?.regen.externalId, 'UW-1001');
    assert.equal(r?.regen.reference, 'R-1');
    assert.equal(mailer.sent.length, 1);
    assert.equal(mailer.sent[0].to, 'pat@example.com');
    assert.match(mailer.sent[0].subject, /approved/);
    const actions = listAudit(deps, { reviewId }).map((a) => a.action);
    assert.ok(actions.includes('approved') && actions.includes('email_sent'));
    await assert.rejects(approve(deps, director, reviewId, 'again'), DecisionError);
  });

  test('is blocked when the SKU is restricted for the ship-to state; nothing is sent', async () => {
    const { deps, regen, mailer, reviewId } = setup({
      shippingAddress: { name: 'A', line1: '1 St', line2: null, city: 'Mobile', state: 'AL', postalCode: '36601', country: 'US', phone: null },
    });
    await assert.rejects(approve(deps, director, reviewId, 'ok'), /Regen cannot ship SKU 36 to AL/);
    assert.equal(regen.requests.length, 0);
    assert.equal(mailer.sent.length, 0);
    assert.equal(getReview(deps, reviewId)?.status, 'pending_review');
    assert.ok(listAudit(deps, { reviewId }).some((a) => a.action === 'approve_blocked'));
  });

  test('is blocked for a state Unearthed never ships to, even when Regen lists no restriction for the SKU', async () => {
    const { deps, regen, reviewId } = setup({
      shippingAddress: { name: 'A', line1: '1 St', line2: null, city: 'Columbia', state: 'sc', postalCode: '29201', country: 'US', phone: null },
    });
    regen.restrictions = [];
    await assert.rejects(approve(deps, director, reviewId, 'ok'), /does not ship to sc/);
    assert.equal(regen.requests.length, 0);
    assert.equal(getReview(deps, reviewId)?.status, 'pending_review');
  });

  test('is blocked for unmapped variants and unpaid orders', async () => {
    const { deps, regen, reviewId } = setup({
      id: 'gid://shopify/Order/77',
      financialStatus: 'AUTHORIZED',
      lines: [{ variantId: '999', productHandle: 'bpc-157', title: 'New thing', quantity: 1 }],
    });
    await assert.rejects(approve(deps, director, reviewId, 'ok'), (err: Error) => /No Regen SKU mapping/.test(err.message) && /AUTHORIZED/.test(err.message));
    assert.equal(regen.requests.length, 0);
  });

  test('requires a note', async () => {
    const { deps, reviewId } = setup();
    await assert.rejects(approve(deps, director, reviewId, '  '), /note is required/);
  });

  test('keeps the case open and surfaces the error when Regen rejects (422)', async () => {
    const { deps, regen, mailer, reviewId } = setup();
    regen.respond = () => {
      throw new RegenError(422, 'INVALID_LINES', 'SKU 36 is not available');
    };
    await assert.rejects(approve(deps, director, reviewId, 'ok'), /422 INVALID_LINES/);
    const r = getReview(deps, reviewId);
    assert.equal(r?.status, 'pending_review');
    assert.match(r?.lastError ?? '', /INVALID_LINES/);
    assert.equal(mailer.sent.length, 0);

    // A retry after the problem is fixed succeeds (Regen is idempotent on externalId).
    regen.respond = (req) => ({ status: 201, headers: new Headers(), body: regenOrder(req.externalId, { status: 'pending_review' }) });
    await approve(deps, director, reviewId, 'ok');
    assert.equal(getReview(deps, reviewId)?.status, 'approved');
    assert.equal(getReview(deps, reviewId)?.lastError, null);
  });

  test('treats an order Regen returns as rejected as a failure; staff are notified, the customer is not emailed', async () => {
    const { deps, regen, mailer, reviewId } = setup();
    regen.respond = (req) => ({ status: 201, headers: new Headers(), body: regenOrder(req.externalId, { status: 'rejected', statusReason: 'Buyer not eligible' }) });
    await assert.rejects(approve(deps, director, reviewId, 'ok'), /Buyer not eligible/);
    assert.equal(getReview(deps, reviewId)?.status, 'pending_review');
    assert.deepEqual(
      mailer.sent.map((m) => [m.to, m.subject]),
      [['eadenwellness@gmail.com', 'Pharmacy rejected order #1001']],
    );
  });

  test('approves without a pharmacy order when every line is a non-pharmacy item', async () => {
    const { deps, regen, mailer, reviewId } = setup({ lines: [{ variantId: '333', productHandle: 'general-consult', title: 'Consult', quantity: 1 }] });
    upsertSkuMapping(deps.db, { variantId: '333', label: 'Consult', regenSku: null, quantity: 1 }, 'admin');
    await approve(deps, director, reviewId, 'Consult only');
    assert.equal(regen.requests.length, 0);
    assert.equal(getReview(deps, reviewId)?.status, 'approved');
    assert.equal(mailer.sent.length, 1);
  });
});

describe('deny', () => {
  test('cancels + refunds in Shopify, marks denied, sends the denial email', async () => {
    const { deps, shopify, regen, mailer, reviewId, order: o } = setup();
    await deny(deps, director, reviewId, 'Contraindication');
    assert.deepEqual(shopify.cancelled.map((c) => [c.id, c.refund]), [[o.id, true]]);
    assert.equal(regen.requests.length, 0);
    const r = getReview(deps, reviewId);
    assert.equal(r?.status, 'denied');
    assert.equal(r?.decisionNote, 'Contraindication');
    assert.equal(mailer.sent.length, 1);
    const m = mailer.sent[0];
    assert.match(m.text, /licensed provider/);
    assert.match(m.text, /isn't appropriate for you right now/);
    assert.match(m.text, /refund/);
    assert.match(m.text, /hello@unearthed-wellness\.com/);
    assert.doesNotMatch(m.text, /Contraindication/, 'internal note never reaches the customer');
  });

  test('keeps the case open if Shopify cannot cancel', async () => {
    const { deps, shopify, mailer, reviewId } = setup();
    shopify.cancelError = new Error('Order has already been fulfilled');
    await assert.rejects(deny(deps, director, reviewId, 'no'), /already been fulfilled/);
    assert.equal(getReview(deps, reviewId)?.status, 'pending_review');
    assert.equal(mailer.sent.length, 0);
  });

  test('an order already cancelled in Shopify is marked denied without a second cancel or a refund email', async () => {
    const { deps, shopify, mailer, reviewId, order: o } = setup();
    shopify.orders.set(o.id, { ...o, cancelledAt: '2026-12-21T09:00:00Z' });
    await deny(deps, director, reviewId, 'no');
    assert.equal(shopify.cancelled.length, 0);
    assert.equal(mailer.sent.length, 0);
    assert.equal(getReview(deps, reviewId)?.status, 'denied');
    assert.match(getReview(deps, reviewId)?.lastError ?? '', /already cancelled in Shopify/);
  });
});

describe('decisions use the current Shopify order', () => {
  test('approval is blocked once the order was cancelled in Shopify after ingestion', async () => {
    const { deps, shopify, regen, reviewId, order: o } = setup();
    shopify.orders.set(o.id, { ...o, cancelledAt: '2026-12-21T09:00:00Z' });
    await assert.rejects(approve(deps, director, reviewId, 'ok'), /cancelled in Shopify/);
    assert.equal(regen.requests.length, 0);
  });
  test('a ship-to edited in Shopify after checkout is what Regen receives (and is re-checked for restrictions)', async () => {
    const { deps, shopify, regen, reviewId, order: o } = setup();
    shopify.orders.set(o.id, { ...o, shippingAddress: { ...o.shippingAddress!, city: 'Jackson', state: 'MS', postalCode: '39201' } });
    await assert.rejects(approve(deps, director, reviewId, 'ok'), /cannot ship SKU 36 to MS/);
    shopify.orders.set(o.id, { ...o, shippingAddress: { ...o.shippingAddress!, city: 'Denver', state: 'CO', postalCode: '80202' } });
    await approve(deps, director, reviewId, 'ok');
    assert.equal(regen.requests[0].shipTo.state, 'CO');
    assert.equal(getReview(deps, reviewId)?.shipState, 'CO');
  });
});

describe('Regen updates', () => {
  async function approved() {
    const ctx = setup();
    await approve(ctx.deps, director, ctx.reviewId, 'ok');
    return ctx;
  }
  const t0 = Date.now() + 60_000;
  const at = (min: number) => new Date(t0 + min * 60_000).toISOString();

  test('shipped with tracking creates one Shopify fulfillment; new tracking updates it; delivered is recorded', async () => {
    const { deps, shopify, reviewId, order: o } = await approved();
    const shipped = regenOrder('UW-1001', {
      status: 'accepted',
      updatedAt: at(1),
      fulfillment: { status: 'shipped', carrier: 'USPS', trackingNumber: '9400111', trackingUrl: 'https://t.example/9400111', shippedAt: at(1), deliveredAt: null },
    });
    assert.equal(await applyRegenOrder(deps, shipped, 'test'), 'applied');
    assert.equal(await applyRegenOrder(deps, shipped, 'test'), 'applied');
    assert.deepEqual(shopify.fulfilled, [{ id: o.id, tracking: { number: '9400111', company: 'USPS', url: 'https://t.example/9400111' } }]);

    await applyRegenOrder(deps, { ...shipped, updatedAt: at(2), fulfillment: { ...shipped.fulfillment!, status: 'in_transit', trackingNumber: '9400222' } }, 'test');
    assert.equal(shopify.trackingUpdates.length, 1);
    assert.equal(shopify.trackingUpdates[0].tracking.number, '9400222');

    await applyRegenOrder(deps, { ...shipped, updatedAt: at(3), fulfillment: { ...shipped.fulfillment!, status: 'delivered', trackingNumber: '9400222', deliveredAt: at(3) } }, 'test');
    const r = getReview(deps, reviewId);
    assert.equal(r?.deliveredAt, at(3));
    assert.equal(shopify.fulfilled.length, 1);
    assert.deepEqual(casesNeedingFulfillmentSync(deps.db), []);
  });

  test('label_created does not fulfil yet; older updates are ignored', async () => {
    const { deps, shopify, reviewId } = await approved();
    await applyRegenOrder(
      deps,
      regenOrder('UW-1001', { status: 'accepted', updatedAt: at(5), fulfillment: { status: 'label_created', carrier: 'USPS', trackingNumber: '1', trackingUrl: null, shippedAt: null, deliveredAt: null } }),
      'test',
    );
    assert.equal(shopify.fulfilled.length, 0);
    assert.equal(await applyRegenOrder(deps, regenOrder('UW-1001', { status: 'cancelled', updatedAt: at(4) }), 'test'), 'stale');
    assert.equal(getReview(deps, reviewId)?.regen.status, 'accepted');
  });

  test('rejected or cancelled by Regen flags the case for an admin and notifies staff (without the reason)', async () => {
    const { deps, mailer, reviewId } = await approved();
    await applyRegenOrder(deps, regenOrder('UW-1001', { status: 'rejected', statusReason: 'Out of stock', updatedAt: at(10) }), 'test');
    assert.match(getReview(deps, reviewId)?.flag ?? '', /Regen rejected this order: Out of stock/);
    const staff = mailer.sent.filter((m) => m.to === 'eadenwellness@gmail.com');
    assert.equal(staff.length, 1);
    assert.match(staff[0].text, /https:\/\/portal\.test\/admin\/reviews\/1/);
    assert.doesNotMatch(staff[0].text, /Out of stock|Pat|pat@example\.com/);
  });

  test('ignores orders that are not ours', async () => {
    const { deps } = setup();
    assert.equal(await applyRegenOrder(deps, regenOrder('UW-TEST-1'), 'test'), 'unknown');
  });

  test('a failed Shopify fulfillment is stored and retried later', async () => {
    const { deps, shopify, reviewId } = await approved();
    const original = shopify.fulfillOrder.bind(shopify);
    shopify.fulfillOrder = async () => {
      throw new Error('Shopify down');
    };
    await applyRegenOrder(
      deps,
      regenOrder('UW-1001', { status: 'accepted', updatedAt: at(1), fulfillment: { status: 'shipped', carrier: 'UPS', trackingNumber: 'Z1', trackingUrl: null, shippedAt: at(1), deliveredAt: null } }),
      'test',
    );
    assert.match(getReview(deps, reviewId)?.lastError ?? '', /Shopify down/);
    assert.deepEqual(casesNeedingFulfillmentSync(deps.db), [reviewId]);
    shopify.fulfillOrder = original;
    await syncFulfillment(deps, reviewId);
    assert.equal(shopify.fulfilled.length, 1);
    assert.equal(getReview(deps, reviewId)?.lastError, null);
  });
});
