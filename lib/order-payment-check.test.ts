import { describe, it, expect, vi } from 'vitest';
import { judgePayment, fetchStripeSnapshot, viewIntent, viewSession, type StripeSnapshot, type PaymentOrderInput } from './order-payment-check.js';

// ── Datos de ejemplo ──
const order = (over: Partial<PaymentOrderInput> = {}): PaymentOrderInput => ({
  status: 'pending', paidAt: null, total: 31895, refundedAmount: 0, invoiceNumber: null, ...over,
});

const rawIntent = (over: any = {}) => ({
  id: 'pi_1', status: 'requires_payment_method', amount: 31895, amount_received: 0, currency: 'eur',
  created: 1796256681, payment_method_types: ['card', 'bizum', 'klarna'], latest_charge: null, last_payment_error: null, ...over,
});

const succeeded = (over: any = {}) => rawIntent({
  id: 'pi_ok', status: 'succeeded', amount_received: 31895,
  latest_charge: { id: 'ch_1', amount_refunded: 0, receipt_url: 'https://pay.stripe.com/r/x', payment_method_details: { type: 'card', card: { brand: 'visa', last4: '4242' } }, outcome: { risk_level: 'normal' } },
  ...over,
});

const snap = (raw: any[], over: Partial<StripeSnapshot> = {}): StripeSnapshot => ({
  available: true, mode: 'live', attempts: raw.map(viewIntent), ...over,
});

describe('judgePayment: el caso del pedido 140 (3/12/2026)', () => {
  it('pedido pendiente con el pago sin completar en Stripe: sin pagar y sin avisos', () => {
    const v = judgePayment(order(), snap([rawIntent()]));
    expect(v.state).toBe('not_paid');
    expect(v.stripeConfirmsPaid).toBe(false);
    expect(v.label).toBe('Sin pagar');
    expect(v.detail).toContain('0 € de 318,95 €');
    expect(v.warnings).toEqual([]);
  });

  it('el mismo pedido movido a mano a «Procesando» con factura: avisa de las dos cosas', () => {
    const v = judgePayment(order({ status: 'processing', invoiceNumber: 'EYMAS-2026-000013' }), snap([rawIntent()]));
    expect(v.state).toBe('not_paid');
    expect(v.warnings).toHaveLength(2);
    expect(v.warnings[0]).toContain('«Procesando»');
    expect(v.warnings[0]).toContain('no se anotará');
    expect(v.warnings[1]).toContain('EYMAS-2026-000013');
  });

  it('«Completado» sin cobro también avisa', () => {
    const v = judgePayment(order({ status: 'completed' }), snap([rawIntent()]));
    expect(v.warnings.some((w) => w.includes('«Completado»'))).toBe(true);
  });
});

describe('judgePayment: pedidos cobrados', () => {
  it('cobro confirmado y pedido coherente: pagado, sin avisos, con el método', () => {
    const v = judgePayment(order({ status: 'processing', paidAt: '2026-12-03T00:15:00.000Z' }), snap([succeeded()]));
    expect(v.state).toBe('paid');
    expect(v.stripeConfirmsPaid).toBe(true);
    expect(v.detail).toContain('318,95 €');
    expect(v.detail).toContain('Visa ····4242');
    expect(v.warnings).toEqual([]);
  });

  it('Stripe cobró pero el pedido sigue pendiente: el aviso de Stripe no se procesó', () => {
    const v = judgePayment(order(), snap([succeeded()]));
    expect(v.state).toBe('paid');
    expect(v.warnings).toHaveLength(1);
    expect(v.warnings[0]).toContain('no se ha procesado');
  });

  it('importe cobrado distinto del pedido', () => {
    const v = judgePayment(order({ status: 'processing', paidAt: '2026-12-03T00:15:00.000Z' }), snap([succeeded({ amount_received: 100 })]));
    expect(v.warnings.some((w) => w.includes('1,00 €') && w.includes('318,95 €'))).toBe(true);
  });

  it('reembolso parcial y total', () => {
    const part = succeeded({ latest_charge: { amount_refunded: 5000, payment_method_details: { type: 'card', card: { brand: 'visa', last4: '1111' } } } });
    expect(judgePayment(order({ status: 'processing', paidAt: '2026-12-03T00:15:00.000Z' }), snap([part])).state).toBe('partially_refunded');
    const full = succeeded({ latest_charge: { amount_refunded: 31895, payment_method_details: { type: 'card', card: { brand: 'visa', last4: '1111' } } } });
    expect(judgePayment(order({ status: 'refunded', paidAt: '2026-12-03T00:15:00.000Z' }), snap([full])).state).toBe('refunded');
  });

  it('con varios intentos, uno cobrado manda sobre los demás', () => {
    const v = judgePayment(order({ status: 'paid', paidAt: '2026-12-03T00:15:00.000Z' }), snap([rawIntent({ id: 'pi_a', created: 1796250000 }), succeeded({ created: 1796260000 })]));
    expect(v.state).toBe('paid');
  });
});

describe('judgePayment: otros estados', () => {
  it('intento fallido: muestra el motivo de Stripe', () => {
    const v = judgePayment(order(), snap([rawIntent({ last_payment_error: { code: 'card_declined', message: 'Tu tarjeta ha sido rechazada.', decline_code: 'insufficient_funds' } })]));
    expect(v.state).toBe('failed');
    expect(v.detail).toContain('Tu tarjeta ha sido rechazada.');
    expect(v.detail).toContain('card_declined');
  });

  it('pago en curso: pide esperar', () => {
    const v = judgePayment(order(), snap([rawIntent({ status: 'processing' })]));
    expect(v.state).toBe('in_progress');
    expect(v.detail).toContain('Espera');
  });

  it('pago cancelado en Stripe', () => {
    const v = judgePayment(order(), snap([rawIntent({ status: 'canceled' })]));
    expect(v.state).toBe('canceled');
  });

  it('sin ningún intento: el cliente no llegó a la pantalla de pago', () => {
    const v = judgePayment(order(), { available: true, mode: 'live', attempts: [] });
    expect(v.state).toBe('not_paid');
    expect(v.detail).toContain('ningún intento');
  });

  it('varios intentos sin pagar: lo cuenta', () => {
    const v = judgePayment(order(), snap([rawIntent({ id: 'pi_a', created: 1796250000 }), rawIntent({ id: 'pi_b', created: 1796260000 })]));
    expect(v.detail).toContain('2 veces');
  });

  it('pedido con fecha de pago pero Stripe sin cobro: incoherencia', () => {
    const v = judgePayment(order({ status: 'processing', paidAt: '2026-12-03T00:15:00.000Z' }), snap([rawIntent()]));
    expect(v.warnings.some((w) => w.includes('fecha de pago'))).toBe(true);
  });

  it('Stripe no disponible: no afirma nada y lo dice', () => {
    const v = judgePayment(order(), { available: false, mode: 'live', reason: 'api_connection_error: timeout', attempts: [] });
    expect(v.state).toBe('unknown');
    expect(v.stripeConfirmsPaid).toBeNull();
    expect(v.detail).toContain('timeout');
    expect(v.detail).toContain('no consta ningún pago');
    expect(v.warnings).toEqual([]);
  });
});

describe('vistas de Stripe', () => {
  it('sesión de Checkout abierta sin pagar', () => {
    const a = viewSession({ id: 'cs_1', status: 'open', payment_status: 'unpaid', amount_total: 5000, created: 1796256681, payment_method_types: ['card'] });
    expect(a.paid).toBe(false);
    expect(a.statusLabel).toContain('no ha pagado');
  });
  it('sesión de Checkout pagada', () => {
    const a = viewSession({ id: 'cs_1', status: 'complete', payment_status: 'paid', amount_total: 5000, created: 1796256681 });
    expect(a.paid).toBe(true);
    expect(a.amountReceived).toBe(5000);
  });
  it('Bizum sin tarjeta: usa el nombre del método', () => {
    const a = viewIntent(succeeded({ latest_charge: { amount_refunded: 0, payment_method_details: { type: 'bizum' } } }));
    expect(a.method).toBe('Bizum');
  });
});

describe('fetchStripeSnapshot (cliente de Stripe simulado)', () => {
  const fake = (over: any = {}) => ({
    paymentIntents: {
      retrieve: vi.fn(async () => rawIntent({ id: 'pi_saved' })),
      search: vi.fn(async () => ({ data: [rawIntent({ id: 'pi_saved' }), rawIntent({ id: 'pi_other', created: 1796260000 })] })),
      ...over.paymentIntents,
    },
    checkout: { sessions: { retrieve: vi.fn(async () => ({ id: 'cs_1', status: 'open', payment_status: 'unpaid', amount_total: 100, created: 1796256681 })), ...over.sessions } },
  });

  it('une el intento guardado y los hallados por metadata sin duplicar', async () => {
    const stripe = fake();
    const s = await fetchStripeSnapshot(stripe, { id: 140, paymentId: 'pi_saved' }, 'live');
    expect(s.available).toBe(true);
    expect(s.attempts.map((a) => a.id)).toEqual(['pi_other', 'pi_saved']); // el más reciente primero
    expect(stripe.paymentIntents.search).toHaveBeenCalledWith(expect.objectContaining({ query: `metadata['orderId']:'140'` }));
  });

  it('sin payment_id guardado busca solo por metadata (el caso de un pedido sin pagar)', async () => {
    const stripe = fake();
    const s = await fetchStripeSnapshot(stripe, { id: 140, paymentId: null }, 'live');
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
    expect(s.available).toBe(true);
  });

  it('payment_id de sesión de Checkout: la consulta como sesión', async () => {
    const stripe = fake({ paymentIntents: { search: vi.fn(async () => ({ data: [] })) } });
    const s = await fetchStripeSnapshot(stripe, { id: 7, paymentId: 'cs_1' }, 'live');
    expect(stripe.checkout.sessions.retrieve).toHaveBeenCalled();
    expect(s.attempts[0].kind).toBe('checkout_session');
  });

  it('si falla la búsqueda pero responde el intento guardado, sigue disponible', async () => {
    const stripe = fake({ paymentIntents: { search: vi.fn(async () => { throw Object.assign(new Error('search no disponible'), { code: 'x' }); }) } });
    const s = await fetchStripeSnapshot(stripe, { id: 140, paymentId: 'pi_saved' }, 'live');
    expect(s.available).toBe(true);
    expect(s.attempts).toHaveLength(1);
  });

  it('si Stripe falla en todo, no lanza: devuelve no disponible con el motivo', async () => {
    const boom = Object.assign(new Error('Invalid API Key provided'), { code: 'api_key_invalid' });
    const stripe = fake({ paymentIntents: { retrieve: vi.fn(async () => { throw boom; }), search: vi.fn(async () => { throw boom; }) } });
    const s = await fetchStripeSnapshot(stripe, { id: 140, paymentId: 'pi_saved' }, 'live');
    expect(s.available).toBe(false);
    expect(s.reason).toContain('api_key_invalid');
    expect(s.attempts).toEqual([]);
  });
});
