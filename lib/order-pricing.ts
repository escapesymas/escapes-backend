/**
 * Cálculo único del pedido (subtotal, descuentos, envío, impuesto y total).
 * Lo usan /api/orders/create (que cobra) y /api/cart/quote (lo que ve el
 * cliente en el carrito), para que nunca enseñen importes distintos.
 */
import { pool } from '../db.js';
import { refreshLiveStock } from './live-stock.js';
import { resolveTax, toDestinationCents, taxInTotal } from './tax.js';
import { floorPrice, VAT, PAYMENT_FEE_PCT } from './pricing.js';

/** Descuento por importe del pedido (sobre el subtotal con IVA español). */
export const ORDER_TIERS = [
  { min: 500, discountPercent: 8, freeShipping: true },
  { min: 300, discountPercent: 5, freeShipping: false },
  { min: 150, discountPercent: 3, freeShipping: false }, // el envío gratis empieza en 100 € (shipping_methods)
];
const DEFAULT_SHIPPING_CENTS = 1999;
/**
 * Los neumáticos de Bihr viajan como un paquete cada uno: se cobran 10 € por unidad si el coste total
 * a Bihr no llega a 1.000 € (eran 25 € hasta el 30/12/2026).
 */
const TIRE_SHIPPING_PER_UNIT_CENTS = 1000;
const BIHR_FREE_TIRE_SHIPPING_COST_CENTS = 100000;
const TIRE_EXCLUDE_RE = /\b(accesorio|equipamiento|reparaci[oó]n|desmontadora|prensa|calentador|funda|c[aá]mara|bici|bicicleta|patinete|v[aá]lvula|man[oó]metro|kit|spray|espuma)\b/i;

export function isTireProduct(p: { name?: string | null; category_name?: string | null; category_slug?: string | null }): boolean {
  const cat = `${p.category_name || ''} ${p.category_slug || ''}`.trim();
  const name = String(p.name || '').trim();
  if (TIRE_EXCLUDE_RE.test(cat) || TIRE_EXCLUDE_RE.test(name)) return false;
  return /^neum[aá]ticos?\b/i.test(cat) || /^neum[aá]tico\b/i.test(name);
}

/**
 * Máximo del descuento extra del carrito en porcentaje (tramo por importe + cupones de porcentaje). Lo que
 * queda por encima es margen para que los asesores del chat negocien (21/10/2026: antes llegaba al 25 %).
 * Los cupones de importe fijo y de envío gratis no cuentan aquí; todos siguen sujetos al tope de margen.
 */
export const MAX_EXTRA_DISCOUNT_PERCENT = 10;

/**
 * Tope de los descuentos extra (tramo por importe + cupón): cada producto puede
 * bajar como mucho hasta el precio que deja este margen neto (después de IVA y
 * comisión de pago), y del margen disponible se descuenta lo que pagamos de
 * envío y no cobramos. Así un descuento nunca convierte el pedido en pérdidas.
 */
export const EXTRA_DISCOUNT_MIN_MARGIN = 5;
/** Lo que nos cuesta de verdad un envío (Bihr cobra 25 €). */
export const SHIPPING_REAL_COST_CENTS = 2500;

/**
 * ¿Se puede vender a este precio (céntimos, IVA incluido) sin perder dinero? A 0 € nunca (1/1/2027: había
 * kits de cadena publicados y con stock a 0 €), ni por debajo del coste más la comisión de la tarjeta.
 * Sin coste conocido no hay con qué comparar y vale el precio.
 */
export function precioSinPerdida(priceCents: number, costCents: number): boolean {
  if (!(priceCents > 0)) return false;
  return !(costCents > 0) || priceCents / VAT - costCents - priceCents * PAYMENT_FEE_PCT >= 0;
}

export interface CartLine { id: number; quantity: number }
/** Precio pactado por un asesor del chat para un producto (hasta `maxQty` unidades). */
export interface PriceOverride { productId: number; unitCents: number; maxQty: number }
/** Estados de un pedido que NO es una compra hecha: sin pagar, fallido o cancelado. */
const UNPAID_ORDER_STATUSES = new Set(['pending', 'pending_payment', 'payment_failed', 'payment_amount_mismatch', 'cancelled', 'failed']);

/**
 * ¿Ya compró antes este usuario? Solo cuentan los pedidos pagados: quien abandona en la pasarela y vuelve
 * (su pedido queda «pending») sigue teniendo derecho al cupón de primera compra.
 */
export async function hasPreviousPaidOrder(userId: number): Promise<boolean> {
  const { rows } = await pool.query(`SELECT status FROM orders WHERE user_id = $1 LIMIT 500`, [userId]);
  return rows.some((r: any) => !UNPAID_ORDER_STATUSES.has(String(r.status)));
}

export interface QuoteInput {
  cart: CartLine[]; country?: string; postcode?: string; promoCode?: string | null;
  /** Precios con descuento del asesor: no admiten descuentos por importe ni cupones. */
  overrides?: PriceOverride[];
  userId?: number | null;
  userEmail?: string | null;
}

export interface Quote {
  items: { productId: number; quantity: number; price: number }[];
  stockErrors: { id: number; requested: number; available: number }[];
  missing: number[];
  subtotalCents: number;
  discountPercent: number;
  discountCents: number;
  /** El descuento pedido no cabía entero sin bajar del margen mínimo y se ha recortado. */
  discountCapped: boolean;
  shippingCents: number;
  taxRate: number;
  taxLabel: string;
  taxNote: string | null;
  taxCents: number;
  totalCents: number;
  /** `note`: el cupón es válido pero suma menos de lo que dice porque el carrito llega al máximo del 10 %. */
  promo: { code: string; valid: boolean; type?: string; minAmount?: number; error?: string; note?: string } | null;
  nextTier: { min: number; discountPercent: number; freeShipping: boolean; missingCents: number } | null;
}

/** Envío del destino según shipping_methods (cost y free_shipping_threshold de la zona). */
export async function shippingFor(country: string, postcode: string, subtotalEur: number): Promise<number> {
  const prefix2 = postcode.substring(0, 2);
  const [zones, methods] = await Promise.all([
    pool.query('SELECT id, regions FROM shipping_zones'),
    pool.query('SELECT zone_id, cost, free_shipping_threshold FROM shipping_methods WHERE active = 1 ORDER BY id'),
  ]);
  const regionsOf = (z: any): string[] => (Array.isArray(z.regions) ? z.regions : (() => { try { return JSON.parse(z.regions); } catch { return []; } })());
  const zone = zones.rows.find((z: any) => regionsOf(z).includes(`${country}-${prefix2}`))
    || zones.rows.find((z: any) => regionsOf(z).includes(country));
  const method: any = zone && methods.rows.find((m: any) => m.zone_id === zone.id);
  if (!method) return DEFAULT_SHIPPING_CENTS;
  if (method.free_shipping_threshold && subtotalEur >= Number(method.free_shipping_threshold)) return 0;
  return Number(method.cost) || 0;
}

/**
 * @param redeemCoupon true solo al crear el pedido: consume un uso del cupón.
 */
export async function quoteOrder(input: QuoteInput, opts: { redeemCoupon?: boolean } = {}): Promise<Quote> {
  const country = String(input.country || 'ES').trim().toUpperCase().slice(0, 2) || 'ES';
  const postcode = String(input.postcode || '').replace(/\s+/g, '');

  const ids = input.cart.map((l) => l.id);
  // Stock de Bihr y de Andreani de este momento (se guarda en la base de datos al consultarlo, así que la lectura de abajo ya
  // lo trae): un pedido no puede aceptar lo que el proveedor ya no tiene. Si no contesta, vale el stock guardado.
  if (ids.length) await refreshLiveStock(ids, { ttlSec: 60 });
  const rows = ids.length
    ? (await pool.query(
        `SELECT p.id, p.name, p.sku, p.supplier_name, p.price, p.sale_price, p.promo_price, p.stock, p.cost,
                p.bihr_direct_ok, c.name AS category_name, c.slug AS category_slug
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.id = ANY($1)`,
        [ids],
      )).rows
    : [];
  const byId = new Map(rows.map((r: any) => [r.id, r]));

  let subtotalCents = 0;
  // Líneas en promoción (precio DTO2, el mínimo sin pérdidas) o con descuento del
  // asesor del chat: no admiten más descuentos.
  let promoCents = 0;
  // Cuánto se puede descontar como máximo sin bajar del margen mínimo (céntimos).
  let roomCents = 0;
  // Envío especial de neumáticos Bihr: un porte por unidad si el coste total a Bihr < 1.000 €.
  let bihrCostCents = 0;
  let tireUnits = 0;
  let nonTireUnits = 0;
  const items: Quote['items'] = [];
  const stockErrors: Quote['stockErrors'] = [];
  const missing: number[] = [];
  for (const line of input.cart) {
    const row: any = byId.get(line.id);
    if (!row) { missing.push(line.id); continue; }
    const isAndreani = String(row.supplier_name || '') === 'Andreani MHS' || String(row.sku || '').startsWith('AND-');
    if (!isAndreani) {
      bihrCostCents += (Number(row.cost) || 0) * line.quantity;
      if (isTireProduct(row)) tireUnits += line.quantity;
      else nonTireUnits += line.quantity;
    } else {
      nonTireUnits += line.quantity;
    }
    // Lo mismo que muestra la web: promoción, si no la oferta (solo si es menor), si no el precio.
    const list = Number(row.price) || 0;
    const sale = Number(row.sale_price) || 0;
    const price = Number(row.promo_price) || (sale > 0 && sale < list ? sale : list);
    // Lo que Bihr no entrega al cliente final no se puede vender (26/12/2026), ni lo que daría pérdidas:
    // cuenta como sin stock, así el pedido se rechaza y el carrito ofrece quitarlo.
    const conPrecio = precioSinPerdida(price, Number(row.cost) || 0);
    if (!conPrecio) console.warn(`[PRECIO] ${row.sku}: no se vende, precio ${price} y coste ${Number(row.cost) || 0} (céntimos)`);
    const stock = row.bihr_direct_ok === false || !conPrecio ? 0 : (Number(row.stock) || 0);
    if (stock < line.quantity) stockErrors.push({ id: line.id, requested: line.quantity, available: stock });
    // Unidades con el precio del asesor (las que preparó); el resto, a precio normal.
    const ov = input.overrides?.find((o) => o.productId === line.id && o.unitCents > 0 && o.unitCents < price);
    const ovQty = ov ? Math.min(line.quantity, ov.maxQty) : 0;
    if (ovQty > 0) {
      subtotalCents += ov!.unitCents * ovQty;
      promoCents += ov!.unitCents * ovQty;
      items.push({ productId: line.id, quantity: ovQty, price: ov!.unitCents });
    }
    const rest = line.quantity - ovQty;
    if (rest > 0) {
      subtotalCents += price * rest;
      if (Number(row.promo_price) > 0) promoCents += price * rest;
      else {
        // Sin coste conocido no hay margen que repartir: esa línea no admite descuento extra.
        const cost = Number(row.cost) || 0;
        if (cost > 0) roomCents += Math.max(0, price - floorPrice(cost, EXTRA_DISCOUNT_MIN_MARGIN)) * rest;
      }
      items.push({ productId: line.id, quantity: rest, price });
    }
  }
  const subtotalEur = subtotalCents / 100;

  let shippingCents = await shippingFor(country, postcode, subtotalEur);
  const tier = ORDER_TIERS.find((t) => subtotalEur >= t.min);
  let discountPercent = tier?.discountPercent || 0;
  if (tier?.freeShipping) shippingCents = 0;

  // Cada neumático de Bihr cuenta como un paquete independiente salvo si el pedido a Bihr llega a 1.000 € de coste.
  if (tireUnits > 0 && bihrCostCents < BIHR_FREE_TIRE_SHIPPING_COST_CENTS) {
    const tireShippingCents = tireUnits * TIRE_SHIPPING_PER_UNIT_CENTS;
    shippingCents = nonTireUnits === 0 ? tireShippingCents : shippingCents + tireShippingCents;
  }

  // Cupones (tabla coupons). Al presupuestar solo se valida; al crear el pedido
  // se canjea de forma atómica (límite de usos y caducidad).
  let promo: Quote['promo'] = null;
  let fixedCents = 0;
  const code = String(input.promoCode || '').trim().toUpperCase();
  if (code) {
    const sqlCheck = `FROM coupons WHERE UPPER(code) = $1 AND active = 1
        AND (max_uses IS NULL OR times_used < max_uses) AND (expires_at IS NULL OR expires_at > NOW())`;
    const found: any = (await pool.query(`SELECT type, value, COALESCE(min_amount, 0) AS min_amount ${sqlCheck} LIMIT 1`, [code])).rows[0];
    const minCents = Number(found?.min_amount) || 0;
    let applied: any = null;
    let error: string | undefined;
    if (!found) {
      error = 'Cupón no válido o caducado';
    } else if (code === 'BIENVENIDA5' && !input.userId) {
      error = 'El cupón BIENVENIDA5 es exclusivo para usuarios registrados. Inicia sesión o regístrate para aplicarlo.';
    } else if (code === 'BIENVENIDA5' && input.userId) {
      if (await hasPreviousPaidOrder(input.userId)) {
        error = 'El cupón BIENVENIDA5 solo es válido para tu primera compra.';
      }
    }

    if (!error && subtotalCents < minCents) {
      error = `Este cupón requiere una compra mínima de ${(minCents / 100).toFixed(2).replace('.', ',')} €`;
    } else if (!error && opts.redeemCoupon) {
      // Canje atómico: límite de usos y caducidad comprobados en la misma sentencia.
      applied = (await pool.query(`UPDATE coupons SET times_used = times_used + 1
          WHERE id = (SELECT id ${sqlCheck} LIMIT 1) RETURNING type, value`, [code])).rows[0] || null;
      if (!applied) error = 'Cupón no válido o caducado';
    } else if (!error) {
      applied = found;
    }
    promo = { code, valid: !!applied, type: applied?.type, minAmount: minCents / 100, error };
    if (applied?.type === 'percent') discountPercent += Number(applied.value) || 0;
    else if (applied?.type === 'fixed') fixedCents = Number(applied.value) || 0;
    else if (applied?.type === 'free_shipping') shippingCents = 0;
  }

  const tierPercent = tier?.discountPercent || 0;
  if (discountPercent > MAX_EXTRA_DISCOUNT_PERCENT && promo?.valid && promo.type === 'percent') {
    const adds = Math.max(0, MAX_EXTRA_DISCOUNT_PERCENT - tierPercent);
    promo.note = adds > 0
      ? `El descuento del carrito es como máximo del ${MAX_EXTRA_DISCOUNT_PERCENT} %: el cupón suma un ${adds} % al ${tierPercent} % por importe.`
      : `Tu pedido ya tiene el descuento máximo del carrito (${MAX_EXTRA_DISCOUNT_PERCENT} %): el cupón no suma más.`;
  }
  discountPercent = Math.min(MAX_EXTRA_DISCOUNT_PERCENT, Math.max(0, discountPercent));
  const discountable = subtotalCents - promoCents;
  const wanted = Math.min(discountable, Math.round((discountable * discountPercent) / 100) + Math.max(0, fixedCents));
  // El envío que no cobramos (o cobramos por debajo de su coste) sale del mismo margen.
  const maxDiscount = Math.max(0, roomCents - Math.max(0, SHIPPING_REAL_COST_CENTS - shippingCents));
  const discountCents = Math.min(wanted, maxDiscount);
  const discountCapped = discountCents < wanted;

  // Impuesto del destino: los precios llevan el IVA español y se reexpresan con
  // el tipo de la regla (0 % en Canarias, Ceuta y Melilla).
  const tax = await resolveTax(country, postcode);
  const subtotalDest = toDestinationCents(subtotalCents, tax.rate);
  const discountDest = toDestinationCents(discountCents, tax.rate);
  const shippingDest = toDestinationCents(shippingCents, tax.rate);
  const totalCents = Math.max(0, subtotalDest - discountDest + shippingDest);

  const next = [...ORDER_TIERS].reverse().find((t) => subtotalEur < t.min);
  return {
    items, stockErrors, missing,
    subtotalCents: subtotalDest,
    discountPercent,
    discountCents: discountDest,
    discountCapped,
    shippingCents: shippingDest,
    taxRate: tax.rate, taxLabel: tax.label, taxNote: tax.note,
    taxCents: taxInTotal(totalCents, tax.rate),
    totalCents,
    promo,
    nextTier: next ? { ...next, missingCents: Math.round(next.min * 100 - subtotalCents) } : null,
  };
}
