// Regen Therapy Channel API client.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Address } from './shopify.ts';

export interface RegenProduct {
  sku: string;
  name: string;
  price: number;
  active: boolean;
  quantityAvailable: number | null;
}

export interface RegenAddress {
  name?: string | null;
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  postalCode: string;
  country?: string | null;
  phone?: string | null;
}

export interface RegenOrderRequest {
  externalId: string;
  placedAt?: string | null;
  buyer: { externalId?: string | null; name?: string | null; email?: string | null; phone?: string | null; verified: true };
  shipTo: RegenAddress;
  lines: { sku: string; quantity: number }[];
  notes?: string | null;
}

export interface RegenOrder {
  externalId: string;
  orderReference: string | null;
  status: 'received' | 'pending_review' | 'accepted' | 'rejected' | 'cancelled';
  statusReason: string | null;
  cancellationRequested?: boolean;
  updatedAt: string;
  fulfillment: {
    status: string;
    carrier: string | null;
    trackingNumber: string | null;
    trackingUrl: string | null;
    shippedAt: string | null;
    deliveredAt: string | null;
  } | null;
}

export interface RegenResponse<T> {
  status: number;
  headers: Headers;
  body: T;
}

export class RegenError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(`${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface RegenPort {
  listProducts(): Promise<RegenProduct[]>;
  shippingRestrictions(): Promise<{ sku: string; restrictedStates: string[] }[]>;
  createOrder(order: RegenOrderRequest): Promise<RegenResponse<RegenOrder>>;
  listOrdersUpdatedSince(updatedSince: string | null, cursor?: string | null): Promise<{ data: RegenOrder[]; nextCursor: string | null }>;
}

export class RegenClient implements RegenPort {
  readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(opts: { baseUrl: string; apiKey: string }) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.apiKey = opts.apiKey;
  }

  /** Raw call; throws RegenError on non-2xx (after one Retry-After wait on 429/503). */
  async request<T>(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<RegenResponse<T>> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...extraHeaders,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // non-JSON (e.g. CSV statement) stays text
      }
      if (res.ok) return { status: res.status, headers: res.headers, body: parsed as T };
      if ((res.status === 429 || res.status === 503) && attempt === 0) {
        await sleep(Math.min(Number(res.headers.get('retry-after') ?? 2), 10) * 1000);
        continue;
      }
      const err = (parsed && typeof parsed === 'object' ? parsed : {}) as { code?: string; message?: string; details?: unknown };
      throw new RegenError(res.status, err.code ?? `HTTP_${res.status}`, err.message ?? String(text).slice(0, 300), err.details);
    }
  }

  async listProducts(): Promise<RegenProduct[]> {
    const out: RegenProduct[] = [];
    let cursor: string | null = null;
    do {
      const q: string = cursor ? `?limit=500&cursor=${encodeURIComponent(cursor)}` : '?limit=500';
      const { body } = await this.request<{ data: RegenProduct[]; nextCursor: string | null }>('GET', `/products${q}`);
      out.push(...body.data);
      cursor = body.nextCursor;
    } while (cursor);
    return out;
  }

  async shippingRestrictions(): Promise<{ sku: string; restrictedStates: string[] }[]> {
    return (await this.request<{ data: { sku: string; restrictedStates: string[] }[] }>('GET', '/shipping-restrictions')).body.data;
  }

  createOrder(order: RegenOrderRequest): Promise<RegenResponse<RegenOrder>> {
    return this.request<RegenOrder>('POST', '/orders', order);
  }

  async getOrder(externalId: string): Promise<RegenOrder> {
    return (await this.request<RegenOrder>('GET', `/orders/${encodeURIComponent(externalId)}`)).body;
  }

  async cancelOrder(externalId: string): Promise<RegenResponse<RegenOrder>> {
    return this.request<RegenOrder>('POST', `/orders/${encodeURIComponent(externalId)}/cancel`);
  }

  async listOrdersUpdatedSince(updatedSince: string | null, cursor?: string | null): Promise<{ data: RegenOrder[]; nextCursor: string | null }> {
    const q = new URLSearchParams({ limit: '200' });
    if (cursor) q.set('cursor', cursor);
    else if (updatedSince) q.set('updatedSince', updatedSince);
    return (await this.request<{ data: RegenOrder[]; nextCursor: string | null }>('GET', `/orders?${q}`)).body;
  }

  async statement(from: string, to: string): Promise<unknown> {
    return (await this.request<unknown>('GET', `/statement?${new URLSearchParams({ from, to })}`)).body;
  }
}

/** Shopify shipping address → Regen shipTo. */
export function toRegenAddress(a: Address, fallbackPhone: string | null): RegenAddress {
  return {
    name: a.name,
    line1: a.line1,
    line2: a.line2,
    city: a.city,
    state: a.state ?? '',
    postalCode: a.postalCode,
    country: 'US',
    phone: a.phone ?? fallbackPhone,
  };
}
