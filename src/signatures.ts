import { createHmac } from 'node:crypto';
import { safeEqual } from './crypto.ts';

/** Shopify: X-Shopify-Hmac-Sha256 = base64(HMAC-SHA256(secret, raw body)). */
export function verifyShopifyHmac(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header || !secret) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('base64');
  return safeEqual(header.trim(), expected);
}

export function signRegen(secret: string, timestamp: string, rawBody: Buffer | string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`;
}

export type RegenVerdict = { ok: true } | { ok: false; reason: 'missing_headers' | 'stale_timestamp' | 'bad_signature' };

/**
 * Regen: X-Webhook-Signature `v1=<hex>` = HMAC-SHA256(secret, `${timestamp}.${rawBody}`);
 * reject timestamps more than `toleranceSec` away from now (default 5 minutes).
 */
export function verifyRegenSignature(opts: {
  rawBody: Buffer;
  timestamp: string | undefined;
  signature: string | undefined;
  secret: string;
  nowSec?: number;
  toleranceSec?: number;
}): RegenVerdict {
  const { rawBody, timestamp, signature, secret } = opts;
  if (!timestamp || !signature || !secret) return { ok: false, reason: 'missing_headers' };
  const ts = Number(timestamp);
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > (opts.toleranceSec ?? 300)) return { ok: false, reason: 'stale_timestamp' };
  const expected = signRegen(secret, timestamp, rawBody);
  // The header may carry several comma-separated signatures during secret rotation.
  const ok = signature.split(',').some((s) => safeEqual(s.trim(), expected));
  return ok ? { ok: true } : { ok: false, reason: 'bad_signature' };
}
