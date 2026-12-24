// HTTP routes: public intake API, webhooks, and the server-rendered admin portal.
import { readFileSync } from 'node:fs';
import { getConnInfo } from '@hono/node-server/conninfo';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { createSession, destroySession, getSession, login, type User } from './auth.ts';
import { randomId, safeEqual } from './crypto.ts';
import { deliverySeen, markDelivery } from './db.ts';
import { answerRows, createIntake, parseIntakePayload, redFlags, stateMismatch, ValidationError } from './intake.ts';
import { notifyNewCases } from './notify.ts';
import { markPaymentReceived, retryPharmacy } from './payments.ts';
import { runPolls } from './pollers.ts';
import { RateLimiter } from './ratelimit.ts';
import type { RegenOrder } from './regen.ts';
import {
  applyRegenOrder,
  approve,
  audit,
  awaitsZellePayment,
  clearFlag,
  countQueueTabs,
  DecisionError,
  type Deps,
  deny,
  getReview,
  getReviewIntake,
  ingestOrder,
  listAudit,
  listReviews,
  precheck,
  QUEUE_TABS,
  type QueueTab,
} from './reviews.ts';
import { verifyRegenSignature, verifyShopifyHmac } from './signatures.ts';
import { deleteSkuMapping, listSkuMap, upsertSkuMapping } from './skumap.ts';
import { historyPage, html, layout, loginPage, queuePage, reviewPage, skuMapPage } from './views.ts';

export interface AppOptions {
  deps: Deps;
  production: boolean;
  publicUrl: string;
  allowedOrigins: string[];
  shopifyWebhookSecret: string;
  regenWebhookSecret: string;
  shopifyOrdersSince: string | null;
  intakeRateLimit: { max: number; windowMs: number };
  /** Trust Fly-Client-IP for the client address (set by Fly's proxy). */
  trustProxy: boolean;
}

type Env = { Variables: { user: User; csrf: string } };

const CSS = readFileSync(new URL('./static/portal.css', import.meta.url), 'utf8');
const ASSETS: Record<string, { body: Buffer; type: string }> = Object.fromEntries(
  ([['uw-logo.png', 'image/png'], ['inter.woff2', 'font/woff2'], ['roboto-mono.woff2', 'font/woff2']] as const).map(([name, type]) => [
    name,
    { body: readFileSync(new URL(`./static/${name}`, import.meta.url)), type },
  ]),
);

const DONE: Record<string, string> = {
  approved: 'Approved. The pharmacy order was placed and the customer was emailed.',
  awaiting_payment: 'Approved. The customer was emailed the Zelle payment instructions; the case is now under Awaiting payment.',
  denied: 'Denied. The order was cancelled and refunded, and the customer was emailed.',
  denied_unpaid: 'Denied. The unpaid order was cancelled (nothing to refund), and the customer was emailed.',
  paid: 'Payment recorded. The order was marked paid in Shopify, sent to the pharmacy, and the customer was emailed.',
  sent: 'Sent to the pharmacy, and the customer was emailed.',
  resolved: 'Marked resolved.',
  sku_saved: 'Mapping saved.',
  sku_removed: 'Mapping removed.',
};

export function createApp(opts: AppOptions): Hono {
  const { deps } = opts;
  const { db } = deps;
  const log = deps.log ?? console.log;
  const cookieName = opts.production ? '__Host-uwp_session' : 'uwp_session';
  const loginCsrfCookie = opts.production ? '__Host-uwp_login' : 'uwp_login';
  const cookieBase = { path: '/', httpOnly: true, secure: opts.production, sameSite: 'Lax' } as const;
  const publicOrigin = new URL(opts.publicUrl).origin;
  const intakeLimiter = new RateLimiter(opts.intakeRateLimit.max, opts.intakeRateLimit.windowMs);
  const loginLimiter = new RateLimiter(20, 15 * 60_000);

  const clientIp = (c: Context): string => {
    if (opts.trustProxy) {
      const fly = c.req.header('fly-client-ip');
      if (fly) return fly;
    }
    try {
      return getConnInfo(c).remote.address ?? 'unknown';
    } catch {
      return 'unknown';
    }
  };

  const app = new Hono();

  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    c.header(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    if (opts.production) c.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
    await next();
  });

  app.get('/healthz', (c) => c.text('ok'));
  app.get('/static/portal.css', (c) => c.body(CSS, 200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=3600' }));
  app.get('/static/:name', (c) => {
    const asset = ASSETS[c.req.param('name')];
    return asset ? c.body(new Uint8Array(asset.body), 200, { 'content-type': asset.type, 'cache-control': 'public, max-age=86400' }) : c.notFound();
  });
  app.get('/', (c) => c.redirect('/admin'));

  // ---- public intake API ---------------------------------------------------------

  app.use('/api/*', cors({ origin: opts.allowedOrigins, allowMethods: ['POST', 'OPTIONS'], allowHeaders: ['Content-Type'], maxAge: 86_400 }));

  app.post(
    '/api/intake',
    bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }),
    async (c) => {
      const origin = c.req.header('origin');
      if (origin && !opts.allowedOrigins.includes(origin)) return c.json({ error: 'origin_not_allowed' }, 403);
      const wait = intakeLimiter.hit(clientIp(c));
      if (wait) return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(wait) });
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'invalid_json' }, 400);
      }
      try {
        const intakeId = createIntake(db, deps.key, parseIntakePayload(body));
        return c.json({ intakeId }, 201);
      } catch (err) {
        if (err instanceof ValidationError) return c.json({ error: 'invalid_input', message: err.message }, 400);
        throw err;
      }
    },
  );

  // ---- webhooks --------------------------------------------------------------------

  app.post('/webhooks/shopify/orders-create', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (!verifyShopifyHmac(raw, c.req.header('x-shopify-hmac-sha256'), opts.shopifyWebhookSecret)) {
      return c.text('invalid signature', 401);
    }
    const deliveryId = c.req.header('x-shopify-webhook-id') ?? c.req.header('x-shopify-event-id');
    const dedupeKey = deliveryId ? `shopify:${deliveryId}` : null;
    if (dedupeKey && deliverySeen(db, dedupeKey)) return c.text('duplicate');
    let payload: { id?: number | string; admin_graphql_api_id?: string };
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return c.text('invalid json', 400);
    }
    const orderId = payload.admin_graphql_api_id ?? (payload.id ? `gid://shopify/Order/${payload.id}` : null);
    if (!orderId) return c.text('no order id', 400);
    try {
      // Re-read the order from the Admin API so webhook and poller share one code path.
      const order = await deps.shopify.getOrder(orderId);
      if (order) {
        const res = ingestOrder(deps, order, 'shopify-webhook');
        log(`[shopify-webhook] ${order.name}: ${'skipped' in res ? `skipped (${res.skipped})` : res.created ? 'case created' : 'already known'}`);
        // Not awaited: Shopify expects a quick answer. Unsent notifications are retried by the scheduler.
        if ('created' in res && res.created) void notifyNewCases(deps).catch((err: Error) => log(`[notify] failed: ${err.message}`));
      }
    } catch (err) {
      log(`[shopify-webhook] ${orderId} failed: ${(err as Error).message}`);
      return c.text('temporarily unavailable', 503);
    }
    if (dedupeKey) markDelivery(db, dedupeKey);
    return c.text('ok');
  });

  app.post('/webhooks/regen', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const verdict = verifyRegenSignature({
      rawBody: raw,
      timestamp: c.req.header('x-webhook-timestamp'),
      signature: c.req.header('x-webhook-signature'),
      secret: opts.regenWebhookSecret,
    });
    if (!verdict.ok) return c.json({ error: verdict.reason }, 401);
    const webhookId = c.req.header('x-webhook-id');
    if (!webhookId) return c.json({ error: 'missing X-Webhook-Id' }, 400);
    const dedupeKey = `regen:${webhookId}`;
    if (deliverySeen(db, dedupeKey)) return c.json({ ok: true, duplicate: true });
    let body: { event?: string; data?: { order?: RegenOrder } };
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return c.json({ error: 'invalid json' }, 400);
    }
    const event = c.req.header('x-webhook-event') ?? body.event ?? 'unknown';
    const order = body.data?.order;
    if (event !== 'ping' && order?.externalId) {
      try {
        const result = await applyRegenOrder(deps, order, `regen-webhook:${event}`);
        log(`[regen-webhook] ${event} ${order.externalId}: ${result}`);
      } catch (err) {
        log(`[regen-webhook] ${event} ${order.externalId} failed: ${(err as Error).message}`);
        return c.json({ error: 'processing failed' }, 500);
      }
    }
    markDelivery(db, dedupeKey);
    return c.json({ ok: true });
  });

  // ---- login -------------------------------------------------------------------------

  app.get('/login', (c) => {
    if (getSession(db, getCookie(c, cookieName))) return c.redirect('/admin');
    const csrf = randomId('lc', 18);
    setCookie(c, loginCsrfCookie, csrf, { ...cookieBase, maxAge: 3600, sameSite: 'Strict' });
    c.header('Cache-Control', 'no-store');
    return c.html(loginPage({ csrf }));
  });

  app.post('/login', async (c) => {
    const form = await c.req.parseBody();
    const email = String(form.email ?? '');
    const fieldCsrf = String(form._csrf ?? '');
    const cookieCsrf = getCookie(c, loginCsrfCookie) ?? '';
    const retry = (error: string, status: 400 | 401 | 429) => {
      const csrf = randomId('lc', 18);
      setCookie(c, loginCsrfCookie, csrf, { ...cookieBase, maxAge: 3600, sameSite: 'Strict' });
      return c.html(loginPage({ csrf, error, email }), status);
    };
    if (!fieldCsrf || !safeEqual(fieldCsrf, cookieCsrf)) return retry('Your session expired. Please try again.', 400);
    if (loginLimiter.hit(clientIp(c))) return retry('Too many sign-in attempts. Please wait a few minutes.', 429);
    const result = await login(db, email, String(form.password ?? ''));
    if (!result.ok) {
      audit(deps, { actor: { id: null, label: email.slice(0, 254) || '(blank)' }, action: 'login_failed', detail: { reason: result.reason, ip: clientIp(c) } });
      return retry(
        result.reason === 'locked'
          ? 'This account is temporarily locked after too many failed attempts. Try again in 15 minutes.'
          : 'Email or password is incorrect.',
        401,
      );
    }
    deleteCookie(c, loginCsrfCookie, { path: '/', secure: opts.production });
    setCookie(c, cookieName, createSession(db, result.user.id), cookieBase);
    audit(deps, { actor: { id: result.user.id, label: result.user.email }, action: 'login', detail: { ip: clientIp(c) } });
    return c.redirect('/admin', 303);
  });

  app.post('/logout', async (c) => {
    const token = getCookie(c, cookieName);
    const session = getSession(db, token);
    const form = await c.req.parseBody();
    if (session && safeEqual(String(form._csrf ?? ''), session.csrf)) destroySession(db, token);
    deleteCookie(c, cookieName, { path: '/', secure: opts.production });
    return c.redirect('/login', 303);
  });

  // ---- admin portal ---------------------------------------------------------------------

  const admin = new Hono<Env>();

  admin.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const session = getSession(db, getCookie(c, cookieName));
    if (!session) return c.req.method === 'GET' ? c.redirect('/login') : c.text('Sign in again.', 401);
    if (c.req.method === 'POST') {
      const origin = c.req.header('origin');
      if (origin && origin !== publicOrigin) return c.text('Cross-origin request rejected.', 403);
      const form = await c.req.parseBody();
      if (!safeEqual(String(form._csrf ?? ''), session.csrf)) return c.text('Invalid form token. Go back, refresh and try again.', 403);
    }
    c.set('user', session.user);
    c.set('csrf', session.csrf);
    await next();
  });

  const actorOf = (u: User) => ({ id: u.id, label: u.email });
  const requireRole = (c: Context<Env>, ...roles: User['role'][]) =>
    roles.includes(c.get('user').role)
      ? null
      : c.html(layout({ title: 'Not allowed', user: c.get('user'), csrf: c.get('csrf'), error: 'Your role cannot do this.', body: html`<p><a href="/admin">← Queue</a></p>` }), 403);

  const renderQueue = (c: Context<Env>, extra: { notice?: string | null; error?: string | null } = {}) => {
    const requested = c.req.query('tab') ?? '';
    const tab: QueueTab = (QUEUE_TABS as readonly string[]).includes(requested) ? (requested as QueueTab) : 'review';
    return c.html(
      queuePage({
        user: c.get('user'),
        csrf: c.get('csrf'),
        tab,
        counts: countQueueTabs(db),
        rows: listReviews(deps, tab),
        attention: listReviews(deps, 'attention'),
        ...extra,
      }),
    );
  };

  admin.get('/', (c) => renderQueue(c, { notice: DONE[c.req.query('done') ?? ''] ?? null }));

  const renderReview = async (c: Context<Env>, id: number, extra: { error?: string | null; notice?: string | null } = {}, status: 200 | 422 = 200) => {
    const review = getReview(deps, id);
    if (!review) return c.notFound();
    const user = c.get('user');
    const showAnswers = user.role === 'medical_director';
    const intake = showAnswers ? getReviewIntake(deps, review) : null;
    const flags = intake ? redFlags(intake) : [];
    const mismatch = intake && stateMismatch(intake, review.shipState);
    if (mismatch) flags.push(mismatch);
    if (intake) audit(deps, { actor: actorOf(user), action: 'questionnaire_viewed', reviewId: id });
    return c.html(
      reviewPage({
        user,
        csrf: c.get('csrf'),
        review,
        intake,
        answers: intake ? answerRows(intake) : [],
        flags,
        check: await precheck(deps, review),
        audit: listAudit(deps, { reviewId: id }),
        zelle: { awaitsZelle: awaitsZellePayment(deps, review), recipient: deps.payment.zelleRecipient, displayName: deps.payment.zelleDisplayName },
        ...extra,
      }),
      status,
    );
  };

  admin.get('/reviews/:id', (c) => renderReview(c, Number(c.req.param('id')), { notice: DONE[c.req.query('done') ?? ''] ?? null }));

  /** Runs a case action and redirects to the case with a `done` notice, or re-renders it with the error. */
  const caseAction = async (c: Context<Env>, id: number, name: string, run: () => Promise<string>) => {
    let done: string;
    try {
      done = await run();
    } catch (err) {
      if (!(err instanceof DecisionError)) log(`[case] ${name} case ${id} failed: ${(err as Error).stack}`);
      return renderReview(c, id, { error: (err as Error).message }, 422);
    }
    return c.redirect(`/admin/reviews/${id}?done=${done}`, 303);
  };

  admin.post('/reviews/:id/approve', async (c) => {
    const forbidden = requireRole(c, 'medical_director');
    if (forbidden) return forbidden;
    const id = Number(c.req.param('id'));
    const note = String((await c.req.parseBody()).note ?? '');
    return caseAction(c, id, 'approve', () => approve(deps, actorOf(c.get('user')), id, note));
  });

  admin.post('/reviews/:id/deny', async (c) => {
    const forbidden = requireRole(c, 'medical_director');
    if (forbidden) return forbidden;
    const id = Number(c.req.param('id'));
    const note = String((await c.req.parseBody()).note ?? '');
    return caseAction(c, id, 'deny', async () => ((await deny(deps, actorOf(c.get('user')), id, note)).refunded ? 'denied' : 'denied_unpaid'));
  });

  admin.post('/reviews/:id/payment', async (c) => {
    const forbidden = requireRole(c, 'admin', 'medical_director');
    if (forbidden) return forbidden;
    const id = Number(c.req.param('id'));
    const form = await c.req.parseBody();
    const input = { amount: String(form.amount ?? ''), note: String(form.note ?? '').slice(0, 500) };
    return caseAction(c, id, 'payment', async () => {
      await markPaymentReceived(deps, actorOf(c.get('user')), id, input);
      return 'paid';
    });
  });

  admin.post('/reviews/:id/retry-pharmacy', async (c) => {
    const forbidden = requireRole(c, 'admin', 'medical_director');
    if (forbidden) return forbidden;
    const id = Number(c.req.param('id'));
    return caseAction(c, id, 'retry-pharmacy', async () => {
      await retryPharmacy(deps, actorOf(c.get('user')), id);
      return 'sent';
    });
  });

  admin.post('/reviews/:id/resolve', async (c) => {
    const id = Number(c.req.param('id'));
    const form = await c.req.parseBody();
    try {
      clearFlag(deps, actorOf(c.get('user')), id, String(form.note ?? ''));
    } catch (err) {
      return renderReview(c, id, { error: (err as Error).message }, 422);
    }
    return c.redirect(`/admin/reviews/${id}?done=resolved`, 303);
  });

  admin.get('/history', (c) => {
    const page = Math.max(0, Number(c.req.query('page') ?? 0) || 0);
    return c.html(
      historyPage({
        user: c.get('user'),
        csrf: c.get('csrf'),
        decided: page === 0 ? listReviews(deps, 'decided') : [],
        audit: listAudit(deps, { limit: 200, offset: page * 200 }),
        page,
      }),
    );
  });

  const renderSkuMap = async (c: Context<Env>, extra: { error?: string | null; notice?: string | null } = {}, status: 200 | 422 = 200) => {
    const [variants, regenProducts, restrictions] = await Promise.allSettled([
      deps.shopify.listVariants(),
      deps.regen.listProducts(),
      deps.regen.shippingRestrictions(),
    ]);
    const failed = [variants, regenProducts, restrictions].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    return c.html(
      skuMapPage({
        user: c.get('user'),
        csrf: c.get('csrf'),
        mappings: listSkuMap(db),
        variants: variants.status === 'fulfilled' ? variants.value : [],
        regenProducts: regenProducts.status === 'fulfilled' ? regenProducts.value : [],
        restrictions: restrictions.status === 'fulfilled' ? restrictions.value : [],
        catalogError: failed.length ? `Could not load catalogs: ${failed.map((f) => (f.reason as Error).message).join('; ')}` : null,
        ...extra,
      }),
      status,
    );
  };

  admin.get('/sku-map', (c) => requireRole(c, 'admin') ?? renderSkuMap(c, { notice: DONE[c.req.query('done') ?? ''] ?? null }));

  admin.post('/sku-map', async (c) => {
    const forbidden = requireRole(c, 'admin');
    if (forbidden) return forbidden;
    const form = await c.req.parseBody();
    const [variantId, ...labelParts] = String(form.variant ?? '').split('|');
    const sku = String(form.regen_sku ?? '');
    try {
      if (!variantId || !sku) throw new Error('Choose a Shopify variant and a Regen SKU.');
      const mapping = { variantId, label: labelParts.join('|'), regenSku: sku === 'none' ? null : sku, quantity: Number(form.quantity ?? 1) };
      upsertSkuMapping(db, mapping, c.get('user').email);
      audit(deps, { actor: actorOf(c.get('user')), action: 'sku_map_saved', detail: mapping });
    } catch (err) {
      return renderSkuMap(c, { error: (err as Error).message }, 422);
    }
    return c.redirect('/admin/sku-map?done=sku_saved', 303);
  });

  admin.post('/sku-map/:variant/delete', (c) => {
    const forbidden = requireRole(c, 'admin');
    if (forbidden) return forbidden;
    deleteSkuMapping(db, c.req.param('variant'));
    audit(deps, { actor: actorOf(c.get('user')), action: 'sku_map_removed', detail: { variantId: c.req.param('variant') } });
    return c.redirect('/admin/sku-map?done=sku_removed', 303);
  });

  admin.post('/sync', async (c) => {
    const forbidden = requireRole(c, 'admin');
    if (forbidden) return forbidden;
    let notice: string;
    let error: string | null = null;
    try {
      notice = (await runPolls(deps, opts.shopifyOrdersSince)) ?? 'A check is already running; refresh in a minute.';
    } catch (err) {
      notice = '';
      error = `Check failed: ${(err as Error).message}`;
    }
    return renderQueue(c, { notice, error });
  });

  app.route('/admin', admin);
  app.notFound((c) => c.text('Not found', 404));
  app.onError((err, c) => {
    log(`[error] ${c.req.method} ${c.req.path}: ${err.stack ?? err.message}`);
    return c.text('Something went wrong.', 500);
  });
  return app;
}
