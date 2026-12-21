// Shopify variant → Regen SKU mapping, editable in the admin portal.
import { type DB, now } from './db.ts';
import type { OrderLine } from './shopify.ts';

export interface SkuMapping {
  variantId: string;
  label: string;
  regenSku: string | null; // null = not a pharmacy item
  quantity: number;
  updatedAt: string;
  updatedBy: string;
}

export function listSkuMap(db: DB): SkuMapping[] {
  return (
    db.prepare('SELECT variant_id, label, regen_sku, quantity, updated_at, updated_by FROM sku_map ORDER BY label').all() as {
      variant_id: string;
      label: string;
      regen_sku: string | null;
      quantity: number;
      updated_at: string;
      updated_by: string;
    }[]
  ).map((r) => ({ variantId: r.variant_id, label: r.label, regenSku: r.regen_sku, quantity: r.quantity, updatedAt: r.updated_at, updatedBy: r.updated_by }));
}

export function upsertSkuMapping(db: DB, m: { variantId: string; label: string; regenSku: string | null; quantity: number }, by: string): void {
  if (!/^\d{1,30}$/.test(m.variantId)) throw new Error('Variant id must be the numeric Shopify variant id');
  if (m.regenSku !== null && !/^[A-Za-z0-9._-]{1,64}$/.test(m.regenSku)) throw new Error('Invalid Regen SKU');
  if (!Number.isInteger(m.quantity) || m.quantity < 1 || m.quantity > 100) throw new Error('Quantity must be 1-100');
  db.prepare(
    `INSERT INTO sku_map (variant_id, label, regen_sku, quantity, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(variant_id) DO UPDATE SET label = excluded.label, regen_sku = excluded.regen_sku, quantity = excluded.quantity,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(m.variantId, m.label.trim().slice(0, 200) || m.variantId, m.regenSku, m.quantity, now(), by);
}

export function deleteSkuMapping(db: DB, variantId: string): void {
  db.prepare('DELETE FROM sku_map WHERE variant_id = ?').run(variantId);
}

export interface MappedLines {
  lines: { sku: string; quantity: number }[];
  unmapped: OrderLine[];
  skipped: OrderLine[];
}

/**
 * Maps Shopify order lines to Regen order lines. Lines mapped to "no pharmacy item" are skipped, and so are
 * custom line items without a Shopify variant (e.g. a "Consultation fee"): they can't be catalog products.
 * Variant lines with no mapping row are returned in `unmapped` (approval is blocked until they are mapped).
 * Quantities of the same SKU are merged.
 */
export function mapOrderLines(db: DB, orderLines: OrderLine[]): MappedLines {
  const byVariant = new Map(listSkuMap(db).map((m) => [m.variantId, m]));
  const qty = new Map<string, number>();
  const out: MappedLines = { lines: [], unmapped: [], skipped: [] };
  for (const line of orderLines) {
    if (!line.variantId) {
      out.skipped.push(line);
      continue;
    }
    const m = byVariant.get(line.variantId);
    if (!m) out.unmapped.push(line);
    else if (m.regenSku === null) out.skipped.push(line);
    else qty.set(m.regenSku, (qty.get(m.regenSku) ?? 0) + line.quantity * m.quantity);
  }
  out.lines = [...qty].map(([sku, quantity]) => ({ sku, quantity }));
  return out;
}

/** SKUs (from `skus`) that Regen cannot ship to `state`. */
export function restrictedSkus(restrictions: { sku: string; restrictedStates: string[] }[], skus: string[], state: string): string[] {
  const st = state.toUpperCase();
  return skus.filter((sku) => restrictions.some((r) => r.sku === sku && r.restrictedStates.map((s) => s.toUpperCase()).includes(st)));
}
