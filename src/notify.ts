// Staff email notifications to NOTIFY_EMAILS. The inbox may be a plain Gmail account, so messages carry only the order
// number, product name(s) and a portal link: never the customer's name or contact details, answers or clinical notes.
import { businessClock } from './clock.ts';
import { decryptJson } from './crypto.ts';
import { getKv, now, setKv } from './db.ts';
import { digestNotification, type EmailMessage, newCaseNotification, regenProblemNotification } from './email.ts';
import type { Deps } from './reviews.ts';
import type { OrderSnapshot } from './shopify.ts';

type NotifyDeps = Pick<Deps, 'db' | 'key' | 'mailer' | 'notify' | 'log'>;

const DAY_MS = 24 * 60 * 60_000;
const DIGEST_HOUR = 8;

export const caseUrl = (deps: Pick<Deps, 'notify'>, reviewId: number) => `${deps.notify.portalBaseUrl}/admin/reviews/${reviewId}`;

/** One message per recipient; throws on the first failure. */
async function sendToStaff(deps: NotifyDeps, build: (to: string) => EmailMessage): Promise<void> {
  for (const to of deps.notify.emails) await deps.mailer.send(build(to));
}

/**
 * "New questionnaire to review" for every pending case not yet notified. Each row is claimed before sending so the
 * webhook and the poller can't both send it; a failed send releases the claim and the next run retries.
 */
export async function notifyNewCases(deps: NotifyDeps): Promise<number> {
  if (!deps.notify.emails.length) return 0;
  const rows = deps.db
    .prepare(`SELECT id, order_name, shopify_order_id, snapshot_enc FROM reviews WHERE status = 'pending_review' AND notified_at IS NULL ORDER BY id`)
    .all() as { id: number; order_name: string; shopify_order_id: string; snapshot_enc: string }[];
  let sent = 0;
  for (const r of rows) {
    const claimed = deps.db.prepare('UPDATE reviews SET notified_at = ? WHERE id = ? AND notified_at IS NULL').run(now(), r.id);
    if (Number(claimed.changes) !== 1) continue;
    const order = decryptJson<OrderSnapshot>(deps.key, r.snapshot_enc, `order:${r.shopify_order_id}`);
    const products = order.lines.map((l) => l.title).join(', ') || '(no products)';
    try {
      await sendToStaff(deps, (to) => newCaseNotification(to, { orderName: r.order_name, products, caseUrl: caseUrl(deps, r.id) }));
      sent++;
    } catch (err) {
      deps.db.prepare('UPDATE reviews SET notified_at = NULL WHERE id = ?').run(r.id);
      (deps.log ?? console.log)(`[notify] new case ${r.order_name} not sent: ${(err as Error).message}`);
      break; // the mailer is failing; the next run retries the rest
    }
  }
  return sent;
}

/** Regen rejected or cancelled a pharmacy order. Best effort: a failed send is logged, never thrown. */
export async function notifyRegenProblem(deps: NotifyDeps, reviewId: number, orderName: string, status: string): Promise<void> {
  try {
    await sendToStaff(deps, (to) => regenProblemNotification(to, { orderName, status, caseUrl: caseUrl(deps, reviewId) }));
  } catch (err) {
    (deps.log ?? console.log)(`[notify] Regen ${status} ${orderName} not sent: ${(err as Error).message}`);
  }
}

const age = (fromIso: string, at: Date) => {
  const hours = Math.floor((at.getTime() - Date.parse(fromIso)) / 3_600_000);
  return hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`;
};

/**
 * Daily digest, once per Los Angeles calendar day from 8:00 on (the scheduler ticks every few minutes): cases waiting
 * for staff for more than 24 hours, i.e. still in review, or paid but not yet sent to the pharmacy. Nothing is sent
 * when nothing is waiting. A failed send is retried on the next tick.
 */
export async function sendDigestIfDue(deps: NotifyDeps, at = new Date()): Promise<'not_due' | number> {
  const { date, hour } = businessClock(at);
  if (hour < DIGEST_HOUR || getKv(deps.db, 'digest_last_date') === date) return 'not_due';
  const cutoff = new Date(at.getTime() - DAY_MS).toISOString();
  const rows = deps.db
    .prepare(
      `SELECT id, order_name, status, ingested_at, paid_at FROM reviews
       WHERE (status = 'pending_review' AND ingested_at <= $cutoff) OR (status = 'paid_pending_fulfillment' AND paid_at <= $cutoff)
       ORDER BY id`,
    )
    .all({ $cutoff: cutoff }) as { id: number; order_name: string; status: string; ingested_at: string; paid_at: string | null }[];
  if (rows.length && deps.notify.emails.length) {
    const cases = rows.map((r) => ({
      orderName: r.order_name,
      waiting:
        r.status === 'pending_review'
          ? `needs review, waiting ${age(r.ingested_at, at)}`
          : `paid ${age(r.paid_at ?? r.ingested_at, at)} ago, not yet sent to the pharmacy`,
      caseUrl: caseUrl(deps, r.id),
    }));
    await sendToStaff(deps, (to) => digestNotification(to, cases));
  }
  setKv(deps.db, 'digest_last_date', date);
  return rows.length;
}
