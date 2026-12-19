/**
 * Códigos de descuento de un cliente (19/12/2026).
 *
 * Lo que el panel del chat necesita saber de un cliente:
 * - el cupón que tiene aplicado ahora mismo en su carrito (`carts.promo_code`);
 * - los cupones que le hemos mandado por correo y todavía puede usar
 *   (`cart_abandoned_emails.coupon_code`, p. ej. los VUELVE5-… de los
 *   recordatorios de carrito abandonado);
 * - el histórico: los códigos que usó en sus pedidos (`orders.promo_code`) y
 *   cuánto se le descontó en total.
 *
 * Un cupón es «usable» si está activo, no ha caducado y le quedan usos.
 * Los importes van en céntimos.
 */
import { pool } from '../db.js';

export interface CouponInfo {
  code: string;
  /** percent | fixed | free_shipping (null si el código no está en la tabla). */
  type: string | null;
  /** Porcentaje (percent) o céntimos (fixed). */
  value: number | null;
  /** Cupón válido todavía: activo, sin caducar y con usos disponibles. */
  usable: boolean;
  /** Por qué no se puede usar (para enseñarlo en el panel). */
  note: string | null;
  expiresAt: string | null;
  /** Último uso del cupón (cuando se canjeó en un pedido). */
  lastUsedAt: string | null;
}

export interface CustomerCoupons {
  /** Cupón aplicado en el carrito ahora mismo (null si no hay ninguno). */
  cart: CouponInfo | null;
  /** Cupones que le hemos mandado por correo y puede usar todavía. */
  sent: CouponInfo[];
  /** Códigos que ha usado en sus pedidos, con lo descontado. */
  used: { code: string; orders: number; discountCents: number; lastUsedAt: string | null }[];
  /** Total descontado al cliente en todos sus pedidos. */
  totalDiscountCents: number;
}

const EMPTY: CustomerCoupons = { cart: null, sent: [], used: [], totalDiscountCents: 0 };

/** Datos de la tabla coupons para una lista de códigos. */
async function couponRows(codes: string[]): Promise<Map<string, any>> {
  const clean = codes.map((c) => c.trim().toUpperCase()).filter(Boolean);
  if (!clean.length) return new Map();
  const { rows } = await pool.query(
    `SELECT code, type, value, active, expires_at, max_uses, times_used
       FROM coupons WHERE UPPER(code) = ANY($1::text[])`, [clean]);
  const map = new Map<string, any>();
  for (const r of rows) map.set(String(r.code).toUpperCase(), r);
  return map;
}

/** Un código es usable si está activo, no ha caducado y le quedan usos. */
function usableOf(row: any): { usable: boolean; note: string | null } {
  if (!row) return { usable: false, note: 'no está en la lista de cupones' };
  if (!row.active) return { usable: false, note: 'cupón desactivado' };
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return { usable: false, note: 'cupón caducado' };
  if (row.max_uses !== null && row.times_used >= row.max_uses) return { usable: false, note: 'cupón ya usado' };
  return { usable: true, note: null };
}

function infoOf(code: string, row: any, lastUsedAt: string | null = null): CouponInfo {
  const { usable, note } = usableOf(row);
  return {
    code: code.toUpperCase(),
    type: row?.type ?? null,
    value: row?.value ?? null,
    usable,
    note,
    expiresAt: row?.expires_at ? new Date(row.expires_at).toISOString() : null,
    lastUsedAt,
  };
}

/**
 * Cupones de un cliente. `userId` puede ser 0 (visitante sin cuenta): entonces
 * no hay nada que enseñar. `cartPromoCode` es el cupón del carrito: si no se
 * pasa (undefined) se busca en su carrito; null significa «no tiene».
 */
export async function getCustomerCoupons(userId: number, cartPromoCode?: string | null): Promise<CustomerCoupons> {
  if (cartPromoCode === undefined && userId > 0) {
    const { rows: [cart] } = await pool.query(
      `SELECT promo_code FROM carts WHERE user_id = $1 AND COALESCE(is_deleted, 0) = 0
        ORDER BY updated_at DESC LIMIT 1`, [userId]);
    cartPromoCode = cart?.promo_code || null;
  }
  if (!userId || userId <= 0) {
    const cart = cartPromoCode ? infoOf(cartPromoCode, null) : null;
    return { ...EMPTY, cart };
  }
  const { rows: [user] } = await pool.query(`SELECT email FROM users WHERE id = $1`, [userId]);
  const email: string | null = user?.email || null;

  // Cupones que le hemos mandado por correo (los VUELVE de los recordatorios).
  let sentRows: any[] = [];
  if (email) {
    const { rows } = await pool.query(
      `SELECT coupon_code, last_emailed_at FROM cart_abandoned_emails
        WHERE user_email = $1 AND coupon_code IS NOT NULL AND coupon_code <> ''
        ORDER BY last_emailed_at DESC NULLS LAST LIMIT 20`, [email]);
    sentRows = rows;
  }

  // Histórico: códigos usados en sus pedidos.
  const { rows: usedRows } = await pool.query(
    `SELECT UPPER(promo_code) AS code, COUNT(*)::int AS orders,
            COALESCE(SUM(discount_amount), 0)::bigint AS discount_cents, MAX(created_at) AS last_used_at
       FROM orders WHERE user_id = $1 AND promo_code IS NOT NULL AND promo_code <> ''
      GROUP BY UPPER(promo_code) ORDER BY MAX(created_at) DESC`, [userId]);

  const codes = [
    ...(cartPromoCode ? [cartPromoCode] : []),
    ...sentRows.map((r) => r.coupon_code),
    ...usedRows.map((r) => r.code),
  ];
  const couponMap = await couponRows(codes);

  const used = usedRows.map((r: any) => ({
    code: r.code,
    orders: Number(r.orders) || 0,
    discountCents: Number(r.discount_cents) || 0,
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));
  const totalDiscountCents = used.reduce((a, u) => a + u.discountCents, 0);

  // Un mismo código puede haber salido en varios correos: se deja el más reciente.
  const seen = new Set<string>();
  const sent: CouponInfo[] = [];
  for (const r of sentRows) {
    const code = String(r.coupon_code).toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);
    const usedAt = used.find((u) => u.code === code)?.lastUsedAt || null;
    sent.push(infoOf(code, couponMap.get(code), usedAt));
  }

  const cart = cartPromoCode ? infoOf(cartPromoCode, couponMap.get(cartPromoCode.trim().toUpperCase())) : null;

  return { cart, sent, used, totalDiscountCents };
}
