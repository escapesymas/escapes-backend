/**
 * Estado real del pago de un pedido, contrastado en vivo con Stripe (solo lectura).
 *
 * Por qué existe (3/12/2026): el panel enseñaba el estado que guarda la tienda, y un pedido SIN cobrar se pasó a «Procesando» a mano
 * por error. Peor aún: con el pedido en «Procesando», el cobro de Stripe que llegara después NO se anotaba (el aviso lo toma por
 * duplicado: no guarda el pago ni descuenta stock). Aquí se consulta a Stripe y se explica, en español, qué pasa de verdad con el pago.
 *
 * Mientras un pedido no se paga, la base de datos NO guarda el identificador del pago de Stripe (`payment_id` lo escribe el aviso de
 * cobro), así que se localizan los intentos por la metadata `orderId` con la búsqueda de Stripe (cada vez que el cliente entra a pagar
 * se crea uno nuevo).
 *
 * `judgePayment` y las vistas son puras (sin red) para poder probarlas; `fetchStripeSnapshot` es lo único que habla con Stripe.
 */

export type PaymentState = 'paid' | 'partially_refunded' | 'refunded' | 'not_paid' | 'failed' | 'in_progress' | 'canceled' | 'unknown';

export interface StripeAttempt {
  id: string;
  kind: 'payment_intent' | 'checkout_session';
  /** Estado tal cual lo da Stripe (succeeded, requires_payment_method, open, expired…). */
  status: string;
  statusLabel: string;
  /** Stripe confirma el cobro. */
  paid: boolean;
  amount: number;
  amountReceived: number;
  amountRefunded: number;
  currency: string;
  createdAt: string;
  methods: string[];
  /** «Visa ····4242», «Bizum»… solo si el cliente llegó a elegir uno. */
  method: string | null;
  lastError: { code: string | null; message: string | null; declineCode: string | null } | null;
  canceledAt: string | null;
  cancellationReason: string | null;
  receiptUrl: string | null;
  riskLevel: string | null;
}

export interface StripeSnapshot {
  available: boolean;
  mode: 'live' | 'test';
  /** Motivo cuando Stripe no ha podido consultarse. */
  reason?: string;
  /** Intentos de pago de este pedido, el más reciente primero. */
  attempts: StripeAttempt[];
}

export interface PaymentOrderInput {
  status: string;
  /** ISO del cobro registrado en la tienda, o null si no consta. */
  paidAt: string | null;
  total: number;
  refundedAmount: number;
  invoiceNumber: string | null;
}

export interface PaymentVerdict {
  state: PaymentState;
  label: string;
  detail: string;
  /** Incoherencias entre lo que dice la tienda y lo que dice Stripe. */
  warnings: string[];
  /** true/false según Stripe; null si no se pudo consultar. */
  stripeConfirmsPaid: boolean | null;
}

/** Estados del pedido en los que la tienda lo da por cobrado. */
const PAID_LIKE = new Set(['paid', 'processing', 'completed', 'shipped', 'delivered']);

export const ORDER_STATUS_ES: Record<string, string> = {
  pending: 'Pendiente', pending_payment: 'Pendiente de pago', paid: 'Pagado', processing: 'Procesando', shipped: 'Enviado',
  delivered: 'Entregado', completed: 'Completado', cancelled: 'Cancelado', refunded: 'Reembolsado',
  partially_refunded: 'Reembolso parcial', payment_failed: 'Pago fallido', payment_amount_mismatch: 'Importe no coincide',
};

const INTENT_STATUS_ES: Record<string, string> = {
  requires_payment_method: 'Sin completar: el cliente no ha pagado',
  requires_confirmation: 'Pendiente de confirmar',
  requires_action: 'Esperando la autenticación del cliente (3D Secure)',
  processing: 'Procesando el pago',
  requires_capture: 'Autorizado, pendiente de capturar',
  canceled: 'Cancelado',
  succeeded: 'Cobrado',
};

const METHOD_ES: Record<string, string> = { card: 'Tarjeta', bizum: 'Bizum', klarna: 'Klarna', link: 'Link', paypal: 'PayPal' };

export const eur = (cents: number): string => `${(Math.round(Number(cents) || 0) / 100).toFixed(2).replace('.', ',')} €`;

/** Fecha y hora en Madrid, para frases legibles. */
export function fmtMadrid(iso: string): string {
  try {
    return new Date(iso).toLocaleString('es-ES', {
      timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    }).replace(',', '');
  } catch { return iso; }
}

const isoOf = (epochSeconds: unknown): string => new Date((Number(epochSeconds) || 0) * 1000).toISOString();
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** Intento de pago a partir de un PaymentIntent de Stripe (con `latest_charge` expandido si se pudo). */
export function viewIntent(pi: any): StripeAttempt {
  const ch = pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  const det = ch?.payment_method_details;
  let method: string | null = null;
  if (det?.card) {
    const wallet = det.card.wallet?.type ? ` (${cap(String(det.card.wallet.type).replace('_', ' '))})` : '';
    method = `${cap(String(det.card.brand || 'tarjeta'))} ····${det.card.last4 || '????'}${wallet}`;
  } else if (det?.type) {
    method = METHOD_ES[det.type] || String(det.type);
  }
  const err = pi?.last_payment_error;
  const status = String(pi?.status || 'unknown');
  return {
    id: String(pi?.id || ''),
    kind: 'payment_intent',
    status,
    statusLabel: INTENT_STATUS_ES[status] || status,
    paid: status === 'succeeded',
    amount: Number(pi?.amount) || 0,
    amountReceived: Number(pi?.amount_received) || 0,
    amountRefunded: Number(ch?.amount_refunded) || 0,
    currency: String(pi?.currency || 'eur'),
    createdAt: isoOf(pi?.created),
    methods: Array.isArray(pi?.payment_method_types) ? pi.payment_method_types.map(String) : [],
    method,
    lastError: err ? { code: err.code || err.type || null, message: err.message ? String(err.message).slice(0, 200) : null, declineCode: err.decline_code || null } : null,
    canceledAt: pi?.canceled_at ? isoOf(pi.canceled_at) : null,
    cancellationReason: pi?.cancellation_reason || null,
    receiptUrl: ch?.receipt_url || null,
    riskLevel: ch?.outcome?.risk_level || null,
  };
}

/** Intento de pago a partir de una sesión de Checkout (enlace de pago de los pedidos creados desde el panel). */
export function viewSession(s: any): StripeAttempt {
  const paid = s?.payment_status === 'paid';
  const status = String(s?.status || 'unknown');
  const label = paid ? 'Cobrado' : status === 'open' ? 'Enlace abierto: el cliente no ha pagado' : status === 'expired' ? 'Enlace caducado sin pagar' : status;
  return {
    id: String(s?.id || ''),
    kind: 'checkout_session',
    status: paid ? 'paid' : status,
    statusLabel: label,
    paid,
    amount: Number(s?.amount_total) || 0,
    amountReceived: paid ? Number(s?.amount_total) || 0 : 0,
    amountRefunded: 0,
    currency: String(s?.currency || 'eur'),
    createdAt: isoOf(s?.created),
    methods: Array.isArray(s?.payment_method_types) ? s.payment_method_types.map(String) : [],
    method: null,
    lastError: null,
    canceledAt: null,
    cancellationReason: null,
    receiptUrl: null,
    riskLevel: null,
  };
}

function reasonOf(e: any): string {
  const code = e?.code || e?.type || 'error';
  return `${code}: ${String(e?.message || '').slice(0, 140)}`.trim();
}

/**
 * Consulta a Stripe (solo lectura) todos los intentos de pago de un pedido: el guardado en la base de datos y, por la metadata
 * `orderId`, cualquier otro. No lanza: si Stripe no responde devuelve `available: false` con el motivo.
 */
export async function fetchStripeSnapshot(
  stripe: any,
  order: { id: number; paymentId?: string | null },
  mode: 'live' | 'test',
): Promise<StripeSnapshot> {
  const attempts: StripeAttempt[] = [];
  const seen = new Set<string>();
  const add = (a: StripeAttempt) => { if (a.id && !seen.has(a.id)) { seen.add(a.id); attempts.push(a); } };
  let answered = false;
  let lastReason = '';

  const pid = String(order.paymentId || '');
  if (pid.startsWith('pi_')) {
    try {
      add(viewIntent(await stripe.paymentIntents.retrieve(pid, { expand: ['latest_charge'] })));
      answered = true;
    } catch (e: any) { lastReason = reasonOf(e); }
  } else if (pid.startsWith('cs_')) {
    try {
      const s = await stripe.checkout.sessions.retrieve(pid, { expand: ['payment_intent.latest_charge'] });
      add(s?.payment_intent && typeof s.payment_intent === 'object' ? viewIntent(s.payment_intent) : viewSession(s));
      answered = true;
    } catch (e: any) { lastReason = reasonOf(e); }
  }

  try {
    const found = await stripe.paymentIntents.search({
      query: `metadata['orderId']:'${Math.trunc(Number(order.id))}'`,
      limit: 10,
      expand: ['data.latest_charge'],
    });
    for (const pi of found?.data || []) add(viewIntent(pi));
    answered = true;
  } catch (e: any) { lastReason = reasonOf(e); }

  attempts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!answered) return { available: false, mode, reason: lastReason || 'sin respuesta', attempts: [] };
  return { available: true, mode, attempts };
}

/** Veredicto del pago: qué pasa de verdad y qué no cuadra entre la tienda y Stripe. */
export function judgePayment(order: PaymentOrderInput, snap: StripeSnapshot): PaymentVerdict {
  const statusEs = ORDER_STATUS_ES[order.status] || order.status;

  if (!snap.available) {
    return {
      state: 'unknown',
      label: 'No se pudo consultar Stripe',
      detail: `Stripe no ha respondido (${snap.reason || 'sin motivo'}). Lo que se ve sale solo de la tienda: ${order.paidAt ? `consta pagado el ${fmtMadrid(order.paidAt)}` : 'no consta ningún pago'}.`,
      warnings: [],
      stripeConfirmsPaid: null,
    };
  }

  const attempts = snap.attempts;
  const paidAttempt = attempts.find((a) => a.paid);
  const inProgress = attempts.find((a) => ['processing', 'requires_action', 'requires_capture', 'requires_confirmation'].includes(a.status));
  const failedAttempt = attempts.find((a) => a.lastError);

  let state: PaymentState;
  let label: string;
  let detail: string;

  if (paidAttempt) {
    const refunded = paidAttempt.amountRefunded;
    state = refunded > 0 && refunded >= paidAttempt.amountReceived ? 'refunded' : refunded > 0 ? 'partially_refunded' : 'paid';
    label = state === 'refunded' ? 'Cobrado y reembolsado del todo' : state === 'partially_refunded' ? 'Cobrado, con reembolso parcial' : 'Pagado';
    detail = `Stripe confirma el cobro de ${eur(paidAttempt.amountReceived)}${paidAttempt.method ? ` (${paidAttempt.method})` : ''} el ${fmtMadrid(paidAttempt.createdAt)}.`
      + (refunded > 0 ? ` Reembolsado: ${eur(refunded)}.` : '');
  } else if (inProgress) {
    state = 'in_progress';
    label = 'Pago en curso';
    detail = `Hay un pago en curso en Stripe (${inProgress.statusLabel}). Espera a que termine antes de tocar el pedido.`;
  } else if (failedAttempt) {
    state = 'failed';
    label = 'Sin pagar: el último intento falló';
    detail = `Stripe no ha cobrado nada. El intento del ${fmtMadrid(failedAttempt.createdAt)} falló${failedAttempt.lastError?.message ? `: ${failedAttempt.lastError.message}` : ''}${failedAttempt.lastError?.code ? ` (${failedAttempt.lastError.code})` : ''}.`;
  } else if (attempts.length > 0 && attempts.every((a) => a.status === 'canceled')) {
    state = 'canceled';
    label = 'Sin pagar: pago cancelado';
    detail = 'El pago se canceló en Stripe y no se ha cobrado nada.';
  } else if (attempts.length > 0) {
    state = 'not_paid';
    label = 'Sin pagar';
    const first = attempts[attempts.length - 1];
    detail = attempts.length === 1
      ? `Stripe no ha cobrado nada (0 € de ${eur(first.amount)}): el cliente abrió el pago el ${fmtMadrid(first.createdAt)} pero no llegó a completarlo.`
      : `Stripe no ha cobrado nada: el cliente abrió el pago ${attempts.length} veces (la última el ${fmtMadrid(attempts[0].createdAt)}) y no llegó a completarlo.`;
  } else {
    state = 'not_paid';
    label = 'Sin pagar';
    detail = 'Stripe no tiene ningún intento de pago de este pedido: el cliente no llegó a la pantalla de pago.';
  }

  const confirmsPaid = state === 'paid' || state === 'partially_refunded' || state === 'refunded';
  const warnings: string[] = [];

  if (!confirmsPaid && PAID_LIKE.has(order.status) && !order.paidAt) {
    warnings.push(
      `El pedido consta como «${statusEs}» pero Stripe no ha cobrado nada. Si el cliente paga más tarde, el cobro no se anotará en el pedido `
      + '(no se guardaría el pago ni se descontaría el stock). Si no se ha cobrado por otra vía, vuelve a ponerlo en «Pendiente».',
    );
  }
  if (confirmsPaid && ['pending', 'payment_failed'].includes(order.status) && !order.paidAt) {
    warnings.push(`Stripe ya ha cobrado ${eur(paidAttempt!.amountReceived)} pero el pedido sigue en «${statusEs}»: el aviso de Stripe no se ha procesado. Revísalo antes de cambiar nada.`);
  }
  if (paidAttempt && order.total > 0 && paidAttempt.amountReceived !== order.total) {
    warnings.push(`Stripe cobró ${eur(paidAttempt.amountReceived)} y el pedido es de ${eur(order.total)}.`);
  }
  if (!confirmsPaid && order.paidAt) {
    warnings.push(`El pedido tiene fecha de pago (${fmtMadrid(order.paidAt)}) pero Stripe no confirma ningún cobro.`);
  }
  if (!confirmsPaid && order.invoiceNumber) {
    warnings.push(`Hay una factura emitida (${order.invoiceNumber}) pero el pedido no está cobrado.`);
  }

  return { state, label, detail, warnings, stripeConfirmsPaid: confirmsPaid };
}
