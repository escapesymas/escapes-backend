/**
 * Traducción bajo demanda del catálogo al portugués de Portugal (nombres de producto, descripciones y categorías).
 *
 * - Solo se traduce contenido NUESTRO que sale de la base de datos (nunca texto libre del cliente).
 * - Cada texto se guarda en `content_translations` por el sha256 del original: una vez traducido, no se vuelve a pedir a la IA.
 * - Validación: la salida no puede estar vacía, traer caracteres chinos ni, en HTML, cambiar el número o tipo de etiquetas.
 *   Si no pasa, se descarta y el texto se queda en español.
 * - Límites: `I18N_DAILY_LIMIT` traducciones nuevas al día (por defecto 3000; cuenta los intentos, salgan bien o mal),
 *   como máximo 2 llamadas a la IA a la vez, y sin repetir en paralelo el mismo texto.
 * - Sin `MINIMAX_API_KEY` o en el entorno de pruebas devuelve null: se ve el original.
 */
import crypto from 'crypto';
import { pool } from '../db.js';
import { minimaxClient, CHAT_MODEL } from '../chatbot/minimax.js';
import { isStaging } from './app-env.js';

export const LANG = 'pt';
/** Descripciones más largas que esto no se traducen (ahorro y riesgo de cortes). */
export const MAX_CHARS = 12000;
const CONCURRENCY = 2;
const CJK_RE = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const TAG_RE = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)[^>]*>/g;

export const SYSTEM_TEXT = `Eres traductor de una tienda online de recambios y accesorios de moto.
Traduce el texto del usuario del español al portugués de Portugal (de Portugal, no brasileño).
Reglas:
- Traducción fiel: no añadas, quites ni inventes nada.
- Deja tal cual marcas, modelos, referencias, códigos, medidas, cifras y unidades.
- Responde SOLO con la traducción, sin comillas ni explicaciones.`;

const SYSTEM_HTML = `${SYSTEM_TEXT}
- El texto es HTML: conserva exactamente todas las etiquetas y sus atributos, en el mismo orden; traduce solo el texto visible.`;

export const SYSTEM_LIST = `Eres traductor de nombres de categorías de una tienda online de recambios de moto.
Te paso un array JSON de nombres en español. Devuelve SOLO un array JSON del mismo largo y en el mismo orden,
con cada nombre traducido al portugués de Portugal. Deja tal cual marcas y referencias.`;

// ── Funciones puras ──────────────────────────────────────────────────────

export const hashText = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

/** ¿Merece la pena traducirlo? Texto con letras, no vacío y dentro del límite. */
export function isTranslatable(s: string): boolean {
  const t = String(s || '').trim();
  return t.length > 0 && t.length <= MAX_CHARS && /[a-záéíóúñü]/i.test(t);
}

/** ¿Es HTML (trae alguna etiqueta)? */
export const looksHtml = (s: string): boolean => /<\/?[a-zA-Z][^>]*>/.test(s);

/** Lista ordenada de etiquetas («p», «/p», «br»…): dos textos con las mismas etiquetas dan la misma firma. */
export function tagSignature(s: string): string[] {
  return [...String(s || '').matchAll(TAG_RE)].map((m) => `${m[1]}${m[2].toLowerCase()}`).sort();
}

/** Quita el razonamiento del modelo (<think>…</think> o el cierre suelto «…</think>») y deja la respuesta. */
export function cleanModelOutput(raw: string): string {
  let out = String(raw || '');
  const close = [...out.matchAll(/<\/\s*(mm:)?think(ing)?\s*>/gi)].pop();
  if (close) out = out.slice(close.index! + close[0].length);
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, '');
  return out.trim();
}

/** Comprueba la traducción frente al original. Devuelve false si no se debe usar. */
export function isValidTranslation(source: string, out: unknown, html = false): out is string {
  if (typeof out !== 'string') return false;
  const t = out.trim();
  if (!t) return false;
  if (CJK_RE.test(t) || /<\/?think/i.test(t)) return false;
  if (html) {
    const a = tagSignature(source), b = tagSignature(t);
    if (a.length !== b.length || a.some((x, i) => x !== b[i])) return false;
  } else if (looksHtml(t) && !looksHtml(source)) {
    return false;
  }
  const la = source.trim().length, lb = t.length;
  return la < 25 || (lb >= la * 0.4 && lb <= la * 2.5);
}

/** Lee el JSON de un array de la respuesta del modelo (o null si no lo es). */
export function parseList(raw: string, expected: number): unknown[] | null {
  const text = cleanModelOutput(raw);
  try {
    const arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
    return Array.isArray(arr) && arr.length === expected ? arr : null;
  } catch {
    return null;
  }
}

// ── Estado y límites ─────────────────────────────────────────────────────

/** ¿Hay clave y no estamos en el entorno de pruebas? */
export function translationEnabled(): boolean {
  return !isStaging() && !!process.env.MINIMAX_API_KEY;
}

const dailyLimit = (): number => Number(process.env.I18N_DAILY_LIMIT) || 3000;

/** Cupo del día: cuenta los intentos (también los fallidos) y se apunta ANTES de llamar, para que una ráfaga no lo desborde.
 *  Al arrancar el servidor parte de lo ya guardado hoy. */
let quotaDay = '';
let quotaUsed = 0;
export async function takeQuota(n = 1): Promise<boolean> {
  const today = new Date().toISOString().slice(0, 10);
  if (quotaDay !== today) {
    const { rows: [r] } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM content_translations WHERE origin = 'demand' AND created_at >= date_trunc('day', now())`,
    );
    if (quotaDay !== today) { quotaDay = today; quotaUsed = r.n; failed.clear(); }
  }
  if (quotaUsed + n > dailyLimit()) return false;
  quotaUsed += n;
  return true;
}

/** Textos que hoy han dado una traducción inválida: no se vuelven a pedir (si no, cada visita pagaría otra llamada). */
const failed = new Set<string>();
/** Marca un texto como no traducible en este proceso (lo usa la pasada masiva). */
export function markFailed(hash: string): void { failed.add(hash); }
export const isFailed = (hash: string): boolean => failed.has(hash);

/** Si la IA responde con error (sin saldo, caída, red), se deja de llamar un rato y después se reintenta solo. */
const PAUSE_MS = 10 * 60_000;
let pausedUntil = 0;
export const paused = (): boolean => Date.now() < pausedUntil;
export function pause(e: any): void {
  if (!paused()) console.warn('[i18n] la IA falla, se pausa 10 min:', e?.message || e);
  pausedUntil = Date.now() + PAUSE_MS;
}

/** Como mucho CONCURRENCY llamadas a la IA a la vez; al soltar una, se pasa el turno sin dejar hueco. */
let active = 0;
const waiting: Array<() => void> = [];
export async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

/** Llamada al modelo (mismo cliente y opciones que el chatbot). */
export async function ask(system: string, user: string): Promise<string> {
  const r: any = await minimaxClient.chat.completions.create({
    model: CHAT_MODEL,
    temperature: 0.1,
    max_tokens: 8000,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    reasoning_split: true,
    reasoning_effort: 'low',
  } as any, { timeout: 60_000, maxRetries: 0 });
  // Respuesta cortada por longitud: no se guarda media traducción.
  if (r.choices?.[0]?.finish_reason === 'length') return '';
  return cleanModelOutput(String(r.choices?.[0]?.message?.content || ''));
}

// ── Caché ────────────────────────────────────────────────────────────────

/** Traducciones guardadas para una lista de hashes (hash → texto). */
export async function readCached(hashes: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!hashes.length) return out;
  const { rows } = await pool.query<{ hash: string; translated: string }>(
    `SELECT hash, translated FROM content_translations WHERE lang = $1 AND hash = ANY($2::text[])`,
    [LANG, hashes],
  );
  for (const r of rows) out.set(r.hash, r.translated);
  return out;
}

const inflight = new Map<string, Promise<string | null>>();

/** Traduce un texto (o lo saca de la caché). Devuelve null si no hay traducción válida: se ve el original. */
export async function translateText(source: string, opts: { html?: boolean } = {}): Promise<string | null> {
  if (!translationEnabled() || !isTranslatable(source)) return null;
  const hash = hashText(source);
  const hit = (await readCached([hash])).get(hash);
  if (hit) return hit;
  const key = `${LANG}:${hash}`;
  const running = inflight.get(key);
  if (running) return running;
  if (failed.has(hash) || paused()) return null;
  const html = opts.html ?? looksHtml(source);
  const p = (async () => {
    try {
      if (!(await takeQuota())) return null;
      return await withSlot(async () => {
        if (paused()) return null;
        let out: string;
        try {
          out = await ask(html ? SYSTEM_HTML : SYSTEM_TEXT, source);
        } catch (e: any) {
          pause(e);
          return null;
        }
        if (!isValidTranslation(source, out, html)) {
          console.warn('[i18n] traducción descartada (no cuadra con el original)');
          failed.add(hash);
          return null;
        }
        await pool.query(
          `INSERT INTO content_translations (hash, lang, source, translated) VALUES ($1, $2, $3, $4)
           ON CONFLICT (hash, lang) DO NOTHING`,
          [hash, LANG, source, out.trim()],
        );
        return out.trim();
      });
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

// ── Categorías (en lotes, en segundo plano) ──────────────────────────────

const CAT_CHUNK = 20;
let catJob: Promise<void> | null = null;

/** Traducciones de categorías que ya hay (nombre español → portugués) y los nombres que faltan. */
export async function categoryTranslations(names: string[]): Promise<{ categorias: Record<string, string>; missing: string[] }> {
  if (!translationEnabled()) return { categorias: {}, missing: [] };
  const cached = await readCached(names.map(hashText));
  const categorias: Record<string, string> = {};
  const missing: string[] = [];
  for (const n of names) {
    const t = cached.get(hashText(n));
    if (t) categorias[n] = t;
    else if (isTranslatable(n) && !failed.has(hashText(n))) missing.push(n);
  }
  return { categorias, missing };
}

/** Traduce en segundo plano los nombres de categoría que faltan, de CAT_CHUNK en CAT_CHUNK. Una sola pasada a la vez. */
export function startCategoryTranslation(names: string[]): void {
  if (catJob || paused() || !names.length) return;
  catJob = (async () => {
    try {
      for (let i = 0; i < names.length; i += CAT_CHUNK) {
        const chunk = names.slice(i, i + CAT_CHUNK);
        if (!(await takeQuota(chunk.length))) break;
        let list: unknown[] | null = null;
        try {
          list = parseList(await withSlot(() => ask(SYSTEM_LIST, JSON.stringify(chunk))), chunk.length);
        } catch (e: any) {
          pause(e);
          break;
        }
        if (!list) { chunk.forEach((c) => failed.add(hashText(c))); continue; }
        for (let k = 0; k < chunk.length; k++) {
          if (!isValidTranslation(chunk[k], list[k])) { failed.add(hashText(chunk[k])); continue; }
          await pool.query(
            `INSERT INTO content_translations (hash, lang, source, translated) VALUES ($1, $2, $3, $4)
             ON CONFLICT (hash, lang) DO NOTHING`,
            [hashText(chunk[k]), LANG, chunk[k], String(list[k]).trim()],
          );
        }
      }
    } finally {
      catJob = null;
    }
  })();
}
