// All runtime configuration comes from environment variables (see .env.example).

export interface Config {
  port: number;
  production: boolean;
  publicUrl: string;
  dbPath: string;
  intakeKey: Buffer;
  allowedOrigins: string[];
  intakeRateLimit: { max: number; windowMs: number };
  shopify: {
    shop: string;
    clientId: string;
    clientSecret: string;
    apiVersion: string;
    webhookSecret: string;
    ordersSince: string | null;
  };
  regen: { baseUrl: string; apiKey: string; webhookSecret: string; externalIdPrefix: string };
  email: { resendApiKey: string | null; from: string; replyTo: string };
  payment: PaymentSettings;
  notify: NotifySettings;
  pollIntervalMs: number;
  /** Two-letter states no order may ship to (Regen: no peptides to AL, MS, SC). */
  blockedShipStates: string[];
}

export type PaymentMode = 'zelle' | 'card';

/**
 * `zelle` (interim, no card processor): orders arrive unpaid; approval asks the customer to pay by Zelle and the
 * pharmacy order is placed once staff mark the payment received. `card`: orders are paid at checkout; approval places
 * the pharmacy order directly.
 */
export interface PaymentSettings {
  mode: PaymentMode;
  zelleRecipient: string;
  zelleDisplayName: string;
  /** Days after approval before an unpaid order is cancelled. */
  windowDays: number;
  /** Days after approval when the payment reminder goes out. */
  reminderDays: number;
  /** Storefront URL used in the expiry email's reorder instructions. */
  storeUrl: string;
}

/** Staff notifications. Recipients may be a plain Gmail inbox, so these never carry customer names or answers. */
export interface NotifySettings {
  emails: string[];
  portalBaseUrl: string;
}

function req(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

/** INTAKE_ENCRYPTION_KEY: 32 bytes as 64 hex chars or base64. */
export function parseKey(value: string): Buffer {
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error('INTAKE_ENCRYPTION_KEY must decode to 32 bytes (64 hex chars or base64)');
  return key;
}

const list = (value: string) =>
  value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const n = Number(env[name] ?? fallback);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive whole number`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const shop = req(env, 'SHOPIFY_SHOP');
  const publicUrl = (env.PUBLIC_URL ?? 'http://localhost:8080').replace(/\/$/, '');
  const mode = env.PAYMENT_MODE || 'zelle';
  if (mode !== 'zelle' && mode !== 'card') throw new Error('PAYMENT_MODE must be "zelle" or "card"');
  const windowDays = positiveInt(env, 'PAYMENT_WINDOW_DAYS', 5);
  const reminderDays = positiveInt(env, 'PAYMENT_REMINDER_DAYS', 3);
  if (reminderDays >= windowDays) throw new Error('PAYMENT_REMINDER_DAYS must be less than PAYMENT_WINDOW_DAYS');
  return {
    port: Number(env.PORT ?? 8080),
    production: env.NODE_ENV === 'production',
    publicUrl,
    dbPath: env.DATABASE_PATH ?? './data/portal.db',
    intakeKey: parseKey(req(env, 'INTAKE_ENCRYPTION_KEY')),
    allowedOrigins: list(env.ALLOWED_ORIGINS ?? `https://unearthed-wellness.com,https://www.unearthed-wellness.com,https://${shop}`),
    intakeRateLimit: {
      max: Number(env.INTAKE_RATE_LIMIT_MAX ?? 10),
      windowMs: Number(env.INTAKE_RATE_LIMIT_WINDOW_MS ?? 10 * 60_000),
    },
    shopify: {
      shop,
      clientId: req(env, 'SHOPIFY_CLIENT_ID'),
      clientSecret: req(env, 'SHOPIFY_CLIENT_SECRET'),
      apiVersion: env.SHOPIFY_API_VERSION ?? '2026-10',
      webhookSecret: req(env, 'SHOPIFY_WEBHOOK_SECRET'),
      ordersSince: env.SHOPIFY_ORDERS_SINCE || null,
    },
    regen: {
      baseUrl: (env.REGEN_BASE_URL ?? 'https://staging.regentherapy.com/api/channel/v1').replace(/\/$/, ''),
      apiKey: req(env, 'REGEN_API_KEY'),
      webhookSecret: req(env, 'REGEN_WEBHOOK_SECRET'),
      externalIdPrefix: env.REGEN_EXTERNAL_ID_PREFIX ?? 'UW-',
    },
    email: {
      resendApiKey: env.RESEND_API_KEY || null,
      from: env.EMAIL_FROM ?? 'Unearthed Wellness <hello@unearthed-wellness.com>',
      replyTo: env.EMAIL_REPLY_TO ?? 'hello@unearthed-wellness.com',
    },
    payment: {
      mode,
      zelleRecipient: env.ZELLE_RECIPIENT || 'eadenwellness@gmail.com',
      zelleDisplayName: env.ZELLE_DISPLAY_NAME || 'Eaden Inc.',
      windowDays,
      reminderDays,
      storeUrl: (env.STORE_URL || 'https://unearthed-wellness.com').replace(/\/$/, ''),
    },
    notify: {
      emails: list(env.NOTIFY_EMAILS ?? 'eadenwellness@gmail.com'),
      portalBaseUrl: (env.PORTAL_BASE_URL || publicUrl).replace(/\/$/, ''),
    },
    pollIntervalMs: Number(env.POLL_INTERVAL_MS ?? 10 * 60_000),
    blockedShipStates: list(env.BLOCKED_SHIP_STATES ?? 'AL,MS,SC').map((s) => s.toUpperCase()),
  };
}
