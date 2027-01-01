/**
 * Cálculo del margen neto estimado de un carrito antes de convertirse en pedido.
 *
 * Usa las mismas constantes fiscales y de pasarela que el motor de precios
 * (IVA 21 %, Stripe 1,5 % + 0,25 €, envío 19,99 € gratis desde 100 €, descuento
 * automático por importe, los mismos tramos que al cobrar). Todos los importes van en céntimos.
 */
import { pool } from '../db.js';
import { VAT, PAYMENT_FEE_PCT, PAYMENT_FEE_FIXED } from './pricing.js';
import { ORDER_TIERS } from './order-pricing.js';

const FREE_SHIPPING_THRESHOLD_CENTS = 10000;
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

  type ProdInfo = { cost: number | null; currentPriceCents: number | null };
  const infoById = new Map<number, ProdInfo>();
  const infoBySku = new Map<string, ProdInfo>();

  if (idSet.size > 0 || skuSet.size > 0) {
    const { rows } = await pool.query<{
      id: number;
      sku: string | null;
      cost: number | null;
      price: number | null;
      sale_price: number | null;
      promo_price: number | null;
    }>(
      `SELECT id, sku, cost, price, sale_price, promo_price FROM products
        WHERE id = ANY($1::int[]) OR LOWER(sku) = ANY($2::text[])`,
      [[...idSet], [...skuSet]],
    );
    for (const r of rows) {
      const cost = Number(r.cost) > 0 ? Number(r.cost) : null;
      const p = Number(r.price) || 0;
      const sp = Number(r.sale_price) || 0;
      const pp = Number(r.promo_price) || 0;
      const eff = pp > 0 ? pp : (sp > 0 && sp < p ? sp : p);
      const info: ProdInfo = { cost, currentPriceCents: eff > 0 ? eff : null };
      infoById.set(r.id, info);
      if (r.sku) infoBySku.set(r.sku.trim().toLowerCase(), info);
    }
  }

  return carts.map((cart) => {
    let subtotalCents = 0;
    let costCents = 0;
    let missingCostCount = 0;

    const enrichedItems = (cart.items || []).map((item) => {
      const qty = Math.max(1, Number(item.quantity) || 1);
      const pid = Number(item.product_id ?? item.id);
      const skuKey = item.sku ? String(item.sku).trim().toLowerCase() : '';
      const prod = (Number.isInteger(pid) ? infoById.get(pid) : undefined)
        ?? (skuKey ? infoBySku.get(skuKey) : undefined);

      const unitPrice = prod?.currentPriceCents ?? itemUnitPriceCents(item);
      subtotalCents += unitPrice * qty;

      const unitCost = prod?.cost ?? null;
      if (unitCost !== null) {
        costCents += unitCost * qty;
      } else {
        missingCostCount += 1;
      }
      return {
        ...item,
        price_cents: unitPrice,
        price: Math.round(unitPrice) / 100,
        cost_cents: unitCost,
      };
    });

    const tier = ORDER_TIERS.find((t) => subtotalCents >= t.min * 100);
    const discountCents = Math.round((subtotalCents * (tier?.discountPercent || 0)) / 100);
    const shippingCents = subtotalCents > 0 && subtotalCents < FREE_SHIPPING_THRESHOLD_CENTS ? SHIPPING_CENTS : 0;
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
      total_cents: subtotalCents,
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
