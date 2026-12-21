// Server-rendered HTML for the admin portal. Every interpolated value is escaped unless wrapped in Safe.
import type { User } from './auth.ts';
import type { AnswerRow, RedFlag, StoredIntake } from './intake.ts';
import type { AuditEntry, Precheck, Review } from './reviews.ts';
import type { SkuMapping } from './skumap.ts';

export class Safe {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

function renderValue(v: unknown): string {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Safe) return v.value;
  if (Array.isArray(v)) return v.map(renderValue).join('');
  return escapeHtml(String(v));
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Safe {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += renderValue(values[i]) + strings[i + 1];
  return new Safe(out);
}

const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Los_Angeles' }) : '';

const customerName = (r: Review) =>
  [r.order.customer?.firstName, r.order.customer?.lastName].filter(Boolean).join(' ') || r.order.shippingAddress?.name || '—';

const products = (r: Review) => r.order.lines.map((l) => `${l.title}${l.quantity > 1 ? ` ×${l.quantity}` : ''}`).join(', ');

const STATUS_LABEL: Record<string, string> = { pending_review: 'Pending review', approved: 'Approved', denied: 'Denied' };

function badge(status: string) {
  return html`<span class="badge badge--${status}">${STATUS_LABEL[status] ?? status}</span>`;
}

const csrfField = (csrf: string) => html`<input type="hidden" name="_csrf" value="${csrf}">`;

export function layout(opts: { title: string; user?: User; csrf?: string; body: Safe; notice?: string | null; error?: string | null }): string {
  const { user, csrf } = opts;
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${opts.title} · Unearthed Review Portal</title>
<link rel="stylesheet" href="/static/portal.css">
</head>
<body>
<header class="top">
  <a class="brand" href="/admin">Unearthed <span>Review Portal</span></a>
  ${
    user && csrf
      ? html`<nav>
    <a href="/admin">Queue</a>
    <a href="/admin/history">History</a>
    ${user.role === 'admin' ? html`<a href="/admin/sku-map">SKU map</a>` : ''}
    <span class="who">${user.name} · ${user.role === 'medical_director' ? 'Medical director' : 'Admin'}</span>
    <form method="post" action="/logout" class="inline">${csrfField(csrf)}<button class="link">Sign out</button></form>
  </nav>`
      : ''
  }
</header>
<main>
${opts.notice ? html`<p class="notice">${opts.notice}</p>` : ''}
${opts.error ? html`<p class="alert">${opts.error}</p>` : ''}
${opts.body}
</main>
</body>
</html>`.value;
}

export function loginPage(opts: { csrf: string; error?: string | null; email?: string }): string {
  return layout({
    title: 'Sign in',
    error: opts.error,
    body: html`<section class="card narrow">
  <h1>Sign in</h1>
  <form method="post" action="/login" class="stack">
    ${csrfField(opts.csrf)}
    <label>Email<input type="email" name="email" autocomplete="username" required value="${opts.email ?? ''}"></label>
    <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
    <button class="btn btn--primary">Sign in</button>
  </form>
</section>`,
  });
}

function reviewTable(rows: Review[], empty: string) {
  if (!rows.length) return html`<p class="muted">${empty}</p>`;
  return html`<table class="list">
  <thead><tr><th>Order</th><th>Placed</th><th>Customer</th><th>Ship to</th><th>Product</th><th>Status</th><th>Attention</th></tr></thead>
  <tbody>${rows.map(
    (r) => html`<tr>
    <td><a href="/admin/reviews/${r.id}">${r.orderName}</a></td>
    <td>${fmtDate(r.orderCreatedAt)}</td>
    <td>${customerName(r)}</td>
    <td>${r.shipState ?? '—'}</td>
    <td>${products(r)}</td>
    <td>${badge(r.status)}</td>
    <td class="attn">${r.flag ?? ''}${r.lastError ? html`<span class="err">${r.lastError}</span>` : ''}</td>
  </tr>`,
  )}</tbody>
</table>`;
}

export function queuePage(opts: { user: User; csrf: string; pending: Review[]; attention: Review[]; notice?: string | null; error?: string | null }): string {
  return layout({
    title: 'Queue',
    user: opts.user,
    csrf: opts.csrf,
    notice: opts.notice,
    error: opts.error,
    body: html`<h1>Pending review <span class="count">${opts.pending.length}</span></h1>
${reviewTable(opts.pending, 'Nothing waiting for review.')}
<h2>Needs attention <span class="count">${opts.attention.length}</span></h2>
<p class="muted">Pharmacy rejections or cancellations, missing or mismatched questionnaires, and failed sync steps.</p>
${reviewTable(opts.attention, 'Nothing needs attention.')}
${
  opts.user.role === 'admin'
    ? html`<form method="post" action="/admin/sync" class="inline">${csrfField(opts.csrf)}<button class="btn">Check Shopify and Regen now</button></form>`
    : ''
}`,
  });
}

const FLAG_LABEL: Record<RedFlag['category'], string> = {
  cancer: 'Cancer',
  pregnancy: 'Pregnancy / breastfeeding / conceiving',
  under_18: 'Under 18',
  state: 'State mismatch',
};

export function reviewPage(opts: {
  user: User;
  csrf: string;
  review: Review;
  intake: StoredIntake | null;
  answers: AnswerRow[];
  flags: RedFlag[];
  check: Precheck;
  audit: AuditEntry[];
  error?: string | null;
  notice?: string | null;
}): string {
  const { review: r, user, csrf, check } = opts;
  const o = r.order;
  const a = o.shippingAddress;
  const flagged = new Map<string, RedFlag[]>();
  for (const f of opts.flags) flagged.set(f.questionId, [...(flagged.get(f.questionId) ?? []), f]);
  const canDecide = user.role === 'medical_director' && r.status === 'pending_review';
  let step = '';

  return layout({
    title: `Order ${r.orderName}`,
    user,
    csrf,
    error: opts.error,
    notice: opts.notice,
    body: html`<p><a href="/admin">← Queue</a></p>
<h1>Order ${r.orderName} ${badge(r.status)}</h1>
${r.flag ? html`<p class="alert">${r.flag}</p>` : ''}
${r.lastError ? html`<p class="alert">Last error: ${r.lastError}</p>` : ''}
${
  r.flag || r.lastError
    ? html`<form method="post" action="/admin/reviews/${r.id}/resolve" class="inline-form">${csrfField(csrf)}
    <input name="note" required placeholder="How was this resolved?"><button class="btn">Mark resolved</button></form>`
    : ''
}

<div class="grid">
  <section class="card">
    <h2>Customer</h2>
    <dl>
      <dt>Name</dt><dd>${customerName(r)}</dd>
      <dt>Email</dt><dd>${o.email ?? o.customer?.email ?? '—'}</dd>
      <dt>Phone</dt><dd>${o.phone ?? o.customer?.phone ?? a?.phone ?? '—'}</dd>
      <dt>Ship to</dt><dd>${a ? html`${a.name}<br>${a.line1}${a.line2 ? html`, ${a.line2}` : ''}<br>${a.city}, <strong class="state">${a.state ?? '??'}</strong> ${a.postalCode} ${a.country}` : '—'}</dd>
    </dl>
  </section>
  <section class="card">
    <h2>Order</h2>
    <dl>
      <dt>Placed</dt><dd>${fmtDate(r.orderCreatedAt)}</dd>
      <dt>Payment</dt><dd>${r.financialStatus ?? '—'}</dd>
      <dt>Products</dt><dd>${o.lines.map((l) => html`${l.title} ×${l.quantity} <span class="muted">(variant ${l.variantId ?? '—'})</span><br>`)}</dd>
      <dt>Pharmacy lines</dt><dd>${check.mapped.lines.length ? check.mapped.lines.map((l) => html`SKU ${l.sku} ×${l.quantity}<br>`) : html`<span class="muted">none</span>`}</dd>
      ${r.decidedAt ? html`<dt>Decision</dt><dd>${STATUS_LABEL[r.status]} by ${r.decidedBy ?? '—'}, ${fmtDate(r.decidedAt)}<br><em>${r.decisionNote}</em></dd>` : ''}
      ${
        r.regen.externalId
          ? html`<dt>Regen</dt><dd>${r.regen.externalId} · ${r.regen.status ?? '—'}${r.regen.reference ? html` · ref ${r.regen.reference}` : ''}${r.regen.statusReason ? html`<br><span class="muted">${r.regen.statusReason}</span>` : ''}</dd>
      <dt>Shipping</dt><dd>${r.regen.fulfillmentStatus ?? '—'}${r.regen.tracking?.trackingNumber ? html`<br>${r.regen.tracking.carrier ?? ''} ${r.regen.tracking.trackingUrl ? html`<a href="${r.regen.tracking.trackingUrl}" rel="noreferrer noopener" target="_blank">${r.regen.tracking.trackingNumber}</a>` : r.regen.tracking.trackingNumber}` : ''}${r.shopifyFulfillmentId ? html`<br><span class="muted">Shopify fulfilled ${fmtDate(r.shippedAt)}</span>` : ''}${r.deliveredAt ? html`<br>Delivered ${fmtDate(r.deliveredAt)}` : ''}</dd>`
          : ''
      }
    </dl>
  </section>
</div>

${
  opts.flags.length
    ? html`<section class="card card--flags"><h2>Highlighted for your attention</h2><ul>${opts.flags.map(
        (f) => html`<li><strong>${FLAG_LABEL[f.category]}:</strong> ${f.reason}</li>`,
      )}</ul><p class="muted">Highlighting only. The decision is yours.</p></section>`
    : ''
}

<section class="card">
  <h2>Questionnaire</h2>
  ${
    user.role !== 'medical_director'
      ? html`<p class="muted">Questionnaire answers are visible to medical directors only.</p>`
      : !opts.intake
        ? html`<p class="alert">No questionnaire is linked to this order.</p>`
        : html`<p class="muted">Submitted ${fmtDate(opts.intake.createdAt)} · intake ${opts.intake.id}${opts.intake.productHandle ? html` · for ${opts.intake.productHandle}` : ''}</p>
  <table class="answers"><tbody>${opts.answers.map((row) => {
    const heading = row.step !== step ? html`<tr class="step"><th colspan="2">${row.step}</th></tr>` : '';
    step = row.step;
    const f = flagged.get(row.id);
    return html`${heading}<tr${f ? html` class="flagged" title="${f.map((x) => FLAG_LABEL[x.category]).join(', ')}"` : ''}><th>${row.label}</th><td>${row.value}</td></tr>`;
  })}</tbody></table>`
  }
</section>

${
  r.status === 'pending_review'
    ? html`<section class="card">
  <h2>Decision</h2>
  ${check.problems.length ? html`<div class="alert"><strong>Approval is blocked:</strong><ul>${check.problems.map((p) => html`<li>${p}</li>`)}</ul></div>` : ''}
  ${
    canDecide
      ? html`<div class="decide">
    <form method="post" action="/admin/reviews/${r.id}/approve" class="stack">
      ${csrfField(csrf)}
      <label>Approval note (required)<textarea name="note" rows="3" required></textarea></label>
      <button class="btn btn--primary" ${check.problems.length ? html`disabled` : ''}>Approve and send to pharmacy</button>
    </form>
    <form method="post" action="/admin/reviews/${r.id}/deny" class="stack">
      ${csrfField(csrf)}
      <label>Reason for denial (required, internal)<textarea name="note" rows="3" required></textarea></label>
      <button class="btn btn--danger">Deny, cancel and refund</button>
    </form>
  </div>`
      : html`<p class="muted">Only a medical director can approve or deny.</p>`
  }
</section>`
    : ''
}

<section class="card">
  <h2>Audit log</h2>
  ${auditTable(opts.audit, false)}
</section>`,
  });
}

function auditTable(entries: AuditEntry[], withOrder: boolean) {
  if (!entries.length) return html`<p class="muted">No entries.</p>`;
  return html`<table class="list audit"><thead><tr><th>When</th>${withOrder ? html`<th>Order</th>` : ''}<th>Who</th><th>Action</th><th>Note</th><th>Detail</th></tr></thead>
  <tbody>${entries.map(
    (e) => html`<tr><td>${fmtDate(e.at)}</td>${
      withOrder ? html`<td>${e.reviewId ? html`<a href="/admin/reviews/${e.reviewId}">${e.orderName}</a>` : ''}</td>` : ''
    }<td>${e.actor}</td><td>${e.action}</td><td>${e.note ?? ''}</td><td class="detail">${e.detail ?? ''}</td></tr>`,
  )}</tbody></table>`;
}

export function historyPage(opts: { user: User; csrf: string; decided: Review[]; audit: AuditEntry[]; page: number }): string {
  return layout({
    title: 'History',
    user: opts.user,
    csrf: opts.csrf,
    body: html`<h1>Decisions</h1>
${
  opts.decided.length
    ? html`<table class="list"><thead><tr><th>Order</th><th>Decision</th><th>By</th><th>When</th><th>Note</th><th>Pharmacy</th></tr></thead><tbody>${opts.decided.map(
        (r) => html`<tr><td><a href="/admin/reviews/${r.id}">${r.orderName}</a></td><td>${badge(r.status)}</td><td>${r.decidedBy ?? '—'}</td>
      <td>${fmtDate(r.decidedAt)}</td><td>${r.decisionNote ?? ''}</td><td>${r.regen.status ?? ''}${r.regen.fulfillmentStatus ? ` · ${r.regen.fulfillmentStatus}` : ''}</td></tr>`,
      )}</tbody></table>`
    : html`<p class="muted">No decisions yet.</p>`
}
<h2>Audit log</h2>
${auditTable(opts.audit, true)}
<p class="pager">${opts.page > 0 ? html`<a href="/admin/history?page=${opts.page - 1}">← Newer</a>` : ''} ${
      opts.audit.length === 200 ? html`<a href="/admin/history?page=${opts.page + 1}">Older →</a>` : ''
    }</p>`,
  });
}

export function skuMapPage(opts: {
  user: User;
  csrf: string;
  mappings: SkuMapping[];
  variants: { variantId: string; label: string }[];
  regenProducts: { sku: string; name: string; active: boolean }[];
  restrictions: { sku: string; restrictedStates: string[] }[];
  catalogError?: string | null;
  error?: string | null;
  notice?: string | null;
}): string {
  const mapped = new Set(opts.mappings.map((m) => m.variantId));
  const regenName = new Map(opts.regenProducts.map((p) => [p.sku, p.name]));
  const restricted = new Map(opts.restrictions.map((r) => [r.sku, r.restrictedStates.join(', ')]));
  const unmapped = opts.variants.filter((v) => !mapped.has(v.variantId));
  return layout({
    title: 'SKU map',
    user: opts.user,
    csrf: opts.csrf,
    error: opts.error ?? opts.catalogError,
    notice: opts.notice,
    body: html`<h1>Shopify variant → Regen SKU</h1>
<p class="muted">Each Shopify variant sold on the store needs a row before its orders can be approved. Choose "not a pharmacy item" for products Regen doesn't fulfil (e.g. the consult).</p>
${
  opts.mappings.length
    ? html`<table class="list"><thead><tr><th>Shopify variant</th><th>Regen SKU</th><th>Qty per unit</th><th>Restricted states</th><th>Updated</th><th></th></tr></thead><tbody>
${opts.mappings.map(
  (m) => html`<tr><td>${m.label}<br><span class="muted">${m.variantId}</span></td>
  <td>${m.regenSku === null ? html`<span class="muted">not a pharmacy item</span>` : html`${m.regenSku} <span class="muted">${regenName.get(m.regenSku) ?? '(not in Regen catalog)'}</span>`}</td>
  <td>${m.quantity}</td><td>${m.regenSku ? (restricted.get(m.regenSku) ?? 'none') : ''}</td><td>${fmtDate(m.updatedAt)}<br><span class="muted">${m.updatedBy}</span></td>
  <td><form method="post" action="/admin/sku-map/${m.variantId}/delete" class="inline">${csrfField(opts.csrf)}<button class="link">Remove</button></form></td></tr>`,
)}
</tbody></table>`
    : html`<p class="muted">No mappings yet.</p>`
}
${unmapped.length ? html`<p class="alert">Unmapped Shopify variants: ${unmapped.map((v) => `${v.label} (${v.variantId})`).join('; ')}</p>` : ''}

<section class="card narrow">
<h2>Add or change a mapping</h2>
<form method="post" action="/admin/sku-map" class="stack">
  ${csrfField(opts.csrf)}
  <label>Shopify variant
    <select name="variant" required>
      <option value="">Select…</option>
      ${opts.variants.map((v) => html`<option value="${v.variantId}|${v.label}">${v.label}${mapped.has(v.variantId) ? ' (mapped)' : ''}</option>`)}
    </select>
  </label>
  <label>Regen SKU
    <select name="regen_sku" required>
      <option value="">Select…</option>
      <option value="none">Not a pharmacy item</option>
      ${opts.regenProducts.map((p) => html`<option value="${p.sku}">${p.sku} · ${p.name}${p.active ? '' : ' (inactive)'}</option>`)}
    </select>
  </label>
  <label>Regen units per Shopify unit<input type="number" name="quantity" min="1" max="100" value="1" required></label>
  <button class="btn btn--primary">Save mapping</button>
</form>
</section>`,
  });
}
