/**
 * Pedidos de Bihr sincronizados (28/12/2026).
 *
 * El panel enseña cada pedido tal como lo tiene Bihr, no solo lo que guardamos al
 * confirmarlo: se pregunta a `GET /api/v3/Orders/{orderId}` y se guarda una copia en
 * `bihr_orders` (migración 071). Un trabajo (`bihr-pedidos-sync`, cada 15 min) la
 * refresca y el botón «Sincronizar ahora» del panel lo hace al momento.
 *
 * Límite de la API: Bihr no tiene ningún endpoint para LISTAR pedidos, solo para
 * consultar uno por su número. Por eso solo se sincronizan los pedidos que hace este
 * panel (`orders.bihr_order_id`); lo que se compre a mano en mybihr.com no aparece.
 *
 * Envíos (29/12/2026): el seguimiento sale de `lib/bihr-envios.ts` (API v2.1). Cuando
 * Bihr lo publica, el pedido de la tienda pasa solo a «Enviado». Al cliente no se le
 * escribe desde aquí.
 *
 * Hacia Bihr solo se lee: aquí nunca se crea un carrito ni se confirma un pedido.
 * Se apaga con `BIHR_WATCH_DISABLED=true` (como la vigilancia).
 */
import { pool } from '../db.js';
import { isStaging } from './app-env.js';
import { pedirEnviosBihr, type ResumenEnvios } from './bihr-envios.js';

const PAUSA_MS = 1200; // Bihr limita a ~1 llamada por segundo
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));
let sincronizando = false;

/** Los códigos de estado que se han visto, en cristiano. El resto se enseña tal cual los da Bihr. */
const ESTADOS: Record<string, string> = {
  ORDER_RECEIVED_AT_ERP: 'Recibido por Bihr (en tramitación)',
  ORDER_CREATED_AT_ERP: 'Registrado en el sistema de Bihr (pedido creado)',
  CREATED: 'Creado en Bihr',
};
export function estadoBihrLegible(codigo: string | null | undefined): string {
  const c = String(codigo || '').trim();
  return c ? ESTADOS[c] || c : 'Sin estado';
}

const aCentimos = (v: unknown): number | null =>
  v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Math.round(Number(v) * 100);

/** La respuesta de Bihr puede ser un pedido o una lista (un carrito puede dar varios pedidos). */
export function resumirPedidoBihr(respuesta: any) {
  const lista: any[] = (Array.isArray(respuesta) ? respuesta : [respuesta]).filter(Boolean);
  const p = lista[0] || {};
  const entregas = lista.flatMap((x) => (Array.isArray(x.deliveryOrders) ? x.deliveryOrders : []));
  const lineas = lista.flatMap((x) => (Array.isArray(x.entries) ? x.entries : []));
  return {
    estado: p.status ? String(p.status) : null,
    referencia: p.customerReference ? String(p.customerReference) : null,
    creado: p.created ? String(p.created) : null,
    envioCents: lista.reduce((s, x) => s + (aCentimos(x.deliveryCost) || 0), 0) || aCentimos(p.deliveryCost),
    totalCents: lista.reduce((s, x) => s + (aCentimos(x.totalPrice) || 0), 0) || aCentimos(p.totalPrice),
    lineas,
    entregas,
    direccion: p.deliveryAddress || null,
    pedidos: lista.length,
  };
}

/**
 * Lleva el envío que dice Bihr al pedido de la tienda: seguimiento y estado «Enviado».
 * Devuelve true solo si es una novedad. Un pedido cancelado o reembolsado conserva su estado.
 */
export async function aplicarEnvioAlPedido(
  orderId: number,
  envio: ResumenEnvios,
  autor: { actor: string; origen: 'bihr' | 'panel' } = { actor: 'Bihr', origen: 'bihr' },
): Promise<boolean> {
  if (!envio.enviado) return false;
  const seguimiento = envio.seguimiento?.slice(0, 255) || null;
  const url = envio.url?.slice(0, 500) || null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // El historial del pedido anota quién trajo el cambio (trigger de la migración 053).
    await client.query(`SELECT set_config('app.actor', $1, true), set_config('app.source', $2, true)`,
      [autor.actor.slice(0, 120), autor.origen]);
    const antes = await client.query(
      'SELECT dropshipping_status, tracking_number FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const previo = antes.rows[0];
    if (!previo) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `UPDATE orders
          SET dropshipping_status = 'shipped',
              tracking_number = COALESCE($2, tracking_number),
              tracking_url = COALESCE($3, tracking_url),
              status = CASE WHEN status IN ('paid', 'processing') THEN 'shipped' ELSE status END
        WHERE id = $1`,
      [orderId, seguimiento, url]);
    await client.query('COMMIT');
    return previo.dropshipping_status !== 'shipped' || Boolean(seguimiento && previo.tracking_number !== seguimiento);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Seguimiento escrito a mano en el panel: la API de Bihr no siempre publica la salida
 * (29/12/2026: #151 y #153 con DHL en mybihr.com y la API sin entregas).
 */
export async function anotarSeguimientoManual(
  orderId: number,
  dato: { seguimiento: string; url: string | null },
  actor: string,
): Promise<boolean> {
  const envio = { seguimiento: dato.seguimiento, url: dato.url, transportista: null, fechaSalida: null };
  const novedad = await aplicarEnvioAlPedido(
    orderId, { envios: [envio], enviado: true, seguimiento: dato.seguimiento, url: dato.url }, { actor, origen: 'panel' });
  await pool.query('UPDATE bihr_orders SET shipments = $2::jsonb WHERE order_id = $1', [orderId, JSON.stringify([envio])]);
  return novedad;
}

/** Los envíos de un pedido: los pide a Bihr, los guarda y los lleva al pedido de la tienda. */
async function sincronizarEnvios(bihrOrderId: string, orderId?: number | null): Promise<boolean> {
  const peticion = orderId
    ? (await pool.query('SELECT bihr_request_id FROM orders WHERE id = $1', [orderId])).rows[0]?.bihr_request_id
    : null;
  const envio = await pedirEnviosBihr(peticion || bihrOrderId);
  // Una respuesta vacía no borra lo que ya había (puede ser un seguimiento puesto a mano).
  if (envio.envios.length) {
    await pool.query('UPDATE bihr_orders SET shipments = $2::jsonb WHERE bihr_order_id = $1',
      [bihrOrderId, JSON.stringify(envio.envios)]);
  }
  if (!orderId) return false;
  const novedad = await aplicarEnvioAlPedido(orderId, envio);
  if (novedad) {
    try {
      const { notifyDropshippingStatus } = await import('../pushService.js');
      await notifyDropshippingStatus({ orderId, status: 'shipped', trackingNumber: envio.seguimiento || undefined });
    } catch (e: any) {
      console.error('[BIHR PEDIDOS] no se pudo avisar del envío:', e?.message || e);
    }
  }
  return novedad;
}

/** Pregunta a Bihr por un pedido y guarda la copia. Devuelve el estado de Bihr. */
export async function sincronizarPedidoBihr(bihrOrderId: string, orderId?: number | null): Promise<{ estado: string | null; cambio: boolean }> {
  const { getBihrV3Order } = await import('./bihr-v3.js');
  try {
    const respuesta = await getBihrV3Order(bihrOrderId);
    const r = resumirPedidoBihr(respuesta);
    const previo = await pool.query('SELECT bihr_status FROM bihr_orders WHERE bihr_order_id = $1', [bihrOrderId]);
    let cambio = previo.rows.length === 0 || previo.rows[0].bihr_status !== r.estado;
    await pool.query(
      `INSERT INTO bihr_orders (bihr_order_id, order_id, bihr_status, customer_reference, bihr_created_at,
                                delivery_cost_cents, total_cents, entries, delivery_orders, delivery_address, raw,
                                last_synced_at, last_status_change_at, last_error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb, now(), now(), NULL)
       ON CONFLICT (bihr_order_id) DO UPDATE SET
         order_id = COALESCE(EXCLUDED.order_id, bihr_orders.order_id),
         bihr_status = EXCLUDED.bihr_status, customer_reference = EXCLUDED.customer_reference,
         bihr_created_at = EXCLUDED.bihr_created_at, delivery_cost_cents = EXCLUDED.delivery_cost_cents,
         total_cents = EXCLUDED.total_cents, entries = EXCLUDED.entries, delivery_orders = EXCLUDED.delivery_orders,
         delivery_address = EXCLUDED.delivery_address, raw = EXCLUDED.raw,
         last_synced_at = now(), last_error = NULL,
         last_status_change_at = CASE WHEN bihr_orders.bihr_status IS DISTINCT FROM EXCLUDED.bihr_status
                                      THEN now() ELSE bihr_orders.last_status_change_at END`,
      [
        bihrOrderId, orderId ?? null, r.estado, r.referencia, r.creado ? new Date(r.creado) : null,
        r.envioCents, r.totalCents, JSON.stringify(r.lineas), JSON.stringify(r.entregas),
        JSON.stringify(r.direccion), JSON.stringify(respuesta ?? null),
      ]
    );
    await espera(PAUSA_MS);
    // Si falla la consulta de envíos, la copia del pedido ya guardada sigue siendo buena.
    try {
      if (await sincronizarEnvios(bihrOrderId, orderId)) cambio = true;
    } catch (e: any) {
      console.error(`[BIHR PEDIDOS] envíos de ${bihrOrderId}:`, e?.message || e);
    }
    return { estado: r.estado, cambio };
  } catch (e: any) {
    // Se anota el fallo sin perder la última copia buena.
    await pool.query(
      `INSERT INTO bihr_orders (bihr_order_id, order_id, last_synced_at, last_error)
       VALUES ($1,$2, now(), $3)
       ON CONFLICT (bihr_order_id) DO UPDATE SET last_synced_at = now(), last_error = EXCLUDED.last_error`,
      [bihrOrderId, orderId ?? null, String(e?.message || e).slice(0, 400)]
    ).catch(() => {});
    throw e;
  }
}

export interface ResultadoSync { revisados: number; cambios: number; fallos: number }

/**
 * Sincroniza todos los pedidos confirmados en Bihr (los de los últimos 120 días).
 * Con `soloUno` solo ese. Nunca dos pasadas a la vez.
 */
export async function sincronizarPedidosBihr(soloUno?: string): Promise<ResultadoSync> {
  const res: ResultadoSync = { revisados: 0, cambios: 0, fallos: 0 };
  if (process.env.BIHR_WATCH_DISABLED === 'true' || isStaging() || sincronizando) return res;
  sincronizando = true;
  try {
    const q = soloUno
      ? await pool.query(`SELECT id, bihr_order_id FROM orders WHERE bihr_order_id = $1`, [soloUno])
      : await pool.query(
          `SELECT id, bihr_order_id FROM orders
            WHERE coalesce(bihr_order_id,'') <> '' AND created_at >= now() - interval '120 days'
            ORDER BY id DESC LIMIT 60`
        );
    for (const o of q.rows) {
      res.revisados++;
      try {
        const r = await sincronizarPedidoBihr(o.bihr_order_id, o.id);
        if (r.cambio) res.cambios++;
      } catch (e: any) {
        res.fallos++;
        console.error(`[BIHR PEDIDOS] ${o.bihr_order_id}:`, e?.message || e);
      }
      await espera(PAUSA_MS);
    }
  } finally {
    sincronizando = false;
  }
  return res;
}
