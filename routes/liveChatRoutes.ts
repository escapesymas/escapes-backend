/**
 * Chat con un asesor humano: rutas del cliente (/api/chat/…) y del panel
 * (/api/admin/chats…, /api/admin/support-settings). Lógica en lib/live-chat.ts.
 */
import { Router } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { pool } from '../db.js';
import { authenticateRequest } from '../utils.js';
import {
  supportStatus, getSupportSettings, saveSupportSettings, currentConversation, messagesAfter, addMessage,
  closeStaleConversations, agentNameFor, setAgentName, welcomeText, DEFAULT_WELCOME, type ChatMessageKind,
  isAgentOnline, setAgentOnline, setAgentPaused, isAgentPaused,
} from '../lib/live-chat.js';
import { quoteOrder, type PriceOverride } from '../lib/order-pricing.js';
import { getCustomerCoupons } from '../lib/customer-coupons.js';
import { productEconomics, maxDiscountPct, discountedCents, commissionCents, netMarginCents, agentCommissionShare, forgetCommissionShare, COMMISSION_HOLD_DAYS, COMMISSION_SHARE } from '../lib/chat-commission.js';
import { formatOrderNumber } from '../lib/email-templates.js';
import { AGENT_LEGAL_VERSION } from '../lib/agent-legal.js';
import { linkAiHandoff, validSessionKey } from '../lib/ai-chat-log.js';
import { searchTerms } from '../lib/catalog-query.js';
import { notifyLiveChat, notifyAgent, sendPushToUser, saveSubscription } from '../pushService.js';
import { requireAgent, requireAdminRole, type AgentAuth } from '../lib/agent-auth.js';
import { sendTemplatedEmail } from '../lib/email.js';
import { processImage, ImageSandboxUnavailable } from '../lib/image-sandbox.js';

export const liveChatRouter = Router();

const PUBLIC_URL = (process.env.PUBLIC_BASE_URL || 'https://escapesymas.com').replace(/\/$/, '');
export const clean = (v: unknown, max = 2000) => String(v ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, max);

export function customer(req: any, res: any): { user_id: number; email?: string } | null {
  const auth = authenticateRequest(req);
  if (!auth?.user_id) {
    res.status(401).json({ error: 'Inicia sesión para hablar con un asesor.' });
    return null;
  }
  return auth;
}

/**
 * Asesor con acceso a una conversación: el administrador a todas; un asesor a
 * las suyas y a las que nadie atiende todavía (para cogerlas).
 */
export async function agentFor(req: any, res: any, conversationId?: number | null): Promise<AgentAuth | null> {
  const a = await requireAgent(req, res);
  if (!a) return null;
  if (conversationId && !a.isAdmin) {
    const { rows: [c] } = await pool.query(`SELECT agent_user_id, status FROM chat_conversations WHERE id = $1`, [conversationId]);
    const ok = c && (Number(c.agent_user_id) === a.user_id || (c.agent_user_id == null && c.status !== 'closed'));
    if (!ok) {
      res.status(403).json({ error: 'Esta conversación la atiende otro asesor' });
      return null;
    }
  }
  return a;
}

/** Conversaciones que ve un asesor (SQL sobre el alias c). */
const scopeSql = (a: AgentAuth) => (a.isAdmin ? 'TRUE' : `(c.agent_user_id = ${Number(a.user_id)} OR (c.agent_user_id IS NULL AND c.status <> 'closed'))`);

export async function customerName(userId: number): Promise<{ name: string; email: string }> {
  const { rows } = await pool.query(`SELECT first_name, last_name, email FROM users WHERE id = $1`, [userId]);
  const u = rows[0] || {};
  return { name: [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.email || `Cliente ${userId}`, email: u.email || '' };
}

// ── Cliente ──────────────────────────────────────────────────────────────

// GET /api/chat/support-status — ¿hay alguien atendiendo ahora?
liveChatRouter.get('/chat/support-status', async (_req, res) => {
  try {
    res.json(await supportStatus());
  } catch (err: any) {
    console.error('[LIVE CHAT] status:', err.message);
    res.json({ available: false, mode: 'auto', hoursText: '', nextOpen: null, agentName: '' });
  }
});

// GET /api/chat/live?after=ID — conversación con el asesor y mensajes nuevos.
liveChatRouter.get('/chat/live', async (req: any, res: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  try {
    const conv = await currentConversation(auth.user_id);
    if (!conv) return res.json({ conversation: null, messages: [] });
    // Solo cuenta como «en el chat» si tiene la ventana del chat abierta.
    if (req.query.active === '1') {
      await pool.query(`UPDATE chat_conversations SET customer_seen_at = NOW() WHERE id = $1`, [conv.id]);
    }

    // Si nadie ha contestado en 5 minutos, se le avisa una vez de que puede tardar
    // (los mensajes de fuera de horario ya llevan su propio aviso).
    if (conv.status === 'waiting' && !conv.offline && Date.now() - new Date(conv.created_at).getTime() > 5 * 60_000) {
      const { rows } = await pool.query(
        `SELECT 1 FROM chat_messages WHERE conversation_id = $1 AND sender = 'system' AND content LIKE 'Seguimos%' LIMIT 1`, [conv.id]);
      if (!rows.length) {
        await addMessage(conv.id, 'system',
          'Seguimos atendiendo otras consultas. Puedes cerrar esta ventana: te responderemos aquí y te avisaremos por email.');
      }
    }
    const after = parseInt(String(req.query.after || '0'), 10) || 0;
    const status = await supportStatus();
    const messages = await messagesAfter(conv.id, after);
    // «Visto»: hasta qué mensaje ha leído el cliente (con la ventana del chat abierta).
    if (req.query.active === '1' && messages.length) {
      await pool.query(`UPDATE chat_conversations SET customer_read_id = GREATEST(customer_read_id, $2) WHERE id = $1`,
        [conv.id, messages[messages.length - 1].id]);
    }
    // Posición en la cola mientras nadie la atiende.
    let queuePosition: number | null = null;
    if (conv.status === 'waiting' && conv.agent_user_id == null) {
      const { rows: [q] } = await pool.query(
        `SELECT count(*)::int + 1 AS pos FROM chat_conversations
         WHERE status = 'waiting' AND agent_user_id IS NULL AND created_at < $1`, [conv.created_at]);
      queuePosition = q.pos;
    }
    // Si el asistente habló antes (su conversación se copió aquí) y si ya está valorado:
    // el cliente puede valorarlo aparte de la persona que le atendió.
    const { rows: [ai] } = await pool.query(
      `SELECT (SELECT rating FROM ai_chat_sessions WHERE handoff_conversation_id = $1) AS rating,
              (SELECT count(*) FROM chat_messages WHERE conversation_id = $1 AND sender = 'ai')::int AS messages`,
      [conv.id]);
    res.json({
      conversation: {
        id: conv.id, status: conv.status, closedBy: conv.closed_by, agentName: conv.agent_name || status.agentName,
        offline: !!conv.offline, rated: conv.rating != null, queuePosition,
        aiAnswered: Number(ai?.messages) > 0, aiRated: ai?.rating != null,
        agentTyping: !!conv.agent_typing_at && Date.now() - new Date(conv.agent_typing_at).getTime() < 6000,
        agentReadId: Number(conv.agent_read_id) || 0,
      },
      messages,
    });
  } catch (err: any) {
    console.error('[LIVE CHAT] live:', err.message);
    res.status(500).json({ error: 'No se pudo cargar la conversación' });
  }
});

// POST /api/chat/handoff { messages } — el cliente pide hablar con un asesor.
liveChatRouter.post('/chat/handoff', async (req: any, res: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  try {
    const status = await supportStatus();
    const existing = await currentConversation(auth.user_id);
    if (existing && existing.status !== 'closed') {
      return res.json({ conversation: { id: existing.id, status: existing.status, agentName: status.agentName } });
    }
    // Sin asesores: el cliente puede dejar su mensaje (offline) y se le responde
    // en cuanto alguien se conecte, con notificación y email.
    const offline = !status.available;
    if (offline && req.body?.offline !== true) {
      return res.status(409).json({
        code: 'unavailable',
        error: `Ahora mismo no hay asesores conectados. Horario: ${status.hoursText}.` +
          `${status.nextOpen ? ` Volvemos ${status.nextOpen}.` : ''} Puedes dejarnos tu mensaje y te responderemos en cuanto podamos.`,
      });
    }

    const { rows: [conv] } = await pool.query(
      `INSERT INTO chat_conversations (user_id, offline) VALUES ($1, $2) RETURNING id, status`, [auth.user_id, offline]);
    linkAiHandoff(validSessionKey(req.body?.aiSessionId), auth.user_id, conv.id);
    // La conversación previa con el asistente, para que el asesor tenga el contexto.
    const transcript: any[] = Array.isArray(req.body?.messages) ? req.body.messages.slice(-20) : [];
    for (const m of transcript) {
      const content = clean(m?.content);
      if (!content || (m?.role !== 'user' && m?.role !== 'assistant')) continue;
      await addMessage(conv.id, m.role === 'user' ? 'customer' : 'ai', content);
    }
    await addMessage(conv.id, 'system', offline
      ? `Ahora no hay asesores conectados (horario: ${status.hoursText}). Escríbenos aquí tu consulta: te responderemos ` +
        `en cuanto un asesor se conecte y te avisaremos con una notificación y por email.`
      : 'Has pedido hablar con un asesor. Te atenderemos en breve.');

    const who = await customerName(auth.user_id);
    const lastQuestion = [...transcript].reverse().find((m) => m?.role === 'user');
    notifyLiveChat({
      conversationId: conv.id,
      title: offline ? `📩 ${who.name} ha dejado un mensaje` : `💬 ${who.name} quiere hablar con un asesor`,
      body: clean(lastQuestion?.content, 160) || 'Nueva conversación en el chat de la web.',
    }).catch(() => {});
    await pool.query(`UPDATE chat_conversations SET last_push_at = NOW() WHERE id = $1`, [conv.id]);
    res.json({ conversation: { id: conv.id, status: conv.status, agentName: status.agentName } });
  } catch (err: any) {
    console.error('[LIVE CHAT] handoff:', err.message);
    res.status(500).json({ error: 'No se pudo avisar al asesor. Escríbenos a info@escapesymas.com.' });
  }
});

// POST /api/chat/live/message { content } — mensaje del cliente al asesor.
liveChatRouter.post('/chat/live/message', async (req: any, res: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  const content = clean(req.body?.content, 1000);
  if (!content) return res.status(400).json({ error: 'Escribe un mensaje.' });
  try {
    const conv = await currentConversation(auth.user_id);
    if (!conv || conv.status === 'closed') return res.status(409).json({ error: 'La conversación ya está cerrada.' });
    const msg = await addMessage(conv.id, 'customer', content);

    // Aviso al móvil con cada mensaje (se agrupan en la notificación de la conversación).
    await pool.query(
      `UPDATE chat_conversations SET customer_seen_at = NOW(), last_push_at = NOW(), inactivity_warned_at = NULL, customer_typing_at = NULL
       WHERE id = $1`, [conv.id]);
    const who = await customerName(auth.user_id);
    notifyLiveChat({ conversationId: conv.id, title: `💬 ${who.name}`, body: content.slice(0, 160), agentUserId: conv.agent_user_id }).catch(() => {});
    res.json({ message: msg });
  } catch (err: any) {
    console.error('[LIVE CHAT] customer message:', err.message);
    res.status(500).json({ error: 'No se pudo enviar el mensaje' });
  }
});

// POST /api/chat/live/close — el cliente termina la conversación.
liveChatRouter.post('/chat/live/close', async (req: any, res: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  try {
    const conv = await currentConversation(auth.user_id);
    if (conv && conv.status !== 'closed') {
      await pool.query(`UPDATE chat_conversations SET status = 'closed', closed_at = NOW(), closed_by = 'customer' WHERE id = $1`, [conv.id]);
      await addMessage(conv.id, 'system', 'El cliente ha cerrado la conversación.');
      // La IA apunta las notas de la ficha del cliente (en segundo plano: no se espera).
      import('./chatToolsRoutes.js').then((m) => m.generateCustomerNotes(conv.id)).catch(() => {});
    }
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[LIVE CHAT] close:', err.message);
    res.status(500).json({ error: 'No se pudo cerrar la conversación' });
  }
});

// POST /api/chat/push/subscribe { subscription } — avisos de respuesta del asesor.
liveChatRouter.post('/chat/push/subscribe', async (req: any, res: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  try {
    await saveSubscription(auth.user_id, req.body?.subscription);
    res.json({ ok: true });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Suscripción inválida' });
  }
});

liveChatRouter.post('/chat/push/unsubscribe', async (req: any, res: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  const endpoint = String(req.body?.endpoint || '');
  if (endpoint) {
    await pool.query(`DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2`, [endpoint, auth.user_id]).catch(() => {});
  }
  res.json({ ok: true });
});

// GET /api/chat/proposal/:token — productos del pedido preparado por el asesor (para el checkout).
liveChatRouter.get('/chat/proposal/:token', async (req: any, res: any) => {
  const token = String(req.params.token || '');
  if (!/^[0-9a-f-]{36}$/i.test(token)) return res.status(404).json({ error: 'Pedido no encontrado' });
  try {
    const { rows: [co] } = await pool.query(
      `SELECT co.id, co.items, co.agent_name, co.status, co.order_id, o.status AS order_status
       FROM chat_orders co LEFT JOIN orders o ON o.id = co.order_id WHERE co.token = $1`, [token]);
    if (!co || co.status === 'cancelled') return res.status(404).json({ error: 'Este pedido ya no está disponible' });
    if (co.order_id && PAID_STATUSES.includes(co.order_status)) return res.status(409).json({ error: 'Este pedido ya está pagado' });
    const items = (await Promise.all((co.items || []).map(async (i: any) => {
      const row = await productRow(parseInt(i.id, 10));
      if (!row) return null;
      const unit = Number(i.unit_cents) > 0 && Number(i.unit_cents) < row.eff ? Number(i.unit_cents) : row.eff;
      // price = precio sin el descuento del asesor; sale_price = el pactado.
      return { ...row.card, price: row.eff, sale_price: unit < row.eff ? unit : null, quantity: Math.max(1, Math.min(99, parseInt(i.quantity, 10) || 1)) };
    }))).filter(Boolean);
    if (!items.length) return res.status(409).json({ error: 'Los productos de este pedido ya no están disponibles' });
    res.json({ agentName: co.agent_name, items });
  } catch (err: any) {
    console.error('[LIVE CHAT] proposal:', err.message);
    res.status(500).json({ error: 'No se pudo cargar el pedido' });
  }
});

/**
 * Precios pactados en un pedido del chat, para el presupuesto y la creación del
 * pedido en el checkout. Solo para el cliente de esa conversación y mientras
 * el pedido no esté pagado ni cancelado.
 */
export async function proposalOverrides(token: unknown, userId: number | null): Promise<PriceOverride[]> {
  try {
    if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(token) || !userId) return [];
    const { rows: [co] } = await pool.query(
      `SELECT co.items, co.status, o.status AS order_status FROM chat_orders co LEFT JOIN orders o ON o.id = co.order_id
       WHERE co.token = $1 AND co.user_id = $2`, [token, userId]);
    if (!co || co.status === 'cancelled' || PAID_STATUSES.includes(co.order_status)) return [];
    return (co.items || [])
      .filter((i: any) => Number(i.unit_cents) > 0 && Number(i.discount) > 0)
      .map((i: any) => ({ productId: Number(i.id), unitCents: Number(i.unit_cents), maxQty: Number(i.quantity) || 1 }));
  } catch {
    return [];
  }
}

/**
 * Al crear el pedido en el checkout con una propuesta del chat: queda ligado al
 * asesor que la preparó (comisiones) y se avisa en la conversación. Nunca lanza.
 */
export async function linkChatOrder(token: string, orderId: number, userId: number | null) {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(token) || !userId) return;
    const { rows: [co] } = await pool.query(
      `UPDATE chat_orders SET order_id = $2, status = 'ordered', updated_at = NOW()
       WHERE token = $1 AND user_id = $3 AND status <> 'cancelled'
       RETURNING id, conversation_id, agent_user_id`, [token, orderId, userId]);
    if (!co) return;
    const { rows: [o] } = await pool.query(
      `UPDATE orders SET created_by_user_id = $2, sales_channel = 'chat', chat_order_id = $3 WHERE id = $1
       RETURNING total, created_at`, [orderId, co.agent_user_id, co.id]);
    // Atribuible al asesor: sus productos (hasta la cantidad que preparó), sin el
    // resto del carrito ni el envío; comisión = % del asesor sobre el margen neto de lo cobrado.
    const { rows: [full] } = await pool.query(`SELECT items FROM chat_orders WHERE id = $1`, [co.id]);
    const { rows: orderItems } = await pool.query(
      `SELECT product_id, quantity, price FROM order_items WHERE order_id = $1 ORDER BY price`, [orderId]);
    let attributed = 0;
    let commission = 0;
    const share = await agentCommissionShare(co.agent_user_id);
    for (const it of full?.items || []) {
      let left = Number(it.quantity) || 0;
      for (const oi of orderItems.filter((r: any) => Number(r.product_id) === Number(it.id))) {
        const units = Math.min(left, Number(oi.quantity) || 0);
        if (units <= 0) continue;
        left -= units;
        attributed += Number(oi.price) * units;
        // Productos en promoción al preparar el pedido: sin comisión.
        if (!it.promo) commission += (commissionCents(Number(oi.price), it.cost_cents, Number(it.list_cents) || Number(oi.price), share) || 0) * units;
      }
    }
    await pool.query(`UPDATE chat_orders SET attributed_cents = $2, commission_cents = $3 WHERE id = $1`, [co.id, attributed, commission]);
    if (co.conversation_id) {
      const num = formatOrderNumber(orderId, o?.created_at);
      await addMessage(co.conversation_id, 'system', `🧾 Pedido ${num} creado (${((o?.total || 0) / 100).toFixed(2).replace('.', ',')} €), pendiente de pago.`);
      notifyLiveChat({ conversationId: co.conversation_id, title: `🧾 Pedido ${num} creado desde el chat`, body: 'El cliente está en la pasarela de pago.', agentUserId: co.agent_user_id }).catch(() => {});
    }
  } catch (err: any) {
    console.error('[LIVE CHAT] link order:', err.message);
  }
}

/** Pedido del chat pagado: aviso en la conversación y al panel. Nunca lanza. */
export async function chatOrderPaid(orderId: number) {
  try {
    const { rows: [o] } = await pool.query(
      `SELECT o.total, o.created_at, co.conversation_id, co.agent_user_id FROM orders o JOIN chat_orders co ON co.id = o.chat_order_id
       WHERE o.id = $1`, [orderId]);
    if (!o?.conversation_id) return;
    const num = formatOrderNumber(orderId, o.created_at);
    await addMessage(o.conversation_id, 'system', `✅ Pedido ${num} pagado. ¡Gracias por tu compra!`);
    notifyLiveChat({ conversationId: o.conversation_id, title: `✅ Pedido ${num} pagado (chat)`, body: `${(Number(o.total) / 100).toFixed(2).replace('.', ',')} €`, agentUserId: o.agent_user_id }).catch(() => {});
  } catch (err: any) {
    console.error('[LIVE CHAT] order paid:', err.message);
  }
}

// ── Panel de administración ──────────────────────────────────────────────

// GET /api/admin/chats/summary — para el contador del menú.
liveChatRouter.get('/admin/chats/summary', async (req: any, res: any) => {
  const a = await agentFor(req, res);
  if (!a) return;
  try {
    const { rows: [r] } = await pool.query(
      `SELECT count(*) FILTER (WHERE c.status = 'waiting')::int AS waiting,
              count(*) FILTER (WHERE c.status = 'waiting' OR EXISTS (
                SELECT 1 FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender = 'customer'
                  AND m.created_at > COALESCE(c.admin_seen_at, 'epoch')))::int AS pending,
              count(*) FILTER (WHERE c.status <> 'closed' AND EXISTS (
                SELECT 1 FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender = 'customer'
                  AND m.created_at > COALESCE(c.admin_seen_at, 'epoch')))::int AS unread
       FROM chat_conversations c WHERE c.status <> 'closed' AND ${scopeSql(a)}`);
    res.json({ ...r, status: await supportStatus(), online: await isAgentOnline(a.user_id) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/chats?scope=open|closed — lista de conversaciones.
liveChatRouter.get('/admin/chats', async (req: any, res: any) => {
  const a = await agentFor(req, res);
  if (!a) return;
  try {
    await closeStaleConversations();
    const closed = req.query.scope === 'closed';
    const { rows } = await pool.query(
      `SELECT c.id, c.status, c.created_at, c.updated_at, c.closed_by, c.agent_name, c.agent_user_id,
              u.id AS user_id, NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS name, u.email,
              (SELECT content FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender IN ('customer','agent')
                ORDER BY id DESC LIMIT 1) AS last_message,
              (SELECT count(*)::int FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender = 'customer'
                AND m.created_at > COALESCE(c.admin_seen_at, 'epoch')) AS unread
       FROM chat_conversations c LEFT JOIN users u ON u.id = c.user_id
       WHERE ${closed ? `c.status = 'closed'` : `c.status <> 'closed'`} AND ${scopeSql(a)}
       ORDER BY ${closed ? 'c.closed_at DESC' : `(c.status = 'waiting') DESC, c.updated_at DESC`}
       LIMIT 100`);
    res.json({ conversations: rows });
  } catch (err: any) {
    console.error('[LIVE CHAT] admin list:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar las conversaciones' });
  }
});

// GET /api/admin/chats/:id?after=ID — conversación, datos del cliente y mensajes.
liveChatRouter.get('/admin/chats/:id', async (req: any, res: any) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'ID inválido' });
  if (!(await agentFor(req, res, id))) return;
  // Al abrirla (carga completa), resumen de la IA si falta o hay mensajes nuevos.
  if (!req.query.after || req.query.after === '0') {
    import('./chatToolsRoutes.js').then((m) => m.ensureFreshSummary(id)).catch(() => {});
  }
  try {
    const { rows: [conv] } = await pool.query(
      `UPDATE chat_conversations SET admin_seen_at = NOW() WHERE id = $1
       RETURNING id, user_id, status, created_at, closed_by, customer_seen_at, agent_user_id, agent_name,
                 offline, summary, rating, rating_comment, customer_typing_at, customer_read_id,
                 COALESCE(summary_msg_id, 0) < COALESCE((SELECT max(m.id) FROM chat_messages m
                   WHERE m.conversation_id = chat_conversations.id AND m.sender <> 'system'), 0) AS summary_stale`, [id]);
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    const after = parseInt(String(req.query.after || '0'), 10) || 0;
    const [messages, who, orders, garage] = await Promise.all([
      messagesAfter(id, after),
      after ? Promise.resolve(null) : customerName(conv.user_id),
      after ? Promise.resolve([]) : pool.query(
        `SELECT id, status, total, created_at FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5`,
        [conv.user_id]).then((r) => r.rows),
      after ? Promise.resolve([]) : pool.query(
        `SELECT brand, model, year FROM garage WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5`,
        [conv.user_id]).then((r) => r.rows).catch(() => []),
    ]);
    const { rows: chatOrders } = await pool.query(
      `SELECT co.id, co.created_at, co.estimate_commission_cents, co.commission_cents, co.order_id, o.status AS order_status
       FROM chat_orders co LEFT JOIN orders o ON o.id = co.order_id WHERE co.conversation_id = $1 ORDER BY co.id DESC LIMIT 5`, [id]);
    if (messages.length) {
      await pool.query(`UPDATE chat_conversations SET agent_read_id = GREATEST(agent_read_id, $2) WHERE id = $1`,
        [id, messages[messages.length - 1].id]);
    }
    const { customer_typing_at: typingAt, summary_stale: summaryStale, ...rest } = conv;
    res.json({
      conversation: {
        ...rest,
        customerOnline: Date.now() - new Date(conv.customer_seen_at).getTime() < 45_000,
        customerTyping: !!typingAt && Date.now() - new Date(typingAt).getTime() < 6000,
        customerReadId: Number(conv.customer_read_id) || 0,
        summaryStale,
        customer: who, orders, garage, chatOrders,
      },
      messages,
    });
  } catch (err: any) {
    console.error('[LIVE CHAT] admin get:', err.message);
    res.status(500).json({ error: 'No se pudo cargar la conversación' });
  }
});

// ── Mensajes del asesor ──────────────────────────────────────────────────

const ORDER_STATUS_ES: Record<string, string> = {
  pending: 'pendiente de pago', pending_payment: 'pendiente de pago', payment_failed: 'pago fallido',
  payment_amount_mismatch: 'en revisión', paid: 'pagado', processing: 'en preparación', shipped: 'enviado',
  delivered: 'entregado', completed: 'completado', cancelled: 'cancelado', refunded: 'reembolsado',
  partially_refunded: 'reembolso parcial',
};
export const PAID_STATUSES = ['paid', 'processing', 'shipped', 'delivered', 'completed', 'partially_refunded'];

/**
 * Asigna la conversación al asesor si aún no la atiende nadie y envía la
 * bienvenida con su nombre. Devuelve la bienvenida (si se ha enviado).
 */
/** Un asesor solo atiende un chat a la vez (el administrador, los que quiera). */
export class AgentBusyError extends Error {
  constructor() { super('Ya estás atendiendo un chat: ciérralo antes de coger otro.'); }
}

/**
 * Asigna la conversación al asesor si aún no la atiende nadie y envía la
 * bienvenida con su nombre. Devuelve la bienvenida (si se ha enviado). Un
 * asesor con otro chat abierto no puede cogerla (AgentBusyError); la
 * comprobación va en la misma sentencia para que no se cuele con dos clics.
 */
export async function ensureTaken(conversationId: number, agent: AgentAuth) {
  const name = await agentNameFor(agent.user_id);
  const { rows: [conv] } = await pool.query(
    `UPDATE chat_conversations SET agent_user_id = $2, agent_name = $3, status = 'open', taken_at = COALESCE(taken_at, NOW())
     WHERE id = $1 AND status <> 'closed' AND agent_user_id IS NULL
       AND ($4 OR NOT EXISTS (SELECT 1 FROM chat_conversations o
                              WHERE o.agent_user_id = $2 AND o.status <> 'closed' AND o.id <> $1))
     RETURNING id, user_id`, [conversationId, agent.user_id, name, agent.isAdmin]);
  if (!conv) {
    if (!agent.isAdmin) {
      const { rows: [c] } = await pool.query(`SELECT agent_user_id, status FROM chat_conversations WHERE id = $1`, [conversationId]);
      if (c && c.agent_user_id == null && c.status !== 'closed') throw new AgentBusyError();
    }
    return null;
  }
  const settings = await getSupportSettings();
  const who = await customerName(conv.user_id);
  const firstName = who.name.includes('@') ? '' : who.name.split(' ')[0];
  // Resumen de la IA para el asesor (en segundo plano).
  import('./chatToolsRoutes.js').then((m) => m.generateSummary(conversationId)).catch(() => {});
  return addMessage(conversationId, 'agent', welcomeText(settings.welcomeTemplate || DEFAULT_WELCOME, firstName, name));
}

/** Avisa al cliente de un mensaje del asesor: push si no está mirando y email si se ha ido. */
export async function notifyCustomer(conv: any, agentName: string, preview: string) {
  const sinceSeen = Date.now() - new Date(conv.customer_seen_at).getTime();
  if (sinceSeen > 8_000) {
    sendPushToUser(conv.user_id, {
      title: `${agentName} te ha respondido`, body: preview.slice(0, 180), url: '/?chat=1', tag: `chat-${conv.id}`,
    }).catch(() => {});
  }
  const recentlyEmailed = conv.last_email_at && Date.now() - new Date(conv.last_email_at).getTime() < 15 * 60_000;
  if (sinceSeen > 60_000 && !recentlyEmailed) {
    const who = await customerName(conv.user_id);
    if (!who.email) return;
    await pool.query(`UPDATE chat_conversations SET last_email_at = NOW() WHERE id = $1`, [conv.id]);
    sendTemplatedEmail('generic', who.email, {
      subject: 'Te hemos respondido en el chat · Escapes y Más',
      body: `Hola${who.name && !who.name.includes('@') ? ` ${who.name.split(' ')[0]}` : ''},\n\n${agentName} te ha respondido en el chat de la web:\n\n«${preview}»\n\nPuedes continuar la conversación desde el chat de escapesymas.com (con tu sesión iniciada).`,
      cta: { label: 'Abrir el chat', url: `${PUBLIC_URL}/?chat=1` },
    }).catch((e) => console.error('[LIVE CHAT] email:', e.message));
  }
}

/** Mensaje del asesor de cualquier tipo (texto, producto, imagen o pedido). */
export async function agentSend(
  conversationId: number, agent: AgentAuth, kind: ChatMessageKind, content: string, payload: any, preview: string,
) {
  const adminUserId = agent.user_id;
  const welcome = await ensureTaken(conversationId, agent);
  const { rows: [conv] } = await pool.query(
    `UPDATE chat_conversations SET admin_seen_at = NOW(), first_response_at = COALESCE(first_response_at, NOW()),
            agent_typing_at = NULL
     WHERE id = $1 AND status <> 'closed'
     RETURNING id, user_id, agent_name, customer_seen_at, last_email_at`, [conversationId]);
  if (!conv) return null;
  const msg = await addMessage(conversationId, 'agent', content, kind, payload);
  const agentName = conv.agent_name || await agentNameFor(adminUserId);
  notifyCustomer(conv, agentName, preview).catch(() => {});
  return { messages: welcome ? [welcome, msg] : [msg] };
}

/** Producto con el precio que paga el cliente (céntimos) y su coste (solo para uso interno). */
async function productRow(productId: number) {
  const { rows: [p] } = await pool.query(
    `SELECT id, sku, name, brand, price, sale_price, promo_price, stock, cost, images->0->>'src' AS image
     FROM products WHERE id = $1 AND status = 'published' AND price > 0`, [productId]);
  if (!p) return null;
  const price = Number(p.price);
  const eff = Number(p.promo_price) > 0 ? Number(p.promo_price)
    : Math.min(price, Number(p.sale_price) > 0 ? Number(p.sale_price) : price);
  const card = {
    id: p.id, sku: p.sku, name: p.name, brand: p.brand || '', price, sale_price: eff < price ? eff : null,
    stock: Number(p.stock) || 0, image: p.image || null, slug: p.sku, in_stock: Number(p.stock) > 0,
  };
  return { card, eff, cost: Number(p.cost) > 0 ? Math.round(Number(p.cost)) : null, promo: Number(p.promo_price) > 0 };
}

/** Tarjeta de producto tal y como la ve el cliente (sin coste ni márgenes). */
async function productCard(productId: number) {
  return (await productRow(productId))?.card || null;
}

/** Tarjeta para el panel: con el descuento máximo y la comisión mínima/máxima por unidad (con el % del asesor). */
async function adminProductCard(productId: number, share = COMMISSION_SHARE) {
  const row = await productRow(productId);
  return row ? { ...row.card, ...productEconomics(row.eff, row.cost, row.promo, share) } : null;
}

/**
 * Precios de un pedido del asesor: valida cada descuento contra el margen
 * mínimo y calcula la comisión. `strict` rechaza descuentos por encima del
 * máximo (al enviar); sin él se recortan (vista previa).
 */
async function priceProposal(rawItems: any[], strict: boolean, share = COMMISSION_SHARE) {
  const lines: any[] = [];
  const errors: string[] = [];
  for (const raw of rawItems.slice(0, 30)) {
    const id = parseId(raw?.id);
    if (!id) continue;
    const quantity = Math.max(1, Math.min(99, parseInt(raw?.quantity, 10) || 1));
    const row = await productRow(id);
    if (!row) { errors.push(`El producto ${id} ya no está disponible`); continue; }
    // En promoción (DTO2) no hay descuento ni comisión: ya va al margen mínimo.
    const max = row.promo ? 0 : maxDiscountPct(row.eff, row.cost);
    let discount = Math.round(Math.max(0, Number(raw?.discount) || 0) * 10) / 10;
    if (discount > max) {
      if (strict) {
        errors.push(row.promo
          ? `${row.card.name}: está en promoción y no admite descuento`
          : `${row.card.name}: el descuento máximo es ${String(max).replace('.', ',')} %`);
      }
      discount = max;
    }
    const unit = discountedCents(row.eff, discount);
    const commissionUnit = row.promo ? 0 : commissionCents(unit, row.cost, row.eff, share);
    lines.push({
      id, quantity, discount, list: row.eff, unit, cost: row.cost, max_discount_pct: max, in_promo: row.promo,
      commission_unit: commissionUnit, commission: commissionUnit != null ? commissionUnit * quantity : null,
      card: row.card,
    });
  }
  const overrides: PriceOverride[] = lines
    .filter((l) => l.unit < l.list)
    .map((l) => ({ productId: l.id, unitCents: l.unit, maxQty: l.quantity }));
  const quote = lines.length
    ? await quoteOrder({ cart: lines.map((l) => ({ id: l.id, quantity: l.quantity })), country: 'ES', postcode: '28001', overrides })
    : null;
  const commissionTotal = lines.reduce((a, l) => a + (l.commission || 0), 0);
  return { lines, overrides, quote, commissionTotal, errors };
}

export const parseId = (v: unknown) => { const n = parseInt(String(v), 10); return Number.isFinite(n) && n > 0 ? n : null; };

// POST /api/admin/chats/:id/take — atender: se asigna al asesor y se envía la bienvenida.
liveChatRouter.post('/admin/chats/:id/take', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ID inválido' });
  const auth = await agentFor(req, res, id);
  if (!auth) return;
  try {
    const welcome = await ensureTaken(id, auth);
    if (welcome) {
      const { rows: [conv] } = await pool.query(
        `SELECT id, user_id, agent_name, customer_seen_at, last_email_at FROM chat_conversations WHERE id = $1`, [id]);
      notifyCustomer(conv, conv.agent_name, welcome.content).catch(() => {});
    }
    res.json({ messages: welcome ? [welcome] : [] });
  } catch (err: any) {
    if (err instanceof AgentBusyError) return res.status(409).json({ error: err.message });
    console.error('[LIVE CHAT] take:', err.message);
    res.status(500).json({ error: 'No se pudo atender la conversación' });
  }
});

// POST /api/admin/chats/:id/message { content } — respuesta del asesor.
liveChatRouter.post('/admin/chats/:id/message', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  const auth = await agentFor(req, res, id);
  if (!auth) return;
  const content = clean(req.body?.content, 2000);
  if (!id || !content) return res.status(400).json({ error: 'Escribe un mensaje.' });
  try {
    const out = await agentSend(id, auth, 'text', content, null, content);
    if (!out) return res.status(409).json({ error: 'La conversación está cerrada.' });
    res.json(out);
  } catch (err: any) {
    if (err instanceof AgentBusyError) return res.status(409).json({ error: err.message });
    console.error('[LIVE CHAT] admin message:', err.message);
    res.status(500).json({ error: 'No se pudo enviar el mensaje' });
  }
});

// POST /api/admin/chats/:id/product { productId } — tarjeta de producto.
liveChatRouter.post('/admin/chats/:id/product', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  const auth = await agentFor(req, res, id);
  if (!auth) return;
  const productId = parseId(req.body?.productId);
  if (!id || !productId) return res.status(400).json({ error: 'Falta el producto' });
  try {
    const card = await productCard(productId);
    if (!card) return res.status(404).json({ error: 'Producto no disponible' });
    const out = await agentSend(id, auth, 'product', card.name, card, `Te ha enviado un producto: ${card.name}`);
    if (!out) return res.status(409).json({ error: 'La conversación está cerrada.' });
    res.json(out);
  } catch (err: any) {
    if (err instanceof AgentBusyError) return res.status(409).json({ error: err.message });
    console.error('[LIVE CHAT] product:', err.message);
    res.status(500).json({ error: 'No se pudo enviar el producto' });
  }
});

// POST /api/admin/chats/:id/image (multipart «image») — foto de la galería o pegada.
export const CHAT_UPLOAD_DIR = path.join(process.cwd(), 'uploads', 'chat');
export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|png|webp|gif|heic|heif|avif)$/.test(file.mimetype)),
});
/**
 * Guarda una foto del chat recodificada a WebP (sin metadatos como la ubicación
 * y sin ficheros que no sean imagen). Se abre en el procesador aislado.
 */
export async function saveChatImage(buffer: Buffer) {
  const out = await processImage(buffer, {
    width: 1600, height: 1600, fit: 'inside', quality: 82, formats: ['jpeg', 'png', 'webp', 'gif', 'heif'],
  });
  await fs.promises.mkdir(CHAT_UPLOAD_DIR, { recursive: true });
  const name = `${crypto.randomUUID()}.webp`;
  await fs.promises.writeFile(path.join(CHAT_UPLOAD_DIR, name), out.data);
  return { url: `/uploads/chat/${name}`, width: out.width, height: out.height };
}

liveChatRouter.post('/admin/chats/:id/image', async (req: any, res: any, next: any) => {
  const a = await agentFor(req, res, parseId(req.params.id));
  if (!a) return;
  req.agent = a;
  next();
}, imageUpload.single('image'), async (req: any, res: any) => {
  const auth: AgentAuth = req.agent;
  const id = parseId(req.params.id);
  if (!id || !req.file) return res.status(400).json({ error: 'Falta la imagen (JPG, PNG, WEBP o GIF de hasta 12 MB)' });
  try {
    await ensureTaken(id, auth);
    const payload = await saveChatImage(req.file.buffer);
    const caption = clean(req.body?.caption, 300);
    const sent = await agentSend(id, auth, 'image', caption, payload, caption ? `📷 ${caption}` : 'Te ha enviado una imagen');
    if (!sent) return res.status(409).json({ error: 'La conversación está cerrada.' });
    res.json(sent);
  } catch (err: any) {
    if (err instanceof AgentBusyError) return res.status(409).json({ error: err.message });
    console.error('[LIVE CHAT] image:', err.message);
    if (err instanceof ImageSandboxUnavailable) return res.status(503).json({ error: 'Ahora mismo no podemos procesar imágenes. Inténtalo en unos minutos.' });
    res.status(400).json({ error: 'No se pudo procesar la imagen' });
  }
});

// GET /api/admin/chat-products?q= — buscador de productos para enviar o añadir al pedido.
liveChatRouter.get('/admin/chat-products', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  const q = clean(req.query.q, 120);
  const terms = searchTerms(q).filter((t) => !t.includes(' ')).slice(0, 6);
  if (!terms.length) return res.json({ products: [] });
  try {
    const conds = terms.map((_, i) => `p.search_text LIKE $${i + 1}`).join(' AND ');
    const { rows } = await pool.query(
      `SELECT p.id FROM products p WHERE p.status = 'published' AND p.price > 0 AND ${conds}
       ORDER BY (upper(p.sku) = upper($${terms.length + 1})) DESC, (p.stock > 0) DESC, p.name LIMIT 20`,
      [...terms.map((t) => `%${t}%`), q]);
    const share = await agentCommissionShare(auth.user_id);
    const products = (await Promise.all(rows.map((r: any) => adminProductCard(r.id, share)))).filter(Boolean);
    res.json({ products });
  } catch (err: any) {
    console.error('[LIVE CHAT] products:', err.message);
    res.status(500).json({ error: 'No se pudo buscar' });
  }
});

// GET /api/admin/chats/:id/cart — carrito actual del cliente.
liveChatRouter.get('/admin/chats/:id/cart', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ID inválido' });
  const auth = await agentFor(req, res, id);
  if (!auth) return;
  try {
    const share = await agentCommissionShare(auth.user_id);
    const { rows: [conv] } = await pool.query(`SELECT user_id FROM chat_conversations WHERE id = $1`, [id]);
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    const { rows: [cart] } = await pool.query(
      `SELECT items, updated_at, promo_code FROM carts WHERE user_id = $1 AND COALESCE(is_deleted, 0) = 0
       ORDER BY updated_at DESC LIMIT 1`, [conv.user_id]);
    let raw: any[] = [];
    try { raw = JSON.parse(cart?.items || '[]'); } catch { raw = []; }
    const items = (await Promise.all(raw.slice(0, 50).map(async (it: any) => {
      const card = await adminProductCard(parseInt(it.id, 10), share);
      const quantity = Math.max(1, Math.min(99, parseInt(it.quantity, 10) || 1));
      return card ? { ...card, quantity } : { id: it.id, name: it.title || it.name || 'Producto', quantity, unavailable: true };
    })));
    // Códigos de descuento del cliente: el que tiene en el carrito y los que
    // le hemos mandado por correo sin usar (para no apilar rebajas).
    const coupons = await getCustomerCoupons(conv.user_id, cart?.promo_code || null);
    res.json({
      items, updatedAt: cart?.updated_at || null,
      promo: coupons.cart, coupons: coupons.sent, usedCoupons: coupons.used,
    });
  } catch (err: any) {
    console.error('[LIVE CHAT] cart:', err.message);
    res.status(500).json({ error: 'No se pudo cargar el carrito' });
  }
});

// POST /api/admin/chats/:id/order-preview { items: [{id, quantity, discount}] } — importes y comisión.
liveChatRouter.post('/admin/chats/:id/order-preview', async (req: any, res: any) => {
  const auth = await agentFor(req, res, parseId(req.params.id));
  if (!auth) return;
  try {
    const p = await priceProposal(Array.isArray(req.body?.items) ? req.body.items : [], false, await agentCommissionShare(auth.user_id));
    res.json({
      lines: p.lines.map(({ card, cost, ...l }) => l),
      quote: p.quote && {
        subtotal: p.quote.subtotalCents, discount: p.quote.discountCents, discountPercent: p.quote.discountPercent,
        shipping: p.quote.shippingCents, total: p.quote.totalCents,
      },
      commissionTotal: p.commissionTotal,
    });
  } catch (err: any) {
    console.error('[LIVE CHAT] preview:', err.message);
    res.status(500).json({ error: 'No se pudo calcular el pedido' });
  }
});

// POST /api/admin/chats/:id/order { items: [{id, quantity, discount}], note } — pedido con botón de pago.
liveChatRouter.post('/admin/chats/:id/order', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  const auth = await agentFor(req, res, id);
  if (!auth) return;
  if (!id) return res.status(400).json({ error: 'ID inválido' });
  try {
    const { rows: [conv] } = await pool.query(`SELECT id, user_id, status FROM chat_conversations WHERE id = $1`, [id]);
    if (!conv || conv.status === 'closed') return res.status(409).json({ error: 'La conversación está cerrada.' });
    // Antes de guardar nada: si es un chat nuevo, se asigna (o falla si el asesor está ocupado).
    await ensureTaken(id, auth);
    const p = await priceProposal(Array.isArray(req.body?.items) ? req.body.items : [], true, await agentCommissionShare(auth.user_id));
    if (p.errors.length) return res.status(400).json({ error: p.errors.join(' · ') });
    if (!p.lines.length || !p.quote) return res.status(400).json({ error: 'Añade al menos un producto' });

    const token = crypto.randomUUID();
    const agentName = await agentNameFor(auth.user_id);
    const note = clean(req.body?.note, 500);
    const stored = p.lines.map((l) => ({ id: l.id, quantity: l.quantity, discount: l.discount, unit_cents: l.unit, list_cents: l.list, cost_cents: l.cost, promo: l.in_promo }));
    const { rows: [co] } = await pool.query(
      `INSERT INTO chat_orders (token, conversation_id, user_id, agent_user_id, agent_name, items, note, estimate_cents, estimate_commission_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [token, id, conv.user_id, auth.user_id, agentName, JSON.stringify(stored), note || null, p.quote.totalCents, p.commissionTotal]);
    // Lo que ve el cliente: productos, precio (con descuento, si lo hay) e importe orientativo.
    const payload = {
      chatOrderId: co.id,
      url: `${PUBLIC_URL}/checkout?propuesta=${token}`,
      lines: p.lines.map((l) => ({
        id: l.id, quantity: l.quantity, name: l.card.name, image: l.card.image,
        unit: l.unit, list: l.unit < l.list ? l.list : null, discount: l.discount || 0,
      })),
      subtotal: p.quote.subtotalCents, discount: p.quote.discountCents, shipping: p.quote.shippingCents,
      tax: p.quote.taxCents, total: p.quote.totalCents, note: note || null,
    };
    const n = p.lines.reduce((a, l) => a + l.quantity, 0);
    const out = await agentSend(id, auth, 'order', note || `Pedido preparado por ${agentName}`, payload,
      `Te ha preparado un pedido (${n} producto${n === 1 ? '' : 's'}). Pulsa para revisar el envío y pagar.`);
    res.json({ ...out, chatOrderId: co.id });
  } catch (err: any) {
    if (err instanceof AgentBusyError) return res.status(409).json({ error: err.message });
    console.error('[LIVE CHAT] order:', err.message);
    res.status(500).json({ error: 'No se pudo preparar el pedido' });
  }
});

// GET /api/admin/chat-orders?month=YYYY-MM — pedidos del chat por asesor (comisiones).
liveChatRouter.get('/admin/chat-orders', async (req: any, res: any) => {
  if (!(await requireAdminRole(req, res))) return;
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : new Date().toISOString().slice(0, 7);
  try {
    const { rows } = await pool.query(
      `SELECT co.id, co.created_at, co.agent_user_id, co.agent_name, co.user_id, co.conversation_id,
              co.estimate_cents, co.attributed_cents, co.estimate_commission_cents, co.commission_cents,
              co.order_id, o.status AS order_status, o.total AS order_total, o.paid_at, o.created_at AS order_created_at,
              NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS customer_name, u.email AS customer_email
       FROM chat_orders co
       LEFT JOIN orders o ON o.id = co.order_id
       LEFT JOIN users u ON u.id = co.user_id
       WHERE co.created_at >= ($1 || '-01')::date AND co.created_at < (($1 || '-01')::date + INTERVAL '1 month')
       ORDER BY co.created_at DESC`, [month]);
    const orders = rows.map((r: any) => ({
      ...r,
      order_number: r.order_id ? formatOrderNumber(r.order_id, r.order_created_at) : null,
      status_label: !r.order_id ? 'enviado al cliente' : (ORDER_STATUS_ES[r.order_status] || r.order_status),
      paid: !!r.order_id && PAID_STATUSES.includes(r.order_status),
    }));
    const byAgent = new Map<string, any>();
    for (const o of orders) {
      const key = String(o.agent_user_id ?? 'sin');
      const a = byAgent.get(key) || { agent_user_id: o.agent_user_id, agent_name: o.agent_name, sent: 0, ordered: 0, paid: 0, paid_cents: 0, commission_paid: 0, commission_pending: 0 };
      a.sent++;
      if (o.order_id) a.ordered++;
      if (o.paid) {
        a.paid++;
        a.paid_cents += Number(o.attributed_cents ?? o.order_total) || 0;
        a.commission_paid += Number(o.commission_cents ?? o.estimate_commission_cents) || 0;
      } else if (!['cancelled', 'refunded', 'payment_failed'].includes(o.order_status)) {
        a.commission_pending += Number(o.commission_cents ?? o.estimate_commission_cents) || 0;
      }
      byAgent.set(key, a);
    }
    res.json({ month, orders, agents: [...byAgent.values()] });
  } catch (err: any) {
    console.error('[LIVE CHAT] chat-orders:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar las ventas del chat' });
  }
});

// ── Comisiones de los asesores ───────────────────────────────────────────

type CommissionState = 'awaiting' | 'holding' | 'available' | 'paid_out' | 'void';
const VOID_STATUSES = ['cancelled', 'refunded', 'payment_failed'];

/**
 * Estado de la comisión de un pedido del chat: pendiente de que el cliente
 * pague, en periodo de devolución (30 días desde el pago), disponible para
 * cobrar, cobrada o anulada (pedido cancelado o reembolsado).
 */
function commissionState(r: any): { state: CommissionState; availableOn: string | null } {
  if (r.payout_id) return { state: 'paid_out', availableOn: null };
  if (r.co_status === 'cancelled' || (r.order_id && VOID_STATUSES.includes(r.order_status))) return { state: 'void', availableOn: null };
  if (!r.order_id || !PAID_STATUSES.includes(r.order_status)) return { state: 'awaiting', availableOn: null };
  const paidAt = new Date(r.paid_at || r.order_created_at).getTime();
  const availableOn = new Date(paidAt + COMMISSION_HOLD_DAYS * 86400_000);
  return availableOn.getTime() > Date.now()
    ? { state: 'holding', availableOn: availableOn.toISOString() }
    : { state: 'available', availableOn: availableOn.toISOString() };
}

const COMMISSION_ROWS_SQL = `
  SELECT co.id, co.created_at, co.agent_user_id, co.agent_name, co.status AS co_status, co.conversation_id,
         co.commission_cents, co.estimate_commission_cents, co.attributed_cents, co.payout_id,
         co.order_id, o.status AS order_status, o.total AS order_total, o.paid_at, o.created_at AS order_created_at,
         NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS customer_name, u.email AS customer_email,
         cp.paid_at AS payout_paid_at, cp.method AS payout_method, cp.reference AS payout_reference
  FROM chat_orders co
  LEFT JOIN orders o ON o.id = co.order_id
  LEFT JOIN users u ON u.id = co.user_id
  LEFT JOIN commission_payouts cp ON cp.id = co.payout_id`;

function decorateCommission(r: any) {
  const { state, availableOn } = commissionState(r);
  return {
    ...r,
    state,
    available_on: availableOn,
    amount: Number(r.commission_cents ?? r.estimate_commission_cents) || 0,
    order_number: r.order_id ? formatOrderNumber(r.order_id, r.order_created_at) : null,
    status_label: !r.order_id ? 'enviado al cliente' : (ORDER_STATUS_ES[r.order_status] || r.order_status),
  };
}

function commissionTotals(rows: any[]) {
  const t: Record<CommissionState, number> = { awaiting: 0, holding: 0, available: 0, paid_out: 0, void: 0 };
  for (const r of rows) t[r.state as CommissionState] += r.amount;
  return t;
}

// GET /api/admin/my-commissions?agent=ID — histórico de comisiones de un asesor (por defecto, el propio).
liveChatRouter.get('/admin/my-commissions', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  // Un asesor solo ve las suyas; el administrador puede consultar las de cualquiera.
  const agentId = (auth.isAdmin && parseId(req.query.agent)) || auth.user_id;
  try {
    const [{ rows }, { rows: payouts }] = await Promise.all([
      pool.query(`${COMMISSION_ROWS_SQL} WHERE co.agent_user_id = $1 ORDER BY co.created_at DESC LIMIT 500`, [agentId]),
      pool.query(`SELECT id, amount_cents, method, reference, note, paid_at FROM commission_payouts
                  WHERE agent_user_id = $1 ORDER BY paid_at DESC LIMIT 100`, [agentId]),
    ]);
    const list = rows.map(decorateCommission);
    res.json({
      agent: { id: agentId, name: await agentNameFor(agentId) },
      holdDays: COMMISSION_HOLD_DAYS,
      sharePct: Math.round((await agentCommissionShare(agentId)) * 10000) / 100,
      totals: commissionTotals(list),
      commissions: list,
      payouts,
    });
  } catch (err: any) {
    console.error('[LIVE CHAT] my-commissions:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar las comisiones' });
  }
});

// POST /api/admin/commission-payouts { agentUserId, method, reference, note } — registra el pago
// de todas las comisiones disponibles del asesor.
liveChatRouter.post('/admin/commission-payouts', async (req: any, res: any) => {
  const auth = await requireAdminRole(req, res);
  if (!auth) return;
  const agentId = parseId(req.body?.agentUserId);
  if (!agentId) return res.status(400).json({ error: 'Falta el asesor' });
  const method = clean(req.body?.method, 40) || 'transferencia';
  const reference = clean(req.body?.reference, 120) || null;
  const note = clean(req.body?.note, 500) || null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`${COMMISSION_ROWS_SQL} WHERE co.agent_user_id = $1 AND co.payout_id IS NULL FOR UPDATE OF co`, [agentId]);
    const available = rows.map(decorateCommission).filter((r) => r.state === 'available' && r.amount > 0);
    const amount = available.reduce((a, r) => a + r.amount, 0);
    if (!available.length || amount <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Este asesor no tiene comisiones disponibles para pagar' });
    }
    const name = await agentNameFor(agentId);
    const { rows: [payout] } = await client.query(
      `INSERT INTO commission_payouts (agent_user_id, agent_name, amount_cents, method, reference, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, amount_cents, method, reference, note, paid_at`,
      [agentId, name, amount, method, reference, note, auth.user_id]);
    await client.query(`UPDATE chat_orders SET payout_id = $1 WHERE id = ANY($2::int[])`, [payout.id, available.map((r) => r.id)]);
    await client.query('COMMIT');
    notifyAgent(agentId, {
      category: 'payout',
      title: `💶 Te hemos pagado ${eurText(amount)} de comisiones`,
      body: `${available.length} pedido${available.length === 1 ? '' : 's'} · ${method}${reference ? ` · ${reference}` : ''}`,
      url: '/?tab=chat',
    }).catch(() => {});
    res.json({ payout, count: available.length });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[LIVE CHAT] payout:', err.message);
    res.status(500).json({ error: 'No se pudo registrar el pago' });
  } finally {
    client.release();
  }
});

const eurText = (cents: number) => `${(cents / 100).toFixed(2).replace('.', ',')} €`;
const validDate = (v: any) => typeof v === 'string' && !Number.isNaN(Date.parse(v));

// GET /api/admin/advisors/overview?from=&to= — gestión de asesores: KPIs del periodo
// (chats, pedidos, ventas, descuentos, margen y comisión) y estado de sus comisiones.
liveChatRouter.get('/admin/advisors/overview', async (req: any, res: any) => {
  if (!(await requireAdminRole(req, res))) return;
  const to = validDate(req.query.to) ? new Date(String(req.query.to)) : new Date();
  const from = validDate(req.query.from) ? new Date(String(req.query.from)) : new Date(to.getTime() - 30 * 86400_000);
  try {
    const [{ rows: people }, { rows: convs }, { rows: orders }, { rows: commissionRows }, { rows: payouts }, { rows: aiStats }] = await Promise.all([
      pool.query(
        `SELECT u.id, u.email, u.role, COALESCE(a.online, FALSE) AS online, COALESCE(a.paused, FALSE) AS paused,
                COALESCE(a.commission_share, 50)::float AS commission_share,
                (SELECT row_to_json(l) FROM (SELECT version, accepted_at, emailed_at FROM agent_legal_acceptances
                   WHERE user_id = u.id ORDER BY accepted_at DESC LIMIT 1) l) AS legal
         FROM users u LEFT JOIN chat_agents a ON a.user_id = u.id WHERE u.role IN ('asesor', 'admin')`),
      pool.query(
        `SELECT agent_user_id, count(*)::int AS attended,
                round(avg(extract(epoch FROM first_response_at - created_at)) FILTER (WHERE first_response_at IS NOT NULL))::int AS avg_first_response_s,
                round(avg(rating)::numeric, 2)::float AS avg_rating, count(rating)::int AS ratings
         FROM chat_conversations WHERE agent_user_id IS NOT NULL AND created_at >= $1 AND created_at < $2
         GROUP BY agent_user_id`, [from, to]),
      pool.query(
        `SELECT co.agent_user_id, co.items, co.status AS co_status, co.order_id, o.status AS order_status,
                co.attributed_cents, co.commission_cents, co.estimate_commission_cents
         FROM chat_orders co LEFT JOIN orders o ON o.id = co.order_id
         WHERE co.agent_user_id IS NOT NULL AND co.created_at >= $1 AND co.created_at < $2`, [from, to]),
      pool.query(`${COMMISSION_ROWS_SQL} WHERE co.agent_user_id IS NOT NULL ORDER BY co.created_at DESC LIMIT 10000`),
      pool.query(
        `SELECT id, agent_user_id, agent_name, amount_cents, method, reference, note, paid_at
         FROM commission_payouts WHERE paid_at >= $1 AND paid_at < $2 ORDER BY paid_at DESC LIMIT 200`, [from, to]),
      // El asistente IA como un asesor más (19/12/2026): atiende la mayoría de
      // las conversaciones, así que su nota media es la que más dice de la atención.
      pool.query(
        `SELECT count(*)::int AS attended,
                round(avg(rating)::numeric, 2)::float AS avg_rating, count(rating)::int AS ratings,
                count(*) FILTER (WHERE handoff_conversation_id IS NOT NULL)::int AS converted
           FROM ai_chat_sessions
          WHERE created_at >= $1 AND created_at < $2 AND turns > 0`, [from, to]),
    ]);

    const blank = () => ({
      attended: 0, avg_first_response_s: null as number | null, avg_rating: null as number | null, ratings: 0,
      sent: 0, ordered: 0, paid: 0, voided: 0, revenue: 0, list_value: 0, sold_value: 0,
      margin: 0, commission: 0, no_cost_units: 0,
      states: { awaiting: 0, holding: 0, available: 0, paid_out: 0, void: 0 } as Record<CommissionState, number>,
      available_count: 0, last_payout_at: null as string | null,
    });
    const stats = new Map<number, ReturnType<typeof blank>>();
    const get = (id: number) => stats.get(id) || stats.set(id, blank()).get(id)!;

    for (const c of convs) Object.assign(get(c.agent_user_id), {
      attended: c.attended, avg_first_response_s: c.avg_first_response_s, avg_rating: c.avg_rating, ratings: c.ratings,
    });
    for (const o of orders) {
      const a = get(o.agent_user_id);
      a.sent++;
      if (o.order_id) a.ordered++;
      const voided = o.co_status === 'cancelled' || (o.order_id && VOID_STATUSES.includes(o.order_status));
      if (voided) { a.voided++; continue; }
      if (!o.order_id || !PAID_STATUSES.includes(o.order_status)) continue;
      a.paid++;
      let sold = 0;
      for (const it of Array.isArray(o.items) ? o.items : []) {
        const qty = Number(it.quantity) || 0;
        const unit = Number(it.unit_cents) || 0;
        const list = Number(it.list_cents) || unit;
        const cost = Number(it.cost_cents) || 0;
        sold += unit * qty;
        a.list_value += list * qty;
        if (cost > 0) a.margin += Math.round(netMarginCents(unit, cost, list)) * qty;
        else a.no_cost_units += qty;
      }
      a.sold_value += sold;
      a.revenue += Number(o.attributed_cents ?? sold) || 0;
      a.commission += Number(o.commission_cents ?? o.estimate_commission_cents) || 0;
    }
    for (const r of commissionRows.map(decorateCommission)) {
      const a = get(r.agent_user_id);
      a.states[r.state as CommissionState] += r.amount;
      if (r.state === 'available' && r.amount > 0) a.available_count++;
      if (r.payout_paid_at && (!a.last_payout_at || r.payout_paid_at > a.last_payout_at)) a.last_payout_at = r.payout_paid_at;
    }

    const agents = [];
    for (const p of people) {
      const a = stats.get(p.id);
      // Los administradores solo salen si han atendido chats o vendido algo.
      if (!a && p.role !== 'asesor') continue;
      const s = a || blank();
      agents.push({
        id: p.id, name: await agentNameFor(p.id), email: p.email, role: p.role,
        online: p.online, paused: p.paused, commission_share: p.commission_share,
        legal: p.legal ? { ...p.legal, current: p.legal.version === AGENT_LEGAL_VERSION } : null,
        ...s,
        conversion: s.attended ? s.paid / s.attended : null,
        avg_ticket: s.paid ? Math.round(s.revenue / s.paid) : null,
        avg_discount_pct: s.list_value ? (1 - s.sold_value / s.list_value) * 100 : null,
        commission_of_margin: s.margin > 0 ? s.commission / s.margin : null,
        margin_pct: s.revenue > 0 ? s.margin / (s.revenue / 1.21) : null,
      });
    }
    // El asistente IA, como asesor más: sin pedidos ni comisión, pero con sus
    // conversaciones y su valoración. «Conversión» = cuántas passaram a una persona.
    if (aiStats.length && Number(aiStats[0].attended) > 0) {
      const a = aiStats[0];
      agents.push({
        id: 0, name: 'Asistente IA', email: '', role: 'ia', is_ai: true,
        online: true, paused: false, commission_share: 0, legal: null,
        ...blank(),
        attended: Number(a.attended),
        avg_rating: a.avg_rating == null ? null : Number(a.avg_rating),
        ratings: Number(a.ratings),
        conversion: Number(a.attended) ? Number(a.converted) / Number(a.attended) : null,
        avg_ticket: null, avg_discount_pct: null, commission_of_margin: null, margin_pct: null,
      });
    }
    agents.sort((x, y) => y.revenue - x.revenue || y.attended - x.attended);

    const sum = (k: string) => agents.reduce((acc, a: any) => acc + (Number(a[k]) || 0), 0);
    const totals = {
      agents: agents.filter((a) => a.role === 'asesor').length,
      online: agents.filter((a) => a.online).length,
      attended: sum('attended'), sent: sum('sent'), paid: sum('paid'), revenue: sum('revenue'),
      margin: sum('margin'), commission: sum('commission'), list_value: sum('list_value'), sold_value: sum('sold_value'),
      awaiting: agents.reduce((acc, a) => acc + a.states.awaiting, 0),
      holding: agents.reduce((acc, a) => acc + a.states.holding, 0),
      available: agents.reduce((acc, a) => acc + a.states.available, 0),
      paid_out_period: payouts.reduce((acc: number, p: any) => acc + Number(p.amount_cents), 0),
    };
    res.json({
      from: from.toISOString(), to: to.toISOString(), holdDays: COMMISSION_HOLD_DAYS, defaultShare: COMMISSION_SHARE * 100,
      totals: {
        ...totals,
        // Los totales son del equipo: los chats del asistente aparecen en su
        // fila, pero no se suman (no prepara pedidos y bajarían la conversión).
        conversion: totals.attended ? totals.paid / totals.attended : null,
        avg_ticket: totals.paid ? Math.round(totals.revenue / totals.paid) : null,
        avg_discount_pct: totals.list_value ? (1 - totals.sold_value / totals.list_value) * 100 : null,
        commission_of_margin: totals.margin > 0 ? totals.commission / totals.margin : null,
      },
      agents,
      payouts,
    });
  } catch (err: any) {
    console.error('[LIVE CHAT] advisors overview:', err.message);
    res.status(500).json({ error: 'No se pudieron calcular los datos de los asesores' });
  }
});

// PUT /api/admin/advisors/:id/share { share } — % del margen neto que cobra el asesor
// (afecta a los pedidos que prepare a partir de ahora, no a los ya creados).
liveChatRouter.put('/admin/advisors/:id/share', async (req: any, res: any) => {
  if (!(await requireAdminRole(req, res))) return;
  const id = parseId(req.params.id);
  const share = Math.round(Number(req.body?.share) * 100) / 100;
  if (!id || !(share >= 0 && share <= 90)) return res.status(400).json({ error: 'El porcentaje debe estar entre 0 y 90' });
  try {
    const { rows: [old] } = await pool.query(`SELECT commission_share FROM chat_agents WHERE user_id = $1`, [id]);
    const { rowCount } = await pool.query(
      `INSERT INTO chat_agents (user_id, commission_share) SELECT id, $2 FROM users WHERE id = $1 AND role IN ('asesor', 'admin')
       ON CONFLICT (user_id) DO UPDATE SET commission_share = EXCLUDED.commission_share`, [id, share]);
    if (!rowCount) return res.status(404).json({ error: 'Asesor no encontrado' });
    forgetCommissionShare(id);
    if (old && Number(old.commission_share) !== share) {
      notifyAgent(id, {
        category: 'commission',
        title: `📈 Tu comisión pasa a ser el ${String(share).replace('.', ',')} % del margen`,
        body: 'Se aplica a los pedidos que prepares a partir de ahora.',
        url: '/?tab=chat',
      }).catch(() => {});
    }
    res.json({ ok: true, share });
  } catch (err: any) {
    console.error('[LIVE CHAT] advisor share:', err.message);
    res.status(500).json({ error: 'No se pudo guardar el porcentaje' });
  }
});

// POST /api/admin/advisors/notify { title, body, userIds? } — aviso del administrador a los asesores.
liveChatRouter.post('/admin/advisors/notify', async (req: any, res: any) => {
  const auth = await requireAdminRole(req, res);
  if (!auth) return;
  const title = clean(req.body?.title, 120);
  const body = clean(req.body?.body, 1000);
  if (!title) return res.status(400).json({ error: 'Escribe un título' });
  const ids = Array.isArray(req.body?.userIds) ? req.body.userIds.map(parseId).filter(Boolean) : [];
  try {
    const { rows } = ids.length
      ? await pool.query(`SELECT id FROM users WHERE role = 'asesor' AND id = ANY($1::int[])`, [ids])
      : await pool.query(`SELECT id FROM users WHERE role = 'asesor'`);
    if (!rows.length) return res.status(400).json({ error: 'No hay asesores a los que enviarlo' });
    const { rows: [ann] } = await pool.query(
      `INSERT INTO agent_announcements (title, body, created_by) VALUES ($1, $2, $3) RETURNING id`, [title, body || null, auth.user_id]);
    await Promise.all(rows.map((r: any) => notifyAgent(r.id, {
      category: 'announcement', title: `📢 ${title}`, body, url: '/?tab=chat', announcementId: ann.id,
    })));
    res.json({ sent: rows.length, id: ann.id });
  } catch (err: any) {
    console.error('[LIVE CHAT] advisors notify:', err.message);
    res.status(500).json({ error: 'No se pudo enviar el aviso' });
  }
});

// GET /api/admin/advisors/announcements — avisos enviados a los asesores y quién los ha leído.
liveChatRouter.get('/admin/advisors/announcements', async (req: any, res: any) => {
  if (!(await requireAdminRole(req, res))) return;
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.title, a.body, a.created_at,
              COALESCE(json_agg(json_build_object('user_id', n.user_id, 'read_at', n.read_at) ORDER BY n.user_id)
                FILTER (WHERE n.id IS NOT NULL), '[]') AS recipients
       FROM agent_announcements a LEFT JOIN agent_notifications n ON n.announcement_id = a.id
       GROUP BY a.id ORDER BY a.created_at DESC LIMIT 50`);
    for (const a of rows) {
      for (const r of a.recipients) r.name = await agentNameFor(r.user_id);
    }
    res.json({ announcements: rows });
  } catch (err: any) {
    console.error('[LIVE CHAT] announcements:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar los avisos enviados' });
  }
});

// GET /api/admin/ai-chats?before=&q= — conversaciones con el asistente IA (solo administradores).
liveChatRouter.get('/admin/ai-chats', async (req: any, res: any) => {
  if (!(await requireAdminRole(req, res))) return;
  const before = parseId(req.query.before);
  const q = clean(req.query.q, 80).toLowerCase();
  try {
    const params: any[] = [];
    const where: string[] = [];
    if (before) { params.push(before); where.push(`s.id < $${params.length}`); }
    if (q) {
      params.push(`%${q}%`);
      where.push(`(lower(u.email) LIKE $${params.length} OR lower(concat_ws(' ', u.first_name, u.last_name)) LIKE $${params.length} OR lower(s.messages::text) LIKE $${params.length})`);
    }
    const { rows } = await pool.query(
      `SELECT s.id, s.user_id, s.turns, s.handoff_conversation_id, s.created_at, s.updated_at,
              s.messages->0->>'content' AS first_question,
              NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS customer_name, u.email AS customer_email
       FROM ai_chat_sessions s LEFT JOIN users u ON u.id = s.user_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY s.id DESC LIMIT 40`, params);
    res.json({ sessions: rows });
  } catch (err: any) {
    console.error('[LIVE CHAT] ai chats:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar las conversaciones con la IA' });
  }
});

// GET /api/admin/ai-chats/:id — una conversación con el asistente IA.
liveChatRouter.get('/admin/ai-chats/:id', async (req: any, res: any) => {
  if (!(await requireAdminRole(req, res))) return;
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'ID inválido' });
  try {
    const { rows: [s] } = await pool.query(
      `SELECT s.id, s.user_id, s.messages, s.turns, s.handoff_conversation_id, s.created_at, s.updated_at,
              NULLIF(trim(concat_ws(' ', u.first_name, u.last_name)), '') AS customer_name, u.email AS customer_email
       FROM ai_chat_sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = $1`, [id]);
    if (!s) return res.status(404).json({ error: 'Conversación no encontrada' });
    res.json({ session: s });
  } catch (err: any) {
    console.error('[LIVE CHAT] ai chat:', err.message);
    res.status(500).json({ error: 'No se pudo cargar la conversación' });
  }
});

// POST /api/admin/chats/:id/close — el asesor cierra la conversación.
liveChatRouter.post('/admin/chats/:id/close', async (req: any, res: any) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'ID inválido' });
  if (!(await agentFor(req, res, id))) return;
  try {
    const { rowCount } = await pool.query(
      `UPDATE chat_conversations SET status = 'closed', closed_at = NOW(), closed_by = 'agent' WHERE id = $1 AND status <> 'closed'`, [id]);
    if (rowCount) {
      await addMessage(id, 'system', 'El asesor ha cerrado la conversación. Si necesitas algo más, el asistente sigue disponible.');
      // La IA apunta las notas de la ficha del cliente (en segundo plano: no se espera).
      import('./chatToolsRoutes.js').then((m) => m.generateCustomerNotes(id)).catch(() => {});
    }
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET/PUT /api/admin/support-settings — horario y disponibilidad.
liveChatRouter.get('/admin/support-settings', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  const settings = await getSupportSettings();
  res.json({
    settings: { ...settings, welcomeTemplate: settings.welcomeTemplate || DEFAULT_WELCOME, agents: undefined },
    status: await supportStatus(),
    myAgentName: await agentNameFor(auth.user_id),
    myOnline: await isAgentOnline(auth.user_id),
    myPaused: await isAgentPaused(auth.user_id),
    isAdmin: auth.isAdmin,
    myUserId: auth.user_id,
  });
});

// POST /api/admin/agent-status { online?, name? } — el asesor se conecta/desconecta o cambia su nombre.
liveChatRouter.post('/admin/agent-status', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  try {
    const wasAvailable = (await isAgentOnline(auth.user_id)) && !(await isAgentPaused(auth.user_id));
    if (typeof req.body?.online === 'boolean') await setAgentOnline(auth.user_id, req.body.online);
    if (typeof req.body?.paused === 'boolean') await setAgentPaused(auth.user_id, req.body.paused);
    if (typeof req.body?.name === 'string') await setAgentName(auth.user_id, req.body.name);
    const online = await isAgentOnline(auth.user_id);
    const paused = await isAgentPaused(auth.user_id);
    // Al conectarse: si hay clientes esperando (p. ej. mensajes de fuera de horario), aviso.
    let waiting = 0;
    if (online && !paused && !wasAvailable) {
      const { rows: [w] } = await pool.query(
        `SELECT count(*)::int AS n FROM chat_conversations WHERE status = 'waiting' AND agent_user_id IS NULL`);
      waiting = w.n;
      if (waiting > 0) {
        sendPushToUser(auth.user_id, {
          title: `📩 ${waiting} cliente${waiting === 1 ? '' : 's'} esperando`,
          body: 'Tienes conversaciones sin atender en el chat.',
          url: '/?tab=chat', tag: 'chat-waiting',
        }).catch(() => {});
      }
    }
    res.json({ myOnline: online, myPaused: paused, waiting, myAgentName: await agentNameFor(auth.user_id), status: await supportStatus() });
  } catch (err: any) {
    console.error('[LIVE CHAT] agent-status:', err.message);
    res.status(500).json({ error: 'No se pudo guardar' });
  }
});

liveChatRouter.put('/admin/support-settings', async (req: any, res: any) => {
  const auth = await requireAdminRole(req, res);
  if (!auth) return;
  try {
    if (typeof req.body?.myAgentName === 'string') await setAgentName(auth.user_id, req.body.myAgentName);
    const settings = await saveSupportSettings(req.body || {});
    res.json({ settings, status: await supportStatus(), myAgentName: await agentNameFor(auth.user_id) });
  } catch (err: any) {
    console.error('[LIVE CHAT] settings:', err.message);
    res.status(500).json({ error: 'No se pudo guardar el horario' });
  }
});
