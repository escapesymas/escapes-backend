import { describe, it, expect, vi } from 'vitest';

// BD simulada: cada consulta devuelve lo que se haya preparado para esa tabla.
const db = vi.hoisted(() => ({ order: undefined as any }));
vi.mock('../db.js', () => ({
  pool: {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM orders WHERE id')) return { rows: db.order ? [db.order] : [] };
      if (sql.includes('order_status_log')) throw new Error('relation "order_status_log" does not exist'); // migración 053 sin aplicar
      return { rows: [] };
    }),
  },
}));

import { getOrderInsight, sortTimeline, type TimelineEvent } from './order-insight.js';

const ev = (at: string, kind: TimelineEvent['kind']): TimelineEvent => ({ at, kind, tone: 'info', title: kind });

describe('sortTimeline', () => {
  it('dentro del mismo segundo, «Pedido creado» va antes que el intento de Stripe (que solo trae segundos)', () => {
    const out = sortTimeline([ev('2026-12-03T00:11:21.000Z', 'stripe'), ev('2026-12-03T00:11:21.491Z', 'pedido')]);
    expect(out.map((e) => e.kind)).toEqual(['pedido', 'stripe']);
  });
  it('ordena por hora y, a igual hora, por pedido → Stripe → pago → estado → factura', () => {
    const out = sortTimeline([
      ev('2026-12-03T05:55:58.907Z', 'factura'), ev('2026-12-03T05:55:58.500Z', 'estado'),
      ev('2026-12-03T05:57:23.000Z', 'estado'), ev('2026-12-03T00:11:21.491Z', 'pedido'),
    ]);
    expect(out.map((e) => e.kind)).toEqual(['pedido', 'estado', 'factura', 'estado']);
  });
  it('no modifica la lista original', () => {
    const src = [ev('2026-12-03T05:00:00Z', 'estado'), ev('2026-12-03T01:00:00Z', 'pedido')];
    sortTimeline(src);
    expect(src[0].kind).toBe('estado');
  });
});

describe('getOrderInsight', () => {
  it('pedido inexistente: null (el endpoint responde 404)', async () => {
    db.order = undefined;
    expect(await getOrderInsight(999, {}, 'live')).toBeNull();
  });

  it('sin la tabla del historial no se rompe y, si Stripe falla, lo dice sin afirmar nada', async () => {
    db.order = {
      id: 7, user_id: null, status: 'pending', total: 5000, subtotal: 5000, shipping_cost: 0, discount_amount: 0, promo_code: null,
      payment_id: null, stripe_charge_id: null, payment_method: null, last_payment_error: null, refunded_amount: null,
      tax_rate: '21.00', tax_amount: 868, tax_label: 'IVA 21%', tax_note: null, cost_total: null, sales_channel: null,
      created_by_user_id: null, chat_order_id: null, carrier: null,
      created_at: new Date('2026-12-03T00:11:21.491Z'), paid_at: null,
    };
    const stripe = { paymentIntents: { search: async () => { throw new Error('sin red'); } } };
    const i = await getOrderInsight(7, stripe, 'live');
    expect(i).not.toBeNull();
    expect(i!.payment.verdict.state).toBe('unknown');
    expect(i!.payment.verdict.stripeConfirmsPaid).toBeNull();
    expect(i!.timeline.map((e) => e.kind)).toEqual(['pedido']);
    expect(i!.customer).toBeNull();
    expect(i!.money.costTotal).toBeNull();
    expect(i!.money.margin).toBeNull();
    expect(i!.invoice).toBeNull();
  });

  it('con coste guardado calcula el margen bruto sin IVA', async () => {
    db.order = {
      id: 8, user_id: null, status: 'pending', total: 31895, subtotal: 31895, shipping_cost: 0, discount_amount: 0, promo_code: 'BIENVENIDA5',
      payment_id: null, stripe_charge_id: null, payment_method: null, last_payment_error: null, refunded_amount: 0,
      tax_rate: '21.00', tax_amount: 5535, tax_label: 'IVA 21%', tax_note: null, cost_total: 21200, sales_channel: null,
      created_by_user_id: null, chat_order_id: null, carrier: null,
      created_at: new Date('2026-12-03T00:11:21.491Z'), paid_at: null,
    };
    const stripe = { paymentIntents: { search: async () => ({ data: [] }) } };
    const i = await getOrderInsight(8, stripe, 'live');
    expect(i!.money.netGoods).toBe(26360);   // 318,95 / 1,21
    expect(i!.money.margin).toBe(5160);      // 263,60 − 212,00
    expect(i!.money.promoCode).toBe('BIENVENIDA5');
    expect(i!.payment.verdict.state).toBe('not_paid');
  });
});
