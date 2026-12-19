/**
 * De dónde viene una visita cuando el navegador no envía referrer (19/12/2026).
 *
 * Los asistentes de IA (ChatGPT, Perplexity, Claude, Copilot…) abren los enlaces
 * **sin referrer**, así que en las estadísticas de Umami salen como «directo»:
 * no hay forma de separarlos porque Umami no guarda el user-agent.
 *
 * Nuestro seguimiento de visitas sí lo recibe (lo manda el navegador en la
 * petición), así que aquí se clasifica la visita y se guarda por sesión.
 *
 * Solo se guarda la familia (ChatGPT, Perplexity…), nunca el user-agent
 * completo: es un dato de navegación del visitante que no hace falta.
 */
import { pool } from '../db.js';

/** Familias de asistentes que se reconocen. */
const AI_FAMILIES: { re: RegExp; name: string }[] = [
  { re: /chatgpt-user|chatgpt-agent/i, name: 'ChatGPT' },
  { re: /perplexity-user/i, name: 'Perplexity' },
  { re: /claude-web|claudebot|anthropic-ai/i, name: 'Claude' },
  { re: /copilot\//i, name: 'Copilot' },
  { re: /gemini-user/i, name: 'Gemini' },
];

/** Familia de la visita según el user-agent ('navegador' si no es un asistente). */
export function visitorFamily(userAgent?: string | null): string {
  const ua = String(userAgent || '').trim();
  if (!ua) return 'navegador';
  for (const f of AI_FAMILIES) {
    if (f.re.test(ua)) return f.name;
  }
  return 'navegador';
}

/**
 * Guarda de qué familia es la visita (solo la primera vez de cada sesión).
 * Devuelve false si no se pudo guardar (nunca rompe el seguimiento).
 */
export async function recordVisitSource(input: {
  sessionId?: string | null;
  referrer?: string | null;
  userAgent?: string | null;
}): Promise<boolean> {
  const sid = String(input.sessionId || '').trim();
  if (!sid || sid.length > 64) return false;
  const referrer = String(input.referrer || '').trim().slice(0, 500) || null;
  const family = visitorFamily(input.userAgent);
  try {
    await pool.query(
      `INSERT INTO visitor_sources (session_id, family, referrer, first_seen, last_seen)
       VALUES ($1, $2, $3, NOW(), NOW())
       ON CONFLICT (session_id) DO UPDATE SET last_seen = NOW()`,
      [sid, family, referrer]);
    return true;
  } catch (err: any) {
    console.error('[VISITOR SOURCE]:', err.message);
    return false;
  }
}

/** Lo mismo, pero con las fechas exactas del periodo [desde, hasta). */
export async function directTrafficByFamilyBetween(desde: Date, hasta: Date): Promise<{ family: string; sessions: number }[]> {
  try {
    const { rows } = await pool.query(
      `SELECT v.family, count(*)::int AS sessions
         FROM visitor_sources v
        WHERE v.first_seen >= $1 AND v.first_seen < $2
          AND (v.referrer IS NULL OR v.referrer = '')
        GROUP BY v.family ORDER BY sessions DESC`,
      [desde, hasta]);
    return rows.map((r: any) => ({ family: r.family, sessions: Number(r.sessions) || 0 }));
  } catch (err: any) {
    console.error('[VISITOR SOURCE] breakdown:', err.message);
    return [];
  }
}
