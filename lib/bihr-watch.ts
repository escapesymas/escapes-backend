/**
 * Vigilancia de lo que está en manos de Bihr (API v3) y de lo que se ha quedado
 * pagado sin pedir al proveedor (26/12/2026).
 *
 *  - `vigilarPeticionesBihr()`: cada 10 minutos pregunta a Bihr cómo van las
 *    peticiones en cola. Si Bihr cancela o falla una, o el carrito se queda sin
 *    modo de entrega, el pedido queda marcado como «Error en Bihr» y salta un
 *    aviso al móvil del administrador. Antes esto solo se veía si alguien abría
 *    el pedido y pulsaba «Verificar carrito».
 *  - `avisarPagadosSinEnviar()`: como mucho una vez al día, avisa de los pedidos
 *    que están cobrados y siguen sin pedir a Bihr (el #151 estuvo dos días así).
 *
 * Hacia Bihr solo se lee: aquí nunca se crea un carrito ni se confirma un pedido.
 * Todo se apaga con la variable `BIHR_WATCH_DISABLED=true`.
 */
import { pool } from '../db.js';
import { isStaging } from './app-env.js';

/** Bihr limita a 1 llamada por segundo en algunos endpoints: se espera entre pedido y pedido. */
const PAUSA_ENTRE_PEDIDOS_MS = 1200;
/** Un pedido recién pagado no se avisa hasta que han pasado dos horas. */
const HORAS_ANTES_DE_AVISAR = 2;
/** Solo se avisa de pedidos de la última semana (los antiguos se dan por vistos). */
const DIAS_DE_ANTIGUEDAD_MAXIMA = 7;

let vigilando = false;

const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

function apagado(): boolean {
  return process.env.BIHR_WATCH_DISABLED === 'true';
}

/** Lo que contesta Bihr al preguntar por una petición y por su carrito (solo lo que se usa aquí). */
export interface PeticionBihr {
  status?: string;
  cartId?: string;
  orderId?: string;
  errorMessage?: string;
}
export interface CarritoBihr {
  code?: string;
  status?: string;
  deliveryCost?: number;
  totalPrice?: number;
  deliveryModePerShippingPoint?: Record<string, unknown>;
}

/** El carrito de una petición: el que trae la petición, el que ya tenía el pedido o el que aparece en el mensaje de error. */
export function cartIdDe(peticion: PeticionBihr | null | undefined, previo?: string | null): string {
  const directo = peticion?.cartId || previo || '';
  if (directo) return directo;
  const parcial = /Cart \[([0-9]+)\]/i.exec(peticion?.errorMessage || '');
  return parcial ? parcial[1] : '';
}

export interface Diagnostico {
  /** Bihr todavía no ha terminado con la petición: no hay que tocar nada. */
  enCurso: boolean;
  cancelada: boolean;
  modoEntregaOk: boolean;
  /** Hay que marcar el pedido como «Error en Bihr» y avisar. */
  problema: boolean;
  motivo: string | null;
}

/**
 * Qué pasa con una petición de Bihr según su estado y su carrito. Es una función
 * pura (sin Bihr ni base de datos) porque es la que decide si un pedido se marca
 * como error y salta el aviso: conviene poder probarla.
 */
export function diagnosticarPeticion(
  peticion: PeticionBihr | null | undefined,
  carrito: CarritoBihr | null | undefined,
  cartId: string
): Diagnostico {
  const estado = String(peticion?.status || '');
  const mensaje = peticion?.errorMessage || null;
  const enCurso = /^(queued|processing)$/i.test(estado);
  const modoEntregaOk = Boolean(
    carrito?.deliveryModePerShippingPoint && Object.keys(carrito.deliveryModePerShippingPoint).length > 0
  );
  const cancelada = /cancel|fail|error/i.test(estado) || /cancel/i.test(String(carrito?.status || ''));
  // Según el manual de Bihr, «Cancelled» es «carrito parcialmente listo» (el 28/12/2026 el #153 acabó con modo
  // de entrega tras un «Cancelled»): si el carrito existe, no está cancelado él y ya tiene modo de entrega, no es
  // un error. «Failed» sí lo es siempre.
  const fallida = /fail|error/i.test(estado);
  const carritoCancelado = /cancel/i.test(String(carrito?.status || ''));
  const utilizable = Boolean(carrito) && modoEntregaOk && !fallida && !carritoCancelado;
  const motivo = utilizable
    ? null
    : cancelada
      ? (mensaje || 'Bihr ha cancelado la petición')
      : !carrito
        ? (cartId ? `El carrito ${cartId} ya no existe en Bihr` : 'Bihr no ha creado ningún carrito para este pedido')
        : !modoEntregaOk
          ? `El carrito ${carrito?.code || cartId} se ha quedado sin modo de entrega`
          : null;
  return { enCurso, cancelada, modoEntregaOk, problema: !enCurso && !utilizable, motivo };
}

export interface ResultadoVigilancia {
  revisados: number;
  errores: number;
  ordenados: number;
  fallos: number;
}

/**
 * Consulta las peticiones de Bihr que siguen en curso y anota cómo han acabado.
 * Solo actúa cuando Bihr ha terminado (Finished, Cancelled o Failed): mientras
 * está «Queued» o «Processing» no toca nada.
 */
export async function vigilarPeticionesBihr(): Promise<ResultadoVigilancia> {
  const res: ResultadoVigilancia = { revisados: 0, errores: 0, ordenados: 0, fallos: 0 };
  if (apagado() || isStaging() || vigilando) return res;
  vigilando = true;
  try {
    const { getBihrV3Request, getBihrV3CartSafe } = await import('./bihr-v3.js');
    const pendientes = await pool.query(
      `SELECT id, bihr_request_id, bihr_cart_id
         FROM orders
        WHERE dropshipping_status = 'pending_bihr'
          AND bihr_request_id IS NOT NULL AND bihr_request_id <> ''
        ORDER BY id`
    );

    for (const o of pendientes.rows) {
      res.revisados++;
      try {
        const peticion = await getBihrV3Request(o.bihr_request_id);
        const cartId = cartIdDe(peticion, o.bihr_cart_id);
        const carrito = cartId ? await getBihrV3CartSafe(cartId) : null;
        const diag = diagnosticarPeticion(peticion, carrito, cartId);
        // Bihr todavía no ha terminado: no se toca nada.
        if (diag.enCurso) continue;

        const mensaje = peticion?.errorMessage || null;
        // Bihr devuelve los importes en euros; en la base van en céntimos.
        const deliveryCost = carrito?.deliveryCost != null ? Math.round(Number(carrito.deliveryCost) * 100) : null;
        const total = carrito?.totalPrice != null ? Math.round(Number(carrito.totalPrice) * 100) : null;

        if (peticion?.orderId) {
          // Bihr ya lo convirtió en pedido: se anota por si la confirmación no llegó a guardarse.
          await pool.query(
            `UPDATE orders
                SET bihr_order_id = $1, bihr_cart_id = COALESCE($2, bihr_cart_id), bihr_cart_status = $3,
                    bihr_message = $4, bihr_delivery_mode_ok = $5, dropshipping_status = 'ordered'
              WHERE id = $6`,
            [peticion.orderId, carrito?.code || cartId || null, carrito?.status || peticion?.status || null, mensaje, diag.modoEntregaOk, o.id]
          );
          res.ordenados++;
          continue;
        }

        if (diag.problema) {
          const motivo = diag.motivo || 'Bihr no ha podido preparar el pedido';
          await pool.query(
            `UPDATE orders
                SET bihr_cart_id = $1, bihr_cart_status = $2, bihr_delivery_cost = $3, bihr_total = $4,
                    bihr_message = $5, bihr_delivery_mode_ok = FALSE, dropshipping_status = 'error'
              WHERE id = $6`,
            [carrito?.code || cartId || null, carrito?.status || peticion?.status || null, deliveryCost, total, mensaje || motivo, o.id]
          );
          await avisarIncidencia(o.id, diag.cancelada ? 'cancelled' : 'error', motivo);
          res.errores++;
        } else {
          // Todo en orden: se anotan los datos del carrito por si han cambiado.
          await pool.query(
            `UPDATE orders
                SET bihr_cart_id = $1, bihr_cart_status = $2, bihr_delivery_cost = $3, bihr_total = $4,
                    bihr_message = $5, bihr_delivery_mode_ok = TRUE
              WHERE id = $6`,
            [carrito?.code || cartId, carrito?.status || peticion?.status || null, deliveryCost, total, mensaje, o.id]
          );
        }
      } catch (e: any) {
        res.fallos++;
        console.error(`[BIHR WATCH] pedido ${o.id}:`, e?.message || e);
      }
      await espera(PAUSA_ENTRE_PEDIDOS_MS);
    }
  } finally {
    vigilando = false;
  }
  if (res.errores || res.ordenados || res.fallos) {
    console.log(`[BIHR WATCH] ${res.revisados} revisados · ${res.errores} con error · ${res.ordenados} ya pedidos por Bihr · ${res.fallos} fallos`);
  }
  return res;
}

async function avisarIncidencia(orderId: number, status: 'cancelled' | 'error', motivo: string): Promise<void> {
  try {
    const { notifyDropshippingStatus } = await import('../pushService.js');
    await notifyDropshippingStatus({ orderId, status, motivo });
  } catch (e: any) {
    console.error('[BIHR WATCH] no se pudo avisar:', e?.message || e);
  }
}

/**
 * Avisa (como mucho una vez al día) de los pedidos cobrados que siguen sin pedir
 * a Bihr. Devuelve cuántos se han avisado.
 */
export async function avisarPagadosSinEnviar(): Promise<number> {
  if (apagado() || isStaging()) return 0;
  // El servidor va en UTC: basta la fecha del día para no repetir el aviso.
  const hoy = new Date().toISOString().slice(0, 10);
  const ya = await pool
    .query(`SELECT value FROM app_settings WHERE key = 'aviso_pagados_sin_bihr' LIMIT 1`)
    .catch(() => ({ rows: [] as any[] }));
  if (String(ya.rows[0]?.value || '') === hoy) return 0;

  const r = await pool.query(
    `SELECT id, total
       FROM orders
      WHERE dropshipping_status = 'not_sent'
        AND (paid_at IS NOT NULL OR status IN ('paid', 'processing', 'shipped', 'completed'))
        AND status NOT IN ('cancelled', 'refunded', 'partially_refunded')
        AND created_at >= NOW() - ($1::int * INTERVAL '1 day')
        AND COALESCE(paid_at, created_at) <= NOW() - ($2::int * INTERVAL '1 hour')
      ORDER BY id`,
    [DIAS_DE_ANTIGUEDAD_MAXIMA, HORAS_ANTES_DE_AVISAR]
  );

  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ('aviso_pagados_sin_bihr', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(hoy)]
  );

  if (!r.rows.length) return 0;
  try {
    const { notifyPagadosSinBihr } = await import('../pushService.js');
    await notifyPagadosSinBihr(r.rows.map((o: any) => ({ id: Number(o.id), total: Number(o.total) || 0 })));
  } catch (e: any) {
    console.error('[BIHR SIN ENVIAR] no se pudo avisar:', e?.message || e);
  }
  console.log(`[BIHR SIN ENVIAR] aviso de ${r.rows.length} pedido(s) pagado(s) sin pedir a Bihr: ${r.rows.map((o: any) => '#' + o.id).join(', ')}`);
  return r.rows.length;
}
