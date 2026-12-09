/**
 * Cálculo del margen neto estimado de un carrito antes de convertirse en pedido.
 *
 * Usa las mismas constantes fiscales y de pasarela que el motor de precios
 * (IVA 21 %, Stripe 1,5 % + 0,25 €, envío 19,99 € gratis desde 200 €, descuento
 * automático del 5 % desde 200 €). Todos los importes van en céntimos.
 */
import { pool } from '../db.js';
import { VAT, PAYMENT_FEE_PCT, PAYMENT_FEE_FIXED } from './pricing.js';

const FREE_SHIPPING_THRESHOLD_CENTS = 20000;
const VOLUME_DISCOUNT_PCT = 0.05;
const SHIPPING_CENTS = 1999;

export interface CartMarginItem {
  id?: number;
  product_id?: number;
  sku?: string;
  quantity?: number;
  price?: number;
  price_cents?: number;
  cost_cents?: number | null;
}

export interface CartMarginSummary {
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  customerTotalCents: number;
  netRevenueCents: number;
  costCents: number;
  stripeFeeCents: number;
  netMarginCents: number;
  marginPct: number;
  missingCostCount: number;
  complete: boolean;
}

function itemUnitPriceCents(item: CartMarginItem): number {
  if (typeof item.price_cents === 'number' && Number.isFinite(item.price_cents)) return Math.round(item.price_cents);
  if (typeof item.price === 'number' && Number.isFinite(item.price)) return Math.round(item.price * 100);
  return 0;
}

/**
 * Carga en una sola consulta el coste (en céntimos, sin IVA) de todos los productos
 * presentes en una lista de carritos y devuelve el margen estimado de cada carrito.
 */
export async function enrichCartsWithMargin<T extends { items: CartMarginItem[] }>(
  carts: T[],
): Promise<Array<T & { margin: CartMarginSummary }>> {
  const idSet = new Set<number>();
  const skuSet = new Set<string>();

  for (const c of carts) {
    for (const item of c.items || []) {
      const pid = Number(item.product_id ?? item.id);
      if (Number.isInteger(pid) && pid > 0) idSet.add(pid);
      if (item.sku && String(item.sku).trim()) skuSet.add(String(item.sku).trim().toLowerCase());
    }
  }

  const costById = new Map<number, number>();
  const costBySku = new Map<string, number>();

  if (idSet.size > 0 || skuSet.size > 0) {
    const { rows } = await pool.query<{ id: number; sku: string | null; cost: number | null }>(
      `SELECT id, sku, cost FROM products
        WHERE (id = ANY($1::int[]) OR LOWER(sku) = ANY($2::text[]))
          AND cost IS NOT NULL AND cost > 0`,
      [[...idSet], [...skuSet]],
    );
    for (const r of rows) {
      const cost = Number(r.cost);
      if (cost > 0) {
        costById.set(r.id, cost);
        if (r.sku) costBySku.set(r.sku.trim().toLowerCase(), cost);
      }
    }
  }

  return carts.map((cart) => {
    let subtotalCents = 0;
    let costCents = 0;
    let missingCostCount = 0;

    const enrichedItems = (cart.items || []).map((item) => {
      const qty = Math.max(1, Number(item.quantity) || 1);
      const unitPrice = itemUnitPriceCents(item);
      subtotalCents += unitPrice * qty;

      const pid = Number(item.product_id ?? item.id);
      const skuKey = item.sku ? String(item.sku).trim().toLowerCase() : '';
      const unitCost = (Number.isInteger(pid) ? costById.get(pid) : undefined)
        ?? (skuKey ? costBySku.get(skuKey) : undefined)
        ?? null;

      if (unitCost !== null) {
        costCents += unitCost * qty;
      } else {
        missingCostCount += 1;
      }
      return { ...item, cost_cents: unitCost };
    });

    const qualifiesVolume = subtotalCents >= FREE_SHIPPING_THRESHOLD_CENTS;
    const discountCents = qualifiesVolume ? Math.round(subtotalCents * VOLUME_DISCOUNT_PCT) : 0;
    const shippingCents = subtotalCents > 0 && !qualifiesVolume ? SHIPPING_CENTS : 0;
    const afterDiscountCents = Math.max(0, subtotalCents - discountCents);
    const customerTotalCents = afterDiscountCents + shippingCents;
    const netRevenueCents = Math.round(afterDiscountCents / VAT);
    const stripeFeeCents = customerTotalCents > 0
      ? Math.round(customerTotalCents * PAYMENT_FEE_PCT + PAYMENT_FEE_FIXED)
      : 0;
    const netMarginCents = netRevenueCents - costCents - stripeFeeCents;
    const marginPct = netRevenueCents > 0 ? Math.round((netMarginCents / netRevenueCents) * 1000) / 10 : 0;

    return {
      ...cart,
      items: enrichedItems,
      margin: {
        subtotalCents,
        discountCents,
        shippingCents,
        customerTotalCents,
        netRevenueCents,
        costCents,
        stripeFeeCents,
        netMarginCents,
        marginPct,
        missingCostCount,
        complete: missingCostCount === 0 && enrichedItems.length > 0,
      },
    };
  });
}
