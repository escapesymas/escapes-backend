/**
 * Ficha ampliada de un pedido para el panel (`GET /api/admin?action=order-insight&orderId=N`).
 *
 * Reúne lo que el listado no enseña: el estado REAL del pago en Stripe (consulta en vivo, solo lectura), la línea de tiempo con los
 * cambios de estado y quién los hizo, el historial del cliente, el desglose económico y el origen del pedido.
 * Importes en céntimos, como en el resto de la API; fechas en ISO (UTC).
 */
import { pool } from '../db.js';
import {
  fetchStripeSnapshot, judgePayment, ORDER_STATUS_ES, eur,
  type PaymentVerdict, type StripeSnapshot, type StripeAttempt,
} from './order-payment-check.js';

export interface TimelineEvent {
  at: string;
  kind: 'pedido' | 'stripe' | 'pago' | 'estado' | 'factura';
  tone: 'ok' | 'warn' | 'info';
  title: string;
  detail?: string;
}

export interface OrderInsight {
  orderId: number;
  checkedAt: string;
  payment: {
    verdict: PaymentVerdict;
    stripe: StripeSnapshot;
    /** Lo que guarda la tienda sobre el pago. */
    shop: { status: string; paidAt: string | null; method: string | null; paymentId: string | null; chargeId: string | null; lastError: string | null; refundedAmount: number };
  };
  timeline: TimelineEvent[];
  customer: { userId: number; role: string; createdAt: string | null; orders: number; paidOrders: number; paidTotal: number } | null;
  money: {
    subtotal: number; shipping: number; discount: number; promoCode: string | null; total: number;
    taxRate: number | null; taxAmount: number | null; taxLabel: string | null; taxNote: string | null;
    /** Coste de los productos y margen bruto sin IVA (null si el pedido no tiene coste guardado). */
    costTotal: number | null; netGoods: number | null; margin: number | null;
  };
  origin: { channel: string | null; createdBy: string | null; chatOrderId: number | null; carrier: string | null };
  invoice: { number: string; issuedAt: string } | null;
}

const toIso = (v: any): string | null => (v ? new Date(v).toISOString() : null);
const numOrNull = (v: any): number | null => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));

const KIND_ORDER: Record<TimelineEvent['kind'], number> = { pedido: 0, stripe: 1, pago: 2, estado: 3, factura: 4 };

/**
 * Ordena la línea de tiempo por instante. Stripe da la hora en segundos enteros y la tienda con milisegundos, así que el intento de pago
 * salía unos ms antes de «Pedido creado»: dentro del mismo segundo manda el orden lógico (pedido, Stripe, pago, estado, factura).
 */
export function sortTimeline(events: TimelineEvent[]): TimelineEvent[] {
  return [...events].sort((a, b) =>
    a.at.slice(0, 19).localeCompare(b.at.slice(0, 19)) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.at.localeCompare(b.at));
}

function statusLogEvents(rows: any[]): TimelineEvent[] {
  return rows.map((r) => {
    const from = r.old_status ? ORDER_STATUS_ES[r.old_status] || r.old_status : '—';
    const to = ORDER_STATUS_ES[r.new_status] || r.new_status;
    const who = r.actor
      ? (r.source === 'bihr'
        ? 'automáticamente al publicar Bihr el envío'
        : `por ${r.actor} desde ${r.source === 'lote' ? 'el cambio en lote del panel' : 'el panel'}`)
      : 'automático (aviso de Stripe, reembolso o sistema)';
    return { at: new Date(r.created_at).toISOString(), kind: 'estado' as const, tone: 'info' as const, title: `Estado: ${from} → ${to}`, detail: who };
  });
}

function attemptEvent(a: StripeAttempt): TimelineEvent {
  const methods = a.methods.length ? ` (${a.methods.join(', ')})` : '';
  return {
    at: a.createdAt,
    kind: 'stripe',
    tone: a.paid ? 'ok' : a.lastError ? 'warn' : 'info',
    title: a.kind === 'checkout_session' ? 'Enlace de pago abierto en Stripe' : 'Intento de pago abierto en Stripe',
    detail: `${a.statusLabel}${methods}${a.method ? ` · ${a.method}` : ''} · ${eur(a.amount)}`,
  };
}

export async function getOrderInsight(orderId: number, stripe: any, mode: 'live' | 'test'): Promise<OrderInsight | null> {
  // `AT TIME ZONE 'UTC'`: estas columnas son timestamp sin zona (guardan UTC); así llegan siempre como instante correcto.
  const o = (await pool.query(
    `SELECT id, user_id, status, total, subtotal, shipping_cost, discount_amount, promo_code, payment_id, stripe_charge_id, payment_method,
            last_payment_error, refunded_amount, tax_rate, tax_amount, tax_label, tax_note, cost_total, sales_channel, created_by_user_id,
            chat_order_id, carrier,
            created_at AT TIME ZONE 'UTC' AS created_at, paid_at AT TIME ZONE 'UTC' AS paid_at
       FROM orders WHERE id = $1`, [orderId])).rows[0];
  if (!o) return null;

  const [invoiceRes, logRes, customerRes, creatorRes] = await Promise.all([
    pool.query(`SELECT invoice_number, issued_at AT TIME ZONE 'UTC' AS issued_at FROM invoices WHERE order_id = $1 ORDER BY id LIMIT 1`, [orderId]),
    // Si la migración 053 aún no está aplicada, el historial queda vacío en lugar de romper la ficha.
    pool.query(`SELECT old_status, new_status, source, actor, created_at FROM order_status_log WHERE order_id = $1 ORDER BY created_at, id`, [orderId]).catch(() => ({ rows: [] as any[] })),
    o.user_id
      ? pool.query(
          `SELECT u.id, u.role, u.created_at AT TIME ZONE 'UTC' AS created_at,
                  (SELECT count(*) FROM orders x WHERE x.user_id = u.id) AS orders,
                  (SELECT count(*) FROM orders x WHERE x.user_id = u.id AND x.paid_at IS NOT NULL) AS paid_orders,
                  (SELECT COALESCE(SUM(x.total - COALESCE(x.refunded_amount, 0)), 0) FROM orders x WHERE x.user_id = u.id AND x.paid_at IS NOT NULL) AS paid_total
             FROM users u WHERE u.id = $1`, [o.user_id])
      : Promise.resolve({ rows: [] as any[] }),
    o.created_by_user_id ? pool.query('SELECT email FROM users WHERE id = $1', [o.created_by_user_id]) : Promise.resolve({ rows: [] as any[] }),
  ]);

  const inv = invoiceRes.rows[0];
  const invoice = inv ? { number: String(inv.invoice_number), issuedAt: new Date(inv.issued_at).toISOString() } : null;

  const snap = await fetchStripeSnapshot(stripe, { id: o.id, paymentId: o.payment_id }, mode);
  const verdict = judgePayment({
    status: String(o.status),
    paidAt: toIso(o.paid_at),
    total: Number(o.total) || 0,
    refundedAmount: Number(o.refunded_amount) || 0,
    invoiceNumber: invoice?.number ?? null,
  }, snap);

  // ── Línea de tiempo ──
  const events: TimelineEvent[] = [
    { at: new Date(o.created_at).toISOString(), kind: 'pedido', tone: 'info', title: 'Pedido creado', detail: `Total ${eur(Number(o.total) || 0)}` },
    ...snap.attempts.map(attemptEvent),
    ...(o.paid_at ? [{ at: new Date(o.paid_at).toISOString(), kind: 'pago' as const, tone: 'ok' as const, title: 'Pago registrado en la tienda', detail: o.payment_method ? String(o.payment_method) : undefined }] : []),
    ...statusLogEvents(logRes.rows),
    ...(invoice ? [{ at: invoice.issuedAt, kind: 'factura' as const, tone: verdict.stripeConfirmsPaid === false ? 'warn' as const : 'info' as const, title: `Factura emitida ${invoice.number}`, detail: verdict.stripeConfirmsPaid === false ? 'El pedido no estaba cobrado en ese momento' : undefined }] : []),
  ];
  const timeline = sortTimeline(events);

  // ── Cliente ──
  const c = customerRes.rows[0];
  const customer = c ? {
    userId: Number(c.id), role: String(c.role || 'customer'), createdAt: toIso(c.created_at),
    orders: Number(c.orders) || 0, paidOrders: Number(c.paid_orders) || 0, paidTotal: Number(c.paid_total) || 0,
  } : null;

  // ── Dinero (los precios llevan IVA incluido) ──
  const subtotal = Number(o.subtotal) || Number(o.total) || 0;
  const discount = Number(o.discount_amount) || 0;
  const taxRate = numOrNull(o.tax_rate);
  const costTotal = numOrNull(o.cost_total);
  const hasCost = costTotal !== null && costTotal > 0;
  const netGoods = hasCost ? Math.round((subtotal - discount) / (1 + (taxRate ?? 21) / 100)) : null;

  return {
    orderId: o.id,
    checkedAt: new Date().toISOString(),
    payment: {
      verdict,
      stripe: snap,
      shop: {
        status: String(o.status), paidAt: toIso(o.paid_at), method: o.payment_method || null, paymentId: o.payment_id || null,
        chargeId: o.stripe_charge_id || null, lastError: o.last_payment_error || null, refundedAmount: Number(o.refunded_amount) || 0,
      },
    },
    timeline,
    customer,
    money: {
      subtotal, shipping: Number(o.shipping_cost) || 0, discount, promoCode: o.promo_code || null, total: Number(o.total) || 0,
      taxRate, taxAmount: numOrNull(o.tax_amount), taxLabel: o.tax_label || null, taxNote: o.tax_note || null,
      costTotal: hasCost ? costTotal : null, netGoods, margin: hasCost && netGoods !== null ? netGoods - (costTotal as number) : null,
    },
    origin: {
      channel: o.sales_channel || null,
      createdBy: creatorRes.rows[0]?.email ?? null,
      chatOrderId: o.chat_order_id ?? null,
      carrier: o.carrier || null,
    },
    invoice,
  };
}
