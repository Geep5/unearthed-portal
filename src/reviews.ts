// Review cases: order ingestion, the approve/deny decision flow, and Regen status → Shopify fulfillment sync.
import { decrypt, decryptJson, encrypt, encryptJson } from './crypto.ts';
import { type DB, now, tx } from './db.ts';
import { approvalEmail, denialEmail, type EmailMessage, type Mailer } from './email.ts';
import { getIntake, type StoredIntake } from './intake.ts';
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
  log?: (msg: string) => void;
}

export interface Actor {
  id: number | null;
  label: string; // user email, or "system:<component>"
}

export type ReviewStatus = 'pending_review' | 'approved' | 'denied';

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
}

export class DecisionError extends Error {}

const ELIGIBLE_FINANCIAL = ['PAID', 'PARTIALLY_PAID', 'AUTHORIZED'];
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

const SELECT_REVIEW = `SELECT r.*, u.email AS decided_by_email FROM reviews r LEFT JOIN users u ON u.id = r.decided_by`;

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
    order: decryptJson<OrderSnapshot>(key, r.snapshot_enc, `order:${r.shopify_order_id}`),
  };
}

export function getReview(deps: Pick<Deps, 'db' | 'key'>, id: number): Review | null {
  const row = deps.db.prepare(`${SELECT_REVIEW} WHERE r.id = ?`).get(id) as ReviewRow | undefined;
  return row ? toReview(deps.key, row) : null;
}

export function listReviews(
  deps: Pick<Deps, 'db' | 'key'>,
  filter: 'pending' | 'attention' | 'decided',
  limit = 200,
): Review[] {
  const where = {
    pending: `r.status = 'pending_review' ORDER BY r.order_created_at ASC`,
    attention: `(r.flag IS NOT NULL OR (r.status = 'approved' AND r.last_error IS NOT NULL)) ORDER BY r.id DESC`,
    decided: `r.status != 'pending_review' ORDER BY r.decided_at DESC`,
  }[filter];
  return (deps.db.prepare(`${SELECT_REVIEW} WHERE ${where} LIMIT ?`).all(limit) as unknown as ReviewRow[]).map((r) => toReview(deps.key, r));
}

export function getReviewIntake(deps: Pick<Deps, 'db' | 'key'>, review: Review): StoredIntake | null {
  return review.intakeId ? getIntake(deps.db, deps.key, review.intakeId) : null;
}

// ---- ingestion --------------------------------------------------------------------

export type IngestResult = { reviewId: number; created: boolean } | { skipped: string };

/** Creates the pending review for a Shopify order (idempotent) and links its intake via the `intake_id` attribute. */
export function ingestOrder(deps: Pick<Deps, 'db' | 'key'>, order: OrderSnapshot, source: string): IngestResult {
  const { db } = deps;
  const existing = db.prepare('SELECT id FROM reviews WHERE shopify_order_id = ?').get(order.id) as { id: number } | undefined;
  if (existing) return { reviewId: existing.id, created: false };
  if (order.cancelledAt) return { skipped: 'order cancelled' };
  if (!ELIGIBLE_FINANCIAL.includes(order.financialStatus ?? '')) return { skipped: `financial status ${order.financialStatus}` };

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

/** Everything that blocks approval. Shown on the review page and enforced again on Approve. */
export async function precheck(deps: Deps, review: Review): Promise<Precheck> {
  const problems: string[] = [];
  const o = review.order;
  if (!review.intakeId) problems.push('No intake questionnaire is linked to this order.');
  if (review.financialStatus !== 'PAID') problems.push(`Payment status is ${review.financialStatus ?? 'unknown'}; only paid orders can be approved.`);
  const a = o.shippingAddress;
  if (!a) problems.push('The order has no shipping address.');
  else {
    if (a.country && a.country !== 'US') problems.push(`Ship-to country is ${a.country}; the pharmacy ships to the US only.`);
    if (!a.state) problems.push('The shipping address has no state.');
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

const inFlight = new Set<number>();

async function withCaseLock<T>(id: number, fn: () => Promise<T>): Promise<T> {
  if (inFlight.has(id)) throw new DecisionError('This case is already being processed. Refresh in a moment.');
  inFlight.add(id);
  try {
    return await fn();
  } finally {
    inFlight.delete(id);
  }
}

function loadPending(deps: Deps, id: number): Review {
  const review = getReview(deps, id);
  if (!review) throw new DecisionError('Case not found.');
  if (review.status !== 'pending_review') throw new DecisionError(`This case was already ${review.status}.`);
  return review;
}

function failCase(deps: Deps, actor: Actor, reviewId: number, action: string, message: string, detail?: unknown): never {
  deps.db.prepare('UPDATE reviews SET last_error = ? WHERE id = ?').run(message, reviewId);
  audit(deps, { actor, action, reviewId, detail: { error: message, ...(detail === undefined ? {} : { detail }) } });
  throw new DecisionError(message);
}

async function sendCustomerEmail(deps: Deps, actor: Actor, review: Review, msg: EmailMessage | null, kind: string): Promise<void> {
  if (!msg) {
    deps.db.prepare('UPDATE reviews SET last_error = ? WHERE id = ?').run(`No customer email on the order; ${kind} email not sent.`, review.id);
    audit(deps, { actor, action: 'email_failed', reviewId: review.id, detail: { kind, error: 'no customer email' } });
    return;
  }
  try {
    const { id } = await deps.mailer.send(msg);
    audit(deps, { actor, action: 'email_sent', reviewId: review.id, detail: { kind, provider: deps.mailer.name, messageId: id } });
  } catch (err) {
    const message = `The ${kind} email could not be sent: ${(err as Error).message}`;
    deps.db.prepare('UPDATE reviews SET last_error = ? WHERE id = ?').run(message, review.id);
    audit(deps, { actor, action: 'email_failed', reviewId: review.id, detail: { kind, error: message } });
  }
}

const customerEmail = (o: OrderSnapshot) => o.email ?? o.customer?.email ?? null;

/**
 * Approve: prechecks (mapping, state restrictions, payment) → Regen order → mark approved → approval email.
 * The customer is only emailed once the pharmacy has accepted the order request; if Regen rejects it
 * (4xx/5xx or status "rejected"), the error is stored on the case and it stays pending.
 */
export async function approve(deps: Deps, actor: Actor, reviewId: number, note: string): Promise<void> {
  if (!note.trim()) throw new DecisionError('A note is required to approve.');
  await withCaseLock(reviewId, async () => {
    const review = await refreshOrder(deps, actor, loadPending(deps, reviewId));
    if (review.order.cancelledAt) failCase(deps, actor, reviewId, 'approve_blocked', 'The order was cancelled in Shopify; it cannot be approved.');
    const check = await precheck(deps, review);
    if (check.problems.length) {
      audit(deps, { actor, action: 'approve_blocked', reviewId, detail: { problems: check.problems } });
      throw new DecisionError(`Approval blocked: ${check.problems.join(' ')}`);
    }

    let regenOrder: RegenOrder | null = null;
    let replay = false;
    if (check.mapped.lines.length) {
      const request = buildRegenOrder(review, check.mapped.lines, deps.externalIdPrefix);
      try {
        const res = await deps.regen.createOrder(request);
        regenOrder = res.body;
        replay = res.status === 200;
      } catch (err) {
        const message =
          err instanceof RegenError
            ? `Regen did not accept the order (${err.status} ${err.code}): ${err.message}`
            : `Could not reach Regen: ${(err as Error).message}`;
        failCase(deps, actor, reviewId, 'regen_error', message, err instanceof RegenError ? err.details : undefined);
      }
      deps.db
        .prepare(
          `UPDATE reviews SET regen_external_id = ?, regen_reference = ?, regen_status = ?, regen_status_reason = ?, regen_updated_at = ?
           WHERE id = ?`,
        )
        .run(request.externalId, regenOrder.orderReference, regenOrder.status, regenOrder.statusReason, regenOrder.updatedAt ?? now(), reviewId);
      if (regenOrder.status === 'rejected' || regenOrder.status === 'cancelled') {
        failCase(deps, actor, reviewId, 'regen_error', `Regen ${regenOrder.status} the order: ${regenOrder.statusReason ?? 'no reason given'}`);
      }
    }

    deps.db
      .prepare(`UPDATE reviews SET status = 'approved', decided_by = ?, decided_at = ?, decision_note_enc = ?, last_error = NULL WHERE id = ?`)
      .run(actor.id, now(), encrypt(deps.key, note.trim(), `decision:${reviewId}`), reviewId);
    audit(deps, {
      actor,
      action: 'approved',
      reviewId,
      note: note.trim(),
      detail: regenOrder
        ? { regenExternalId: regenOrder.externalId, regenStatus: regenOrder.status, regenReference: regenOrder.orderReference, replay }
        : { regen: 'no pharmacy items on this order' },
    });
    const o = review.order;
    const to = customerEmail(o);
    await sendCustomerEmail(deps, actor, review, to ? approvalEmail(to, o.customer?.firstName ?? null, o.name) : null, 'approval');
  });
}

/** Deny: Shopify orderCancel (refund to original payment, restock, no Shopify email) → mark denied → denial email. */
export async function deny(deps: Deps, actor: Actor, reviewId: number, note: string): Promise<void> {
  if (!note.trim()) throw new DecisionError('A note is required to deny.');
  await withCaseLock(reviewId, async () => {
    const review = await refreshOrder(deps, actor, loadPending(deps, reviewId));
    const alreadyCancelled = review.order.cancelledAt !== null;
    if (!alreadyCancelled) {
      try {
        await deps.shopify.cancelOrder(review.shopifyOrderId, `Not approved at medical review (portal case ${review.id}).`);
      } catch (err) {
        failCase(deps, actor, reviewId, 'shopify_cancel_error', `Shopify could not cancel and refund the order: ${(err as Error).message}`);
      }
    }
    deps.db
      .prepare(`UPDATE reviews SET status = 'denied', decided_by = ?, decided_at = ?, decision_note_enc = ?, last_error = ? WHERE id = ?`)
      .run(
        actor.id,
        now(),
        encrypt(deps.key, note.trim(), `decision:${reviewId}`),
        alreadyCancelled
          ? 'The order was already cancelled in Shopify, so the portal did not cancel or refund it and sent no denial email. Check the refund and contact the customer.'
          : null,
        reviewId,
      );
    audit(deps, {
      actor,
      action: 'denied',
      reviewId,
      note: note.trim(),
      detail: { shopify: alreadyCancelled ? 'already cancelled in Shopify; no action taken' : 'orderCancel requested (refund, restock)' },
    });
    if (alreadyCancelled) return;
    const o = review.order;
    const to = customerEmail(o);
    await sendCustomerEmail(deps, actor, review, to ? denialEmail(to, o.customer?.firstName ?? null, o.name) : null, 'denial');
  });
}

/** Re-reads the order from Shopify before a decision, so a cancelled, unpaid or re-addressed order is acted on as it is now. */
async function refreshOrder(deps: Deps, actor: Actor, review: Review): Promise<Review> {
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
    .prepare('SELECT id, regen_status, regen_updated_at, delivered_at FROM reviews WHERE regen_external_id = ?')
    .get(order.externalId) as { id: number; regen_status: string | null; regen_updated_at: string | null; delivered_at: string | null } | undefined;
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
