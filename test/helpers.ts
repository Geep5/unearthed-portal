import { randomBytes } from 'node:crypto';
import type { PaymentMode } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { LogMailer } from '../src/email.ts';
import type { RegenOrder, RegenOrderRequest, RegenPort, RegenProduct, RegenResponse } from '../src/regen.ts';
import type { Deps } from '../src/reviews.ts';
import type { OrderSnapshot, ShopifyPort, Tracking } from '../src/shopify.ts';

export class FakeShopify implements ShopifyPort {
  orders = new Map<string, OrderSnapshot>();
  cancelled: { id: string; note: string; refund: boolean }[] = [];
  markedPaid: string[] = [];
  fulfilled: { id: string; tracking: Tracking }[] = [];
  trackingUpdates: { fulfillmentId: string; tracking: Tracking }[] = [];
  cancelError: Error | null = null;

  async getOrder(id: string) {
    return this.orders.get(id) ?? null;
  }
  async listOrdersCreatedSince(since: string) {
    return [...this.orders.values()].filter((o) => o.createdAt >= since);
  }
  async cancelOrder(id: string, note: string, opts: { refund: boolean }) {
    if (this.cancelError) throw this.cancelError;
    this.cancelled.push({ id, note, refund: opts.refund });
    const o = this.orders.get(id);
    if (o) this.orders.set(id, { ...o, cancelledAt: new Date().toISOString() });
  }
  async markOrderPaid(id: string) {
    this.markedPaid.push(id);
    const o = this.orders.get(id);
    if (o) this.orders.set(id, { ...o, financialStatus: 'PAID' });
  }
  async fulfillOrder(id: string, tracking: Tracking) {
    this.fulfilled.push({ id, tracking });
    return `gid://shopify/Fulfillment/${this.fulfilled.length}`;
  }
  async updateTracking(fulfillmentId: string, tracking: Tracking) {
    this.trackingUpdates.push({ fulfillmentId, tracking });
  }
  async listVariants() {
    return [];
  }
}

export class FakeRegen implements RegenPort {
  restrictions = [{ sku: '36', restrictedStates: ['AL', 'MS', 'SC'] }];
  requests: RegenOrderRequest[] = [];
  /** Override to simulate failures. */
  respond: (req: RegenOrderRequest) => RegenResponse<RegenOrder> = (req) => ({
    status: 201,
    headers: new Headers(),
    body: regenOrder(req.externalId, { status: 'accepted', orderReference: 'R-1' }),
  });
  updates: RegenOrder[] = [];

  async listProducts(): Promise<RegenProduct[]> {
    return [];
  }
  async shippingRestrictions() {
    return this.restrictions;
  }
  async createOrder(req: RegenOrderRequest) {
    this.requests.push(req);
    return this.respond(req);
  }
  async listOrdersUpdatedSince() {
    return { data: this.updates, nextCursor: null };
  }
}

export function regenOrder(externalId: string, over: Partial<RegenOrder> = {}): RegenOrder {
  return {
    externalId,
    orderReference: null,
    status: 'received',
    statusReason: null,
    updatedAt: new Date().toISOString(),
    fulfillment: null,
    ...over,
  };
}

export function order(over: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    id: 'gid://shopify/Order/5001',
    name: '#1001',
    createdAt: '2026-12-20T10:00:00Z',
    cancelledAt: null,
    financialStatus: 'PAID',
    email: 'pat@example.com',
    phone: null,
    customer: { id: 'gid://shopify/Customer/77', firstName: 'Pat', lastName: 'Lee', email: 'pat@example.com', phone: '+15555550100' },
    shippingAddress: {
      name: 'Pat Lee',
      line1: '1 Main St',
      line2: null,
      city: 'Austin',
      state: 'TX',
      postalCode: '78701',
      country: 'US',
      phone: null,
    },
    lines: [{ variantId: '111', productHandle: 'bpc-157', title: 'BPC-157', quantity: 1 }],
    intakeId: null,
    total: { amount: '149.00', currencyCode: 'USD' },
    ...over,
  };
}

/** `paymentMode` defaults to card: the original suites cover the card (paid at checkout) flow. */
export function makeDeps(opts: { paymentMode?: PaymentMode } = {}) {
  const shopify = new FakeShopify();
  const regen = new FakeRegen();
  const mailer = new LogMailer({ from: 'Unearthed Wellness <hello@unearthed-wellness.com>' });
  quietMailer(mailer);
  const deps: Deps = {
    db: openDb(':memory:'),
    key: randomBytes(32),
    shopify,
    regen,
    mailer,
    externalIdPrefix: 'UW-',
    payment: {
      mode: opts.paymentMode ?? 'card',
      zelleRecipient: 'eadenwellness@gmail.com',
      zelleDisplayName: 'Eaden Inc.',
      windowDays: 5,
      reminderDays: 3,
      storeUrl: 'https://unearthed-wellness.com',
    },
    notify: { emails: ['eadenwellness@gmail.com'], portalBaseUrl: 'https://portal.test' },
    blockedShipStates: ['AL', 'MS', 'SC'],
    log: () => {},
  };
  return { deps, shopify, regen, mailer };
}

/** Silences the dry-run mailer's console output during tests. */
export function quietMailer(mailer: LogMailer) {
  mailer.send = async (msg) => {
    mailer.sent.push(msg);
    return { id: null };
  };
}
