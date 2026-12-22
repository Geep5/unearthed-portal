import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS intakes (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  product_handle TEXT,
  variant_id TEXT,
  payload_enc TEXT NOT NULL,          -- AES-256-GCM: answers + contact
  order_id TEXT,                      -- Shopify order gid once linked
  linked_at TEXT
);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shopify_order_id TEXT NOT NULL UNIQUE,
  order_name TEXT NOT NULL,
  order_created_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  financial_status TEXT,
  ship_state TEXT,
  intake_id TEXT,
  snapshot_enc TEXT NOT NULL,         -- AES-256-GCM: customer, addresses, line items
  status TEXT NOT NULL DEFAULT 'pending_review',   -- see ReviewStatus in reviews.ts
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note_enc TEXT,
  last_error TEXT,                    -- last failed action (Regen 422, Shopify userErrors, …)
  flag TEXT,                          -- needs admin attention (Regen rejected/cancelled, intake missing, …)
  regen_external_id TEXT UNIQUE,
  regen_reference TEXT,
  regen_status TEXT,
  regen_status_reason TEXT,
  regen_fulfillment_status TEXT,
  regen_tracking TEXT,                -- JSON {carrier, trackingNumber, trackingUrl}
  regen_updated_at TEXT,
  shopify_fulfillment_id TEXT,
  shopify_tracking TEXT,              -- tracking number last pushed to Shopify
  shipped_at TEXT,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS reviews_status ON reviews(status);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'medical_director')),
  password_hash TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,           -- sha256 of the cookie value
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  actor TEXT NOT NULL,                -- user email, or system:<component>
  review_id INTEGER REFERENCES reviews(id),
  action TEXT NOT NULL,
  note_enc TEXT,                      -- encrypted free-text note (may contain clinical detail)
  detail TEXT                         -- non-clinical JSON detail
);
CREATE INDEX IF NOT EXISTS audit_review ON audit(review_id);

CREATE TABLE IF NOT EXISTS sku_map (
  variant_id TEXT PRIMARY KEY,        -- numeric Shopify variant id
  label TEXT NOT NULL,
  regen_sku TEXT,                     -- NULL = not a pharmacy item (e.g. consult); skipped on Regen orders
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,                -- "<provider>:<event id>"
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/**
 * Columns added after the first release. Applied with ALTER TABLE on existing databases (and on fresh ones, after
 * SCHEMA), so both end up identical. `backfill` runs once, right after its column is added.
 */
const ADDED_REVIEW_COLUMNS: { name: string; type: string; backfill?: string }[] = [
  // Staff "new questionnaire" email sent. Cases that existed before this column are treated as already notified.
  { name: 'notified_at', type: 'TEXT', backfill: 'UPDATE reviews SET notified_at = ingested_at' },
  { name: 'amount_due', type: 'TEXT' }, // decimal string, order total at approval
  { name: 'currency', type: 'TEXT' },
  { name: 'payment_due_at', type: 'TEXT' }, // Zelle: approval + payment window
  { name: 'payment_reminder_at', type: 'TEXT' }, // Zelle: reminder email sent
  { name: 'paid_at', type: 'TEXT' },
  { name: 'paid_by', type: 'INTEGER REFERENCES users(id)' },
  { name: 'paid_amount', type: 'TEXT' },
  { name: 'payment_note_enc', type: 'TEXT' }, // AES-256-GCM: Zelle confirmation note
  { name: 'closed_at', type: 'TEXT' }, // expired (unpaid) cases
];

function migrate(db: DB): void {
  const have = new Set((db.prepare('PRAGMA table_info(reviews)').all() as { name: string }[]).map((c) => c.name));
  for (const col of ADDED_REVIEW_COLUMNS) {
    if (have.has(col.name)) continue;
    db.exec(`ALTER TABLE reviews ADD COLUMN ${col.name} ${col.type}`);
    if (col.backfill) db.exec(col.backfill);
  }
}

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export const now = () => new Date().toISOString();

export function getKv(db: DB, key: string): string | null {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setKv(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/** Webhook dedupe: a delivery id is recorded only after it was processed successfully, so a failed attempt can be retried. */
export function deliverySeen(db: DB, id: string): boolean {
  return db.prepare('SELECT 1 FROM webhook_events WHERE id = ?').get(id) !== undefined;
}

export function markDelivery(db: DB, id: string): void {
  db.prepare('INSERT OR IGNORE INTO webhook_events (id, received_at) VALUES (?, ?)').run(id, now());
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
