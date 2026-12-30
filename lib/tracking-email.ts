/**
 * Correo de seguimiento al cliente (30/12/2026). Solo sale cuando el administrador pulsa
 * el botón del pedido: nada lo manda solo.
 *
 * Se marca el pedido ANTES de enviar (un doble clic no manda dos correos) y se desmarca si
 * el envío falla. Repetir el mismo número exige `reenviar`; un número nuevo no.
 */
import { pool } from '../db.js';
import { sendTemplatedEmail } from './email.js';

/** `estado` es el código HTTP con el que contesta la acción del panel. */
export class SeguimientoNoEnviado extends Error {
  constructor(message: string, readonly estado: number) {
    super(message);
  }
}

export interface SeguimientoEnviado {
  email: string;
  seguimiento: string;
  enviadoEl: string;
}

/** DHL se reconoce por su enlace o por sus números «JJD…»; si no, no se nombra transportista. */
export function transportistaDe(seguimiento: string, url: string | null): string | undefined {
  if (/^JJD/i.test(seguimiento) || /(^|\/\/|\.)dhl\./i.test(url || '')) return 'DHL';
  return undefined;
}

export async function enviarSeguimientoAlCliente(
  orderId: number,
  opciones: { reenviar?: boolean } = {},
): Promise<SeguimientoEnviado> {
  const pedido = (await pool.query(
    `SELECT status, tracking_number, tracking_url, shipping_data, created_at,
            tracking_email_sent_at, tracking_email_number
       FROM orders WHERE id = $1`, [orderId])).rows[0];
  if (!pedido) throw new SeguimientoNoEnviado('Pedido no encontrado', 404);
  if (pedido.status === 'cancelled' || pedido.status === 'refunded') {
    throw new SeguimientoNoEnviado('El pedido está cancelado o reembolsado: no se avisa de ningún envío', 409);
  }
  const seguimiento = String(pedido.tracking_number || '').trim();
  if (!seguimiento) throw new SeguimientoNoEnviado('El pedido todavía no tiene número de seguimiento', 409);

  let datos: { email?: string; firstName?: string } = {};
  try { datos = JSON.parse(pedido.shipping_data || '{}') || {}; } catch { /* sin datos de envío */ }
  const email = String(datos.email || '').trim();
  if (!email) throw new SeguimientoNoEnviado('El pedido no tiene el correo del cliente', 409);

  const marca = await pool.query(
    `UPDATE orders SET tracking_email_sent_at = NOW(), tracking_email_number = $2
      WHERE id = $1 AND ($3::boolean OR tracking_email_number IS DISTINCT FROM $2)
      RETURNING tracking_email_sent_at`,
    [orderId, seguimiento, Boolean(opciones.reenviar)]);
  if (!marca.rows.length) {
    throw new SeguimientoNoEnviado('Este número de seguimiento ya se le envió al cliente', 409);
  }

  let fallo: string | null = null;
  try {
    const url = pedido.tracking_url
      || `https://www.google.com/search?q=${encodeURIComponent(`seguimiento ${seguimiento}`)}`;
    // Sale desde web@, que nadie lee: si el cliente responde, que llegue a info@.
    const envio = await sendTemplatedEmail('order-shipped', email, {
      orderId,
      orderDate: pedido.created_at,
      customerName: String(datos.firstName || ''),
      trackingNumber: seguimiento,
      trackingUrl: url,
      carrier: transportistaDe(seguimiento, pedido.tracking_url),
    }, { replyTo: 'info@escapesymas.com' });
    if (envio.status !== 'sent') fallo = envio.lastError || envio.status;
  } catch (e) {
    fallo = e instanceof Error ? e.message : String(e);
  }

  if (fallo) {
    await pool.query(
      'UPDATE orders SET tracking_email_sent_at = $2, tracking_email_number = $3 WHERE id = $1',
      [orderId, pedido.tracking_email_sent_at, pedido.tracking_email_number]);
    console.error(`[SEGUIMIENTO] Pedido #${orderId}: no se pudo enviar el correo: ${fallo}`);
    throw new SeguimientoNoEnviado('No se ha podido enviar el correo. Vuelve a intentarlo en unos minutos.', 502);
  }

  console.log(`[SEGUIMIENTO] Pedido #${orderId}: correo de seguimiento enviado al cliente`);
  return { email, seguimiento, enviadoEl: new Date(marca.rows[0].tracking_email_sent_at).toISOString() };
}
