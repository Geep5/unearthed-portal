# Unearthed review portal

Medical-director review of every paid Unearthed Wellness order (unearthed-wellness.com, Shopify store
`gpiyp9-9t.myshopify.com`) before anything is sent to the pharmacy, Regen Therapy.

- The intake questionnaire on `/pages/intake` posts its answers to this service (`POST /api/intake`), which stores them
  **encrypted** and returns an opaque `intake_id`. Only that id goes into the Shopify cart, so health answers no longer
  live in Shopify cart/order attributes.
- When an order is placed (Shopify `orders/create` webhook, plus a fallback poller), a **review case** is opened and
  linked to the questionnaire through the order's `intake_id` attribute.
- A medical director reviews the answers (red flags highlighted) and **approves** (order placed with Regen, approval
  email) or **denies** (Shopify cancel + refund + restock, denial email). Every step is audit-logged.
- Regen webhooks and a 10-minute poller keep pharmacy status in sync; when Regen ships, the Shopify order is
  **fulfilled with tracking** (Shopify emails the customer the shipping confirmation).

Node 22.18+ (TypeScript run directly via type stripping), Hono, `node:sqlite`, server-rendered HTML, plain CSS.
No build step.

## Architecture

```
 customer browser (/pages/intake)              Shopify                         Regen Therapy (Channel API)
        │ POST /api/intake (CORS)                 │ orders/create webhook            │ signed webhooks
        ▼                                         ▼                                  ▼
 ┌──────────────────────────────── unearthed-portal (single Fly machine) ─────────────────────────────────┐
 │  intake API ── intakes (AES-256-GCM) ──┐                                                                │
 │  /webhooks/shopify/orders-create ──────┼─▶ reviews (case per order) ◀── /webhooks/regen                 │
 │  poller: Shopify orders (10 min) ──────┘        │  ▲                     poller: GET /orders?updatedSince│
 │                                                 ▼  │                                                    │
 │  admin portal (sessions, CSRF, roles) ── approve / deny ── audit log                                    │
 │                         │ approve: Regen POST /orders → approval email (Resend)                         │
 │                         │ deny:    Shopify orderCancel(refund, restock) → denial email                  │
 │  Regen shipped + tracking ─▶ Shopify fulfillmentCreate (notifyCustomer) / tracking update               │
 └──────────────────────────── SQLite on Fly volume /data ────────────────────────────────────────────────┘
```

| File | Role |
|---|---|
| `src/server.ts` | Boot: config, DB, clients, HTTP server, pollers |
| `src/app.ts` | Routes: intake API, both webhooks, login, admin pages |
| `src/reviews.ts` | Case ingestion, approval prechecks, approve/deny, Regen → Shopify fulfillment sync, audit |
| `src/intake.ts` | Intake validation and storage, answer rendering, red flags (`intake-questions.json` = question catalog from the theme) |
| `src/shopify.ts` / `src/regen.ts` | Admin GraphQL client (client-credentials grant) / Channel API client |
| `src/signatures.ts` | Shopify HMAC and Regen `v1=` signature verification |
| `src/skumap.ts` | Shopify variant → Regen SKU table, state-restriction check |
| `src/auth.ts`, `src/crypto.ts` | Users, scrypt passwords, lockout, sessions; AES-256-GCM, ids |
| `src/email.ts` | `Mailer` interface, Resend and dry-run log implementations, approval/denial templates |
| `src/pollers.ts` | Shopify order poller, Regen `updatedSince` poller, fulfillment retries |
| `src/views.ts`, `src/static/portal.css` | Server-rendered pages |
| `scripts/user-create.ts` | `npm run user:create` |
| `scripts/regen-testplan.ts` | `npm run regen:testplan` (staging only) → `docs/regen-testplan-report.md` |
| `theme-patch/` | Prepared (not applied) change to the live theme's intake section |

### Data and security

- **Encrypted at rest** (AES-256-GCM, key `INTAKE_ENCRYPTION_KEY`, ciphertext bound to its row via AAD): questionnaire
  answers and contact details, the order snapshot (customer, addresses, lines), decision notes and audit notes. Plain
  columns hold only what the queue needs: order number/date, ship-to state, statuses, ids.
- **Intake ids** are 144-bit random (`in_…`). `POST /api/intake` is CORS-limited to the store origins, rejects other
  `Origin`s, caps bodies at 64 KB, validates shape/size, and rate-limits per client IP (`Fly-Client-IP` on Fly).
- **Login**: email + password (scrypt N=2^15), lockout for 15 minutes after 5 failed attempts, per-IP login rate
  limit, constant-time behaviour for unknown emails. Sessions are random tokens (only their SHA-256 is stored), 12 h,
  cookie `__Host-uwp_session` (`Secure; HttpOnly; SameSite=Lax`) in production.
- **CSRF**: per-session synchronizer token on every admin form plus an `Origin` check; the login form uses a
  double-submit cookie. Strict CSP (no scripts at all), `frame-ancestors 'none'`, HSTS, `no-store` on admin pages.
- **Roles**: `medical_director` sees questionnaires and approves/denies. `admin` sees the queue, history and audit
  log, edits the SKU map, resolves flags and can trigger a sync, but cannot see answers or decide. Viewing a
  questionnaire is itself audit-logged.
- **Webhooks**: Shopify `X-Shopify-Hmac-Sha256` over the raw body; Regen `X-Webhook-Signature: v1=…` over
  `"{timestamp}.{raw body}"`, timestamps older than 5 minutes rejected. Both are deduplicated on their delivery id
  (recorded only after successful processing, so a failed delivery can be retried).

### Decision flow

**Approve** (medical director, note required):
1. Re-read the order from Shopify (catches cancellations, payment changes and edited addresses since checkout).
2. Block if: no linked questionnaire, payment not `PAID`, no US ship-to state, any Shopify variant without a SKU
   mapping, or Regen's `GET /shipping-restrictions` lists a mapped SKU for the ship-to state (cached 1 h). Lines mapped
   to "not a pharmacy item" and custom lines without a variant (e.g. "Consultation fee") are not sent to Regen.
3. `POST /orders` to Regen: `externalId` = `REGEN_EXTERNAL_ID_PREFIX` + order number (e.g. `UW-1065`), `placedAt`,
   `buyer` (Shopify customer id, name, email, phone, `verified: true`), `shipTo` from the shipping address, mapped lines.
   Idempotent on `externalId`, so retries are safe.
4. If Regen answers 4xx/5xx (e.g. 422 `INVALID_LINES` / `SHIPPING_STATE_RESTRICTED`, 409) or returns the order as
   `rejected`, the error is stored on the case and shown on its page; the case **stays pending** and nothing is emailed.
5. Otherwise the case is marked approved (Regen `status`/`orderReference` stored) and the **approval email** is sent.
   The email goes out only after the pharmacy accepted the request, so a customer is never told "approved" for an
   order the pharmacy refused. (If every line is non-pharmacy, the order is approved without a Regen order.)

**Deny** (medical director, reason required, internal only): Shopify `orderCancel` with
`refundMethod.originalPaymentMethodsRefund: true`, `restock: true`, `notifyCustomer: false`, reason `OTHER` and a
staff note without clinical detail; then the **denial email**. If Shopify refuses, the case stays open with the error.
If the order was already cancelled in Shopify, the case is marked denied, nothing is cancelled or emailed, and the
case is left with a note to check the refund.

**After approval** (Regen webhook or poller, whichever comes first; both apply the same idempotent update, older
`updatedAt` ignored):
- `fulfillment.status` `shipped`/`in_transit`/`delivered` with a tracking number → Shopify `fulfillmentCreate` on all
  open fulfillment orders with tracking number/company/url, `notifyCustomer: true`. A later new tracking number →
  `fulfillmentTrackingInfoUpdate`. Failures are stored on the case and retried by every poll.
- `delivered` → delivery time recorded.
- Regen `rejected` or `cancelled` → case flagged under **Needs attention** (customer has paid; decide refund/re-order).

## Environment variables

See `.env.example` for the full annotated list.

| Variable | Required | Notes |
|---|---|---|
| `INTAKE_ENCRYPTION_KEY` | yes | 32 bytes, hex or base64. Back it up; losing it makes stored answers unreadable. |
| `SHOPIFY_SHOP` | yes | `gpiyp9-9t.myshopify.com` |
| `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | yes | Admin API app (client-credentials grant). Scopes used: `read_orders`, `write_orders` (cancel/refund), `read_products`, `read_customers`, `write_merchant_managed_fulfillment_orders`, `write_fulfillments` (the "Eaden Migration" app already has all of them). |
| `SHOPIFY_WEBHOOK_SECRET` | yes | Equal to the app's client secret when the subscription is created through that app's Admin API. |
| `SHOPIFY_ORDERS_SINCE` | no | ISO time; the poller ignores older orders (default: first start). |
| `SHOPIFY_API_VERSION` | no | default `2026-10` |
| `REGEN_BASE_URL` | no | default staging `https://staging.regentherapy.com/api/channel/v1` |
| `REGEN_API_KEY`, `REGEN_WEBHOOK_SECRET` | yes | Channel API key (scopes `catalog:read orders:read orders:write`) and webhook signing secret |
| `REGEN_EXTERNAL_ID_PREFIX` | no | default `UW-` |
| `RESEND_API_KEY` | no | empty → dry run (emails logged, not sent) |
| `EMAIL_FROM`, `EMAIL_REPLY_TO` | no | default `Unearthed Wellness <hello@unearthed-wellness.com>`, `hello@unearthed-wellness.com` |
| `ALLOWED_ORIGINS` | no | default the store's domains |
| `PUBLIC_URL` | prod | `https://unearthed-portal.fly.dev` (origin check) |
| `NODE_ENV` | prod | `production` (secure cookies, HSTS, trust `Fly-Client-IP`) |
| `DATABASE_PATH`, `PORT`, `POLL_INTERVAL_MS`, `INTAKE_RATE_LIMIT_MAX`, `INTAKE_RATE_LIMIT_WINDOW_MS` | no | defaults `./data/portal.db`, `8080`, 10 min, 10 per 10 min |

## Local development

```sh
npm install
cp .env.example .env          # fill in values; generate the key with the command in the file
npm run user:create -- --email you@example.com --name "Your Name" --role medical_director
npm run dev                   # http://localhost:8080/login
npm test                      # node:test suite (no network)
npm run typecheck
```

## Deploy to Fly (`fly.toml`, `Dockerfile`)

One machine with a volume (SQLite is single-writer; the pollers run in-process, so the machine never auto-stops).

```sh
fly apps create unearthed-portal
fly volumes create portal_data --app unearthed-portal --region iad --size 1
fly secrets set --app unearthed-portal \
  INTAKE_ENCRYPTION_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))") \
  SHOPIFY_CLIENT_ID=… SHOPIFY_CLIENT_SECRET=… SHOPIFY_WEBHOOK_SECRET=… \
  REGEN_API_KEY=… REGEN_WEBHOOK_SECRET=… RESEND_API_KEY=… \
  SHOPIFY_ORDERS_SINCE=2026-12-22T00:00:00Z
fly deploy --app unearthed-portal
fly ssh console --app unearthed-portal -C "npm run user:create -- --email dr@… --name 'Dr …' --role medical_director"
```

Store a copy of `INTAKE_ENCRYPTION_KEY` in the password manager. Fly takes daily volume snapshots (5-day retention by
default); extend retention or add an off-site backup of `/data/portal.db` if required.

**Go-live with Regen production**: set `REGEN_BASE_URL` (in `fly.toml`) and `REGEN_API_KEY` / `REGEN_WEBHOOK_SECRET`
(secrets) to the production values Regen issues, then redeploy.

## Register the webhooks

**Shopify** (Admin GraphQL, with the same app whose client secret is `SHOPIFY_WEBHOOK_SECRET`). Register
`ORDERS_CREATE` and `ORDERS_PAID` to the same URL: orders not yet paid at creation are skipped and picked up when paid
(the poller also catches anything missed).

```graphql
mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
    webhookSubscription { id topic uri } userErrors { field message }
  }
}
```
Variables: `{"topic": "ORDERS_CREATE", "sub": {"uri": "https://unearthed-portal.fly.dev/webhooks/shopify/orders-create", "format": "JSON"}}`,
then the same with `"topic": "ORDERS_PAID"`.

**Regen**: send Regen the URL `https://unearthed-portal.fly.dev/webhooks/regen` (staging now, production at go-live)
and set the signing secret they issue as `REGEN_WEBHOOK_SECRET`. They can send a `ping` to test it; the portal
answers 2xx well within 10 s.

## Regen go-live test plan

`npm run regen:testplan` runs Regen's go-live steps against **staging** (it refuses any other base URL) with test
externalIds `UW-TEST-<timestamp>-<n>`, and writes `docs/regen-testplan-report.md`. Step 9 (Regen moves a test order
to shipped/delivered) is manual; the report lists the externalId to send them.

## What remains for the store (not done here)

1. **Upload the theme patch** in `theme-patch/` (asset `sections/uw-intake.liquid` on theme Horizon
   `gid://shopify/OnlineStoreTheme/189922017450`) after the portal is live; see `theme-patch/README.md`.
2. **Register the Shopify webhooks** above and **send Regen the webhook URL**.
3. **Fill the SKU map** (portal → SKU map, admin role): every Shopify variant needs a Regen SKU or "not a pharmacy
   item". The current Shopify catalog (tirzepatide, sermorelin, NAD+, GHK-Cu, …) does not line up 1:1 with Regen's
   staging catalog (BPC-157 10 mg/20 mg, Wolverine blend/pen, 5-Amino-1MQ pen); the business has to decide the mapping.
4. **Resend**: verify the `unearthed-wellness.com` sending domain (SPF/DKIM) and set `RESEND_API_KEY`.
5. **Shopify notifications**: the portal cancels with `notifyCustomer: false` (its own denial email explains the
   refund) and fulfils with `notifyCustomer: true` (Shopify's shipping confirmation carries tracking). Make sure the
   Shopify order-confirmation wording says the order is pending provider review.
