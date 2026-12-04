/**
 * Mensajes del pedido entre la tienda y el cliente (tabla order_notes).
 *
 * Desde el panel, una nota marcada «para el cliente» (is_customer_note) se le
 * envía por correo y además aparece en «Mis pedidos» de su cuenta, donde puede
 * contestar (from_customer). Las notas internas nunca salen de aquí: el cliente
 * solo ve las suyas y las que se le enviaron.
 */
import { pool } from '../db.js';

export const ORDER_MESSAGE_MIN = 2;
export const ORDER_MESSAGE_MAX = 2000;

export interface OrderMessageRow {
  id: number;
  order_id: number;
  note: string;
  from_customer: boolean;
  created_at: string | Date;
}

/** Hilo de cada pedido, del más antiguo al más reciente (sin notas internas). */
export async function orderMessagesByOrder(orderIds: number[]): Promise<Map<number, OrderMessageRow[]>> {
  const map = new Map<number, OrderMessageRow[]>();
  if (!orderIds.length) return map;
  const r = await pool.query(
    `SELECT id, order_id, note, from_customer, created_at
       FROM order_notes
      WHERE order_id = ANY($1) AND (is_customer_note OR from_customer)
      ORDER BY created_at, id`, [orderIds]);
  for (const row of r.rows) {
    const list = map.get(row.order_id) || [];
    list.push(row);
    map.set(row.order_id, list);
  }
  return map;
}

/** Lo que ve el cliente de cada mensaje (sin quién lo escribió en la tienda). */
export function orderMessageView(m: OrderMessageRow) {
  return {
    id: m.id,
    from: m.from_customer ? 'customer' as const : 'shop' as const,
    text: m.note,
    createdAt: m.created_at,
  };
}

/**
 * El cliente solo contesta a un hilo que abrió la tienda: así no se convierte en
 * otro canal de consultas (para eso están el chat y el formulario de contacto).
 */
export function canReplyToOrder(messages: Array<{ from_customer: boolean }>): boolean {
  return messages.some((m) => !m.from_customer);
}

/** Texto del cliente limpio, o el error que se le enseña. */
export function cleanOrderMessage(raw: unknown): { text: string } | { error: string } {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (text.length < ORDER_MESSAGE_MIN) return { error: 'Escribe tu mensaje.' };
  if (text.length > ORDER_MESSAGE_MAX) return { error: `El mensaje es demasiado largo (máximo ${ORDER_MESSAGE_MAX} caracteres).` };
  return { text };
}
