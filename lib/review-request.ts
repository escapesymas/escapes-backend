/**
 * Entregas de DHL y correo para pedir la opinión (30/12/2026).
 *
 * 1. Con DHL_API_KEY, se pregunta a DHL por los pedidos enviados: al constar entregado se anota
 *    `delivered_at` y el pedido pasa a «Completado».
 * 2. Pasadas `delayHours` desde la entrega, entre las 10 y las 20 h de Madrid, sale el correo.
 *    Apagado hasta que se active en app_settings (clave `review_email`).
 * El botón del pedido en el panel manda el mismo correo sin esperar a nada de eso.
 *
 * Se pide a todos por igual: Google prohíbe pedir reseña solo a los contentos o premiarlas.
 */
import { pool } from '../db.js';
import { consultarEntregaDhl } from './dhl-tracking.js';
import { sendTemplatedEmail } from './email.js';
import { BRAND_URL } from './email-templates.js';
import { setOrdersStatus } from './order-status.js';

const ENVIADOS = ['shipped', 'completed', 'delivered'];

export interface ReviewConfig {
  enabled: boolean;
  /** Enlace de «escribir reseña» de la ficha de Google; vacío = el correo no nombra Google. */
  googleUrl: string;
  delayHours: number;
  /** Correos que han pedido que no se les escriba. */
  optout: string[];
}

export function leerConfig(valor: unknown): ReviewConfig {
  const v = (valor && typeof valor === 'object' ? valor : {}) as Record<string, unknown>;
  const url = String(v.googleUrl || '').trim();
  const horas = Number(v.delayHours ?? 24);
  return {
    enabled: v.enabled === true,
    googleUrl: url.startsWith('https://') ? url : '',
    delayHours: Number.isFinite(horas) && horas >= 0 ? horas : 24,
    optout: Array.isArray(v.optout) ? v.optout.map((x) => String(x).trim().toLowerCase()) : [],
  };
}

async function cargarConfig(): Promise<ReviewConfig> {
  const fila = (await pool.query(`SELECT value FROM app_settings WHERE key = 'review_email'`)).rows[0];
  return leerConfig(fila?.value);
}

export function horaPermitida(ahora: Date): boolean {
  const hora = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Madrid' }).format(ahora));
  return hora >= 10 && hora < 20;
}

/** `estado` es el código HTTP con el que contesta la acción del panel. */
export class OpinionNoPedida extends Error {
  constructor(message: string, readonly estado: number) {
    super(message);
  }
}

export async function pedirOpinion(
  orderId: number,
  opciones: { reenviar?: boolean; config?: ReviewConfig } = {},
): Promise<{ email: string; enviadoEl: string }> {
  const pedido = (await pool.query(
    'SELECT status, shipping_data, created_at, review_email_sent_at FROM orders WHERE id = $1', [orderId])).rows[0];
  if (!pedido) throw new OpinionNoPedida('Pedido no encontrado', 404);
  if (!ENVIADOS.includes(pedido.status)) {
    throw new OpinionNoPedida('Solo se pide opinión de un pedido enviado o completado', 409);
  }

  let datos: { email?: string; firstName?: string } = {};
  try { datos = JSON.parse(pedido.shipping_data || '{}') || {}; } catch { /* sin datos de envío */ }
  const email = String(datos.email || '').trim();
  if (!email) throw new OpinionNoPedida('El pedido no tiene el correo del cliente', 409);

  const config = opciones.config || await cargarConfig();
  if (config.optout.includes(email.toLowerCase())) {
    throw new OpinionNoPedida('Este cliente pidió que no le escribamos', 409);
  }

  // Solo productos con ficha: la de uno descatalogado o duplicado da 404.
  const lineas = (await pool.query(
    `SELECT p.name, p.sku FROM order_items oi JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = $1 AND p.status = 'published' ORDER BY oi.id LIMIT 3`, [orderId])).rows;

  // Se marca antes de enviar (un doble clic o dos pasadas no mandan dos) y se desmarca si falla.
  const marca = await pool.query(
    `UPDATE orders SET review_email_sent_at = NOW()
      WHERE id = $1 AND ($2::boolean OR review_email_sent_at IS NULL)
      RETURNING review_email_sent_at`,
    [orderId, Boolean(opciones.reenviar)]);
  if (!marca.rows.length) throw new OpinionNoPedida('A este cliente ya se le pidió la opinión', 409);

  let fallo: string | null = null;
  try {
    const envio = await sendTemplatedEmail('order-review', email, {
      orderId,
      orderDate: pedido.created_at,
      customerName: String(datos.firstName || ''),
      googleUrl: config.googleUrl || undefined,
      products: lineas.map((l) => ({
        name: String(l.name),
        url: `${BRAND_URL}/producto/${encodeURIComponent(String(l.sku))}#opiniones`,
      })),
    }, { replyTo: 'info@escapesymas.com' });
    if (envio.status !== 'sent') fallo = envio.lastError || envio.status;
  } catch (e) {
    fallo = e instanceof Error ? e.message : String(e);
  }

  if (fallo) {
    await pool.query('UPDATE orders SET review_email_sent_at = $2 WHERE id = $1', [orderId, pedido.review_email_sent_at]);
    console.error(`[OPINIONES] Pedido #${orderId}: no se pudo enviar el correo: ${fallo}`);
    throw new OpinionNoPedida('No se ha podido enviar el correo. Vuelve a intentarlo en unos minutos.', 502);
  }

  console.log(`[OPINIONES] Pedido #${orderId}: correo de opinión enviado al cliente`);
  return { email, enviadoEl: new Date(marca.rows[0].review_email_sent_at).toISOString() };
}

/** Pregunta a DHL por los envíos pendientes de entrega (cada uno, como mucho, cada 3 horas). */
export async function revisarEntregas(
  consultar = consultarEntregaDhl,
  pausa = () => new Promise<void>((r) => setTimeout(r, 5500)),
): Promise<number> {
  if (!process.env.DHL_API_KEY) return 0;
  const pendientes = (await pool.query(
    `SELECT id, status, tracking_number FROM orders
      WHERE delivered_at IS NULL AND status IN ('shipped', 'completed')
        AND COALESCE(tracking_number, '') <> ''
        AND (tracking_number ILIKE 'JJD%' OR tracking_url ~* 'dhl\\.')
        AND created_at > NOW() - INTERVAL '45 days'
        AND (delivery_checked_at IS NULL OR delivery_checked_at < NOW() - INTERVAL '3 hours')
      ORDER BY delivery_checked_at NULLS FIRST, id LIMIT 10`)).rows;

  let entregados = 0;
  for (const [i, pedido] of pendientes.entries()) {
    if (i > 0) await pausa();
    await pool.query('UPDATE orders SET delivery_checked_at = NOW() WHERE id = $1', [pedido.id]);
    const r = await consultar(String(pedido.tracking_number).trim());
    if (!r?.entregado) continue;
    await pool.query('UPDATE orders SET delivered_at = $2 WHERE id = $1 AND delivered_at IS NULL', [pedido.id, r.entregadoEl || new Date()]);
    if (pedido.status === 'shipped') await setOrdersStatus([pedido.id], 'completed', 'DHL (entrega)', 'dhl');
    console.log(`[OPINIONES] Pedido #${pedido.id}: DHL lo da por entregado`);
    entregados++;
  }
  return entregados;
}

export async function enviarOpinionesPendientes(ahora = new Date()): Promise<number> {
  const config = await cargarConfig();
  if (!config.enabled || !horaPermitida(ahora)) return 0;
  // Solo entregas recientes: al activarlo no se escribe a los pedidos antiguos.
  const pendientes = (await pool.query(
    `SELECT id FROM orders
      WHERE review_email_sent_at IS NULL AND status = ANY($2::text[])
        AND delivered_at <= NOW() - make_interval(hours => $1::int)
        AND delivered_at > NOW() - INTERVAL '14 days'
      ORDER BY delivered_at LIMIT 5`, [Math.round(config.delayHours), ENVIADOS])).rows;

  let enviados = 0;
  for (const { id } of pendientes) {
    try {
      await pedirOpinion(id, { config });
      enviados++;
    } catch (e) {
      if (!(e instanceof OpinionNoPedida)) throw e;
    }
  }
  return enviados;
}
