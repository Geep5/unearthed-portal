// Fallback pollers: Shopify orders (missed orders/create webhooks) and Regen orders (source of truth for status),
// plus the scheduled jobs: new-case notifications (retry), Zelle payment reminders/expiry, and the daily staff digest.
import { getKv, setKv } from './db.ts';
import { notifyNewCases, sendDigestIfDue } from './notify.ts';
import { runPaymentDeadlines } from './payments.ts';
import { applyRegenOrder, casesNeedingFulfillmentSync, type Deps, ingestOrder, syncFulfillment } from './reviews.ts';

const SCHEDULER_INTERVAL_MS = 5 * 60_000;

const LOOKBACK_MS = 14 * 24 * 60 * 60_000;

/**
 * Ingests every eligible order created since the later of SHOPIFY_ORDERS_SINCE (or the portal's first start)
 * and 14 days ago. Orders already in the portal are skipped, so this is safe to run repeatedly.
 */
export async function pollShopifyOrders(deps: Deps, configuredSince: string | null): Promise<{ seen: number; created: number }> {
  let since = configuredSince ?? getKv(deps.db, 'shopify_orders_since');
  if (!since) {
    since = new Date().toISOString();
    setKv(deps.db, 'shopify_orders_since', since);
  }
  const from = new Date(Math.max(Date.parse(since), Date.now() - LOOKBACK_MS)).toISOString();
  const orders = await deps.shopify.listOrdersCreatedSince(from);
  let created = 0;
  for (const order of orders) {
    const res = ingestOrder(deps, order, 'shopify-poller');
    if ('created' in res && res.created) created++;
  }
  return { seen: orders.length, created };
}

/** GET /orders?updatedSince=<last seen updatedAt>, applying every change; then retries pending Shopify fulfillments. */
export async function pollRegenOrders(deps: Deps): Promise<{ seen: number; applied: number; retried: number }> {
  const since = getKv(deps.db, 'regen_updated_since');
  let latest = since;
  let cursor: string | null = null;
  let seen = 0;
  let applied = 0;
  do {
    const page = await deps.regen.listOrdersUpdatedSince(since, cursor);
    for (const order of page.data) {
      seen++;
      if ((await applyRegenOrder(deps, order, 'regen-poller')) === 'applied') applied++;
      if (order.updatedAt && (!latest || Date.parse(order.updatedAt) > Date.parse(latest))) latest = order.updatedAt;
    }
    cursor = page.nextCursor;
  } while (cursor);
  if (latest && latest !== since) setKv(deps.db, 'regen_updated_since', latest);
  const pending = casesNeedingFulfillmentSync(deps.db);
  for (const id of pending) await syncFulfillment(deps, id);
  return { seen, applied, retried: pending.length };
}

let running = false;

/** Runs both pollers once; returns null if a run is already in progress (scheduled or manual). */
export async function runPolls(deps: Deps, shopifyOrdersSince: string | null): Promise<string | null> {
  if (running) return null;
  running = true;
  try {
    const s = await pollShopifyOrders(deps, shopifyOrdersSince);
    const notified = await notifyNewCases(deps);
    const r = await pollRegenOrders(deps);
    return `Shopify: ${s.seen} recent orders, ${s.created} new cases (${notified} staff notifications). Regen: ${r.seen} updates, ${r.applied} applied, ${r.retried} fulfillment retries.`;
  } finally {
    running = false;
  }
}

let scheduling = false;

/** Runs the scheduled jobs once; returns null if a run is already in progress. */
export async function runScheduledJobs(deps: Deps, at = new Date()): Promise<string | null> {
  if (scheduling) return null;
  scheduling = true;
  try {
    const notified = await notifyNewCases(deps);
    const p = await runPaymentDeadlines(deps, at);
    const digest = await sendDigestIfDue(deps, at);
    return `notified ${notified}, reminded ${p.reminded}, expired ${p.expired}, failed ${p.failed}, digest ${digest === 'not_due' ? 'not due' : `${digest} waiting`}`;
  } finally {
    scheduling = false;
  }
}

export function startPollers(deps: Deps, opts: { intervalMs: number; shopifyOrdersSince: string | null }): () => void {
  const log = deps.log ?? console.log;
  const poll = () =>
    runPolls(deps, opts.shopifyOrdersSince).then(
      (summary) => summary && log(`[poll] ${summary}`),
      (err: Error) => log(`[poll] failed: ${err.message}`),
    );
  const schedule = () =>
    runScheduledJobs(deps).then(
      (summary) => summary && log(`[scheduler] ${summary}`),
      (err: Error) => log(`[scheduler] failed: ${err.message}`),
    );
  const first = setTimeout(poll, 5_000);
  const firstSchedule = setTimeout(schedule, 30_000);
  const timer = setInterval(poll, opts.intervalMs);
  const scheduleTimer = setInterval(schedule, SCHEDULER_INTERVAL_MS);
  return () => {
    clearTimeout(first);
    clearTimeout(firstSchedule);
    clearInterval(timer);
    clearInterval(scheduleTimer);
  };
}
