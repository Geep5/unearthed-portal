import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { LogMailer, ResendMailer } from './email.ts';
import { startPollers } from './pollers.ts';
import { RegenClient } from './regen.ts';
import type { Deps } from './reviews.ts';
import { ShopifyClient } from './shopify.ts';

const config = loadConfig();
const db = openDb(config.dbPath);

const deps: Deps = {
  db,
  key: config.intakeKey,
  shopify: new ShopifyClient(config.shopify),
  regen: new RegenClient(config.regen),
  mailer: config.email.resendApiKey
    ? new ResendMailer({ apiKey: config.email.resendApiKey, from: config.email.from, replyTo: config.email.replyTo })
    : new LogMailer({ from: config.email.from }),
  externalIdPrefix: config.regen.externalIdPrefix,
  payment: config.payment,
  notify: config.notify,
  blockedShipStates: config.blockedShipStates,
  log: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
};

const app = createApp({
  deps,
  production: config.production,
  publicUrl: config.publicUrl,
  allowedOrigins: config.allowedOrigins,
  shopifyWebhookSecret: config.shopify.webhookSecret,
  regenWebhookSecret: config.regen.webhookSecret,
  shopifyOrdersSince: config.shopify.ordersSince,
  intakeRateLimit: config.intakeRateLimit,
  trustProxy: config.production,
});

const stopPollers = startPollers(deps, { intervalMs: config.pollIntervalMs, shopifyOrdersSince: config.shopify.ordersSince });

const server = serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' }, (info) => {
  deps.log?.(`unearthed-portal listening on :${info.port} (email: ${deps.mailer.name}, payment: ${config.payment.mode}, regen: ${config.regen.baseUrl})`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopPollers();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
