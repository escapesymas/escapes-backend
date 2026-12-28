/**
 * Herramientas del chat con asesor (migración 029): transferir o devolver a
 * la cola, respuestas rápidas, resumen y sugerencia de la IA, ficha del cliente
 * con notas internas, fotos del cliente, valoración, «escribiendo…»,
 * estadísticas por asesor y dos tareas automáticas: cierre por inactividad y
 * recordatorio del pedido preparado que no se ha pagado.
 */
import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { pool } from '../db.js';
import { requireAgent, requireAdminRole } from '../lib/agent-auth.js';
import { getCustomerCoupons } from '../lib/customer-coupons.js';
import { addMessage, agentNameFor, currentConversation } from '../lib/live-chat.js';
import { notifyLiveChat, sendPushToUser, sendNotificationToAll } from '../pushService.js';
import { sendTemplatedEmail } from '../lib/email.js';
import { minimaxClient, CHAT_MODEL } from '../chatbot/minimax.js';
import { formatOrderNumber } from '../lib/email-templates.js';
import {
  agentFor, customer, customerName, parseId, clean, PAID_STATUSES, imageUpload,
  agentSend, AgentBusyError, saveChatImage,
} from './liveChatRoutes.js';
import { ImageSandboxUnavailable } from '../lib/image-sandbox.js';
import { foreignWords, garbledTokens, unknownWords } from '../chatbot/spanishGuard.js';
import { splitNotes } from '../lib/chat-notes.js';
import { validRating, isBadRating } from '../lib/rating.js';
import { validSessionKey } from '../lib/ai-chat-log.js';

export const chatToolsRouter = Router();

/** Valoraciones del asistente: pocas por sesión y por IP (es una ruta pública que escribe). */
const aiRatingLimiter = rateLimit({
  keyGenerator: (req: any) => ipKeyGenerator(req.ip || ''),
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Has enviado demasiadas valoraciones. Espera unos minutos.' }
});

const PUBLIC_URL = (process.env.PUBLIC_BASE_URL || 'https://escapesymas.com').replace(/\/$/, '');
const eur = (cents: number) => `${(cents / 100).toFixed(2).replace('.', ',')} €`;

// ── Cliente ──────────────────────────────────────────────────────────────

// POST /api/chat/live/typing — el cliente está escribiendo.
chatToolsRouter.post('/chat/live/typing', async (req: any, res: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  await pool.query(
    `UPDATE chat_conversations SET customer_typing_at = NOW() WHERE user_id = $1 AND status <> 'closed'`, [auth.user_id]).catch(() => {});
  res.json({ ok: true });
});

// POST /api/chat/live/image (multipart «image», «caption») — foto del cliente (su moto, la pieza…).
chatToolsRouter.post('/chat/live/image', (req: any, res: any, next: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  req.customerAuth = auth;
  next();
}, imageUpload.single('image'), async (req: any, res: any) => {
  if (!req.file) return res.status(400).json({ error: 'Falta la imagen (JPG, PNG, WEBP o GIF de hasta 12 MB)' });
  try {
    const conv = await currentConversation(req.customerAuth.user_id);
    if (!conv || conv.status === 'closed') return res.status(409).json({ error: 'La conversación ya está cerrada.' });
    const payload = await saveChatImage(req.file.buffer);
    const caption = clean(req.body?.caption, 300);
    const msg = await addMessage(conv.id, 'customer', caption, 'image', payload);
    await pool.query(`UPDATE chat_conversations SET customer_seen_at = NOW(), inactivity_warned_at = NULL WHERE id = $1`, [conv.id]);
    const who = await customerName(req.customerAuth.user_id);
    notifyLiveChat({ conversationId: conv.id, title: `📷 ${who.name}`, body: caption || 'Te ha enviado una foto', agentUserId: conv.agent_user_id }).catch(() => {});
    res.json({ message: msg });
  } catch (err: any) {
    console.error('[CHAT TOOLS] customer image:', err.message);
    if (err instanceof ImageSandboxUnavailable) return res.status(503).json({ error: 'Ahora mismo no podemos procesar fotos. Inténtalo en unos minutos.' });
    res.status(400).json({ error: 'No se pudo enviar la imagen' });
  }
});

// POST /api/chat/live/rate { rating 1-5, comment } — valoración al cerrar la conversación.
chatToolsRouter.post('/chat/live/rate', async (req: any, res: any) => {
  const auth = customer(req, res);
  if (!auth) return;
  const rating = validRating(req.body?.rating);
  if (rating === null) return res.status(400).json({ error: 'Valoración no válida' });
  const comment = clean(req.body?.comment, 1000) || null;
  try {
    const conv = await currentConversation(auth.user_id);
    if (!conv || conv.status !== 'closed') return res.status(409).json({ error: 'No hay ninguna conversación que valorar' });
    const { rows: [r] } = await pool.query(
      `UPDATE chat_conversations SET rating = $2, rating_comment = $3, rated_at = NOW()
       WHERE id = $1 AND rating IS NULL RETURNING agent_name`, [conv.id, rating, comment]);
    if (r && isBadRating(rating)) {
      const who = await customerName(auth.user_id);
      sendNotificationToAll({
        title: `⭐ ${rating}/5 en el chat de ${who.name}`,
        body: `${r.agent_name ? `Atendió ${r.agent_name}. ` : ''}${comment || 'Sin comentario.'}`.slice(0, 200),
        url: `/?tab=chat&chat=${conv.id}`, category: 'chat',
      }).catch(() => {});
    }
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[CHAT TOOLS] rate:', err.message);
    res.status(500).json({ error: 'No se pudo guardar la valoración' });
  }
});

// POST /api/chat/ai/rate { sessionKey, rating, comment } — valoración del asistente IA.
// La IA cuenta como un asesor: el cliente la valora igual que a una persona.
// La identidad es la clave de sesión de la conversación (la tiene el navegador
// y es un identificador aleatorio); no hace falta que el cliente tenga cuenta,
// porque el asistente atiende también a los invitados.
chatToolsRouter.post('/chat/ai/rate', aiRatingLimiter, async (req: any, res: any) => {
  const sessionKey = validSessionKey(req.body?.sessionKey);
  if (!sessionKey) return res.status(400).json({ error: 'Sesión no válida' });
  const rating = validRating(req.body?.rating);
  if (rating === null) return res.status(400).json({ error: 'Valoración no válida' });
  const comment = clean(req.body?.comment, 1000) || null;
  try {
    const { rows: [s] } = await pool.query(
      `UPDATE ai_chat_sessions SET rating = $2, rating_comment = $3, rated_at = NOW()
        WHERE session_key = $1 AND rating IS NULL AND turns > 0
        RETURNING id, user_id`, [sessionKey, rating, comment]);
    if (!s) return res.status(409).json({ error: 'Esta conversación ya está valorada' });
    if (isBadRating(rating)) {
      // Una nota baja (0-2) avisa al equipo: el asistente se está equivocando.
      const who = s.user_id ? await customerName(s.user_id) : { name: 'un visitante' };
      sendNotificationToAll({
        title: `⭐ ${rating}/5 del asistente de ${who.name}`,
        body: (comment || 'Sin comentario.').slice(0, 200),
        url: '/?tab=ai',
        category: 'chat',
      }).catch(() => {});
    }
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[CHAT TOOLS] rate AI:', err.message);
    res.status(500).json({ error: 'No se pudo guardar la valoración' });
  }
});

// ── Asesor: escribiendo, transferir ──────────────────────────────────────

// POST /api/admin/chats/:id/typing — el asesor está escribiendo.
chatToolsRouter.post('/admin/chats/:id/typing', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  if (!id || !(await agentFor(req, res, id))) return;
  await pool.query(`UPDATE chat_conversations SET agent_typing_at = NOW() WHERE id = $1`, [id]).catch(() => {});
  res.json({ ok: true });
});

// GET /api/admin/chat-agents-available — a quién se puede transferir.
chatToolsRouter.get('/admin/chat-agents-available', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  const { rows } = await pool.query(
    `SELECT u.id, u.role, COALESCE(a.online, FALSE) AS online, COALESCE(a.paused, FALSE) AS paused,
            (SELECT count(*)::int FROM chat_conversations c WHERE c.agent_user_id = u.id AND c.status <> 'closed') AS open_chats
     FROM users u LEFT JOIN chat_agents a ON a.user_id = u.id
     WHERE u.role IN ('admin', 'asesor') AND u.id <> $1 ORDER BY a.online DESC NULLS LAST`, [auth.user_id]);
  for (const r of rows) {
    r.name = await agentNameFor(r.id);
    // Un asesor solo atiende un chat a la vez; los administradores, los que quieran.
    r.available = r.online && !r.paused && (r.role === 'admin' || r.open_chats === 0);
  }
  res.json({ agents: rows });
});

// POST /api/admin/chats/:id/transfer { toUserId | null } — pasar a otro asesor o devolver a la cola.
chatToolsRouter.post('/admin/chats/:id/transfer', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  const auth = id ? await agentFor(req, res, id) : null;
  if (!id || !auth) return id ? undefined : res.status(400).json({ error: 'ID inválido' });
  const toUserId = req.body?.toUserId ? parseId(req.body.toUserId) : null;
  try {
    const { rows: [conv] } = await pool.query(`SELECT id, user_id, status FROM chat_conversations WHERE id = $1`, [id]);
    if (!conv || conv.status === 'closed') return res.status(409).json({ error: 'La conversación está cerrada.' });
    if (!toUserId) {
      await pool.query(
        `UPDATE chat_conversations SET agent_user_id = NULL, agent_name = NULL, status = 'waiting', inactivity_warned_at = NULL WHERE id = $1`, [id]);
      await addMessage(id, 'system', 'Te pasamos con otro asesor: enseguida te atienden.');
      const who = await customerName(conv.user_id);
      notifyLiveChat({ conversationId: id, title: `🔁 ${who.name} vuelve a la cola`, body: 'Conversación devuelta por otro asesor.' }).catch(() => {});
      return res.json({ ok: true });
    }
    const { rows: [target] } = await pool.query(
      `SELECT u.id, u.role, (SELECT count(*)::int FROM chat_conversations c WHERE c.agent_user_id = u.id AND c.status <> 'closed' AND c.id <> $2) AS open_chats
       FROM users u WHERE u.id = $1 AND u.role IN ('admin', 'asesor')`, [toUserId, id]);
    if (!target) return res.status(400).json({ error: 'Ese usuario no es asesor' });
    if (target.role === 'asesor' && target.open_chats > 0) return res.status(409).json({ error: 'Ese asesor ya está atendiendo otro chat' });
    const name = await agentNameFor(toUserId);
    await pool.query(
      `UPDATE chat_conversations SET agent_user_id = $2, agent_name = $3, status = 'open', inactivity_warned_at = NULL WHERE id = $1`, [id, toUserId, name]);
    await addMessage(id, 'system', `Te atiende ahora ${name}.`);
    const who = await customerName(conv.user_id);
    notifyLiveChat({ conversationId: id, title: `🔁 Te han pasado el chat de ${who.name}`, body: `De ${await agentNameFor(auth.user_id)}`, agentUserId: toUserId }).catch(() => {});
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[CHAT TOOLS] transfer:', err.message);
    res.status(500).json({ error: 'No se pudo transferir' });
  }
});

// ── Respuestas rápidas ───────────────────────────────────────────────────

// GET /api/admin/quick-replies — las del equipo y las propias.
chatToolsRouter.get('/admin/quick-replies', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  const { rows } = await pool.query(
    `SELECT id, title, body, owner_user_id FROM chat_quick_replies
     WHERE owner_user_id IS NULL OR owner_user_id = $1 ORDER BY (owner_user_id IS NULL) DESC, title`, [auth.user_id]);
  res.json({ replies: rows.map((r: any) => ({ ...r, global: r.owner_user_id == null, editable: r.owner_user_id === auth.user_id || (r.owner_user_id == null && auth.isAdmin) })) });
});

// POST /api/admin/quick-replies { title, body, global } — «global» (para todos) solo administradores.
chatToolsRouter.post('/admin/quick-replies', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  const title = clean(req.body?.title, 60);
  const body = clean(req.body?.body, 2000);
  if (!title || !body) return res.status(400).json({ error: 'Pon un título y el texto' });
  const owner = req.body?.global && auth.isAdmin ? null : auth.user_id;
  const { rows: [r] } = await pool.query(
    `INSERT INTO chat_quick_replies (owner_user_id, title, body) VALUES ($1, $2, $3) RETURNING id, title, body, owner_user_id`, [owner, title, body]);
  res.json({ reply: r });
});

async function canEditReply(id: number, auth: { user_id: number; isAdmin: boolean }) {
  const { rows: [r] } = await pool.query(`SELECT owner_user_id FROM chat_quick_replies WHERE id = $1`, [id]);
  return !!r && (r.owner_user_id === auth.user_id || (r.owner_user_id == null && auth.isAdmin));
}

chatToolsRouter.put('/admin/quick-replies/:id', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  const id = parseId(req.params.id);
  if (!id || !(await canEditReply(id, auth))) return res.status(403).json({ error: 'No puedes editar esta respuesta' });
  const title = clean(req.body?.title, 60);
  const body = clean(req.body?.body, 2000);
  if (!title || !body) return res.status(400).json({ error: 'Pon un título y el texto' });
  await pool.query(`UPDATE chat_quick_replies SET title = $2, body = $3 WHERE id = $1`, [id, title, body]);
  res.json({ ok: true });
});

chatToolsRouter.delete('/admin/quick-replies/:id', async (req: any, res: any) => {
  const auth = await requireAgent(req, res);
  if (!auth) return;
  const id = parseId(req.params.id);
  if (!id || !(await canEditReply(id, auth))) return res.status(403).json({ error: 'No puedes borrar esta respuesta' });
  await pool.query(`DELETE FROM chat_quick_replies WHERE id = $1`, [id]);
  res.json({ ok: true });
});

// ── IA: resumen y sugerencia de respuesta ───────────────────────────────

async function transcript(conversationId: number): Promise<string> {
  const { rows } = await pool.query(
    `SELECT sender, kind, content FROM chat_messages WHERE conversation_id = $1 AND sender <> 'system' ORDER BY id DESC LIMIT 40`,
    [conversationId]);
  const who: Record<string, string> = { customer: 'Cliente', ai: 'Asistente IA', agent: 'Asesor' };
  return rows.reverse().map((m: any) => {
    const extra = m.kind === 'image' ? ' [foto]' : m.kind === 'product' ? ' [tarjeta de producto]' : m.kind === 'order' ? ' [pedido con botón de pago]' : '';
    return `${who[m.sender] || m.sender}: ${m.content || ''}${extra}`;
  }).join('\n');
}

async function askAI(system: string, user: string, maxTokens = 500): Promise<string> {
  const r: any = await minimaxClient.chat.completions.create({
    model: CHAT_MODEL, max_tokens: maxTokens, temperature: 0.3,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    reasoning_split: true,
  } as any);
  return String(r.choices?.[0]?.message?.content || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]+/g, '')
    .trim();
}

const summarizing = new Set<number>();

/**
 * Resumen para el asesor de lo hablado (sobre todo con la IA). Se guarda con el
 * último mensaje incluido para rehacerlo solo si hay mensajes nuevos.
 */
export async function generateSummary(conversationId: number): Promise<string | null> {
  if (summarizing.has(conversationId)) return null;
  summarizing.add(conversationId);
  try {
    const { rows: [last] } = await pool.query(
      `SELECT max(id)::bigint AS id FROM chat_messages WHERE conversation_id = $1 AND sender <> 'system'`, [conversationId]);
    const text = await transcript(conversationId);
    if (!text || !last?.id) return null;
    const summary = await askAI(
      'Eres el ayudante de los asesores de Escapes y Más, tienda de recambios de moto. Resume la conversación para el asesor que va a atender al cliente: en 3 líneas cortas, qué quiere el cliente, su moto (marca, modelo y año) si se sabe y qué le ha ofrecido o respondido ya el asistente o el asesor. Español, sin títulos ni markdown, máximo 60 palabras.',
      text, 400);
    if (summary) {
      await pool.query(`UPDATE chat_conversations SET summary = $2, summary_msg_id = $3 WHERE id = $1`,
        [conversationId, summary.slice(0, 1000), last.id]);
    }
    return summary || null;
  } catch (err: any) {
    console.error('[CHAT TOOLS] summary:', err.message);
    return null;
  } finally {
    summarizing.delete(conversationId);
  }
}

/** Al abrir una conversación: resumen nuevo si no lo tiene o hay mensajes después del último resumen. */
export async function ensureFreshSummary(conversationId: number) {
  const { rows: [c] } = await pool.query(
    `SELECT c.summary_msg_id,
            (SELECT max(id) FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender <> 'system') AS last_id
     FROM chat_conversations c WHERE c.id = $1`, [conversationId]);
  if (c?.last_id && (!c.summary_msg_id || Number(c.last_id) > Number(c.summary_msg_id))) {
    generateSummary(conversationId).catch(() => {});
  }
}

/**
 * Notas internas que la IA apunta en la ficha del cliente al cerrarse una
 * conversación: lo útil para la próxima vez (moto, preferencias, qué quería o
 * compró, pendientes). Sin datos sensibles y sin repetir las que ya hay.
 *
 * Se llama al cerrar la conversación (el asesor o el cliente) y, por si acaso,
 * desde el trabajo automático. Si la IA falla, la conversación NO se marca
 * como apuntada: se vuelve a intentarlo en el siguiente intento del trabajo.
 */
const notesRunning = new Set<number>();
/** Intentos fallidos por conversación (para no machacar a la IA si está caída). */
const notesFailedAt = new Map<number, number>();

const NOTES_SYSTEM = 'Eres el ayudante de los asesores de Escapes y Más, tienda de recambios de moto. A partir del chat, apunta hasta 3 notas internas ' +
  'útiles para futuras atenciones de este cliente: su moto (marca, modelo y año), preferencias (marcas, presupuesto, uso), qué quería o compró ' +
  'y lo que quedó pendiente o se le prometió. Una nota por línea, que empiece por «- », de 20 palabras como mucho. ' +
  'Apunta solo hechos que el chat dice; nunca notas sobre lo que no se sabe. No apuntes datos sensibles (teléfonos, direcciones, emails, datos de pago, salud) ni saludos o cortesías. ' +
  'No repitas lo que ya dicen las notas existentes. Escribe todo en español correcto. Si no hay nada útil, responde solo: NINGUNA.';

/** Marca la conversación como apuntada (para no volver a hacerlo). */
async function markNotesDone(conversationId: number) {
  await pool.query(`UPDATE chat_conversations SET notes_ai_at = NOW() WHERE id = $1 AND notes_ai_at IS NULL`, [conversationId]);
}

export async function generateCustomerNotes(conversationId: number) {
  if (notesRunning.has(conversationId)) return;
  notesRunning.add(conversationId);
  try {
    const { rows: [conv] } = await pool.query(
      `SELECT user_id, notes_ai_at FROM chat_conversations WHERE id = $1`, [conversationId]);
    if (!conv || conv.notes_ai_at) return;   // ya está apuntada (o no existe)
    const text = await transcript(conversationId);
    if (!text.includes('Cliente:')) { await markNotesDone(conversationId); return; }
    const { rows: existing } = await pool.query(
      `SELECT body FROM customer_notes WHERE customer_user_id = $1 ORDER BY created_at DESC LIMIT 30`, [conv.user_id]);
    const allowedText = `${text}\n${existing.map((n: any) => n.body).join('\n')}`;

    // Hasta 3 intentos: si la respuesta trae palabras raras se le pide otra vez
    // (igual que en el chat) y se queda con la menos mala.
    let extra = '';
    let best: { raw: string; score: number } | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const raw = await askAI(extra ? `${NOTES_SYSTEM}\n\n${extra}` : NOTES_SYSTEM,
        `Notas existentes:\n${existing.map((n: any) => `- ${n.body}`).join('\n') || '(ninguna)'}\n\nChat:\n${text}`, 500);
      const english = foreignWords(raw || '', allowedText);
      const garbled = garbledTokens(raw || '', allowedText);
      const seen = new Set([...english, ...garbled.map((g) => g.toLowerCase())]);
      const unknown = unknownWords(raw || '', allowedText).filter((w) => !seen.has(w));
      const score = (!raw?.trim() ? 20 : 0) + (english.length + garbled.length) * 2 + unknown.length;
      if (!best || score < best.score) best = { raw: raw || '', score };
      if (score === 0) break;
      const bad = [...english, ...garbled, ...unknown];
      console.warn(`[CHAT NOTES] respuesta descartada (palabras raras: ${bad.join(', ')}), intento ${attempt}`);
      extra = `IMPORTANTE: tu respuesta anterior tenía palabras que no son españolas o no existen (${bad.join(', ')}). ` +
        'Escribe TODA la respuesta en español correcto, con frases completas, sin esas palabras.';
    }

    const notes = splitNotes(best?.raw || '', allowedText);

    if (!notes.length) {
      // Nada que apuntar: la conversación se marca y no se vuelve a mirar.
      await markNotesDone(conversationId);
      return;
    }
    for (const body of notes) {
      // Por si el trabajo y el cierre generan las notas a la vez.
      await pool.query(
        `INSERT INTO customer_notes (customer_user_id, author_user_id, author_name, body, source, conversation_id)
         SELECT $1, NULL, 'IA', $2, 'ia', $3
          WHERE NOT EXISTS (SELECT 1 FROM customer_notes WHERE conversation_id = $3 AND body = $2)`,
        [conv.user_id, body.slice(0, 500), conversationId]);
    }
    await markNotesDone(conversationId);
  } catch (err: any) {
    // La IA falló: no se marca la conversación, así el trabajo vuelve a intentarlo.
    notesFailedAt.set(conversationId, Date.now());
    console.error('[CHAT NOTES] no se pudieron generar las notas:', err.message);
  } finally {
    notesRunning.delete(conversationId);
  }
}

/**
 * Correo de valoración (19/12/2026): si el cliente cierra la conversación con
 * el asesor y no deja valoración en los 10 minutos siguientes, se le recuerda
 * por correo. Solo cuando la conversación la cerró el asesor: las estrellas
 * («¿Qué tal te hemos atendido?») solo se ven en ese caso, así que en los
 * demás el enlace no llevaría a nada.
 */
async function ratingEmailsJob() {
  const { rows } = await pool.query(`
    SELECT c.id, c.user_id, c.agent_name, u.email, u.first_name
      FROM chat_conversations c
      JOIN users u ON u.id = c.user_id
     WHERE c.status = 'closed' AND c.closed_by = 'agent'
       AND c.rating IS NULL AND c.rating_email_sent_at IS NULL
       AND c.closed_at < NOW() - INTERVAL '10 minutes'
       AND c.closed_at > NOW() - INTERVAL '90 minutes'
     ORDER BY c.closed_at ASC LIMIT 20`);
  for (const c of rows) {
    // Se marca antes de enviar (condicional): si el servidor se reinicia, no
    // se manda dos veces el mismo correo.
    const claimed = await pool.query(
      `UPDATE chat_conversations SET rating_email_sent_at = NOW()
        WHERE id = $1 AND rating_email_sent_at IS NULL RETURNING id`, [c.id]);
    if (!claimed.rows.length) continue;
    try {
      const res = await sendTemplatedEmail('chat-rating', c.email, {
        customerName: c.first_name || '',
        agentName: c.agent_name || '',
        chatUrl: `${PUBLIC_URL}/?chat=1`,
      });
      if (res.status === 'permanent_failure') {
        console.error('[CHAT JOBS] correo de valoración no entregado a', c.email, res.lastError || '');
      }
    } catch (e: any) {
      // Si algo revienta, se desmarca para que otro intento lo recoja.
      await pool.query(`UPDATE chat_conversations SET rating_email_sent_at = NULL WHERE id = $1`, [c.id]);
      console.error('[CHAT JOBS] correo de valoración:', e.message);
    }
  }
}

/** Conversaciones cerradas (por quien sea) en los últimos 2 días sin notas de la IA. */
async function customerNotesJob() {
  const { rows } = await pool.query(
    `SELECT id FROM chat_conversations
     WHERE status = 'closed' AND notes_ai_at IS NULL AND closed_at > NOW() - INTERVAL '2 days'
     ORDER BY closed_at LIMIT 5`);
  const ahora = Date.now();
  for (const r of rows) {
    // Si la IA falló hace poco, se espera (no se llama cada minuto).
    const failed = notesFailedAt.get(r.id) || 0;
    if (failed && ahora - failed < 30 * 60_000) continue;
    await generateCustomerNotes(r.id);
  }
}

// POST /api/admin/chats/:id/summary — (re)genera el resumen.
chatToolsRouter.post('/admin/chats/:id/summary', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  if (!id || !(await agentFor(req, res, id))) return;
  const summary = await generateSummary(id);
  if (!summary) return res.status(502).json({ error: 'No se pudo generar el resumen' });
  res.json({ summary });
});

// POST /api/admin/chats/:id/suggest — propuesta de respuesta para el asesor (no se envía sola).
chatToolsRouter.post('/admin/chats/:id/suggest', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  const auth = id ? await agentFor(req, res, id) : null;
  if (!id || !auth) return;
  try {
    const text = await transcript(id);
    const name = await agentNameFor(auth.user_id);
    const suggestion = await askAI(
      `Eres ${name}, asesor de Escapes y Más (escapesymas.com), tienda online española de recambios y accesorios de moto. ` +
      'Propón la siguiente respuesta del asesor al cliente: breve (1-3 frases), cercana y profesional, en español de España, sin markdown. ' +
      'No inventes precios, stock ni plazos; si hacen falta datos, pídeselos al cliente. Datos fijos: envío 19,99 € (gratis desde 200 €), ' +
      'preparación en 24-72 h hábiles, entrega en 5-10 días laborables en España (6-12 en Portugal), solo enviamos a España peninsular, Baleares y Portugal continental, devolución en 14 días, garantía de 3 años.',
      `Conversación:\n${text}\n\nEscribe solo la respuesta del asesor.`, 500);
    if (!suggestion) return res.status(502).json({ error: 'No se pudo sugerir una respuesta' });
    res.json({ suggestion });
  } catch (err: any) {
    console.error('[CHAT TOOLS] suggest:', err.message);
    res.status(502).json({ error: 'No se pudo sugerir una respuesta' });
  }
});

// ── Ficha del cliente y notas internas ───────────────────────────────────

// GET /api/admin/chats/:id/profile — conversaciones anteriores, pedidos y notas del cliente.
chatToolsRouter.get('/admin/chats/:id/profile', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  if (!id || !(await agentFor(req, res, id))) return;
  try {
    const { rows: [conv] } = await pool.query(`SELECT user_id FROM chat_conversations WHERE id = $1`, [id]);
    if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
    const uid = conv.user_id;
    const [user, conversations, orders, notes] = await Promise.all([
      pool.query(`SELECT id, email, first_name, last_name, created_at FROM users WHERE id = $1`, [uid]).then((r) => r.rows[0]),
      pool.query(
        `SELECT c.id, c.created_at, c.status, c.agent_name, c.rating, c.offline,
                (SELECT content FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender = 'customer' ORDER BY id LIMIT 1) AS first_message
         FROM chat_conversations c WHERE c.user_id = $1 AND c.id <> $2 ORDER BY c.created_at DESC LIMIT 20`, [uid, id]).then((r) => r.rows),
      pool.query(`SELECT id, status, total, created_at, sales_channel, promo_code, discount_amount FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [uid])
        .then((r) => r.rows.map((o: any) => ({ ...o, number: formatOrderNumber(o.id, o.created_at) }))),
      pool.query(`SELECT id, author_user_id, author_name, body, source, created_at FROM customer_notes WHERE customer_user_id = $1 ORDER BY created_at DESC LIMIT 100`, [uid])
        .then((r) => r.rows),
    ]);
    // Códigos de descuento: los que tiene ahora y los que ha usado.
    const coupons = await getCustomerCoupons(uid);
    const spent = orders.filter((o: any) => PAID_STATUSES.includes(o.status)).reduce((a: number, o: any) => a + Number(o.total || 0), 0);
    res.json({ user, conversations, orders, notes, spentCents: spent, coupons });
  } catch (err: any) {
    console.error('[CHAT TOOLS] profile:', err.message);
    res.status(500).json({ error: 'No se pudo cargar la ficha' });
  }
});

// POST /api/admin/chats/:id/notes { body } — nota interna sobre el cliente.
chatToolsRouter.post('/admin/chats/:id/notes', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  const auth = id ? await agentFor(req, res, id) : null;
  if (!id || !auth) return;
  const body = clean(req.body?.body, 2000);
  if (!body) return res.status(400).json({ error: 'Escribe la nota' });
  const { rows: [conv] } = await pool.query(`SELECT user_id FROM chat_conversations WHERE id = $1`, [id]);
  if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
  const { rows: [note] } = await pool.query(
    `INSERT INTO customer_notes (customer_user_id, author_user_id, author_name, body) VALUES ($1, $2, $3, $4)
     RETURNING id, author_user_id, author_name, body, created_at`, [conv.user_id, auth.user_id, await agentNameFor(auth.user_id), body]);
  res.json({ note });
});

// DELETE /api/admin/chats/:id/notes/:noteId — la borra su autor o un administrador.
chatToolsRouter.delete('/admin/chats/:id/notes/:noteId', async (req: any, res: any) => {
  const id = parseId(req.params.id);
  const auth = id ? await agentFor(req, res, id) : null;
  if (!id || !auth) return;
  const { rowCount } = await pool.query(
    `DELETE FROM customer_notes WHERE id = $1 AND ($2 OR author_user_id = $3 OR source = 'ia')`, [parseId(req.params.noteId) || 0, auth.isAdmin, auth.user_id]);
  if (!rowCount) return res.status(403).json({ error: 'No puedes borrar esta nota' });
  res.json({ ok: true });
});

// ── Estadísticas por asesor (administradores) ────────────────────────────

// GET /api/admin/chat-stats?month=YYYY-MM
chatToolsRouter.get('/admin/chat-stats', async (req: any, res: any) => {
  if (!(await requireAdminRole(req, res))) return;
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : new Date().toISOString().slice(0, 7);
  try {
    const { rows } = await pool.query(
      `WITH conv AS (
         SELECT c.id, c.agent_user_id, c.created_at, c.first_response_at, c.rating
         FROM chat_conversations c
         WHERE c.agent_user_id IS NOT NULL
           AND c.created_at >= ($1 || '-01')::date AND c.created_at < (($1 || '-01')::date + INTERVAL '1 month')),
       sales AS (
         SELECT co.conversation_id, SUM(COALESCE(co.attributed_cents, 0))::int AS revenue, SUM(COALESCE(co.commission_cents, 0))::int AS commission
         FROM chat_orders co JOIN orders o ON o.id = co.order_id
         WHERE o.status = ANY($2::text[]) GROUP BY co.conversation_id)
       SELECT conv.agent_user_id,
              count(*)::int AS attended,
              round(avg(extract(epoch FROM conv.first_response_at - conv.created_at)) FILTER (WHERE conv.first_response_at IS NOT NULL))::int AS avg_first_response_s,
              round(avg(conv.rating)::numeric, 2) AS avg_rating,
              count(conv.rating)::int AS ratings,
              count(s.conversation_id)::int AS converted,
              COALESCE(sum(s.revenue), 0)::int AS revenue,
              COALESCE(sum(s.commission), 0)::int AS commission
       FROM conv LEFT JOIN sales s ON s.conversation_id = conv.id
       GROUP BY conv.agent_user_id ORDER BY attended DESC`,
      [month, PAID_STATUSES]);
    for (const r of rows) {
      r.agent_name = await agentNameFor(r.agent_user_id);
      r.conversion = r.attended ? r.converted / r.attended : 0;
      r.avg_ticket = r.converted ? Math.round(r.revenue / r.converted) : 0;
    }
    // El asistente IA cuenta como un asesor más (19/12/2026): atiende casi
    // todas las conversaciones, así que su nota media es la que más dice de la
    // atención. «Conversión» = cuántas acabaron pidiendo a una persona.
    const { rows: [ai] } = await pool.query(
      `SELECT count(*)::int AS attended,
              round(avg(rating)::numeric, 2) AS avg_rating,
              count(rating)::int AS ratings,
              count(*) FILTER (WHERE handoff_conversation_id IS NOT NULL)::int AS converted
         FROM ai_chat_sessions
        WHERE created_at >= ($1 || '-01')::date AND created_at < (($1 || '-01')::date + INTERVAL '1 month')
          AND turns > 0`, [month]);
    if (ai && Number(ai.attended) > 0) {
      rows.push({
        agent_user_id: null,
        agent_name: 'Asistente IA',
        is_ai: true,
        attended: Number(ai.attended),
        avg_first_response_s: null,
        avg_rating: ai.avg_rating,
        ratings: Number(ai.ratings),
        converted: Number(ai.converted),
        revenue: 0,
        commission: 0,
        conversion: Number(ai.attended) ? Number(ai.converted) / Number(ai.attended) : 0,
        avg_ticket: 0,
      });
    }
    const { rows: [w] } = await pool.query(
      `SELECT count(*) FILTER (WHERE agent_user_id IS NULL AND status = 'waiting')::int AS waiting_now,
              count(*) FILTER (WHERE offline)::int AS offline_messages
       FROM chat_conversations WHERE created_at >= ($1 || '-01')::date AND created_at < (($1 || '-01')::date + INTERVAL '1 month')`, [month]);
    res.json({ month, agents: rows, ...w });
  } catch (err: any) {
    console.error('[CHAT TOOLS] stats:', err.message);
    res.status(500).json({ error: 'No se pudieron calcular las estadísticas' });
  }
});

// ── Tareas automáticas ───────────────────────────────────────────────────

const INACTIVITY_WARN_MIN = 10;
const INACTIVITY_CLOSE_MIN = 5;

/**
 * Cierre por inactividad: si el cliente no contesta al asesor en 10 minutos,
 * «¿Sigues ahí?» (con notificación); si sigue sin contestar 5 minutos más, se
 * cierra y el asesor queda libre para el siguiente. No aplica a los mensajes
 * dejados fuera de horario (el cliente puede volver horas después).
 */
async function inactivityJob() {
  const { rows } = await pool.query(
    `SELECT c.id, c.user_id, c.agent_name, c.inactivity_warned_at, c.customer_typing_at,
            (SELECT max(created_at) FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender = 'customer') AS last_customer,
            (SELECT max(created_at) FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender = 'agent') AS last_agent
     FROM chat_conversations c
     WHERE c.status = 'open' AND c.agent_user_id IS NOT NULL AND NOT c.offline`);
  const now = Date.now();
  for (const c of rows) {
    const lastAgent = c.last_agent ? new Date(c.last_agent).getTime() : 0;
    const lastCustomer = c.last_customer ? new Date(c.last_customer).getTime() : 0;
    const typing = c.customer_typing_at && now - new Date(c.customer_typing_at).getTime() < 30_000;
    if (!lastAgent || lastCustomer > lastAgent || typing) continue; // le toca al asesor, o el cliente está escribiendo
    if (!c.inactivity_warned_at && now - lastAgent > INACTIVITY_WARN_MIN * 60_000) {
      const { rowCount } = await pool.query(
        `UPDATE chat_conversations SET inactivity_warned_at = NOW() WHERE id = $1 AND inactivity_warned_at IS NULL`, [c.id]);
      if (!rowCount) continue;
      await addMessage(c.id, 'system', `¿Sigues ahí? Si no respondes en ${INACTIVITY_CLOSE_MIN} minutos cerraremos la conversación (podrás volver a escribirnos cuando quieras).`);
      sendPushToUser(c.user_id, { title: `${c.agent_name || 'Tu asesor'}: ¿sigues ahí?`, body: 'Responde para seguir con tu consulta.', url: '/?chat=1', tag: `chat-${c.id}` }).catch(() => {});
    } else if (c.inactivity_warned_at && now - new Date(c.inactivity_warned_at).getTime() > INACTIVITY_CLOSE_MIN * 60_000) {
      const { rowCount } = await pool.query(
        `UPDATE chat_conversations SET status = 'closed', closed_at = NOW(), closed_by = 'inactivity' WHERE id = $1 AND status = 'open'`, [c.id]);
      if (rowCount) await addMessage(c.id, 'system', 'Hemos cerrado la conversación por inactividad. Si necesitas algo más, escríbenos de nuevo.');
    }
  }
}

/**
 * Recordatorio del pedido preparado en el chat que sigue sin pagar a las 24 h:
 * notificación y email al cliente con el botón de pago, mensaje en la
 * conversación y aviso al asesor. Una sola vez por pedido.
 */
async function unpaidOrdersJob() {
  const { rows } = await pool.query(
    `UPDATE chat_orders co SET reminder_sent_at = NOW()
     FROM chat_orders x LEFT JOIN orders o ON o.id = x.order_id
     WHERE co.id = x.id AND co.reminder_sent_at IS NULL AND co.status <> 'cancelled'
       AND co.created_at < NOW() - INTERVAL '24 hours' AND co.created_at > NOW() - INTERVAL '7 days'
       AND (x.order_id IS NULL OR o.status IN ('pending', 'pending_payment', 'payment_failed'))
     RETURNING co.id, co.user_id, co.conversation_id, co.agent_user_id, co.agent_name, co.token, co.estimate_cents`);
  for (const co of rows) {
    const url = `${PUBLIC_URL}/checkout?propuesta=${co.token}`;
    const total = co.estimate_cents ? ` (${eur(co.estimate_cents)} aprox.)` : '';
    const agent = co.agent_name || 'tu asesor';
    sendPushToUser(co.user_id, {
      title: 'Tu pedido te espera',
      body: `El pedido que te preparó ${agent}${total} sigue disponible. Pulsa para revisar el envío y pagar.`,
      url: `/checkout?propuesta=${co.token}`, tag: `pedido-${co.id}`,
    }).catch(() => {});
    const who = await customerName(co.user_id);
    if (who.email) {
      sendTemplatedEmail('generic', who.email, {
        subject: 'Tu pedido te espera · Escapes y Más',
        body: `Hola${who.name && !who.name.includes('@') ? ` ${who.name.split(' ')[0]}` : ''},\n\n${agent} te preparó un pedido${total} en el chat de escapesymas.com y todavía no lo has completado.\n\nSigue disponible: revisa los datos de envío y págalo cuando quieras desde el botón.`,
        cta: { label: 'Ir al envío y pago', url },
      }).catch((e) => console.error('[CHAT TOOLS] reminder email:', e.message));
    }
    if (co.conversation_id) {
      const { rows: [c] } = await pool.query(`SELECT status FROM chat_conversations WHERE id = $1`, [co.conversation_id]);
      if (c && c.status !== 'closed') await addMessage(co.conversation_id, 'system', 'Te recordamos que tu pedido preparado sigue pendiente de pago.');
      notifyLiveChat({
        conversationId: co.conversation_id, title: `⏰ ${who.name} no ha pagado el pedido`,
        body: `Le hemos enviado un recordatorio${total}.`, agentUserId: co.agent_user_id,
      }).catch(() => {});
    }
  }
}

let started = false;
/** Arranca las tareas automáticas del chat (una vez por proceso). */
export function startChatJobs() {
  if (started) return;
  started = true;
  const run = (name: string, fn: () => Promise<void>) => fn().catch((err) => console.error(`[CHAT JOBS] ${name}:`, err.message));
  setInterval(() => run('inactividad', inactivityJob), 60_000);
  setInterval(() => run('pedidos sin pagar', unpaidOrdersJob), 10 * 60_000);
  setInterval(() => run('notas de la IA', customerNotesJob), 60_000);
  // Correos de valoración: el cliente tiene 10 minutos desde que el asesor cierra.
  setInterval(() => run('valoraciones', ratingEmailsJob), 2 * 60_000);
  setTimeout(() => run('pedidos sin pagar', unpaidOrdersJob), 60_000);
}
