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
  pollIntervalMs: number;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const shop = req(env, 'SHOPIFY_SHOP');
  return {
    port: Number(env.PORT ?? 8080),
    production: env.NODE_ENV === 'production',
    publicUrl: (env.PUBLIC_URL ?? 'http://localhost:8080').replace(/\/$/, ''),
    dbPath: env.DATABASE_PATH ?? './data/portal.db',
    intakeKey: parseKey(req(env, 'INTAKE_ENCRYPTION_KEY')),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? `https://unearthed-wellness.com,https://www.unearthed-wellness.com,https://${shop}`)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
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
    pollIntervalMs: Number(env.POLL_INTERVAL_MS ?? 10 * 60_000),
  };
}
