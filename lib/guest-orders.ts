/**
 * Un pedido creado sin cuenta (p. ej. una oferta nuestra) pasa a la cuenta de su dueño cuando
 * este entra con ese mismo correo YA CONFIRMADO: así puede pagarlo desde «Mis pedidos».
 * Solo pedidos sin pagar. Sin confirmar el correo no se toca nada: cualquiera podría
 * registrarse con el correo de otro.
 */
import { pool } from '../db.js';

export async function reclamarPedidosSinPagar(userId: number): Promise<number> {
  const r = await pool.query(
    `UPDATE orders o SET user_id = u.id
       FROM users u
      WHERE u.id = $1 AND u.email_verified IS TRUE
        AND o.user_id IS NULL AND o.paid_at IS NULL AND o.status IN ('pending', 'payment_failed')
        AND lower(trim(CASE WHEN o.shipping_data LIKE '{%' THEN o.shipping_data::json->>'email' END)) = lower(trim(u.email))`,
    [userId],
  );
  return r.rowCount ?? 0;
}
