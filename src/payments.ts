// Zelle payments after approval (PAYMENT_MODE=zelle): recording a received payment (Shopify orderMarkAsPaid → Regen
// order → "payment received" email), retrying the pharmacy step, and the scheduled reminder and expiry of approvals
// that were never paid.
import { encrypt } from './crypto.ts';
import { now } from './db.ts';
import { formatMoney, paymentExpiredEmail, paymentReceivedEmail, paymentReminderEmail, type ZelleDetails } from './email.ts';
import {
  type Actor,
  audit,
  DAY_MS,
  DecisionError,
  type Deps,
  emailCustomer,
  failCase,
  loadInStatus,
  placePharmacyOrder,
  precheck,
  refreshOrder,
  regenAuditDetail,
  type Review,
  withCaseLock,
  zelleDetails,
} from './reviews.ts';

/** "149", "149.00", "$1,149.5" → cents; null if not a plain amount. */
export function parseAmountCents(input: string): number | null {
  const s = input.trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

const centsToAmount = (cents: number) => (cents / 100).toFixed(2);

function zelleFor(deps: Deps, r: Review): ZelleDetails {
  const { amountDue, currency, dueAt } = r.payment;
  if (!amountDue || !currency || !dueAt) throw new DecisionError(`Case ${r.id} has no recorded amount due or payment deadline.`);
  return zelleDetails(deps, { amountDue, currency, dueAt });
}

/**
 * Mark payment received (admin or medical director): Shopify orderMarkAsPaid, then the Regen order exactly as a paid
 * approval places it, then the "payment received" email. The payment is recorded (case → paid_pending_fulfillment)
 * before Regen is called, so a Regen failure leaves the case there with the error shown, for retryPharmacy.
 */
export async function markPaymentReceived(deps: Deps, actor: Actor, reviewId: number, input: { amount: string; note: string }): Promise<void> {
  const cents = parseAmountCents(input.amount);
  if (cents === null || cents <= 0) throw new DecisionError('Enter the amount received, e.g. 149.00.');
  await withCaseLock(reviewId, async () => {
    const pending = loadInStatus(deps, reviewId, 'awaiting_payment');
    const currencyCode = pending.payment.currency ?? 'USD';
    const due = parseAmountCents(pending.payment.amountDue ?? '') ?? 0;
    if (cents < due) {
      throw new DecisionError(
        `The amount received (${formatMoney({ amount: centsToAmount(cents), currencyCode })}) is less than the amount due ` +
          `(${formatMoney({ amount: centsToAmount(due), currencyCode })}). Collect the balance before recording the payment.`,
      );
    }
    const review = await refreshOrder(deps, actor, pending);
    if (review.order.cancelledAt) {
      failCase(deps, actor, reviewId, 'payment_blocked', 'The order was cancelled in Shopify, so it cannot be marked paid. Return the Zelle payment or ask the customer to place a new order.');
    }
    const alreadyPaid = review.financialStatus === 'PAID';
    if (!alreadyPaid) {
      try {
        await deps.shopify.markOrderPaid(review.shopifyOrderId);
      } catch (err) {
        failCase(deps, actor, reviewId, 'shopify_mark_paid_error', `Shopify could not mark the order as paid: ${(err as Error).message}`);
      }
    }
    const paidAt = now();
    const amount = centsToAmount(cents);
    const note = input.note.trim();
    deps.db
      .prepare(
        `UPDATE reviews SET status = 'paid_pending_fulfillment', financial_status = 'PAID', paid_at = ?, paid_by = ?, paid_amount = ?,
           payment_note_enc = ?, last_error = NULL WHERE id = ?`,
      )
      .run(paidAt, actor.id, amount, note ? encrypt(deps.key, note, `payment:${reviewId}`) : null, reviewId);
    audit(deps, {
      actor,
      action: 'payment_received',
      reviewId,
      note: note || null,
      detail: { method: 'zelle', amount, currency: currencyCode, amountDue: review.payment.amountDue, shopify: alreadyPaid ? 'already paid in Shopify' : 'orderMarkAsPaid' },
    });
    await sendToPharmacy(deps, actor, {
      ...review,
      status: 'paid_pending_fulfillment',
      financialStatus: 'PAID',
      payment: { ...review.payment, paidAt, paidAmount: amount },
    });
  });
}

/** Retry the pharmacy step of a paid case whose Regen order failed (admin or medical director). */
export async function retryPharmacy(deps: Deps, actor: Actor, reviewId: number): Promise<void> {
  await withCaseLock(reviewId, async () => {
    const review = await refreshOrder(deps, actor, loadInStatus(deps, reviewId, 'paid_pending_fulfillment'));
    if (review.order.cancelledAt) failCase(deps, actor, reviewId, 'pharmacy_blocked', 'The order was cancelled in Shopify; it cannot be sent to the pharmacy.');
    await sendToPharmacy(deps, actor, review);
  });
}

async function sendToPharmacy(deps: Deps, actor: Actor, review: Review): Promise<void> {
  const check = await precheck(deps, review);
  if (check.problems.length) {
    failCase(
      deps,
      actor,
      review.id,
      'pharmacy_blocked',
      `Payment is recorded, but the order cannot be sent to the pharmacy yet: ${check.problems.join(' ')} Fix this, then retry sending to the pharmacy.`,
    );
  }
  const placed = check.mapped.lines.length ? await placePharmacyOrder(deps, actor, review, check.mapped.lines) : null;
  deps.db.prepare(`UPDATE reviews SET status = 'approved', last_error = NULL WHERE id = ?`).run(review.id);
  audit(deps, { actor, action: 'sent_to_pharmacy', reviewId: review.id, detail: regenAuditDetail(placed) });
  const amount = formatMoney({ amount: review.payment.paidAmount ?? review.payment.amountDue ?? '0', currencyCode: review.payment.currency ?? 'USD' });
  await emailCustomer(deps, actor, review, 'payment_received', (to, firstName) => paymentReceivedEmail(to, firstName, review.orderName, amount));
}

// ---- scheduled: reminder and expiry ------------------------------------------------------

const scheduler: Actor = { id: null, label: 'system:payment-deadlines' };

/**
 * Unpaid approvals: a reminder email once PAYMENT_REMINDER_DAYS have passed since approval, and cancellation (Shopify
 * order cancelled without refund, restocked; expiry email) once the payment window has closed. Safe to run often.
 */
export async function runPaymentDeadlines(deps: Deps, at = new Date()): Promise<{ reminded: number; expired: number; failed: number }> {
  const log = deps.log ?? console.log;
  const result = { reminded: 0, expired: 0, failed: 0 };
  const ids = (sql: string, ...params: string[]) => (deps.db.prepare(sql).all(...params) as { id: number }[]).map((r) => r.id);
  const nowIso = at.toISOString();

  for (const id of ids(`SELECT id FROM reviews WHERE status = 'awaiting_payment' AND payment_due_at <= ? ORDER BY id`, nowIso)) {
    try {
      if (await expireUnpaid(deps, id)) result.expired++;
    } catch (err) {
      result.failed++;
      log(`[payments] expiring case ${id} failed: ${(err as Error).message}`);
    }
  }

  const remindBefore = new Date(at.getTime() - deps.payment.reminderDays * DAY_MS).toISOString();
  for (const id of ids(
    `SELECT id FROM reviews WHERE status = 'awaiting_payment' AND payment_reminder_at IS NULL AND decided_at <= ? AND payment_due_at > ? ORDER BY id`,
    remindBefore,
    nowIso,
  )) {
    try {
      await withCaseLock(id, async () => {
        const review = loadInStatus(deps, id, 'awaiting_payment');
        const z = zelleFor(deps, review);
        // Recorded before sending: a failed send is stored on the case rather than retried every few minutes.
        deps.db.prepare('UPDATE reviews SET payment_reminder_at = ? WHERE id = ?').run(now(), id);
        await emailCustomer(deps, scheduler, review, 'payment_reminder', (to, firstName) => paymentReminderEmail(to, firstName, review.orderName, z));
      });
      result.reminded++;
    } catch (err) {
      result.failed++;
      log(`[payments] reminder for case ${id} failed: ${(err as Error).message}`);
    }
  }
  return result;
}

/** Returns false if the case was left open (Shopify already shows it paid). Throws (error stored on the case) if Shopify fails. */
async function expireUnpaid(deps: Deps, id: number): Promise<boolean> {
  return withCaseLock(id, async () => {
    const review = await refreshOrder(deps, scheduler, loadInStatus(deps, id, 'awaiting_payment'));
    if (review.financialStatus === 'PAID') {
      const flag =
        'Shopify shows this order as paid, but no payment was recorded in the portal, so it was not cancelled at the payment deadline. ' +
        'If the Zelle payment arrived, use "Mark payment received" to send it to the pharmacy.';
      if (review.flag !== flag) {
        deps.db.prepare('UPDATE reviews SET flag = ? WHERE id = ?').run(flag, id);
        audit(deps, { actor: scheduler, action: 'expiry_skipped', reviewId: id, detail: { reason: 'order is paid in Shopify' } });
      }
      return false;
    }
    const alreadyCancelled = review.order.cancelledAt !== null;
    if (!alreadyCancelled) {
      try {
        await deps.shopify.cancelOrder(
          review.shopifyOrderId,
          `Zelle payment not received within ${deps.payment.windowDays} days of approval (portal case ${id}).`,
          { refund: false },
        );
      } catch (err) {
        failCase(deps, scheduler, id, 'shopify_cancel_error', `Shopify could not cancel the unpaid order: ${(err as Error).message}`);
      }
    }
    deps.db
      .prepare(`UPDATE reviews SET status = 'expired', closed_at = ?, last_error = ? WHERE id = ?`)
      .run(now(), alreadyCancelled ? 'The order was already cancelled in Shopify; no expiry email was sent.' : null, id);
    audit(deps, {
      actor: scheduler,
      action: 'payment_expired',
      reviewId: id,
      detail: {
        paymentDueAt: review.payment.dueAt,
        amountDue: review.payment.amountDue,
        shopify: alreadyCancelled ? 'already cancelled in Shopify; no action taken' : 'orderCancel requested (unpaid: no refund; restock)',
      },
    });
    if (!alreadyCancelled) {
      await emailCustomer(deps, scheduler, review, 'payment_expired', (to, firstName) =>
        paymentExpiredEmail(to, firstName, review.orderName, deps.payment.windowDays, deps.payment.storeUrl),
      );
    }
    return true;
  });
}
