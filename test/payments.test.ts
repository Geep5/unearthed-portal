import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { businessClock, endOfBusinessDay } from '../src/clock.ts';
import { loadConfig } from '../src/config.ts';
import type { EmailMessage } from '../src/email.ts';
import { createIntake, parseIntakePayload } from '../src/intake.ts';
import { notifyNewCases, sendDigestIfDue } from '../src/notify.ts';
import { markPaymentReceived, parseAmountCents, retryPharmacy, runPaymentDeadlines } from '../src/payments.ts';
import { RegenError } from '../src/regen.ts';
import { approve, clearRestrictionsCache, DAY_MS, deny, getReview, ingestOrder, listAudit, listReviews } from '../src/reviews.ts';
import { upsertSkuMapping } from '../src/skumap.ts';
import { makeDeps, order, regenOrder } from './helpers.ts';

const director = { id: null, label: 'dr@unearthed.test' };
const admin = { id: null, label: 'admin@unearthed.test' };
const STAFF = 'eadenwellness@gmail.com';

/** A Zelle-mode case for an unpaid (manual payment) order, with a stored questionnaire. */
function setup(over: Parameters<typeof order>[0] = {}) {
  const ctx = makeDeps({ paymentMode: 'zelle' });
  const { deps } = ctx;
  upsertSkuMapping(deps.db, { variantId: '111', label: 'BPC-157', regenSku: '36', quantity: 1 }, 'admin');
  const intakeId = createIntake(
    deps.db,
    deps.key,
    parseIntakePayload({
      productHandle: 'bpc-157',
      answers: { state: 'Texas', dob: '1980-01-01', meds: 'Metformin 500mg' },
      contact: { email: 'pat@example.com', name: 'Pat Lee', phone: '+15555550100' },
    }),
  );
  const o = order({ intakeId, financialStatus: 'PENDING', ...over });
  ctx.shopify.orders.set(o.id, o);
  const res = ingestOrder(deps, o, 'test');
  assert.ok('reviewId' in res, 'an unpaid order opens a case in zelle mode');
  return { ...ctx, reviewId: res.reviewId, order: o };
}

async function approvedAwaitingPayment(over: Parameters<typeof order>[0] = {}) {
  const ctx = setup(over);
  assert.equal(await approve(ctx.deps, director, ctx.reviewId, 'Appropriate.'), 'awaiting_payment');
  const r = getReview(ctx.deps, ctx.reviewId)!;
  ctx.mailer.sent.length = 0;
  return { ...ctx, approvedAt: Date.parse(r.decidedAt!), dueAt: Date.parse(r.payment.dueAt!) };
}

const customerMail = (sent: EmailMessage[]) => sent.filter((m) => m.to === 'pat@example.com');

beforeEach(() => clearRestrictionsCache());

describe('zelle approval', () => {
  test('moves the case to awaiting_payment and emails Zelle instructions; no pharmacy order yet', async () => {
    const { deps, regen, shopify, mailer, reviewId } = setup();
    const before = Date.now();
    assert.equal(await approve(deps, director, reviewId, 'Appropriate.'), 'awaiting_payment');

    assert.equal(regen.requests.length, 0, 'Regen is not called before payment');
    assert.equal(shopify.markedPaid.length, 0);
    const r = getReview(deps, reviewId)!;
    assert.equal(r.status, 'awaiting_payment');
    assert.equal(r.payment.amountDue, '149.00');
    assert.equal(r.payment.currency, 'USD');
    // Window: 5 days, to the end of that day in Los Angeles (the email names the day).
    const decidedAt = Date.parse(r.decidedAt!);
    const dueAt = new Date(r.payment.dueAt!);
    assert.ok(decidedAt >= before);
    assert.equal(businessClock(dueAt).date, businessClock(new Date(decidedAt + 5 * DAY_MS)).date);
    assert.equal(businessClock(dueAt).hour, 23);
    assert.equal(businessClock(new Date(dueAt.getTime() + 1000)).hour, 0, 'the last second of that day');

    const mails = customerMail(mailer.sent);
    assert.equal(mails.length, 1);
    const m = mails[0];
    assert.match(m.subject, /#1001 is approved/);
    assert.match(m.text, /\$149\.00/);
    assert.match(m.text, /Send by Zelle to: eadenwellness@gmail\.com \(Eaden Inc\.\)/);
    assert.match(m.text, /Memo: #1001/);
    assert.match(m.text, /put your order number, #1001, in the Zelle memo/);
    assert.match(m.text, /within 5 days/);
    assert.match(m.text, /ships after we confirm your payment/);
    assert.match(m.html, /\$149\.00/);
    assert.doesNotMatch(m.text, /Appropriate/, 'the internal note never reaches the customer');
    assert.deepEqual(listReviews(deps, 'payment').map((x) => x.id), [reviewId]);
  });

  test('still enforces every non-payment precheck (e.g. state restriction)', async () => {
    const { deps, mailer, reviewId } = setup({
      shippingAddress: { name: 'A', line1: '1 St', line2: null, city: 'Mobile', state: 'AL', postalCode: '36601', country: 'US', phone: null },
    });
    await assert.rejects(approve(deps, director, reviewId, 'ok'), (err: Error) => /cannot ship SKU 36 to AL/.test(err.message) && !/Payment status/.test(err.message));
    assert.equal(getReview(deps, reviewId)?.status, 'pending_review');
    assert.equal(customerMail(mailer.sent).length, 0);
  });

  test('an order that is already paid goes straight to the pharmacy, as in card mode', async () => {
    const { deps, regen, mailer, reviewId } = setup({ financialStatus: 'PAID' });
    assert.equal(await approve(deps, director, reviewId, 'ok'), 'approved');
    assert.equal(regen.requests.length, 1);
    assert.match(customerMail(mailer.sent)[0].text, /being prepared by our partner pharmacy/);
  });
});

describe('mark payment received', () => {
  test('marks the Shopify order paid, places the Regen order, emails the customer, audits it', async () => {
    const { deps, shopify, regen, mailer, reviewId, order: o } = await approvedAwaitingPayment();
    await markPaymentReceived(deps, admin, reviewId, { amount: '$149.00', note: 'Zelle conf ABC123' });

    assert.deepEqual(shopify.markedPaid, [o.id]);
    assert.equal(regen.requests.length, 1);
    const req = regen.requests[0];
    assert.equal(req.externalId, 'UW-1001');
    assert.equal(req.buyer.verified, true);
    assert.equal(req.buyer.name, 'Pat Lee');
    assert.deepEqual(req.lines, [{ sku: '36', quantity: 1 }]);
    assert.equal(req.shipTo.state, 'TX');

    const r = getReview(deps, reviewId)!;
    assert.equal(r.status, 'approved');
    assert.equal(r.financialStatus, 'PAID');
    assert.equal(r.payment.paidAmount, '149.00');
    assert.equal(r.payment.note, 'Zelle conf ABC123');
    assert.equal(r.regen.reference, 'R-1');
    assert.equal(r.lastError, null);

    const mails = customerMail(mailer.sent);
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /Payment received/);
    assert.match(mails[0].text, /received your payment of \$149\.00 for order #1001/);

    const actions = listAudit(deps, { reviewId }).map((a) => a.action);
    assert.ok(actions.includes('payment_received') && actions.includes('sent_to_pharmacy'));
    const received = listAudit(deps, { reviewId }).find((a) => a.action === 'payment_received')!;
    assert.equal(received.actor, 'admin@unearthed.test');
    assert.equal(received.note, 'Zelle conf ABC123');
    assert.deepEqual(listReviews(deps, 'paid').map((x) => x.id), [reviewId]);
  });

  test('requires a valid amount, at least the amount due, before touching Shopify', async () => {
    const { deps, shopify, reviewId } = await approvedAwaitingPayment();
    await assert.rejects(markPaymentReceived(deps, admin, reviewId, { amount: 'abc', note: '' }), /Enter the amount/);
    await assert.rejects(markPaymentReceived(deps, admin, reviewId, { amount: '100', note: '' }), /less than the amount due \(\$149\.00\)/);
    assert.equal(shopify.markedPaid.length, 0);
    assert.equal(getReview(deps, reviewId)?.status, 'awaiting_payment');
  });

  test('a Regen failure keeps the case paid_pending_fulfillment with the error; a retry places the order', async () => {
    const { deps, shopify, regen, mailer, reviewId } = await approvedAwaitingPayment();
    regen.respond = () => {
      throw new RegenError(503, 'UNAVAILABLE', 'maintenance');
    };
    await assert.rejects(markPaymentReceived(deps, admin, reviewId, { amount: '149', note: '' }), /503 UNAVAILABLE/);
    let r = getReview(deps, reviewId)!;
    assert.equal(r.status, 'paid_pending_fulfillment');
    assert.match(r.lastError ?? '', /UNAVAILABLE/);
    assert.equal(shopify.markedPaid.length, 1, 'the payment is recorded in Shopify');
    assert.equal(customerMail(mailer.sent).length, 0, 'no "preparing your order" email before the pharmacy has it');
    assert.deepEqual(listReviews(deps, 'attention').map((x) => x.id), [reviewId]);

    regen.respond = (req) => ({ status: 201, headers: new Headers(), body: regenOrder(req.externalId, { status: 'accepted' }) });
    await retryPharmacy(deps, director, reviewId);
    r = getReview(deps, reviewId)!;
    assert.equal(r.status, 'approved');
    assert.equal(r.lastError, null);
    assert.equal(shopify.markedPaid.length, 1, 'not marked paid twice');
    assert.equal(customerMail(mailer.sent).length, 1);
  });

  test('is refused for a case that is not awaiting payment', async () => {
    const { deps, reviewId } = setup();
    await assert.rejects(markPaymentReceived(deps, admin, reviewId, { amount: '149', note: '' }), /pending review, not awaiting payment/);
  });
});

describe('zelle denial', () => {
  test('cancels the unpaid order without a refund (restocked) and sends a denial email with no refund wording', async () => {
    const { deps, shopify, regen, mailer, reviewId, order: o } = setup();
    assert.deepEqual(await deny(deps, director, reviewId, 'Contraindication'), { refunded: false });
    assert.deepEqual(shopify.cancelled.map((c) => [c.id, c.refund]), [[o.id, false]]);
    assert.equal(regen.requests.length, 0);
    assert.equal(getReview(deps, reviewId)?.status, 'denied');
    const [m] = customerMail(mailer.sent);
    assert.match(m.text, /isn't appropriate for you right now/);
    assert.match(m.text, /won't be charged/);
    assert.doesNotMatch(m.text, /refund/i);
    assert.doesNotMatch(m.text, /Contraindication/);
  });
});

describe('payment deadlines', () => {
  test('reminder on day 3 (once), expiry after day 5: cancel without refund, email, audit', async () => {
    const { deps, shopify, mailer, reviewId, order: o, approvedAt, dueAt } = await approvedAwaitingPayment();
    const at = (days: number, minutes = 0) => new Date(approvedAt + days * DAY_MS + minutes * 60_000);
    const aroundDue = (minutes: number) => new Date(dueAt + minutes * 60_000);

    assert.deepEqual(await runPaymentDeadlines(deps, at(3, -1)), { reminded: 0, expired: 0, failed: 0 });
    assert.deepEqual(await runPaymentDeadlines(deps, at(3, 1)), { reminded: 1, expired: 0, failed: 0 });
    assert.deepEqual(await runPaymentDeadlines(deps, at(4)), { reminded: 0, expired: 0, failed: 0 }, 'the reminder goes out once');
    const reminders = customerMail(mailer.sent);
    assert.equal(reminders.length, 1);
    assert.match(reminders[0].subject, /Reminder: payment/);
    assert.match(reminders[0].text, /\$149\.00/);
    assert.match(reminders[0].text, /Memo: #1001/);
    assert.ok(getReview(deps, reviewId)?.payment.reminderAt);

    assert.deepEqual(await runPaymentDeadlines(deps, aroundDue(-1)), { reminded: 0, expired: 0, failed: 0 });
    assert.equal(shopify.cancelled.length, 0);
    assert.deepEqual(await runPaymentDeadlines(deps, aroundDue(1)), { reminded: 0, expired: 1, failed: 0 });

    assert.deepEqual(shopify.cancelled.map((c) => [c.id, c.refund]), [[o.id, false]]);
    const r = getReview(deps, reviewId)!;
    assert.equal(r.status, 'expired');
    assert.ok(r.closedAt);
    const expiry = customerMail(mailer.sent)[1];
    assert.match(expiry.subject, /has been cancelled/);
    assert.match(expiry.text, /within 5 days/);
    assert.match(expiry.text, /https:\/\/unearthed-wellness\.com/);
    assert.doesNotMatch(expiry.text, /refund/i);
    assert.ok(listAudit(deps, { reviewId }).some((a) => a.action === 'payment_expired' && a.actor === 'system:payment-deadlines'));
    assert.deepEqual(listReviews(deps, 'closed').map((x) => x.id), [reviewId]);
    assert.deepEqual(await runPaymentDeadlines(deps, at(6)), { reminded: 0, expired: 0, failed: 0 });
  });

  test('an order already paid in Shopify is flagged instead of cancelled', async () => {
    const { deps, shopify, reviewId, order: o, dueAt } = await approvedAwaitingPayment();
    shopify.orders.set(o.id, { ...shopify.orders.get(o.id)!, financialStatus: 'PAID' });
    assert.deepEqual(await runPaymentDeadlines(deps, new Date(dueAt + DAY_MS)), { reminded: 0, expired: 0, failed: 0 });
    assert.equal(shopify.cancelled.length, 0);
    const r = getReview(deps, reviewId)!;
    assert.equal(r.status, 'awaiting_payment');
    assert.match(r.flag ?? '', /Shopify shows this order as paid/);
  });

  test('a failed Shopify cancel leaves the case open with the error, and is retried', async () => {
    const { deps, shopify, reviewId, dueAt } = await approvedAwaitingPayment();
    shopify.cancelError = new Error('Shopify down');
    const late = new Date(dueAt + DAY_MS);
    assert.deepEqual(await runPaymentDeadlines(deps, late), { reminded: 0, expired: 0, failed: 1 });
    assert.equal(getReview(deps, reviewId)?.status, 'awaiting_payment');
    assert.match(getReview(deps, reviewId)?.lastError ?? '', /Shopify down/);
    shopify.cancelError = null;
    assert.equal((await runPaymentDeadlines(deps, late)).expired, 1);
  });
});

describe('staff notifications', () => {
  test('a new case emails NOTIFY_EMAILS with only the link, order number and product', async () => {
    const { deps, mailer, reviewId } = setup();
    assert.equal(await notifyNewCases(deps), 1);
    assert.equal(await notifyNewCases(deps), 0, 'sent once');
    assert.equal(mailer.sent.length, 1);
    const m = mailer.sent[0];
    assert.equal(m.to, STAFF);
    assert.equal(m.subject, 'New questionnaire to review');
    assert.match(m.text, /Order: #1001/);
    assert.match(m.text, /Product: BPC-157/);
    assert.match(m.text, new RegExp(`https://portal\\.test/admin/reviews/${reviewId}`));
    for (const phi of ['Pat', 'Lee', 'pat@example.com', '5555550100', 'Main St', 'Austin', 'Texas', '1980', 'Metformin']) {
      assert.ok(!m.text.includes(phi) && !m.html.includes(phi) && !m.subject.includes(phi), `notification must not contain "${phi}"`);
    }
  });

  test('a failed send is retried on the next run', async () => {
    const { deps, mailer } = setup();
    const send = mailer.send;
    mailer.send = async () => {
      throw new Error('SMTP down');
    };
    assert.equal(await notifyNewCases(deps), 0);
    mailer.send = send;
    assert.equal(await notifyNewCases(deps), 1);
  });

  test('daily digest at 8am Los Angeles, once a day, only when a case has waited over 24 hours', async () => {
    const { deps, mailer, reviewId } = setup();
    const before8 = new Date('2026-12-23T15:59:00Z'); // 07:59 PST
    const after8 = new Date('2026-12-23T16:05:00Z'); // 08:05 PST
    deps.db.prepare('UPDATE reviews SET ingested_at = ? WHERE id = ?').run('2026-12-22T17:00:00Z', reviewId); // 23h05m before after8

    assert.equal(await sendDigestIfDue(deps, before8), 'not_due');
    assert.equal(await sendDigestIfDue(deps, after8), 0, 'nothing waiting over 24h: no email');
    assert.equal(mailer.sent.length, 0);
    assert.equal(await sendDigestIfDue(deps, new Date('2026-12-23T23:00:00Z')), 'not_due', 'once per day');

    deps.db.prepare('UPDATE reviews SET ingested_at = ? WHERE id = ?').run('2026-12-22T10:00:00Z', reviewId);
    assert.equal(await sendDigestIfDue(deps, new Date('2026-12-24T16:01:00Z')), 1);
    assert.equal(mailer.sent.length, 1);
    const m = mailer.sent[0];
    assert.equal(m.to, STAFF);
    assert.match(m.text, /#1001 · needs review, waiting 2 days · https:\/\/portal\.test\/admin\/reviews\/1/);
    assert.doesNotMatch(m.text, /Pat|pat@example\.com|BPC-157|Texas/);
  });
});

describe('configuration', () => {
  const base = {
    SHOPIFY_SHOP: 'x.myshopify.com',
    SHOPIFY_CLIENT_ID: 'id',
    SHOPIFY_CLIENT_SECRET: 's',
    SHOPIFY_WEBHOOK_SECRET: 'w',
    REGEN_API_KEY: 'k',
    REGEN_WEBHOOK_SECRET: 'r',
    INTAKE_ENCRYPTION_KEY: 'a'.repeat(64),
    PUBLIC_URL: 'https://unearthed-portal.fly.dev/',
  };
  test('defaults to Zelle with the business recipient and notifies the business inbox', () => {
    const c = loadConfig(base);
    assert.deepEqual(c.payment, {
      mode: 'zelle',
      zelleRecipient: 'eadenwellness@gmail.com',
      zelleDisplayName: 'Eaden Inc.',
      windowDays: 5,
      reminderDays: 3,
      storeUrl: 'https://unearthed-wellness.com',
    });
    assert.deepEqual(c.notify, { emails: ['eadenwellness@gmail.com'], portalBaseUrl: 'https://unearthed-portal.fly.dev' });
    assert.deepEqual(loadConfig({ ...base, NOTIFY_EMAILS: 'a@x.com, b@x.com', PORTAL_BASE_URL: 'https://p.example/' }).notify, {
      emails: ['a@x.com', 'b@x.com'],
      portalBaseUrl: 'https://p.example',
    });
    assert.throws(() => loadConfig({ ...base, PAYMENT_MODE: 'paypal' }), /PAYMENT_MODE/);
    assert.throws(() => loadConfig({ ...base, PAYMENT_REMINDER_DAYS: '5' }), /less than/);
  });
  test('a payment deadline is the end of the Los Angeles day, in winter and summer time', () => {
    assert.equal(endOfBusinessDay(new Date('2026-12-27T22:12:00Z')).toISOString(), '2026-12-28T07:59:59.000Z');
    assert.equal(endOfBusinessDay(new Date('2026-07-04T03:00:00Z')).toISOString(), '2026-07-04T06:59:59.000Z'); // Jul 3, 8pm PDT
  });
  test('parses received amounts', () => {
    assert.equal(parseAmountCents('$1,149.5'), 114950);
    assert.equal(parseAmountCents('149'), 14900);
    assert.equal(parseAmountCents('1.234'), null);
  });
});
