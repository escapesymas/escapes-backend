/**
 * Traducción MASIVA al portugués de Portugal del catálogo publicado (categorías, nombres y descripciones).
 *
 * Complementa a `lib/content-translation.ts` (la traducción bajo demanda). Aquí:
 * - Apagado salvo que `app_settings.i18n_bulk` valga `"on"`. Se revisa en cada pasada.
 * - Una pasada a la vez, cada 5 min (lo programa index.ts), con presupuesto de ~4 min.
 * - Orden: (a) categorías; (b) nombres; (c) descripciones. Dentro de cada una: primero productos con stock y escape,
 *   luego con stock, luego el resto. Se recorre por id (keyset), nunca cargando el catálogo entero.
 * - Descripciones: se trocean en segmentos (texto entre etiquetas y frases). Cada segmento distinto se traduce una vez
 *   (guardado por su sha256). Cuando todos están, la descripción se recompone y se guarda por el sha256 de la COMPLETA,
 *   que es la clave que lee el endpoint.
 * - Filas con `origin = 'bulk'`. Tope diario de caracteres de origen: `I18N_BULK_DAILY_CHARS` (3.000.000 por defecto).
 * - Si la IA da error, se corta la pasada y se pausa 10 min (la misma pausa que la traducción bajo demanda).
 *   Lo que la IA devuelve inválido se salta y no se reintenta en este proceso.
 */
import { pool } from '../db.js';
import {
  LANG, MAX_CHARS, ask, hashText, isFailed, isTranslatable, isValidTranslation,
  markFailed, paused, parseList, pause, readCached, translationEnabled, withSlot,
} from './content-translation.js';

/** Tamaño máximo de un lote (textos y caracteres) por llamada a la IA. */
export const BATCH_MAX_ITEMS = 40;
export const BATCH_MAX_CHARS = 3000;
/** Productos por página de la consulta keyset. */
const PAGE = 200;
const PASS_BUDGET_MS = 4 * 60_000;
/** Tras recorrer el catálogo entero no se vuelve a recorrer en este tiempo (los productos nuevos entran en la siguiente). */
const REST_MS = 6 * 60 * 60_000;
let restUntil = 0;

const SYSTEM_BATCH = `Eres traductor de una tienda online de recambios y accesorios de moto.
Te paso un array JSON de textos en español. Devuelve SOLO un array JSON del mismo largo y en el mismo orden,
con cada texto traducido al portugués de Portugal (de Portugal, no brasileño).
Reglas: traducción fiel, sin añadir ni quitar nada; deja tal cual marcas, modelos, referencias, códigos, medidas y cifras.`;

// ── Funciones puras ──────────────────────────────────────────────────────

/** Trozo de un contenido: `raw` se copia tal cual; `text` es un trozo con letras que se traduce. */
export type Piece = { raw: string } | { text: string };

/**
 * Trocea una descripción en trozos. Las etiquetas HTML y los separadores (saltos de línea y «. ») quedan en `raw`;
 * los espacios alrededor de cada trozo con letras también. Concatenar todos los `raw` y `text` da el original exacto.
 */
export function splitContent(s: string, html = true): Piece[] {
  const out: Piece[] = [];
  const pushRun = (run: string) => {
    // Separadores: saltos de línea o fin de frase. Los impares del split son separadores (se copian tal cual).
    const parts = run.split(/(\s*\n\s*|(?<=[.!?])\s+)/);
    parts.forEach((part, i) => {
      if (i % 2 === 1) { out.push({ raw: part }); return; }
      const m = part.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
      if (m[2] && isTranslatable(m[2])) {
        if (m[1]) out.push({ raw: m[1] });
        out.push({ text: m[2] });
        if (m[3]) out.push({ raw: m[3] });
      } else if (part) {
        out.push({ raw: part });
      }
    });
  };
  if (!html) {
    pushRun(s);
    return out;
  }
  // Los impares son etiquetas (se copian tal cual); los pares son texto visible.
  s.split(/(<[^>]*>)/).forEach((part, i) => {
    if (i % 2 === 1) { if (part) out.push({ raw: part }); }
    else if (part) pushRun(part);
  });
  return out;
}

/** Textos distintos de los trozos traducibles, en orden de aparición. */
export function segmentsOf(pieces: Piece[]): string[] {
  const seen = new Set<string>();
  for (const p of pieces) if ('text' in p) seen.add(p.text);
  return [...seen];
}

/** Recompone el contenido: `tr` da la traducción de cada trozo (undefined = se deja el original). */
export function recompose(pieces: Piece[], tr: (text: string) => string | undefined): string {
  return pieces.map((p) => ('raw' in p ? p.raw : (tr(p.text) ?? p.text))).join('');
}

/** Agrupa textos en lotes de hasta `maxItems` textos y `maxChars` caracteres (un texto largo va solo). */
export function planBatches(items: string[], maxItems = BATCH_MAX_ITEMS, maxChars = BATCH_MAX_CHARS): string[][] {
  const batches: string[][] = [];
  let cur: string[] = [];
  let chars = 0;
  for (const t of items) {
    if (cur.length && (cur.length >= maxItems || chars + t.length > maxChars)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(t);
    chars += t.length;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

// ── Estado, presupuesto y cortes ─────────────────────────────────────────

/** Se lanza para cortar la pasada (tiempo, cupo, IA caída). No es un error de programación. */
class Stop extends Error {}

const BUCKETS = ['stock-escape', 'stock', 'resto'] as const;
type Bucket = (typeof BUCKETS)[number];
const ESC = `(c.slug = 'escapes' OR p.name ~* '\\m(escape|escapes|silenciador|silencioso)\\M')`;
const BUCKET_SQL: Record<Bucket, string> = {
  'stock-escape': `p.stock > 0 AND COALESCE(${ESC}, false)`,
  stock: `p.stock > 0 AND NOT COALESCE(${ESC}, false)`,
  resto: `NOT (COALESCE(p.stock, 0) > 0)`,
};

let running = false;
let deadline = 0;
/** Último id procesado por cada fase y cubo (se sigue por ahí en la siguiente pasada). */
const cursor = new Map<string, number>();
let budgetDay = '';
let budgetUsed = 0;

const dailyCharLimit = (): number => Number(process.env.I18N_BULK_DAILY_CHARS) || 3_000_000;

/** ¿Está encendida la pasada en `app_settings.i18n_bulk`? */
export async function bulkEnabled(): Promise<boolean> {
  const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = 'i18n_bulk' LIMIT 1`);
  return String(rows[0]?.value ?? '') === 'on';
}

/** Carga, una vez al día, los caracteres de origen ya traducidos hoy por la pasada masiva. */
async function loadBudget(): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  if (budgetDay === today) return;
  const { rows: [r] } = await pool.query<{ n: string }>(
    `SELECT COALESCE(sum(length(source)), 0)::text AS n FROM content_translations
      WHERE origin = 'bulk' AND created_at >= date_trunc('day', now())`,
  );
  budgetDay = today;
  budgetUsed = Number(r.n);
}

async function save(source: string, translated: string): Promise<void> {
  await pool.query(
    `INSERT INTO content_translations (hash, lang, source, translated, origin) VALUES ($1, $2, $3, $4, 'bulk')
     ON CONFLICT (hash, lang) DO NOTHING`,
    [hashText(source), LANG, source, translated],
  );
}

/**
 * Traduce un lote (ya agrupado) y guarda lo válido. Devuelve traducciones por texto original.
 * Si la IA no devuelve un array del largo pedido (p. ej. cortada), reparte el lote en textos sueltos.
 */
async function translateBatch(texts: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!texts.length) return out;
  if (Date.now() >= deadline) throw new Stop('tiempo');
  if (paused()) throw new Stop('pausa');
  await loadBudget();
  const chars = texts.reduce((a, t) => a + t.length, 0);
  if (budgetUsed + chars > dailyCharLimit()) throw new Stop('cupo diario');
  budgetUsed += chars;

  let list: unknown[] | null;
  try {
    const raw = await withSlot(() => ask(SYSTEM_BATCH, JSON.stringify(texts)));
    list = parseList(raw, texts.length);
  } catch (e: any) {
    pause(e);
    throw new Stop('IA');
  }
  if (!list) {
    if (texts.length > 1) {
      for (const t of texts) (await translateBatch([t])).forEach((v, k) => out.set(k, v));
      return out;
    }
    markFailed(hashText(texts[0]));
    return out;
  }
  for (let i = 0; i < texts.length; i++) {
    const src = texts[i];
    const v = list[i];
    if (!isValidTranslation(src, v)) { markFailed(hashText(src)); continue; }
    const t = v.trim();
    await save(src, t);
    out.set(src, t);
  }
  return out;
}

/** Traduce los textos que faltan (sin caché y no descartados) y devuelve el mapa completo de lo que hay. */
async function ensureTexts(texts: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(texts.filter((t) => isTranslatable(t) && !isFailed(hashText(t))))];
  const have = await readCached(uniq.map(hashText));
  const map = new Map<string, string>();
  const missing: string[] = [];
  for (const t of uniq) {
    const h = have.get(hashText(t));
    if (h) map.set(t, h);
    else missing.push(t);
  }
  for (const batch of planBatches(missing)) {
    (await translateBatch(batch)).forEach((v, k) => map.set(k, v));
  }
  return map;
}

// ── Fases ────────────────────────────────────────────────────────────────

/** (a) Categorías: pocas, en lotes. */
async function doCategories(): Promise<void> {
  const { rows } = await pool.query<{ name: string }>(
    `SELECT DISTINCT name FROM categories WHERE name IS NOT NULL AND name <> ''`,
  );
  const names = rows.map((r) => r.name);
  const have = await readCached(names.map(hashText));
  const missing = names.filter((n) => !have.has(hashText(n)) && isTranslatable(n) && !isFailed(hashText(n)));
  for (let i = 0; i < missing.length; i += 20) await translateBatch(missing.slice(i, i + 20));
}

/** (b) Nombres y (c) descripciones de los productos publicados, por cubos y por id. */
async function doBucket(kind: 'names' | 'desc', bucket: Bucket): Promise<void> {
  const key = `${kind}:${bucket}`;
  for (;;) {
    if (Date.now() >= deadline) throw new Stop('tiempo');
    const last = cursor.get(key) ?? 0;
    const { rows } = await pool.query<{ id: number; name: string; description: string | null }>(
      `SELECT p.id, p.name, p.description
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.status = 'published' AND p.id > $1 AND ${BUCKET_SQL[bucket]}
        ORDER BY p.id LIMIT $2`,
      [last, PAGE],
    );
    if (!rows.length) { cursor.delete(key); return; } // fin del cubo: la siguiente pasada empieza de nuevo
    if (kind === 'names') {
      await ensureTexts(rows.map((r) => r.name));
    } else {
      await doDescriptions(rows.filter((r) => r.description).map((r) => r.description as string));
    }
    cursor.set(key, rows[rows.length - 1].id);
  }
}

/** Recompone cada descripción cuando todos sus trozos están traducidos y la guarda por su sha256 completo. */
async function doDescriptions(descs: string[]): Promise<void> {
  const todo = descs.filter((d) => d.length <= MAX_CHARS && isTranslatable(d) && !isFailed(hashText(d)));
  const doneFull = await readCached(todo.map(hashText));
  const pending = todo.filter((d) => !doneFull.has(hashText(d)));
  if (!pending.length) return;
  const plans = pending.map((d) => ({ d, pieces: splitContent(d, true) }));
  const allTexts = plans.flatMap((p) => segmentsOf(p.pieces));
  const tr = await ensureTexts(allTexts);
  for (const { d, pieces } of plans) {
    const segs = segmentsOf(pieces);
    if (segs.some((s) => !tr.has(s))) { markFailed(hashText(d)); continue; }
    const out = recompose(pieces, (t) => tr.get(t));
    if (!isValidTranslation(d, out, true)) { markFailed(hashText(d)); continue; }
    await save(d, out);
  }
}

// ── Pasada ───────────────────────────────────────────────────────────────

/** Una pasada: categorías, nombres y descripciones, con presupuesto de tiempo. Llamar desde el programador. */
export async function runBulkPass(): Promise<void> {
  if (running || Date.now() < restUntil || !translationEnabled() || paused()) return;
  running = true;
  deadline = Date.now() + PASS_BUDGET_MS;
  const t0 = Date.now();
  try {
    if (!(await bulkEnabled())) return;
    await doCategories();
    for (const kind of ['names', 'desc'] as const) {
      for (const bucket of BUCKETS) await doBucket(kind, bucket);
    }
    restUntil = Date.now() + REST_MS;
    console.log(`[i18n-bulk] pasada completa en ${Math.round((Date.now() - t0) / 1000)} s`);
  } catch (e: any) {
    if (e instanceof Stop) console.log(`[i18n-bulk] pasada cortada (${e.message}) tras ${Math.round((Date.now() - t0) / 1000)} s`);
    else console.error('[i18n-bulk] error:', e?.message || e);
  } finally {
    running = false;
  }
}
