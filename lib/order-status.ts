/**
 * Cambio de estado de pedidos hecho a mano desde el panel.
 *
 * Lo hace dentro de una transacción que antes anota quién lo pide y desde dónde (`app.actor` / `app.source`):
 * el trigger `orders_status_log` (migración 053) lo recoge y lo guarda en `order_status_log`.
 * Así el detalle del pedido puede decir «lo cambió X a las HH:MM» sin tener que mirar los registros del servidor.
 */
import { pool } from '../db.js';

export type StatusChangeSource = 'panel' | 'lote' | 'dhl';

/** Cambia el estado de uno o varios pedidos y devuelve cuántos ha tocado. Ignora ids no válidos. */
export async function setOrdersStatus(
  orderIds: number[],
  status: string,
  actor: string,
  source: StatusChangeSource,
): Promise<number> {
  const ids = [...new Set(orderIds.filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) return 0;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // true = solo durante esta transacción: no se queda pegado a la conexión del pool.
    await client.query(`SELECT set_config('app.actor', $1, true), set_config('app.source', $2, true)`, [String(actor || '').slice(0, 120), source]);
    const r = await client.query('UPDATE orders SET status = $1 WHERE id = ANY($2::int[])', [status, ids]);
    await client.query('COMMIT');
    return r.rowCount ?? 0;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
