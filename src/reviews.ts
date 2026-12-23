// Review cases: order ingestion, the approve/deny decision flow, and Regen status → Shopify fulfillment sync.
// The Zelle payment lifecycle after approval (mark paid, reminders, expiry) is in payments.ts.
import { endOfBusinessDay } from './clock.ts';
import type { NotifySettings, PaymentSettings } from './config.ts';
import { decrypt, decryptJson, encrypt, encryptJson } from './crypto.ts';
import { type DB, now, tx } from './db.ts';
import { approvalEmail, approvalZelleEmail, denialEmail, type EmailMessage, formatMoney, type Mailer, type ZelleDetails } from './email.ts';
import { getIntake, type StoredIntake } from './intake.ts';
import { notifyRegenProblem } from './notify.ts';
import { RegenError, type RegenOrder, type RegenOrderRequest, type RegenPort, toRegenAddress } from './regen.ts';
import type { OrderSnapshot, ShopifyPort } from './shopify.ts';
import { type MappedLines, mapOrderLines, restrictedSkus } from './skumap.ts';

export interface Deps {
  db: DB;
  key: Buffer;
  shopify: ShopifyPort;
  regen: RegenPort;
  mailer: Mailer;
  externalIdPrefix: string;
  payment: PaymentSettings;
  notify: NotifySettings;
  /** Two-letter states no order may ship to. */
  blockedShipStates: string[];
  log?: (msg: string) => void;
}

export interface Actor {
  id: number | null;
  label: string; // user email, or "system:<component>"
}

/**
 * pending_review → approved (paid order: Regen order placed) | denied
 * pending_review → awaiting_payment (Zelle) → paid_pending_fulfillment → approved (Regen order placed)
 *                                          ↘ expired (payment window passed; Shopify order cancelled)
 */
export type ReviewStatus = 'pending_review' | 'awaiting_payment' | 'paid_pending_fulfillment' | 'approved' | 'denied' | 'expired';

export interface Review {
  id: number;
  shopifyOrderId: string;
  orderName: string;
  orderCreatedAt: string;
  ingestedAt: string;
  financialStatus: string | null;
  shipState: string | null;
  intakeId: string | null;
  status: ReviewStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  lastError: string | null;
  flag: string | null;
  regen: {
    externalId: string | null;
    reference: string | null;
    status: string | null;
    statusReason: string | null;
    fulfillmentStatus: string | null;
    tracking: { carrier: string | null; trackingNumber: string | null; trackingUrl: string | null } | null;
    updatedAt: string | null;
  };
  shopifyFulfillmentId: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  notifiedAt: string | null;
  payment: {
    amountDue: string | null;
    currency: string | null;
    dueAt: string | null;
    reminderAt: string | null;
    paidAt: string | null;
    paidBy: string | null;
    paidAmount: string | null;
    note: string | null;
  };
  closedAt: string | null;
  order: OrderSnapshot;
}

interface ReviewRow {
  id: number;
  shopify_order_id: string;
  order_name: string;
  order_created_at: string;
  ingested_at: string;
  financial_status: string | null;
  ship_state: string | null;
  intake_id: string | null;
  snapshot_enc: string;
  status: ReviewStatus;
  decided_by_email: string | null;
  decided_at: string | null;
  decision_note_enc: string | null;
  last_error: string | null;
  flag: string | null;
  regen_external_id: string | null;
  regen_reference: string | null;
  regen_status: string | null;
  regen_status_reason: string | null;
  regen_fulfillment_status: string | null;
  regen_tracking: string | null;
  regen_updated_at: string | null;
  shopify_fulfillment_id: string | null;
  shopify_tracking: string | null;
  shipped_at: string | null;
  delivered_at: string | null;
  notified_at: string | null;
  amount_due: string | null;
  currency: string | null;
  payment_due_at: string | null;
  payment_reminder_at: string | null;
  paid_at: string | null;
  paid_by_email: string | null;
  paid_amount: string | null;
  payment_note_enc: string | null;
  closed_at: string | null;
}

export class DecisionError extends Error {}

const ELIGIBLE_FINANCIAL = ['PAID', 'PARTIALLY_PAID', 'AUTHORIZED'];
/** Zelle mode: orders placed with the manual payment method arrive unpaid. */
const ELIGIBLE_FINANCIAL_ZELLE = [...ELIGIBLE_FINANCIAL, 'PENDING'];
export const DAY_MS = 24 * 60 * 60_000;
const SHIPPED_STATES = ['shipped', 'in_transit', 'delivered'];
const NOTE_AAD = 'note';

// ---- audit ----------------------------------------------------------------------

export function audit(
  deps: Pick<Deps, 'db' | 'key'>,
  e: { actor: Actor; action: string; reviewId?: number | null; note?: string | null; detail?: unknown },
): void {
  deps.db
    .prepare('INSERT INTO audit (at, user_id, actor, review_id, action, note_enc, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(
      now(),
      e.actor.id,
      e.actor.label,
      e.reviewId ?? null,
      e.action,
      e.note ? encrypt(deps.key, e.note, NOTE_AAD) : null,
      e.detail === undefined ? null : JSON.stringify(e.detail),
    );
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  reviewId: number | null;
  orderName: string | null;
  action: string;
  note: string | null;
  detail: string | null;
}

export function listAudit(deps: Pick<Deps, 'db' | 'key'>, opts: { reviewId?: number; limit?: number; offset?: number } = {}): AuditEntry[] {
  const where = opts.reviewId === undefined ? '' : 'WHERE a.review_id = $rid';
  const rows = deps.db
    .prepare(
      `SELECT a.id, a.at, a.actor, a.review_id, r.order_name, a.action, a.note_enc, a.detail
       FROM audit a LEFT JOIN reviews r ON r.id = a.review_id ${where} ORDER BY a.id DESC LIMIT $limit OFFSET $offset`,
    )
    .all({ ...(opts.reviewId === undefined ? {} : { $rid: opts.reviewId }), $limit: opts.limit ?? 200, $offset: opts.offset ?? 0 }) as {
    id: number;
    at: string;
    actor: string;
    review_id: number | null;
    order_name: string | null;
    action: string;
    note_enc: string | null;
    detail: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    actor: r.actor,
    reviewId: r.review_id,
    orderName: r.order_name,
    action: r.action,
    note: r.note_enc ? decrypt(deps.key, r.note_enc, NOTE_AAD) : null,
    detail: r.detail,
  }));
}

// ---- loading ----------------------------------------------------------------------

const SELECT_REVIEW = `SELECT r.*, u.email AS decided_by_email, p.email AS paid_by_email FROM reviews r
  LEFT JOIN users u ON u.id = r.decided_by LEFT JOIN users p ON p.id = r.paid_by`;

function toReview(key: Buffer, r: ReviewRow): Review {
  return {
    id: r.id,
    shopifyOrderId: r.shopify_order_id,
    orderName: r.order_name,
    orderCreatedAt: r.order_created_at,
    ingestedAt: r.ingested_at,
    financialStatus: r.financial_status,
    shipState: r.ship_state,
    intakeId: r.intake_id,
    status: r.status,
    decidedBy: r.decided_by_email,
    decidedAt: r.decided_at,
    decisionNote: r.decision_note_enc ? decrypt(key, r.decision_note_enc, `decision:${r.id}`) : null,
    lastError: r.last_error,
    flag: r.flag,
    regen: {
      externalId: r.regen_external_id,
      reference: r.regen_reference,
      status: r.regen_status,
      statusReason: r.regen_status_reason,
      fulfillmentStatus: r.regen_fulfillment_status,
      tracking: r.regen_tracking ? JSON.parse(r.regen_tracking) : null,
      updatedAt: r.regen_updated_at,
    },
    shopifyFulfillmentId: r.shopify_fulfillment_id,
    shippedAt: r.shipped_at,
    deliveredAt: r.delivered_at,
    notifiedAt: r.notified_at,
    payment: {
      amountDue: r.amount_due,
      currency: r.currency,
      dueAt: r.payment_due_at,
      reminderAt: r.payment_reminder_at,
      paidAt: r.paid_at,
      paidBy: r.paid_by_email,
      paidAmount: r.paid_amount,
      note: r.payment_note_enc ? decrypt(key, r.payment_note_enc, `payment:${r.id}`) : null,
    },
    closedAt: r.closed_at,
    order: decryptJson<OrderSnapshot>(key, r.snapshot_enc, `order:${r.shopify_order_id}`),
  };
}

export function getReview(deps: Pick<Deps, 'db' | 'key'>, id: number): Review | null {
  const row = deps.db.prepare(`${SELECT_REVIEW} WHERE r.id = ?`).get(id) as ReviewRow | undefined;
  return row ? toReview(deps.key, row) : null;
}

/** Queue tabs (review, payment, paid, closed), the cross-tab attention list, and the history page (decided). */
export type ReviewFilter = 'review' | 'payment' | 'paid' | 'closed' | 'attention' | 'decided';
export const QUEUE_TABS = ['review', 'payment', 'paid', 'closed'] as const satisfies readonly ReviewFilter[];
export type QueueTab = (typeof QUEUE_TABS)[number];

const FILTERS: Record<ReviewFilter, { where: string; order: string }> = {
  review: { where: `r.status = 'pending_review'`, order: 'r.order_created_at ASC' },
  payment: { where: `r.status = 'awaiting_payment'`, order: 'r.payment_due_at ASC' },
  paid: {
    where: `(r.status = 'paid_pending_fulfillment' OR (r.status = 'approved' AND r.delivered_at IS NULL))`,
    order: 'COALESCE(r.paid_at, r.decided_at) DESC',
  },
  closed: {
    where: `(r.status IN ('denied', 'expired') OR (r.status = 'approved' AND r.delivered_at IS NOT NULL))`,
    order: 'COALESCE(r.closed_at, r.delivered_at, r.decided_at) DESC',
  },
  attention: {
    where: `(r.flag IS NOT NULL OR (r.status IN ('approved', 'awaiting_payment', 'paid_pending_fulfillment') AND r.last_error IS NOT NULL))`,
    order: 'r.id DESC',
  },
  decided: { where: `r.status != 'pending_review'`, order: 'r.decided_at DESC' },
};

export function listReviews(deps: Pick<Deps, 'db' | 'key'>, filter: ReviewFilter, limit = 200): Review[] {
  const { where, order } = FILTERS[filter];
  return (deps.db.prepare(`${SELECT_REVIEW} WHERE ${where} ORDER BY ${order} LIMIT ?`).all(limit) as unknown as ReviewRow[]).map((r) =>
    toReview(deps.key, r),
  );
}

export function countQueueTabs(db: DB): Record<QueueTab, number> {
  return db.prepare(`SELECT ${QUEUE_TABS.map((t) => `COALESCE(SUM(${FILTERS[t].where}), 0) AS ${t}`).join(', ')} FROM reviews r`).get() as Record<QueueTab, number>;
}

export function getReviewIntake(deps: Pick<Deps, 'db' | 'key'>, review: Review): StoredIntake | null {
  return review.intakeId ? getIntake(deps.db, deps.key, review.intakeId) : null;
}

// ---- ingestion --------------------------------------------------------------------

export type IngestResult = { reviewId: number; created: boolean } | { skipped: string };

/** Creates the pending review for a Shopify order (idempotent) and links its intake via the `intake_id` attribute. */
export function ingestOrder(deps: Pick<Deps, 'db' | 'key' | 'payment'>, order: OrderSnapshot, source: string): IngestResult {
  const { db } = deps;
  const existing = db.prepare('SELECT id FROM reviews WHERE shopify_order_id = ?').get(order.id) as { id: number } | undefined;
  if (existing) return { reviewId: existing.id, created: false };
  if (order.cancelledAt) return { skipped: 'order cancelled' };
  const eligible = deps.payment.mode === 'zelle' ? ELIGIBLE_FINANCIAL_ZELLE : ELIGIBLE_FINANCIAL;
  if (!eligible.includes(order.financialStatus ?? '')) return { skipped: `financial status ${order.financialStatus}` };

  return tx(db, () => {
    const flags: string[] = [];
    let intakeId: string | null = null;
    if (!order.intakeId) {
      flags.push('No intake questionnaire is attached to this order.');
    } else {
      const intake = db.prepare('SELECT id, order_id, product_handle FROM intakes WHERE id = ?').get(order.intakeId) as
        | { id: string; order_id: string | null; product_handle: string | null }
        | undefined;
      if (!intake) {
        flags.push('The intake id on this order was not found in the portal.');
      } else {
        intakeId = intake.id;
        if (intake.order_id && intake.order_id !== order.id) flags.push('This intake was already used by another order.');
        else db.prepare('UPDATE intakes SET order_id = ?, linked_at = ? WHERE id = ?').run(order.id, now(), intake.id);
        const handles = order.lines.map((l) => l.productHandle).filter(Boolean);
        if (intake.product_handle && !handles.includes(intake.product_handle)) {
          flags.push(`The questionnaire was for "${intake.product_handle}" but the order contains: ${handles.join(', ') || 'no products'}.`);
        }
      }
    }
    const info = db
      .prepare(
        `INSERT INTO reviews (shopify_order_id, order_name, order_created_at, ingested_at, financial_status, ship_state, intake_id, snapshot_enc, flag)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        order.id,
        order.name,
        order.createdAt,
        now(),
        order.financialStatus,
        order.shippingAddress?.state ?? null,
        intakeId,
        encryptJson(deps.key, order, `order:${order.id}`),
        flags.length ? flags.join(' ') : null,
      );
    const reviewId = Number(info.lastInsertRowid);
    audit(deps, { actor: { id: null, label: `system:${source}` }, action: 'case_created', reviewId, detail: { flags } });
    return { reviewId, created: true };
  });
}

// ---- approval prechecks --------------------------------------------------------------

let restrictionsCache: { at: number; data: { sku: string; restrictedStates: string[] }[] } | null = null;

export function clearRestrictionsCache(): void {
  restrictionsCache = null;
}

async function shippingRestrictions(regen: RegenPort) {
  if (!restrictionsCache || Date.now() - restrictionsCache.at > 60 * 60_000) {
    restrictionsCache = { at: Date.now(), data: await regen.shippingRestrictions() };
  }
  return restrictionsCache.data;
}

export interface Precheck {
  problems: string[];
  mapped: MappedLines;
  restricted: string[];
}

/** Everything that blocks approval (or, after a Zelle payment, sending to the pharmacy). Shown on the review page and enforced again on Approve. */
export async function precheck(deps: Deps, review: Review): Promise<Precheck> {
  const problems: string[] = [];
  const o = review.order;
  if (!review.intakeId) problems.push('No intake questionnaire is linked to this order.');
  if (review.financialStatus !== 'PAID' && !awaitsZellePayment(deps, review)) {
    problems.push(`Payment status is ${review.financialStatus ?? 'unknown'}; only paid orders can be approved.`);
  }
  const a = o.shippingAddress;
  if (!a) problems.push('The order has no shipping address.');
  else {
    if (a.country && a.country !== 'US') problems.push(`Ship-to country is ${a.country}; the pharmacy ships to the US only.`);
    if (!a.state) problems.push('The shipping address has no state.');
    else if (deps.blockedShipStates.includes(a.state.toUpperCase())) {
      problems.push(`Unearthed does not ship to ${a.state}: no peptides can be sent there.`);
    }
  }
  const mapped = mapOrderLines(deps.db, o.lines);
  for (const l of mapped.unmapped) {
    problems.push(`No Regen SKU mapping for "${l.title}" (variant ${l.variantId ?? 'none'}). Add it on the SKU map page.`);
  }
  let restricted: string[] = [];
  if (a?.state && mapped.lines.length) {
    try {
      restricted = restrictedSkus(await shippingRestrictions(deps.regen), mapped.lines.map((l) => l.sku), a.state);
      for (const sku of restricted) problems.push(`Regen cannot ship SKU ${sku} to ${a.state} (state shipping restriction).`);
    } catch (err) {
      problems.push(`Could not check Regen shipping restrictions: ${(err as Error).message}`);
    }
  }
  return { problems, mapped, restricted };
}

export function regenExternalId(prefix: string, orderName: string): string {
  return `${prefix}${orderName.replace(/^#/, '')}`;
}

export function buildRegenOrder(review: Review, lines: { sku: string; quantity: number }[], prefix: string): RegenOrderRequest {
  const o = review.order;
  const a = o.shippingAddress;
  if (!a) throw new DecisionError('The order has no shipping address.');
  const fullName = [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(' ') || a.name;
  return {
    externalId: regenExternalId(prefix, o.name),
    placedAt: o.createdAt,
    buyer: {
      externalId: o.customer ? `shopify-customer-${o.customer.id.split('/').pop()}` : null,
      name: fullName,
      email: o.email ?? o.customer?.email ?? null,
      phone: o.phone ?? o.customer?.phone ?? a.phone ?? null,
      verified: true,
    },
    shipTo: toRegenAddress(a, o.phone ?? o.customer?.phone ?? null),
    lines,
    notes: `Unearthed Wellness order ${o.name}. Approved after licensed provider review.`,
  };
}

// ---- decisions ------------------------------------------------------------------------

/** Zelle mode and the order is still unpaid: approval asks the customer to pay instead of placing the pharmacy order. */
export function awaitsZellePayment(deps: Pick<Deps, 'payment'>, review: Pick<Review, 'financialStatus'>): boolean {
  return deps.payment.mode === 'zelle' && review.financialStatus === 'PENDING';
}

/** Payment instructions for an `awaiting_payment` case (amount and deadline fixed at approval). */
export function zelleDetails(deps: Pick<Deps, 'payment'>, p: { amountDue: string; currency: string; dueAt: string }): ZelleDetails {
  return {
    recipient: deps.payment.zelleRecipient,
    displayName: deps.payment.zelleDisplayName,
    amount: formatMoney({ amount: p.amountDue, currencyCode: p.currency }),
    dueAt: p.dueAt,
    windowDays: deps.payment.windowDays,
  };
}

const inFlight = new Set<number>();

export async function withCaseLock<T>(id: number, fn: () => Promise<T>): Promise<T> {
  if (inFlight.has(id)) throw new DecisionError('This case is already being processed. Refresh in a moment.');
  inFlight.add(id);
  try {
    return await fn();
  } finally {
    inFlight.delete(id);
  }
}

/** Loads a case that must currently be in `status`. */
export function loadInStatus(deps: Pick<Deps, 'db' | 'key'>, id: number, status: ReviewStatus): Review {
  const review = getReview(deps, id);
  if (!review) throw new DecisionError('Case not found.');
  if (review.status !== status) throw new DecisionError(`This case is ${review.status.replace(/_/g, ' ')}, not ${status.replace(/_/g, ' ')}.`);
  return review;
}

/** Stores the error on the case (shown on its page), audits it, and aborts the action. */
export function failCase(deps: Pick<Deps, 'db' | 'key'>, actor: Actor, reviewId: number, action: string, message: string, detail?: unknown): never {
  deps.db.prepare('UPDATE reviews SET last_error = ? WHERE id = ?').run(message, reviewId);
  audit(deps, { actor, action, reviewId, detail: { error: message, ...(detail === undefined ? {} : { detail }) } });
  throw new DecisionError(message);
}

/** Sends a customer email built for the order's email address. A missing address or send failure is stored on the case, not thrown. */
export async function emailCustomer(
  deps: Deps,
  actor: Actor,
  review: Review,
  kind: string,
  build: (to: string, firstName: string | null) => EmailMessage,
): Promise<void> {
  const o = review.order;
  const to = o.email ?? o.customer?.email ?? null;
  if (!to) {
    deps.db.prepare('UPDATE reviews SET last_error = ? WHERE id = ?').run(`No customer email on the order; ${kind} email not sent.`, review.id);
    audit(deps, { actor, action: 'email_failed', reviewId: review.id, detail: { kind, error: 'no customer email' } });
    return;
  }
  try {
    const { id } = await deps.mailer.send(build(to, o.customer?.firstName ?? null));
    audit(deps, { actor, action: 'email_sent', reviewId: review.id, detail: { kind, provider: deps.mailer.name, messageId: id } });
  } catch (err) {
    const message = `The ${kind} email could not be sent: ${(err as Error).message}`;
    deps.db.prepare('UPDATE reviews SET last_error = ? WHERE id = ?').run(message, review.id);
    audit(deps, { actor, action: 'email_failed', reviewId: review.id, detail: { kind, error: message } });
  }
}

/**
 * Regen POST /orders for the mapped lines (idempotent on externalId). On a 4xx/5xx or a returned `rejected`/`cancelled`
 * status the error is stored on the case and a DecisionError is thrown; the caller's status change never happens.
 */
export async function placePharmacyOrder(
  deps: Deps,
  actor: Actor,
  review: Review,
  lines: { sku: string; quantity: number }[],
): Promise<{ order: RegenOrder; replay: boolean }> {
  const request = buildRegenOrder(review, lines, deps.externalIdPrefix);
  let regenOrder: RegenOrder;
  let replay: boolean;
  try {
    const res = await deps.regen.createOrder(request);
    regenOrder = res.body;
    replay = res.status === 200;
  } catch (err) {
    const message =
      err instanceof RegenError
        ? `Regen did not accept the order (${err.status} ${err.code}): ${err.message}`
        : `Could not reach Regen: ${(err as Error).message}`;
    failCase(deps, actor, review.id, 'regen_error', message, err instanceof RegenError ? err.details : undefined);
  }
  deps.db
    .prepare(
      `UPDATE reviews SET regen_external_id = ?, regen_reference = ?, regen_status = ?, regen_status_reason = ?, regen_updated_at = ?
       WHERE id = ?`,
    )
    .run(request.externalId, regenOrder.orderReference, regenOrder.status, regenOrder.statusReason, regenOrder.updatedAt ?? now(), review.id);
  if (regenOrder.status === 'rejected' || regenOrder.status === 'cancelled') {
    await notifyRegenProblem(deps, review.id, review.orderName, regenOrder.status);
    failCase(deps, actor, review.id, 'regen_error', `Regen ${regenOrder.status} the order: ${regenOrder.statusReason ?? 'no reason given'}`);
  }
  return { order: regenOrder, replay };
}

export const regenAuditDetail = (placed: { order: RegenOrder; replay: boolean } | null) =>
  placed
    ? { regenExternalId: placed.order.externalId, regenStatus: placed.order.status, regenReference: placed.order.orderReference, replay: placed.replay }
    : { regen: 'no pharmacy items on this order' };

/**
 * Approve, after prechecks (mapping, state restrictions, payment):
 * - Paid order (card): Regen order → mark approved → approval email. The customer is only emailed once the pharmacy
 *   has accepted the order request; if Regen rejects it (4xx/5xx or status "rejected"), the error is stored on the
 *   case and it stays pending.
 * - Unpaid order in Zelle mode: → awaiting_payment with the amount due and deadline → approval email with Zelle
 *   instructions. The pharmacy order is placed later, by markPaymentReceived (payments.ts).
 */
export async function approve(deps: Deps, actor: Actor, reviewId: number, note: string): Promise<ReviewStatus> {
  if (!note.trim()) throw new DecisionError('A note is required to approve.');
  return withCaseLock(reviewId, async () => {
    const review = await refreshOrder(deps, actor, loadInStatus(deps, reviewId, 'pending_review'));
    if (review.order.cancelledAt) failCase(deps, actor, reviewId, 'approve_blocked', 'The order was cancelled in Shopify; it cannot be approved.');
    const check = await precheck(deps, review);
    if (check.problems.length) {
      audit(deps, { actor, action: 'approve_blocked', reviewId, detail: { problems: check.problems } });
      throw new DecisionError(`Approval blocked: ${check.problems.join(' ')}`);
    }

    if (awaitsZellePayment(deps, review)) {
      const total = review.order.total;
      if (!total) failCase(deps, actor, reviewId, 'approve_blocked', 'Shopify did not return the order total; try again.');
      const decidedAt = new Date();
      const payment = {
        amountDue: total.amount,
        currency: total.currencyCode,
        // The customer is told a day ("pay by Saturday, December 27"), so the window runs to the end of that day.
        dueAt: endOfBusinessDay(new Date(decidedAt.getTime() + deps.payment.windowDays * DAY_MS)).toISOString(),
      };
      deps.db
        .prepare(
          `UPDATE reviews SET status = 'awaiting_payment', decided_by = ?, decided_at = ?, decision_note_enc = ?,
             amount_due = ?, currency = ?, payment_due_at = ?, last_error = NULL WHERE id = ?`,
        )
        .run(actor.id, decidedAt.toISOString(), encrypt(deps.key, note.trim(), `decision:${reviewId}`), payment.amountDue, payment.currency, payment.dueAt, reviewId);
      audit(deps, { actor, action: 'approved', reviewId, note: note.trim(), detail: { payment: 'zelle', ...payment } });
      const z = zelleDetails(deps, payment);
      await emailCustomer(deps, actor, review, 'approval_zelle', (to, firstName) => approvalZelleEmail(to, firstName, review.orderName, z));
      return 'awaiting_payment';
    }

    const placed = check.mapped.lines.length ? await placePharmacyOrder(deps, actor, review, check.mapped.lines) : null;
    deps.db
      .prepare(`UPDATE reviews SET status = 'approved', decided_by = ?, decided_at = ?, decision_note_enc = ?, last_error = NULL WHERE id = ?`)
      .run(actor.id, now(), encrypt(deps.key, note.trim(), `decision:${reviewId}`), reviewId);
    audit(deps, { actor, action: 'approved', reviewId, note: note.trim(), detail: regenAuditDetail(placed) });
    await emailCustomer(deps, actor, review, 'approval', (to, firstName) => approvalEmail(to, firstName, review.orderName));
    return 'approved';
  });
}

/**
 * Deny: Shopify orderCancel (restock, no Shopify email) → mark denied → denial email. A paid order is refunded to the
 * original payment method; an unpaid Zelle order is cancelled without a refund (nothing was collected).
 */
export async function deny(deps: Deps, actor: Actor, reviewId: number, note: string): Promise<{ refunded: boolean }> {
  if (!note.trim()) throw new DecisionError('A note is required to deny.');
  return withCaseLock(reviewId, async () => {
    const review = await refreshOrder(deps, actor, loadInStatus(deps, reviewId, 'pending_review'));
    const refund = !awaitsZellePayment(deps, review);
    const alreadyCancelled = review.order.cancelledAt !== null;
    if (!alreadyCancelled) {
      try {
        await deps.shopify.cancelOrder(review.shopifyOrderId, `Not approved at medical review (portal case ${review.id}).`, { refund });
      } catch (err) {
        failCase(deps, actor, reviewId, 'shopify_cancel_error', `Shopify could not cancel${refund ? ' and refund' : ''} the order: ${(err as Error).message}`);
      }
    }
    deps.db
      .prepare(`UPDATE reviews SET status = 'denied', decided_by = ?, decided_at = ?, decision_note_enc = ?, last_error = ? WHERE id = ?`)
      .run(
        actor.id,
        now(),
        encrypt(deps.key, note.trim(), `decision:${reviewId}`),
        alreadyCancelled
          ? `The order was already cancelled in Shopify, so the portal did not cancel it and sent no denial email. ${refund ? 'Check the refund and contact the customer.' : 'Contact the customer.'}`
          : null,
        reviewId,
      );
    audit(deps, {
      actor,
      action: 'denied',
      reviewId,
      note: note.trim(),
      detail: {
        shopify: alreadyCancelled
          ? 'already cancelled in Shopify; no action taken'
          : refund
            ? 'orderCancel requested (refund, restock)'
            : 'orderCancel requested (unpaid: no refund; restock)',
      },
    });
    if (alreadyCancelled) return { refunded: false };
    await emailCustomer(deps, actor, review, 'denial', (to, firstName) => denialEmail(to, firstName, review.orderName, refund));
    return { refunded: refund };
  });
}

/** Re-reads the order from Shopify before acting, so a cancelled, unpaid or re-addressed order is acted on as it is now. */
export async function refreshOrder(deps: Deps, actor: Actor, review: Review): Promise<Review> {
  let fresh: OrderSnapshot | null;
  try {
    fresh = await deps.shopify.getOrder(review.shopifyOrderId);
  } catch (err) {
    failCase(deps, actor, review.id, 'shopify_read_error', `Could not re-check the order in Shopify: ${(err as Error).message}`);
  }
  if (!fresh) failCase(deps, actor, review.id, 'shopify_read_error', 'The order no longer exists in Shopify.');
  // Keep the intake link made at ingestion; the attribute can't change after checkout.
  const order: OrderSnapshot = { ...fresh, intakeId: review.order.intakeId };
  deps.db
    .prepare('UPDATE reviews SET financial_status = ?, ship_state = ?, snapshot_enc = ? WHERE id = ?')
    .run(order.financialStatus, order.shippingAddress?.state ?? null, encryptJson(deps.key, order, `order:${order.id}`), review.id);
  return { ...review, order, financialStatus: order.financialStatus, shipState: order.shippingAddress?.state ?? null };
}

export function clearFlag(deps: Pick<Deps, 'db' | 'key'>, actor: Actor, reviewId: number, note: string): void {
  if (!note.trim()) throw new DecisionError('A note is required to resolve a flag.');
  const row = deps.db.prepare('SELECT flag, last_error FROM reviews WHERE id = ?').get(reviewId) as
    | { flag: string | null; last_error: string | null }
    | undefined;
  if (!row) throw new DecisionError('Case not found.');
  deps.db.prepare('UPDATE reviews SET flag = NULL, last_error = NULL WHERE id = ?').run(reviewId);
  audit(deps, { actor, action: 'flag_resolved', reviewId, note: note.trim(), detail: { flag: row.flag, lastError: row.last_error } });
}

// ---- Regen updates → Shopify fulfillment --------------------------------------------------

/** Applies a Regen order state (from a webhook or the poller). Returns 'unknown' for orders that aren't ours. */
export async function applyRegenOrder(deps: Deps, order: RegenOrder, source: string): Promise<'unknown' | 'stale' | 'applied'> {
  const row = deps.db
    .prepare('SELECT id, order_name, regen_status, regen_updated_at, delivered_at FROM reviews WHERE regen_external_id = ?')
    .get(order.externalId) as
    | { id: number; order_name: string; regen_status: string | null; regen_updated_at: string | null; delivered_at: string | null }
    | undefined;
  if (!row) return 'unknown';
  const actor: Actor = { id: null, label: `system:${source}` };
  if (row.regen_updated_at && order.updatedAt && Date.parse(order.updatedAt) < Date.parse(row.regen_updated_at)) {
    await syncFulfillment(deps, row.id);
    return 'stale';
  }
  const f = order.fulfillment;
  deps.db
    .prepare(
      `UPDATE reviews SET regen_reference = COALESCE(?, regen_reference), regen_status = ?, regen_status_reason = ?,
         regen_fulfillment_status = ?, regen_tracking = ?, regen_updated_at = ? WHERE id = ?`,
    )
    .run(
      order.orderReference,
      order.status,
      order.statusReason,
      f?.status ?? null,
      f?.trackingNumber ? JSON.stringify({ carrier: f.carrier, trackingNumber: f.trackingNumber, trackingUrl: f.trackingUrl }) : null,
      order.updatedAt ?? now(),
      row.id,
    );
  if (order.status !== row.regen_status) {
    audit(deps, { actor, action: 'regen_status', reviewId: row.id, detail: { from: row.regen_status, to: order.status, reason: order.statusReason } });
  }
  if ((order.status === 'rejected' || order.status === 'cancelled') && order.status !== row.regen_status) {
    deps.db
      .prepare('UPDATE reviews SET flag = ? WHERE id = ?')
      .run(`Regen ${order.status} this order${order.statusReason ? `: ${order.statusReason}` : ''}. The customer has paid; decide on refund or re-order.`, row.id);
    await notifyRegenProblem(deps, row.id, row.order_name, order.status);
  }
  if (f?.status === 'delivered' && !row.delivered_at) {
    deps.db.prepare('UPDATE reviews SET delivered_at = ? WHERE id = ?').run(f.deliveredAt ?? now(), row.id);
    audit(deps, { actor, action: 'delivered', reviewId: row.id, detail: { deliveredAt: f.deliveredAt } });
  }
  await syncFulfillment(deps, row.id);
  return 'applied';
}

/**
 * Pushes Regen tracking to Shopify once the parcel has shipped: creates the fulfillment (customer notified),
 * or updates its tracking when Regen reports a new number. Failures are stored on the case and retried by the poller.
 */
export async function syncFulfillment(deps: Deps, reviewId: number): Promise<void> {
  // Webhook and poller may race on the same case; the loser skips and a later poll retries if still needed.
  if (inFlight.has(reviewId)) return;
  inFlight.add(reviewId);
  try {
    await pushTracking(deps, reviewId);
  } finally {
    inFlight.delete(reviewId);
  }
}

async function pushTracking(deps: Deps, reviewId: number): Promise<void> {
  const r = deps.db
    .prepare('SELECT shopify_order_id, regen_fulfillment_status, regen_tracking, shopify_fulfillment_id, shopify_tracking FROM reviews WHERE id = ?')
    .get(reviewId) as
    | { shopify_order_id: string; regen_fulfillment_status: string | null; regen_tracking: string | null; shopify_fulfillment_id: string | null; shopify_tracking: string | null }
    | undefined;
  if (!r?.regen_tracking || !SHIPPED_STATES.includes(r.regen_fulfillment_status ?? '')) return;
  const t = JSON.parse(r.regen_tracking) as { carrier: string | null; trackingNumber: string; trackingUrl: string | null };
  if (r.shopify_fulfillment_id && r.shopify_tracking === t.trackingNumber) return;
  const tracking = { number: t.trackingNumber, company: t.carrier, url: t.trackingUrl };
  const actor: Actor = { id: null, label: 'system:fulfillment' };
  try {
    if (!r.shopify_fulfillment_id) {
      const fulfillmentId = await deps.shopify.fulfillOrder(r.shopify_order_id, tracking);
      deps.db
        .prepare('UPDATE reviews SET shopify_fulfillment_id = ?, shopify_tracking = ?, shipped_at = COALESCE(shipped_at, ?), last_error = NULL WHERE id = ?')
        .run(fulfillmentId, t.trackingNumber, now(), reviewId);
      audit(deps, { actor, action: 'shopify_fulfilled', reviewId, detail: { tracking } });
    } else {
      await deps.shopify.updateTracking(r.shopify_fulfillment_id, tracking);
      deps.db.prepare('UPDATE reviews SET shopify_tracking = ?, last_error = NULL WHERE id = ?').run(t.trackingNumber, reviewId);
      audit(deps, { actor, action: 'shopify_tracking_updated', reviewId, detail: { tracking } });
    }
  } catch (err) {
    const message = `Shopify fulfillment sync failed: ${(err as Error).message}`;
    deps.db.prepare('UPDATE reviews SET last_error = ? WHERE id = ?').run(message, reviewId);
    audit(deps, { actor, action: 'shopify_fulfillment_error', reviewId, detail: { error: message } });
  }
}

/** Cases whose Regen tracking hasn't reached Shopify yet (retry target for the poller). */
export function casesNeedingFulfillmentSync(db: DB): number[] {
  return (
    db
      .prepare(
        `SELECT id FROM reviews WHERE status = 'approved' AND regen_tracking IS NOT NULL
           AND regen_fulfillment_status IN ('shipped', 'in_transit', 'delivered')
           AND (shopify_fulfillment_id IS NULL OR shopify_tracking IS NOT json_extract(regen_tracking, '$.trackingNumber'))`,
      )
      .all() as { id: number }[]
  ).map((r) => r.id);
}
