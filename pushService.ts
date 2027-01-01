/**
 * Avisos del panel de administración en el móvil (Web Push) y su historial.
 *
 * Cada aviso se guarda en admin_notifications (el admin lo ve en su centro de
 * notificaciones aunque el push no llegue) y se envía a las suscripciones de
 * administradores que tengan activada su categoría. Al pulsarlo, el admin abre
 * la pestaña y el pedido correspondientes (url `/?tab=…&order=…`).
 */
import webPush from 'web-push';
import { db, pool } from './db.js';
import { sql } from 'drizzle-orm';
import { pushToUser, pushToAdmins } from './lib/agent-stream.js';
import { createVisitorGuard, cleanText, cleanNumber, MAX_TRACKED_SESSIONS } from './lib/visitor-guard.js';
import { isStaging } from './lib/app-env.js';

// Claves VAPID. Las de respaldo son las que tiene ya registradas el iPhone del
// administrador; si se configuran en el entorno, habrá que volver a activar
// los avisos en cada dispositivo.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BLwPrhtaKSOg1opTzFI8erHC8kKksUfVoI7IdUHF9240M8D-vVs4ClfjRa1w-WPrMyzg1BLzNmSZHlPnsOu6nFI';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || 'GRBdcL4m7pQRvDkQbwkILTFalnVn8wTupTzNTxj3XL8';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:info@escapesymas.com';

// Entorno de pruebas: claves VAPID efímeras (nunca las reales, así ningún dispositivo registrado en producción puede recibir nada de aquí).
const STAGING_VAPID = isStaging() ? webPush.generateVAPIDKeys() : null;
webPush.setVapidDetails(VAPID_SUBJECT, STAGING_VAPID?.publicKey ?? VAPID_PUBLIC_KEY, STAGING_VAPID?.privateKey ?? VAPID_PRIVATE_KEY);

export function getVapidPublicKey() {
  return STAGING_VAPID?.publicKey ?? VAPID_PUBLIC_KEY;
}

/** Categorías de aviso, con su texto para la pantalla de preferencias. */
export const NOTIFICATION_CATEGORIES = [
  { key: 'new_order', label: 'Pedidos pagados', description: 'Cada pedido cobrado, con importe y productos', urgent: true },
  { key: 'payment_failed', label: 'Pagos con problemas', description: 'Pagos rechazados o con importe distinto al del pedido', urgent: true },
  { key: 'refund', label: 'Reembolsos', description: 'Solicitudes de los clientes y reembolsos realizados', urgent: true },
  { key: 'order_message', label: 'Mensajes de pedidos', description: 'Respuestas de los clientes a las notas de su pedido, desde su cuenta', urgent: true },
  { key: 'task_reminder', label: 'Recordatorios de tareas', description: 'Avisos de las tareas que tocan por fecha y hora', urgent: true },
  { key: 'dropshipping_status', label: 'Envíos con Bihr', description: 'Pedidos enviados a Bihr, enviados por Bihr e incidencias', urgent: false },
  { key: 'chat', label: 'Chat con clientes', description: 'Clientes que piden hablar con un asesor y sus mensajes', urgent: true },
  { key: 'customer_mail', label: 'Correos de clientes', description: 'Cuando un cliente escribe o contesta a info@ (los del formulario van en «Mensajes de contacto»)', urgent: true },
  { key: 'contact', label: 'Mensajes de contacto', description: 'Consultas desde el formulario de la web', urgent: true },
  { key: 'warranty', label: 'Garantías', description: 'Nuevas solicitudes de garantía', urgent: true },
  { key: 'review', label: 'Reseñas', description: 'Opiniones nuevas de productos', urgent: false },
  { key: 'abandoned_cart', label: 'Carritos abandonados', description: 'Clientes que dejan productos sin comprar', urgent: false },
  { key: 'new_user', label: 'Clientes', description: 'Altas y bajas de cuentas', urgent: false },
  { key: 'visitor_entry', label: 'Nuevos visitantes', description: 'Entrada de un nuevo visitante real a la tienda', urgent: false },
  { key: 'visitor_activity', label: 'Avance de visitantes', description: 'Visitante explorando productos, navegando o avanzando en la tienda', urgent: false },
  { key: 'visitor_leave', label: 'Abandono de visitantes', description: 'Avisa cuando un visitante sale de la tienda o finaliza su sesión', urgent: false },
  { key: 'system', label: 'Sistema', description: 'Sincronizaciones con Bihr y correos que no se han podido enviar', urgent: false },
  { key: 'email_sent', label: 'Correos enviados', description: 'Cada correo que la web envía a un cliente (confirmaciones, pedidos, avisos…)', urgent: false },
  { key: 'daily_summary', label: 'Resumen diario', description: 'Ventas, reembolsos y pendientes del día a las 21:00', urgent: false },
  { key: 'social_content', label: 'Contenido TikTok', description: 'Avisa cuando toca publicar y el contenido ya está preparado', urgent: true },
] as const;

export type NotificationCategory = typeof NOTIFICATION_CATEGORIES[number]['key'];
export type NotificationPreferences = Record<NotificationCategory, boolean>;

export const DEFAULT_PREFERENCES = Object.fromEntries(
  NOTIFICATION_CATEGORIES.map((c) => [c.key, true]),
) as NotificationPreferences;

/** Asegura la tabla push_subscriptions (heredada; el historial va por migración). */
export async function initPushTable() {
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id SERIAL PRIMARY KEY,
        user_id INT,
        endpoint TEXT UNIQUE NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        preferences JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS preferences JSONB DEFAULT '{}'::jsonb;
    `);
  } catch (err) {
    console.error('[PUSH TABLE INIT ERROR]:', err);
  }
}

initPushTable();

export interface PushSubscriptionPayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

/** Guarda o actualiza la suscripción de un administrador. */
export async function saveSubscription(userId: number | null, sub: PushSubscriptionPayload) {
  if (!sub || !sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw new Error('Suscripción inválida');
  }
  if (!/^https:\/\//.test(sub.endpoint)) throw new Error('Suscripción inválida');

  await db.execute(sql`
    INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
    VALUES (${userId}, ${sub.endpoint}, ${sub.keys.p256dh}, ${sub.keys.auth})
    ON CONFLICT (endpoint)
    DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth;
  `);
}

export async function removeSubscription(endpoint: string) {
  await db.execute(sql`DELETE FROM push_subscriptions WHERE endpoint = ${endpoint}`);
}

export async function updatePreferences(endpoint: string | null | undefined, prefs: Partial<NotificationPreferences>, userId?: number) {
  // Solo se guardan claves conocidas y valores booleanos.
  const clean: Record<string, boolean> = {};
  for (const c of NOTIFICATION_CATEGORIES) {
    if (typeof (prefs as any)?.[c.key] === 'boolean') clean[c.key] = (prefs as any)[c.key];
  }
  const cleanJson = JSON.stringify(clean);
  if (userId) {
    await db.execute(sql`
      UPDATE push_subscriptions
      SET preferences = COALESCE(preferences, '{}'::jsonb) || ${cleanJson}::jsonb
      WHERE user_id = ${userId};
    `);
  } else if (endpoint) {
    await db.execute(sql`
      UPDATE push_subscriptions
      SET preferences = COALESCE(preferences, '{}'::jsonb) || ${cleanJson}::jsonb
      WHERE endpoint = ${endpoint};
    `);
  }
}

export async function getUserPreferences(userId: number): Promise<NotificationPreferences> {
  const res = await pool.query(`SELECT preferences FROM push_subscriptions WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [userId]);
  const row = res.rows[0];
  return { ...DEFAULT_PREFERENCES, ...(row?.preferences || {}) };
}

export async function getDisabledCategoriesForUser(userId: number): Promise<string[]> {
  const prefs = await getUserPreferences(userId);
  return Object.keys(prefs).filter((key) => (prefs as any)[key] === false);
}

export async function getSubscriptionPreferences(endpoint: string): Promise<NotificationPreferences> {
  const res = await db.execute(sql`SELECT preferences FROM push_subscriptions WHERE endpoint = ${endpoint}`);
  const row = res.rows[0] as any;
  return { ...DEFAULT_PREFERENCES, ...(row?.preferences || {}) };
}

/** Enlace del panel: pestaña y, si hay, pedido a abrir. */
export function adminUrl(tab: string, params: Record<string, string | number | null | undefined> = {}): string {
  const q = new URLSearchParams({ tab });
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') q.set(k, String(v));
  return `/?${q.toString()}`;
}

export interface AdminNotification {
  title: string;
  body: string;
  url?: string;
  category?: NotificationCategory;
  data?: Record<string, unknown>;
  /** Agrupa avisos del mismo asunto en el móvil (el nuevo sustituye al anterior). */
  tag?: string;
}

/**
 * Guarda el aviso en el historial y lo envía a los móviles de los
 * administradores que tengan su categoría activada. Nunca lanza.
 */
export async function sendNotificationToAll(payload: AdminNotification) {
  const category: NotificationCategory = payload.category || 'system';
  const url = payload.url || adminUrl('notifications');

  try {
    // 1. Consultar administradores y sus preferencias
    const res = await pool.query(
      `SELECT s.endpoint, s.p256dh, s.auth, s.preferences
         FROM push_subscriptions s JOIN users u ON u.id = s.user_id
        WHERE u.role = 'admin'`
    );

    // Si hay administradores y todos han desactivado explícitamente esta categoría, no guardamos ni enviamos nada
    const anyActive = res.rows.length === 0 || res.rows.some((sub: any) => !sub.preferences || sub.preferences[category] !== false);
    if (!anyActive) {
      return;
    }

    // 2. Guardar en admin_notifications
    let historyId: number | null = null;
    try {
      const ins = await pool.query(
        `INSERT INTO admin_notifications (category, title, body, url, data) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [category, payload.title.slice(0, 200), payload.body.slice(0, 1000), url, JSON.stringify(payload.data || {})]);
      historyId = ins.rows[0]?.id ?? null;
    } catch (err: any) {
      console.error('[PUSH HISTORY ERROR]:', err.message);
    }

    if (!res.rows.length) return;

    const unread = await unreadCount().catch(() => 0);
    const meta = NOTIFICATION_CATEGORIES.find((c) => c.key === category);
    const body = JSON.stringify({
      title: payload.title,
      body: payload.body,
      url,
      tag: payload.tag || `${category}-${historyId ?? Date.now()}`,
      category,
      badgeCount: unread,
      data: { ...(payload.data || {}), notificationId: historyId },
    });

    await Promise.all(res.rows.map(async (sub: any) => {
      if (sub.preferences && sub.preferences[category] === false) return;
      if (isStaging()) return; // pruebas: el aviso queda en el historial del panel, pero no se envía a ningún dispositivo
      try {
        await webPush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body,
          { TTL: 24 * 3600, urgency: meta?.urgent ? 'high' : 'normal' },
        );
      } catch (err: any) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          console.log(`[PUSH] Suscripción caducada eliminada: ${sub.endpoint.slice(0, 40)}…`);
          await removeSubscription(sub.endpoint);
        } else {
          console.error('[PUSH SEND ERROR]:', err.statusCode || '', err.body || err.message);
        }
      }
    }));
  } catch (err: any) {
    console.error('[PUSH BROADCAST ERROR]:', err.message);
  }
}

/**
 * Notificación a los dispositivos de un cliente (p. ej. «te hemos respondido en
 * el chat»). No pasa por el historial del panel. Nunca lanza.
 */
export async function sendPushToUser(userId: number, payload: { title: string; body: string; url: string; tag?: string }) {
  if (isStaging()) return 0; // pruebas: nunca se avisa a un dispositivo de cliente
  try {
    const res = await pool.query(`SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1`, [userId]);
    const body = JSON.stringify({ ...payload, icon: '/icon-192.png' });
    await Promise.all(res.rows.map(async (sub: any) => {
      try {
        await webPush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body,
          { TTL: 24 * 3600, urgency: 'high' },
        );
      } catch (err: any) {
        if (err.statusCode === 404 || err.statusCode === 410) await removeSubscription(sub.endpoint);
        else console.error('[PUSH USER ERROR]:', err.statusCode || '', err.body || err.message);
      }
    }));
    return res.rows.length;
  } catch (err: any) {
    console.error('[PUSH USER ERROR]:', err.message);
    return 0;
  }
}

// ── Avisos de los asesores ───────────────────────────────────────────────

export interface AgentNotice { category: string; title: string; body?: string; url?: string; tag?: string; announcementId?: number }

/**
 * Aviso para un asesor: se guarda en su historial del panel (agent_notifications)
 * y se envía a su móvil. Con `tag`, un aviso sin leer de lo mismo (p. ej. la
 * misma conversación) se actualiza en vez de repetirse. Nunca lanza.
 */
export async function notifyAgent(userId: number, notice: AgentNotice, opts: { push?: boolean } = {}) {
  try {
    const updated = notice.tag
      ? await pool.query(
        `UPDATE agent_notifications SET title = $3, body = $4, url = $5, category = $6, created_at = NOW()
         WHERE id = (SELECT id FROM agent_notifications WHERE user_id = $1 AND tag = $2 AND read_at IS NULL ORDER BY id DESC LIMIT 1)
         RETURNING id`, [userId, notice.tag, notice.title, notice.body || null, notice.url || null, notice.category])
      : { rowCount: 0 };
    if (!updated.rowCount) {
      await pool.query(
        `INSERT INTO agent_notifications (user_id, category, title, body, url, tag, announcement_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [userId, notice.category, notice.title, notice.body || null, notice.url || null, notice.tag || null, notice.announcementId || null]);
    }
  } catch (err: any) {
    console.error('[AGENT NOTICE ERROR]:', err.message);
  }
  // Programa de escritorio abierto: el aviso llega al momento.
  pushToUser(userId, { category: notice.category, title: notice.title, body: notice.body, url: notice.url });
  if (opts.push !== false) {
    await sendPushToUser(userId, { title: notice.title, body: notice.body || '', url: notice.url || '/?tab=chat', tag: notice.tag });
  }
}

export async function listAgentNotifications(userId: number, opts: { limit?: number; before?: number } = {}) {
  const limit = Math.min(Math.max(opts.limit || 30, 1), 100);
  const params: any[] = [userId];
  let where = 'user_id = $1';
  if (opts.before) { params.push(opts.before); where += ` AND id < $${params.length}`; }
  params.push(limit);
  const [{ rows: items }, { rows: [u] }] = await Promise.all([
    pool.query(`SELECT id, category, title, body, url, created_at, read_at FROM agent_notifications
                WHERE ${where} ORDER BY id DESC LIMIT $${params.length}`, params),
    pool.query(`SELECT count(*)::int AS n FROM agent_notifications WHERE user_id = $1 AND read_at IS NULL`, [userId]),
  ]);
  return { items, unread: u?.n || 0 };
}

export async function markAgentNotificationsRead(userId: number, ids: number[] | 'all') {
  if (ids === 'all') {
    await pool.query(`UPDATE agent_notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL`, [userId]);
  } else if (ids.length) {
    await pool.query(`UPDATE agent_notifications SET read_at = NOW() WHERE user_id = $1 AND id = ANY($2) AND read_at IS NULL`, [userId, ids]);
  }
}

// ── Historial ────────────────────────────────────────────────────────────

export async function unreadCount(userId?: number): Promise<number> {
  if (userId) {
    const disabled = await getDisabledCategoriesForUser(userId);
    if (disabled.length) {
      const r = await pool.query(
        `SELECT COUNT(*)::int AS n FROM admin_notifications WHERE read_at IS NULL AND NOT (category = ANY($1))`,
        [disabled]
      );
      return r.rows[0]?.n || 0;
    }
  }
  const r = await pool.query('SELECT COUNT(*)::int AS n FROM admin_notifications WHERE read_at IS NULL');
  return r.rows[0]?.n || 0;
}

export async function listNotifications(opts: {
  limit?: number;
  before?: number;
  category?: string;
  unread?: boolean;
  userId?: number;
} = {}) {
  const limit = Math.min(Math.max(opts.limit || 30, 1), 100);
  const where: string[] = [];
  const params: any[] = [];
  if (opts.before) { params.push(opts.before); where.push(`id < $${params.length}`); }
  if (opts.category) {
    params.push(opts.category);
    where.push(`category = $${params.length}`);
  } else if (opts.userId) {
    const disabled = await getDisabledCategoriesForUser(opts.userId);
    if (disabled.length) {
      params.push(disabled);
      where.push(`NOT (category = ANY($${params.length}))`);
    }
  }
  if (opts.unread) where.push('read_at IS NULL');
  params.push(limit);
  const r = await pool.query(
    `SELECT id, category, title, body, url, data, created_at, read_at FROM admin_notifications
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT $${params.length}`, params);
  return r.rows;
}

export async function markNotificationsRead(ids: number[] | 'all') {
  if (ids === 'all') {
    await pool.query('UPDATE admin_notifications SET read_at = NOW() WHERE read_at IS NULL');
  } else if (ids.length) {
    await pool.query('UPDATE admin_notifications SET read_at = NOW() WHERE id = ANY($1) AND read_at IS NULL', [ids]);
  }
}

/** Borra avisos de más de 90 días (lo llama el resumen diario). */
export async function pruneNotifications() {
  await pool.query(`DELETE FROM admin_notifications WHERE created_at < NOW() - INTERVAL '90 days'`);
  await pool.query(`DELETE FROM agent_notifications WHERE created_at < NOW() - INTERVAL '90 days'`).catch(() => {});
}

// ── Avisos concretos ─────────────────────────────────────────────────────

const eur = (cents: number) => new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format((cents || 0) / 100);

export async function notifyNewOrder(order: { id: number; total: number; customerName?: string; productNames?: string }) {
  const customer = order.customerName ? ` · ${order.customerName}` : '';
  await sendNotificationToAll({
    title: `🛒 Nuevo pedido #${order.id} · ${eur(order.total)}`,
    body: `${order.productNames || 'Pedido pagado'}${customer}`,
    url: adminUrl('orders', { order: order.id }),
    category: 'new_order',
    tag: `order-${order.id}`,
    data: { orderId: order.id },
  });
}

export async function notifyFailedPayment(order: { id?: number | null; reason?: string }) {
  await sendNotificationToAll({
    title: `⚠️ Pago fallido${order.id ? ` · pedido #${order.id}` : ''}`,
    body: order.reason ? `Motivo: ${order.reason}` : 'Un intento de pago ha sido rechazado.',
    url: order.id ? adminUrl('orders', { order: order.id }) : adminUrl('orders'),
    category: 'payment_failed',
    tag: order.id ? `order-${order.id}-payment` : undefined,
    data: { orderId: order.id ?? null },
  });
}

export async function notifyAmountMismatch(info: { orderId: number; charged: number; expected: number }) {
  await sendNotificationToAll({
    title: `🚨 Importe distinto · pedido #${info.orderId}`,
    body: `Stripe cobró ${eur(info.charged)} y el pedido es de ${eur(info.expected)}. Revisa el pedido antes de enviarlo.`,
    url: adminUrl('orders', { order: info.orderId }),
    category: 'payment_failed',
    data: { orderId: info.orderId },
  });
}

export async function notifyRefundRequest(info: { orderId: number; amount: number; reason: string; customerName?: string; scope: 'full' | 'partial' }) {
  await sendNotificationToAll({
    title: `↩️ Solicitud de reembolso · pedido #${info.orderId}`,
    body: `${eur(info.amount)} (${info.scope === 'full' ? 'pedido completo' : 'algunos productos'}) · ${info.reason}${info.customerName ? ` · ${info.customerName}` : ''}`,
    url: adminUrl('orders', { order: info.orderId }),
    category: 'refund',
    tag: `order-${info.orderId}-refund`,
    data: { orderId: info.orderId },
  });
}

export async function notifyOrderMessage(info: { orderId: number; customerName?: string; text: string }) {
  const text = info.text.replace(/\s+/g, ' ').trim();
  await sendNotificationToAll({
    title: `💬 ${info.customerName || 'El cliente'} responde · pedido #${info.orderId}`,
    body: text.length > 140 ? `${text.slice(0, 139)}…` : text,
    url: adminUrl('orders', { order: info.orderId }),
    category: 'order_message',
    tag: `order-${info.orderId}-message`,
    data: { orderId: info.orderId },
  });
}

export async function notifyRefunded(info: { orderId: number; amount: number; full: boolean }) {
  await sendNotificationToAll({
    title: `💸 Reembolso de ${eur(info.amount)} · pedido #${info.orderId}`,
    body: info.full ? 'Pedido reembolsado por completo.' : 'Reembolso parcial realizado.',
    url: adminUrl('orders', { order: info.orderId }),
    category: 'refund',
    tag: `order-${info.orderId}-refund`,
    data: { orderId: info.orderId },
  });
}

export async function notifyAbandonedCart(cart: { id: number; customerName?: string; total: number }) {
  // La web avisa tras 10 min de inactividad y al cerrar sesión: como mucho un
  // aviso por carrito cada 12 horas para no saturar el móvil.
  const cartKey = `${cart.id}:${cart.customerName || ''}`;
  try {
    const recent = await pool.query(
      `SELECT 1 FROM admin_notifications WHERE category = 'abandoned_cart' AND data->>'cartKey' = $1
         AND created_at > NOW() - INTERVAL '12 hours' LIMIT 1`, [cartKey]);
    if (recent.rows.length) return;
  } catch { /* sin historial: se avisa igualmente */ }
  await sendNotificationToAll({
    title: `🛒 Carrito abandonado · ${eur(cart.total)}`,
    body: `${cart.customerName || 'Un cliente'} ha dejado productos sin comprar.`,
    url: adminUrl('carts'),
    category: 'abandoned_cart',
    tag: `cart-${cart.id}`,
    data: { cartId: cart.id, cartKey },
  });
}

export async function notifyDropshippingStatus(info: { orderId: number; status: string; trackingNumber?: string; motivo?: string }) {
  const titles: Record<string, string> = {
    pending_bihr: `📤 Pedido #${info.orderId} enviado a Bihr`,
    shipped: `📦 Bihr ha enviado el pedido #${info.orderId}`,
    cancelled: `⚠️ Bihr ha cancelado el pedido #${info.orderId}`,
    error: `⚠️ Bihr no ha podido preparar el pedido #${info.orderId}`,
  };
  // El motivo concreto (lo que ha dicho Bihr) se recorta: un aviso de móvil no admite textos largos.
  const motivo = info.motivo ? `${info.motivo.slice(0, 140)}${info.motivo.length > 140 ? '…' : ''} ` : '';
  const bodies: Record<string, string> = {
    pending_bihr: 'Esperando a que Bihr lo prepare y envíe.',
    shipped: info.trackingNumber ? `Seguimiento: ${info.trackingNumber}. Al cliente no se le ha escrito.` : 'Ya está en camino. Al cliente no se le ha escrito.',
    cancelled: `${motivo}Revisa el pedido: hay que buscar alternativa o reembolsar.`,
    error: `${motivo}Revisa el pedido en el panel.`,
  };
  await sendNotificationToAll({
    title: titles[info.status] || `⚠️ Incidencia Bihr · pedido #${info.orderId}`,
    body: bodies[info.status] || `Estado: ${info.status}`,
    url: adminUrl('orders', { order: info.orderId }),
    category: 'dropshipping_status',
    tag: `order-${info.orderId}-bihr`,
    data: { orderId: info.orderId },
  });
}

/** Aviso diario: pedidos ya cobrados que siguen sin pedir a Bihr (26/12/2026). */
export async function notifyPagadosSinBihr(pedidos: Array<{ id: number; total: number }>) {
  const ids = pedidos.map((p) => `#${p.id}`);
  const euros = pedidos.reduce((s, p) => s + (Number(p.total) || 0), 0) / 100;
  await sendNotificationToAll({
    title: `📦 ${ids.length} ${ids.length === 1 ? 'pedido pagado' : 'pedidos pagados'} sin pedir a Bihr`,
    body: `${ids.slice(0, 6).join(', ')}${ids.length > 6 ? '…' : ''} · ${euros.toFixed(2).replace('.', ',')} € en total`,
    url: adminUrl('orders'),
    category: 'dropshipping_status',
    tag: 'pagados-sin-bihr',
  });
}

/** Aviso de un festivo con pedidos pagados sin enviar (27/12/2026). */
export async function notifyFestivo(info: { nombre: string; pedidos: number; detalle: string }) {
  await sendNotificationToAll({
    title: `📅 Festivo: ${info.nombre}`,
    body: `${info.pedidos} pedido(s) pagado(s) sin enviar (${info.detalle}). Revisa la tarea del panel: quizá haya que avisar a los clientes.`,
    url: adminUrl('tasks'),
    category: 'task_reminder',
    tag: 'festivo-pedidos',
  });
}

/** Recordatorio de una tarea que toca (27/12/2026). */
export async function notifyTaskReminder(t: { id: number; title: string; area: string; dueDate: string | null; dueTime: string | null }) {
  const [y, m, d] = (t.dueDate || '').split('-');
  const fecha = y && m && d ? `${d}/${m}/${y}` : '';
  const cuando = [fecha, t.dueTime].filter(Boolean).join(' a las ');
  await sendNotificationToAll({
    title: `⏰ ${t.title.slice(0, 80)}`,
    body: `${cuando ? `Toca el ${cuando}` : 'Toca ahora'}${t.area ? ` · ${t.area}` : ''}`.slice(0, 200),
    url: adminUrl('tasks'),
    category: 'task_reminder',
    tag: `task-${t.id}`,
    data: { taskId: t.id },
  });
}

/** Aviso cuando Bihr vuelve a entregar productos que estaban agotados por eso (27/12/2026). */
export async function notifyBihrReactivados(cantidad: number, nombres: string[]) {
  await sendNotificationToAll({
    title: `📦 Bihr vuelve a entregar ${cantidad} ${cantidad === 1 ? 'producto' : 'productos'}`,
    body: nombres.slice(0, 3).join(' · ') + (cantidad > 3 ? ` · +${cantidad - 3} más` : ''),
    url: adminUrl('products'),
    category: 'system',
    tag: 'bihr-reactivados',
  });
}

export async function notifyNewUser(user: { name: string; email: string }) {
  await sendNotificationToAll({
    title: '👤 Nuevo cliente registrado',
    body: `${user.name} (${user.email})`,
    url: adminUrl('users'),
    category: 'new_user',
  });
}

/**
 * Aviso del chat con asesor. Los administradores reciben todos (historial y
 * móvil); de los asesores, el que atiende la conversación o, si nadie la
 * atiende aún, los que están conectados.
 */
export async function notifyLiveChat(info: { conversationId: number; title: string; body: string; agentUserId?: number | null }) {
  const url = adminUrl('chat', { chat: info.conversationId });
  pushToAdmins({ category: 'chat', title: info.title, body: info.body, url });
  await sendNotificationToAll({
    title: info.title,
    body: info.body,
    url,
    category: 'chat',
    tag: `chat-${info.conversationId}`,
    data: { conversationId: info.conversationId },
  });
  try {
    const { rows } = info.agentUserId
      ? await pool.query(`SELECT id FROM users WHERE id = $1 AND role = 'asesor'`, [info.agentUserId])
      // Conversación nueva: a los asesores conectados y libres (un chat a la vez).
      : await pool.query(
        `SELECT u.id FROM users u JOIN chat_agents a ON a.user_id = u.id
         WHERE u.role = 'asesor' AND a.online AND NOT a.paused
           AND NOT EXISTS (SELECT 1 FROM chat_conversations c WHERE c.agent_user_id = u.id AND c.status <> 'closed')`);
    await Promise.all(rows.map((r: any) => notifyAgent(r.id, {
      category: 'chat', title: info.title, body: info.body, url, tag: `chat-${info.conversationId}`,
    })));
  } catch (err: any) {
    console.error('[PUSH CHAT AGENTS ERROR]:', err.message);
  }
}

/** Correos recién llegados a info@ (lib/customer-mail.ts). Con muchos a la vez, uno solo que los resume. */
export async function notifyCustomerMail(mails: Array<{ name: string; address: string; subject: string }>) {
  const avisos = mails.length > 3
    ? [{ title: `✉️ ${mails.length} correos nuevos de clientes`, body: mails.map((m) => m.name || m.address).join(', ') }]
    : mails.map((m) => ({ title: `✉️ Correo de ${m.name || m.address}`, body: m.subject || '(sin asunto)' }));
  for (const aviso of avisos) {
    // Sin la dirección en el enlace: las URL quedan en los registros del servidor.
    await sendNotificationToAll({ ...aviso, body: aviso.body.slice(0, 160), url: adminUrl('mail'), category: 'customer_mail' });
  }
}

export async function notifyContact(msg: { name: string; email: string; subject?: string; message: string }) {
  await sendNotificationToAll({
    title: `✉️ Consulta de ${msg.name}`,
    body: `${msg.subject ? `${msg.subject}: ` : ''}${msg.message.slice(0, 160)}`,
    url: adminUrl('notifications'),
    category: 'contact',
    data: { email: msg.email },
  });
}

export async function notifyWarranty(w: { buyerName: string; invoiceNumber: string; products: number }) {
  await sendNotificationToAll({
    title: `🛠️ Solicitud de garantía · ${w.invoiceNumber}`,
    body: `${w.buyerName} · ${w.products} producto${w.products === 1 ? '' : 's'}. Detalles en garantiasydevoluciones@.`,
    url: adminUrl('notifications'),
    category: 'warranty',
  });
}

export async function notifyReview(r: { productName: string; rating: number; title?: string | null }) {
  await sendNotificationToAll({
    title: `⭐ Reseña nueva · ${'★'.repeat(Math.max(1, Math.min(5, r.rating)))}`,
    body: `${r.productName}${r.title ? ` · «${r.title}»` : ''}`,
    url: adminUrl('reviews'),
    category: 'review',
  });
}

export async function notifySystem(title: string, body: string, data: Record<string, unknown> = {}, tab = 'sync') {
  await sendNotificationToAll({ title, body, url: adminUrl(tab), category: 'system', data });
}

/** Aviso de un correo enviado a un cliente (lib/email-notify.ts decide cuándo y con qué freno). */
export async function notifyEmailSent(title: string, body: string) {
  await sendNotificationToAll({ title, body, url: adminUrl('notifications'), category: 'email_sent' });
}

export async function notifyDailySummary(s: {
  sales: number; orders: number; refunds: number; pendingRefunds: number; abandoned: number; newUsers: number;
}) {
  const parts = [
    `${s.orders} pedido${s.orders === 1 ? '' : 's'} · ${eur(s.sales)}`,
    s.refunds > 0 ? `reembolsos ${eur(s.refunds)}` : '',
    s.pendingRefunds > 0 ? `${s.pendingRefunds} reembolso${s.pendingRefunds === 1 ? '' : 's'} por revisar` : '',
    s.abandoned > 0 ? `${s.abandoned} carrito${s.abandoned === 1 ? '' : 's'} abandonado${s.abandoned === 1 ? '' : 's'}` : '',
    s.newUsers > 0 ? `${s.newUsers} cliente${s.newUsers === 1 ? '' : 's'} nuevo${s.newUsers === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  await sendNotificationToAll({
    title: '📈 Resumen del día',
    body: parts.join(' · '),
    url: adminUrl('stats'),
    category: 'daily_summary',
    tag: 'daily-summary',
  });
}

// ── Avisos de nuevos visitantes y avance en tienda ──────────────────────

export interface VisitorEventInput {
  sessionId?: string;
  event: 'visit' | 'engaged' | 'leave';
  page?: string;
  lastPage?: string;
  title?: string;
  referrer?: string;
  source?: string;
  action?: 'view_product' | 'browse' | 'add_to_cart' | 'checkout';
  productName?: string;
  productPrice?: number;
  cartTotal?: number;
  cartCount?: number;
  cartProduct?: string;
  pageCount?: number;
  durationSeconds?: number;
  ip?: string;
  userAgent?: string;
}

const BOT_REGEX = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|google|bing|yandex|duckduckgo|baidu|semrush|ahrefs|lighthouse|headless|curl|wget|python|php|httpclient/i;

export function isBot(userAgent?: string): boolean {
  if (!userAgent || typeof userAgent !== 'string') return true;
  const ua = userAgent.trim();
  if (ua.length < 15) return true;
  return BOT_REGEX.test(ua);
}

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec} s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 ? `${min} min ${remSec} s` : `${min} min`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr} h ${remMin} min`;
}

interface VisitorSessionRecord {
  firstSeen: number;
  entryNotified: boolean;
  actionsNotified: Set<string>;
  lastActivityNotified: number;
}

const visitorSessions = new Map<string, VisitorSessionRecord>();
const ipLastVisitNotice = new Map<string, number>();
const visitorGuard = createVisitorGuard();

// Limpieza periódica de sesiones e IPs antiguas (cada 15 min, retiene 2 h)
if (typeof setInterval !== 'undefined') {
  setInterval(() => {
    const cutoff = Date.now() - 2 * 3600 * 1000;
    for (const [sid, rec] of visitorSessions.entries()) {
      if (rec.firstSeen < cutoff) visitorSessions.delete(sid);
    }
    for (const [ip, t] of ipLastVisitNotice.entries()) {
      if (t < cutoff) ipLastVisitNotice.delete(ip);
    }
    visitorGuard.sweep();
  }, 15 * 60 * 1000).unref();
}

/** Aviso inmediato cuando un cliente inicia una pasarela de pago (Stripe / Bizum). */
export async function notifyPaymentStart(p: { orderId: number; amountCents: number; email?: string }) {
  await sendNotificationToAll({
    category: 'visitor_activity',
    title: '💳 Cliente iniciando el pago',
    body: `Pedido #${p.orderId} de ${eur(p.amountCents)} · Ha abierto la pasarela de pago (Tarjeta / Bizum / Klarna)`,
    url: adminUrl('orders', { order: p.orderId }),
    tag: `payment-start-${p.orderId}`,
    data: { orderId: p.orderId, amount: p.amountCents / 100 },
  });
}

/**
 * Procesa un evento de visitante (entrada, interacción con catálogo/carrito o salida).
 * Aplica deduplicación estricta, filtros de bots y cooldown para no saturar al administrador.
 */
export async function handleVisitorEvent(raw: VisitorEventInput): Promise<{ success: boolean; skipped?: string; notified?: string }> {
  // Lo que llega es del navegador de cualquiera: solo textos y números razonables, y eventos conocidos.
  const input: VisitorEventInput = {
    sessionId: cleanText(raw.sessionId, 64),
    event: (['visit', 'engaged', 'leave'] as const).find((e) => e === raw.event) as VisitorEventInput['event'],
    action: (['view_product', 'browse', 'add_to_cart', 'checkout'] as const).find((a) => a === raw.action),
    page: cleanText(raw.page, 200), lastPage: cleanText(raw.lastPage, 200), title: cleanText(raw.title, 160),
    referrer: cleanText(raw.referrer, 200), source: cleanText(raw.source, 30),
    productName: cleanText(raw.productName, 80), cartProduct: cleanText(raw.cartProduct, 80),
    productPrice: cleanNumber(raw.productPrice), cartTotal: cleanNumber(raw.cartTotal),
    cartCount: cleanNumber(raw.cartCount, 1000), pageCount: cleanNumber(raw.pageCount, 1000),
    durationSeconds: cleanNumber(raw.durationSeconds, 86_400),
    ip: cleanText(raw.ip, 64), userAgent: typeof raw.userAgent === 'string' ? raw.userAgent : '',
  };
  if (!input.event) return { success: true, skipped: 'unknown_event' };
  // 1. Filtrar bots y rastreadores
  if (isBot(input.userAgent)) {
    return { success: true, skipped: 'bot_or_crawler' };
  }

  const sid = (typeof input.sessionId === 'string' && input.sessionId.trim().length >= 6)
    ? input.sessionId.trim().slice(0, 64)
    : `anon_${Math.random().toString(36).slice(2, 10)}`;

  let session = visitorSessions.get(sid);
  if (!session) {
    // Sesiones inventadas: cada IP solo puede abrir unas pocas por hora y la memoria tiene tope.
    if (visitorSessions.size >= MAX_TRACKED_SESSIONS || !visitorGuard.allowNewSession(input.ip || '')) {
      return { success: true, skipped: 'ip_session_limit' };
    }
    session = {
      firstSeen: Date.now(),
      entryNotified: false,
      actionsNotified: new Set<string>(),
      lastActivityNotified: 0,
    };
    visitorSessions.set(sid, session);
  }

  const now = Date.now();
  const ip = (input.ip || '').trim();
  // Avisos al equipo: tope por IP y hora, aunque cambie de sesión o de textos.
  const notify: typeof sendNotificationToAll = async (payload) => {
    if (!visitorGuard.allowNotice(ip, now)) return;
    await sendNotificationToAll(payload);
  };

  // ── Caso 1: Nueva visita a la tienda ────────────────────────────────────
  if (input.event === 'visit') {
    if (session.entryNotified) {
      return { success: true, skipped: 'already_notified_session' };
    }
    // Cooldown por IP: al menos 5 min entre visitas de la misma IP para no duplicar por pestañas/recargas
    if (ip) {
      const lastIpTime = ipLastVisitNotice.get(ip) || 0;
      if (now - lastIpTime < 5 * 60 * 1000) {
        return { success: true, skipped: 'ip_cooldown' };
      }
    }

    session.entryNotified = true;
    if (ip) ipLastVisitNotice.set(ip, now);

    const source = input.source ? `Desde ${input.source}` : (input.referrer ? `Ref: ${input.referrer.slice(0, 30)}` : 'Acceso directo');
    const rawPage = input.title || input.page || 'la portada';
    const cleanPage = rawPage.replace(/\s*[-|]\s*Escapes y Más.*$/i, '').trim() || 'la portada';
    const displayPage = cleanPage.length > 45 ? `${cleanPage.slice(0, 42)}…` : cleanPage;

    await notify({
      category: 'visitor_entry',
      title: '👀 Nuevo visitante en la tienda',
      body: `${source} · Viendo ${displayPage}`,
      url: adminUrl('stats'),
      tag: `visitor-${sid}`,
      data: { sessionId: sid, page: input.page, source: input.source },
    });

    return { success: true, notified: 'visit' };
  }

  // ── Caso 2: El cliente avanza en la tienda ──────────────────────────────
  if (input.event === 'engaged') {
    const action = input.action || 'browse';

    // Para acciones generales de navegación, espaciar 15s. Las de intención (carrito, pago) van al momento.
    if ((action === 'browse' || action === 'view_product') && (now - session.lastActivityNotified < 15 * 1000)) {
      return { success: true, skipped: 'activity_cooldown' };
    }

    if (action === 'add_to_cart') {
      const prodName = (input.productName || 'un producto').slice(0, 50);
      const actionKey = `cart_${prodName}`;
      if (session.actionsNotified.has(actionKey)) return { success: true, skipped: 'action_already_notified' };
      session.actionsNotified.add(actionKey);
      session.lastActivityNotified = now;

      const priceText = input.productPrice ? ` (${input.productPrice} €)` : '';
      const cartText = input.cartTotal ? ` · Carrito: ${input.cartTotal} €` : '';

      await notify({
        category: 'visitor_activity',
        title: '🛒 Producto añadido al carrito',
        body: `Ha añadido "${prodName}"${priceText}${cartText}`,
        url: adminUrl('carts'),
        tag: `visitor-${sid}`,
        data: { sessionId: sid, action: 'add_to_cart', product: prodName },
      });
      return { success: true, notified: 'add_to_cart' };
    }

    if (action === 'checkout') {
      const actionKey = 'checkout';
      if (session.actionsNotified.has(actionKey)) return { success: true, skipped: 'action_already_notified' };
      session.actionsNotified.add(actionKey);
      session.lastActivityNotified = now;

      const totalText = input.cartTotal ? ` con ${input.cartTotal} €` : '';
      await notify({
        category: 'visitor_activity',
        title: '💳 Visitante en la pasarela de pago',
        body: `Ha iniciado el proceso de compra${totalText}`,
        url: adminUrl('orders'),
        tag: `visitor-${sid}`,
        data: { sessionId: sid, action: 'checkout' },
      });
      return { success: true, notified: 'checkout' };
    }

    if (action === 'view_product') {
      const prodName = (input.productName || input.title || 'un escape')
        .replace(/\s*[-|]\s*Escapes y Más.*$/i, '').trim().slice(0, 50);
      const actionKey = `prod_${prodName.slice(0, 30)}`;
      if (session.actionsNotified.has(actionKey)) return { success: true, skipped: 'action_already_notified' };
      session.actionsNotified.add(actionKey);
      session.lastActivityNotified = now;

      const priceText = input.productPrice ? ` (${input.productPrice} €)` : '';
      const pageText = input.pageCount ? ` · Página ${input.pageCount}` : '';

      await notify({
        category: 'visitor_activity',
        title: '🔥 Visitante consultando producto',
        body: `Viendo "${prodName}"${priceText}${pageText}`,
        url: adminUrl('products'),
        tag: `visitor-${sid}`,
        data: { sessionId: sid, action: 'view_product', page: input.page },
      });
      return { success: true, notified: 'view_product' };
    }

    if (action === 'browse') {
      const milestone = Math.floor((input.pageCount || 3) / 3);
      const actionKey = `browse_${milestone}`;
      if (session.actionsNotified.has(actionKey)) return { success: true, skipped: 'action_already_notified' };
      session.actionsNotified.add(actionKey);
      session.lastActivityNotified = now;

      const dur = input.durationSeconds ? ` en ${Math.round(input.durationSeconds)} s` : '';
      await notify({
        category: 'visitor_activity',
        title: '🚀 Visitante navegando activamente',
        body: `Lleva ${input.pageCount || 3} páginas vistas${dur}`,
        url: adminUrl('stats'),
        tag: `visitor-${sid}`,
        data: { sessionId: sid, action: 'browse', pageCount: input.pageCount },
      });
      return { success: true, notified: 'browse' };
    }
  }

  // ── Caso 3: El visitante se marcha de la tienda ─────────────────────────
  if (input.event === 'leave') {
    if (session.actionsNotified.has('leave')) {
      return { success: true, skipped: 'leave_already_notified' };
    }

    const duration = input.durationSeconds || Math.round((now - session.firstSeen) / 1000);
    // Descartamos visitas ultra breves (< 8s) sin páginas ni carrito para no spamear rebotes
    if (duration < 8 && (!input.pageCount || input.pageCount <= 1) && (!input.cartCount || input.cartCount === 0)) {
      return { success: true, skipped: 'too_brief' };
    }

    session.actionsNotified.add('leave');

    const durText = formatDuration(duration);
    const pagesText = input.pageCount ? ` · ${input.pageCount} pág.` : '';
    const hasCart = (Number(input.cartCount) || 0) > 0 || (Number(input.cartTotal) || 0) > 0;
    const cartDesc = hasCart
      ? ` · ⚠️ Dejó ${input.cartCount || 1} producto(s) en el carrito (${input.cartTotal ? `${input.cartTotal} €` : ''})`
      : '';
    const lastPageClean = (input.lastPage || '').replace(/\s*[-|]\s*Escapes y Más.*$/i, '').trim();
    const lastText = lastPageClean && lastPageClean !== '/' ? ` · Última: ${lastPageClean.slice(0, 35)}` : '';

    await notify({
      category: 'visitor_leave',
      title: hasCart ? '👋 Visitante sale con carrito sin pagar' : '👋 Visitante ha salido de la tienda',
      body: `Estuvo ${durText}${pagesText}${cartDesc}${lastText}`,
      url: hasCart ? adminUrl('carts') : adminUrl('stats'),
      tag: `visitor-${sid}`,
      data: { sessionId: sid, duration, cartTotal: input.cartTotal, lastPage: input.lastPage },
    });

    return { success: true, notified: 'leave' };
  }

  return { success: true, skipped: 'unknown_event' };
}

