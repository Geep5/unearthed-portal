// Shopify Admin GraphQL client (client-credentials grant) and the order operations the portal needs.

import { setTimeout as sleep } from 'node:timers/promises';

export interface Address {
  name: string | null;
  line1: string;
  line2: string | null;
  city: string;
  state: string | null; // two-letter province code
  postalCode: string;
  country: string | null; // ISO-2
  phone: string | null;
}

export interface OrderLine {
  variantId: string | null; // numeric id
  productHandle: string | null;
  title: string;
  quantity: number;
}

export interface OrderSnapshot {
  id: string; // gid://shopify/Order/…
  name: string; // "#1063"
  createdAt: string;
  cancelledAt: string | null;
  financialStatus: string | null;
  email: string | null;
  phone: string | null;
  customer: { id: string; firstName: string | null; lastName: string | null; email: string | null; phone: string | null } | null;
  shippingAddress: Address | null;
  lines: OrderLine[];
  intakeId: string | null;
  /** Current order total (after edits/refunds). Absent on snapshots stored before it was captured. */
  total?: Money | null;
}

export interface Money {
  amount: string; // decimal string, e.g. "149.00"
  currencyCode: string;
}

export interface Tracking {
  number: string;
  company: string | null;
  url: string | null;
}

export interface ShopifyPort {
  getOrder(id: string): Promise<OrderSnapshot | null>;
  listOrdersCreatedSince(sinceIso: string): Promise<OrderSnapshot[]>;
  /**
   * Cancels and restocks without notifying the customer. `refund: true` refunds to the original payment method;
   * `false` for orders that were never paid (manual payment still pending).
   */
  cancelOrder(id: string, staffNote: string, opts: { refund: boolean }): Promise<void>;
  /** orderMarkAsPaid: records the outstanding balance as paid (manual payment received outside Shopify). */
  markOrderPaid(id: string): Promise<void>;
  /** Fulfills every open fulfillment order of the order with tracking; notifies the customer. */
  fulfillOrder(id: string, tracking: Tracking): Promise<string>;
  updateTracking(fulfillmentId: string, tracking: Tracking): Promise<void>;
  /** Every product variant on the store, for the SKU map page. */
  listVariants(): Promise<{ variantId: string; label: string }[]>;
}

export class ShopifyError extends Error {
  readonly details: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
  }
}

const ORDER_FIELDS = `
  id name createdAt cancelledAt displayFinancialStatus email phone
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  customAttributes { key value }
  customer { id firstName lastName email phone }
  shippingAddress { name address1 address2 city provinceCode zip countryCodeV2 phone }
  lineItems(first: 50) { nodes { title quantity variant { legacyResourceId } product { handle } } }
`;

interface GqlOrder {
  id: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  displayFinancialStatus: string | null;
  email: string | null;
  phone: string | null;
  currentTotalPriceSet: { shopMoney: Money } | null;
  customAttributes: { key: string; value: string | null }[];
  customer: { id: string; firstName: string | null; lastName: string | null; email: string | null; phone: string | null } | null;
  shippingAddress: {
    name: string | null;
    address1: string | null;
    address2: string | null;
    city: string | null;
    provinceCode: string | null;
    zip: string | null;
    countryCodeV2: string | null;
    phone: string | null;
  } | null;
  lineItems: { nodes: { title: string; quantity: number; variant: { legacyResourceId: string } | null; product: { handle: string } | null }[] };
}

export function toSnapshot(o: GqlOrder): OrderSnapshot {
  const a = o.shippingAddress;
  return {
    id: o.id,
    name: o.name,
    createdAt: o.createdAt,
    cancelledAt: o.cancelledAt,
    financialStatus: o.displayFinancialStatus,
    email: o.email,
    phone: o.phone,
    customer: o.customer,
    shippingAddress: a
      ? {
          name: a.name,
          line1: a.address1 ?? '',
          line2: a.address2 || null,
          city: a.city ?? '',
          state: a.provinceCode,
          postalCode: a.zip ?? '',
          country: a.countryCodeV2,
          phone: a.phone,
        }
      : null,
    lines: o.lineItems.nodes.map((l) => ({
      variantId: l.variant?.legacyResourceId ?? null,
      productHandle: l.product?.handle ?? null,
      title: l.title,
      quantity: l.quantity,
    })),
    intakeId: o.customAttributes.find((x) => x.key === 'intake_id')?.value?.trim() || null,
    total: o.currentTotalPriceSet?.shopMoney ?? null,
  };
}

export class ShopifyClient implements ShopifyPort {
  private token: { value: string; expires: number } | null = null;
  private readonly opts: { shop: string; clientId: string; clientSecret: string; apiVersion: string };

  constructor(opts: { shop: string; clientId: string; clientSecret: string; apiVersion: string }) {
    this.opts = opts;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expires > Date.now() + 5 * 60_000) return this.token.value;
    const res = await fetch(`https://${this.opts.shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.opts.clientId, client_secret: this.opts.clientSecret }),
    });
    if (!res.ok) throw new ShopifyError(`Shopify token request failed: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in?: number };
    this.token = { value: body.access_token, expires: Date.now() + (body.expires_in ?? 86_400) * 1000 };
    return body.access_token;
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`https://${this.opts.shop}/admin/api/${this.opts.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': await this.accessToken() },
        body: JSON.stringify({ query, variables }),
      });
      if (res.status === 401) this.token = null;
      const retryable = res.status === 429 || res.status >= 500 || res.status === 401;
      if (!res.ok) {
        if (retryable && attempt < 2) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        throw new ShopifyError(`Shopify HTTP ${res.status}`);
      }
      const body = (await res.json()) as { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
      if (body.errors?.length) {
        if (body.errors.some((e) => e.extensions?.code === 'THROTTLED') && attempt < 2) {
          await sleep(2000);
          continue;
        }
        throw new ShopifyError(body.errors.map((e) => e.message).join('; '), body.errors);
      }
      return body.data as T;
    }
  }

  async getOrder(id: string): Promise<OrderSnapshot | null> {
    const data = await this.graphql<{ order: GqlOrder | null }>(`query($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`, { id });
    return data.order ? toSnapshot(data.order) : null;
  }

  async listOrdersCreatedSince(sinceIso: string): Promise<OrderSnapshot[]> {
    const out: OrderSnapshot[] = [];
    let after: string | null = null;
    do {
      const data: { orders: { nodes: GqlOrder[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await this.graphql(
        `query($q: String!, $after: String) {
          orders(first: 50, after: $after, query: $q, sortKey: CREATED_AT) {
            nodes { ${ORDER_FIELDS} } pageInfo { hasNextPage endCursor }
          }
        }`,
        { q: `created_at:>='${sinceIso}'`, after },
      );
      out.push(...data.orders.nodes.map(toSnapshot));
      after = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
    } while (after);
    return out;
  }

  async cancelOrder(id: string, staffNote: string, opts: { refund: boolean }): Promise<void> {
    const data = await this.graphql<{
      orderCancel: { job: { id: string } | null; orderCancelUserErrors: { field: string[] | null; message: string; code: string | null }[] };
    }>(
      `mutation($orderId: ID!, $staffNote: String, $refund: Boolean!) {
        orderCancel(orderId: $orderId, reason: OTHER, refundMethod: { originalPaymentMethodsRefund: $refund },
                    restock: true, notifyCustomer: false, staffNote: $staffNote) {
          job { id } orderCancelUserErrors { field message code }
        }
      }`,
      { orderId: id, staffNote, refund: opts.refund },
    );
    const errors = data.orderCancel.orderCancelUserErrors;
    if (errors.length) throw new ShopifyError(`Shopify orderCancel: ${errors.map((e) => e.message).join('; ')}`, errors);
  }

  async markOrderPaid(id: string): Promise<void> {
    const data = await this.graphql<{ orderMarkAsPaid: { userErrors: { field: string[] | null; message: string }[] } }>(
      `mutation($input: OrderMarkAsPaidInput!) {
        orderMarkAsPaid(input: $input) { order { id displayFinancialStatus } userErrors { field message } }
      }`,
      { input: { id } },
    );
    const errors = data.orderMarkAsPaid.userErrors;
    if (errors.length) throw new ShopifyError(`Shopify orderMarkAsPaid: ${errors.map((e) => e.message).join('; ')}`, errors);
  }

  async fulfillOrder(id: string, tracking: Tracking): Promise<string> {
    const data = await this.graphql<{ order: { fulfillmentOrders: { nodes: { id: string; status: string }[] } } | null }>(
      `query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 20) { nodes { id status } } } }`,
      { id },
    );
    const open = (data.order?.fulfillmentOrders.nodes ?? []).filter((f) => f.status === 'OPEN' || f.status === 'IN_PROGRESS');
    if (!open.length) throw new ShopifyError(`Order ${id} has no open fulfillment orders`);
    const res = await this.graphql<{
      fulfillmentCreate: { fulfillment: { id: string } | null; userErrors: { field: string[] | null; message: string }[] };
    }>(
      `mutation($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) { fulfillment { id } userErrors { field message } }
      }`,
      {
        fulfillment: {
          notifyCustomer: true,
          trackingInfo: trackingInput(tracking),
          lineItemsByFulfillmentOrder: open.map((f) => ({ fulfillmentOrderId: f.id })),
        },
      },
    );
    const r = res.fulfillmentCreate;
    if (r.userErrors.length || !r.fulfillment) throw new ShopifyError(`Shopify fulfillmentCreate: ${r.userErrors.map((e) => e.message).join('; ')}`, r.userErrors);
    return r.fulfillment.id;
  }

  async updateTracking(fulfillmentId: string, tracking: Tracking): Promise<void> {
    const res = await this.graphql<{ fulfillmentTrackingInfoUpdate: { userErrors: { message: string }[] } }>(
      `mutation($id: ID!, $t: FulfillmentTrackingInput!) {
        fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $t, notifyCustomer: true) { userErrors { message } }
      }`,
      { id: fulfillmentId, t: trackingInput(tracking) },
    );
    const errors = res.fulfillmentTrackingInfoUpdate.userErrors;
    if (errors.length) throw new ShopifyError(`Shopify fulfillmentTrackingInfoUpdate: ${errors.map((e) => e.message).join('; ')}`, errors);
  }

  async listVariants(): Promise<{ variantId: string; label: string }[]> {
    const out: { variantId: string; label: string }[] = [];
    let after: string | null = null;
    do {
      const data: {
        productVariants: { nodes: { legacyResourceId: string; title: string; product: { title: string } }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
      } = await this.graphql(
        `query($after: String) { productVariants(first: 250, after: $after) {
          nodes { legacyResourceId title product { title } } pageInfo { hasNextPage endCursor } } }`,
        { after },
      );
      for (const v of data.productVariants.nodes) {
        out.push({ variantId: v.legacyResourceId, label: v.title === 'Default Title' ? v.product.title : `${v.product.title} · ${v.title}` });
      }
      after = data.productVariants.pageInfo.hasNextPage ? data.productVariants.pageInfo.endCursor : null;
    } while (after);
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }
}

function trackingInput(t: Tracking) {
  return { number: t.number, ...(t.company ? { company: t.company } : {}), ...(t.url ? { url: t.url } : {}) };
}
