/**
 * ¿Bihr entrega este producto directamente al cliente? (26/12/2026)
 *
 * Es el campo «Is Drop-Shipping Allowed» del catálogo de Bihr (API v3). Ojo:
 * no es lo mismo que nuestra columna `dropshipping`, que viene del catálogo
 * antiguo (v2.1) y significa otra cosa: que el fabricante se lo envía a Bihr
 * bajo pedido. Por eso no coinciden.
 *
 * Lo que se hace aquí:
 *   1. Se pide el catálogo «Products» de la v3 (CSV en ZIP, en español).
 *   2. Se lee su campo «Is Drop-Shipping Allowed» por número de parte.
 *   3. Se guarda en `products.bihr_direct_ok`.
 *
 * La tienda muestra siempre como agotado lo que esté en FALSE: si Bihr no lo
 * entrega al cliente final, no lo podemos servir.
 */
import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { pool } from '../db.js';
import { isStaging } from './app-env.js';

const execAsync = promisify(exec);
const BIHR_API_BASE = process.env.BIHR_API_BASE || 'https://api.bihr.net';
const BIHR_USERNAME = process.env.BIHR_USERNAME || '';
const BIHR_MACKEY = process.env.BIHR_MACKEY || '';

export interface BihrDirectSyncResult {
  ok: boolean;
  motivo?: string;
  /** Filas del catálogo leídas. */
  leidas: number;
  /** Productos nuestros actualizados. */
  actualizadas: number;
  /** Productos que Bihr NO entrega al cliente final. */
  sinEntregaDirecta: number;
  /** Productos que estaban agotados por no tener entrega directa y han vuelto a estar disponibles. */
  reactivados: number;
  /** Los primeros nombres de los reactivados, para el aviso. */
  nombresReactivados: string[];
  duracionMs: number;
}

let cachedToken = '';
let tokenExpiry = 0;

async function v3Token(): Promise<string> {
  const ahora = Date.now();
  if (cachedToken && ahora < tokenExpiry - 120000) return cachedToken;
  const form = new URLSearchParams();
  form.append('UserName', BIHR_USERNAME);
  form.append('PassWord', BIHR_MACKEY);
  // El endpoint del token de Bihr tarda a veces más de medio minuto: se le da margen y un reintento.
  let res: Response | null = null;
  for (let intento = 1; intento <= 2 && !res; intento++) {
    try {
      const r = await fetch(`${BIHR_API_BASE}/api/v3/Authentication/Token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: AbortSignal.timeout(90000),
      });
      if (r.ok) res = r;
      else if (intento === 2) throw new Error(`Bihr v3: no se pudo iniciar sesión (${r.status})`);
    } catch (e: any) {
      if (intento === 2) throw e;
      await new Promise((r2) => setTimeout(r2, 10000));
    }
  }
  if (!res) throw new Error('Bihr v3: no se pudo iniciar sesión');
  const j: any = await res.json().catch(() => ({}));
  const token = j.access_token || j.token || j.Token || j.bearerToken;
  if (!token) throw new Error('Bihr v3: la respuesta no trae token');
  cachedToken = token;
  tokenExpiry = ahora + 25 * 60 * 1000;
  return token;
}

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pide el catálogo «Products» y devuelve la ruta del CSV ya extraído. */
async function descargarCatalogoProducts(): Promise<string> {
  const token = await v3Token();
  const cab = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' };

  const peticion = await fetch(`${BIHR_API_BASE}/api/v3/Catalogs/Request`, {
    method: 'POST',
    headers: cab,
    body: JSON.stringify({ catalogType: 'Products', compressionType: 'ZIP', serializationType: 'CSV', language: 'es' }),
    signal: AbortSignal.timeout(60000),
  });
  if (!peticion.ok) throw new Error(`Bihr v3: no se pudo pedir el catálogo (${peticion.status}): ${(await peticion.text()).slice(0, 300)}`);
  const creada: any = await peticion.json().catch(() => ({}));
  const requestId = creada.id;
  if (!requestId) throw new Error('Bihr v3: la petición de catálogo no trae identificador');

  // Bihr lo genera en segundo plano: se espera a que esté.
  let fileId = creada.catalogFileId || '';
  for (let i = 0; i < 120 && !fileId; i++) {
    await dormir(5000);
    const est = await fetch(`${BIHR_API_BASE}/api/v3/Catalogs/Request/${encodeURIComponent(requestId)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(60000),
    });
    if (!est.ok) continue;
    const j: any = await est.json().catch(() => ({}));
    if (j.status === 'Failed' || j.status === 'Cancelled') {
      throw new Error(`Bihr v3: la generación del catálogo falló (${j.status}): ${j.errorMessage || ''}`);
    }
    fileId = j.catalogFileId || '';
  }
  if (!fileId) throw new Error('Bihr v3: el catálogo no llegó a estar listo');

  const dir = path.join(process.cwd(), 'uploads', `bihr-v3-products-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const zipPath = path.join(dir, 'products.zip');
  const res = await fetch(`${BIHR_API_BASE}/api/v3/Catalogs/File/${encodeURIComponent(fileId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(600000),
  });
  if (!res.ok) throw new Error(`Bihr v3: no se pudo descargar el catálogo (${res.status})`);
  // El catálogo pesa cientos de MB: se guarda por trozos, sin cargarlo entero en memoria.
  const salida = fs.createWriteStream(zipPath);
  const lector = res.body?.getReader();
  if (!lector) throw new Error('Bihr v3: la descarga del catálogo no trae contenido');
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    if (!salida.write(Buffer.from(value))) await new Promise<void>((r2) => salida.once('drain', () => r2()));
  }
  await new Promise<void>((r2, err) => salida.end((e?: Error | null) => (e ? err(e) : r2())));

  await execAsync(`unzip -o "${zipPath}" -d "${dir}"`);
  const csvs = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.csv'));
  if (!csvs.length) throw new Error('Bihr v3: el ZIP del catálogo no trae ningún CSV');
  return path.join(dir, csvs[0]);
}

/** Parte una línea de CSV con comillas (el catálogo las usa en las descripciones). */
function partirCsv(linea: string, separador: string): string[] {
  const out: string[] = [];
  let campo = '';
  let enComillas = false;
  for (let i = 0; i < linea.length; i++) {
    const c = linea[i];
    if (enComillas) {
      if (c === '"') {
        if (linea[i + 1] === '"') { campo += '"'; i++; }
        else enComillas = false;
      } else campo += c;
      continue;
    }
    if (c === '"') { enComillas = true; continue; }
    if (c === separador) { out.push(campo); campo = ''; continue; }
    campo += c;
  }
  out.push(campo);
  return out;
}

/** Estado de la última pasada (para consultarlo mientras corre en segundo plano). */
let enMarcha = false;
let ultimo: BihrDirectSyncResult | null = null;

export function estadoSyncBihrDirect() {
  return { enMarcha, ultimo };
}

/**
 * Lanza la sincronización en segundo plano y devuelve enseguida: descargar y
 * recorrer el catálogo de Bihr tarda minutos y una petición HTTP no puede
 * aguantarlo (ni el nginx del panel).
 */
export function lanzarSyncBihrDirectEnSegundoPlano(): { started: boolean; enMarcha: boolean } {
  if (enMarcha) return { started: false, enMarcha: true };
  enMarcha = true;
  syncBihrDirectFlag()
    .then((r) => { ultimo = r; })
    .catch((e) => { ultimo = { ok: false, motivo: e?.message || String(e), leidas: 0, actualizadas: 0, sinEntregaDirecta: 0, reactivados: 0, nombresReactivados: [], duracionMs: 0 }; })
    .finally(() => { enMarcha = false; });
  return { started: true, enMarcha: true };
}

/**
 * Lee el catálogo y actualiza `products.bihr_direct_ok`.
 * Solo toca productos de Bihr (con número de parte): los de Andreani no están
 * en este catálogo y se quedan en NULL.
 */
export async function syncBihrDirectFlag(): Promise<BihrDirectSyncResult> {
  const inicio = Date.now();
  const resultado: BihrDirectSyncResult = { ok: false, leidas: 0, actualizadas: 0, sinEntregaDirecta: 0, reactivados: 0, nombresReactivados: [], duracionMs: 0 };
  if (isStaging()) {
    return { ...resultado, motivo: 'Entorno de pruebas: no se descarga el catálogo de Bihr' };
  }

  let dir = '';
  try {
    const csv = await descargarCatalogoProducts();
    dir = path.dirname(csv);

    // Se lee el CSV por trozos (puede pesar cientos de MB).
    const contenido = fs.readFileSync(csv, 'utf8');
    const lineas = contenido.split(/\r?\n/);
    const cabecera = partirCsv(lineas[0] || '', lineas[0]?.includes(';') ? ';' : ',');
    const iParte = cabecera.findIndex((h) => /part\s*number/i.test(h) && !/old|supplier/i.test(h));
    const iDrop = cabecera.findIndex((h) => /drop.?shipping\s*allowed/i.test(h));
    if (iParte < 0 || iDrop < 0) {
      throw new Error(`Bihr v3: el catálogo no trae las columnas esperadas (parte=${iParte}, drop=${iDrop})`);
    }

    const valores = new Map<string, boolean>();
    for (let i = 1; i < lineas.length; i++) {
      const linea = lineas[i];
      if (!linea) continue;
      const campos = partirCsv(linea, cabecera.length && lineas[0].includes(';') ? ';' : ',');
      const parte = (campos[iParte] || '').trim();
      if (!parte) continue;
      const v = (campos[iDrop] || '').trim().toLowerCase();
      valores.set(parte, v === 'true' || v === '1' || v === 'yes' || v === 'sí' || v === 'si');
    }
    resultado.leidas = valores.size;

    // Los que estaban agotados por no tener entrega directa: se anotan para saber
    // cuántos vuelven a estar disponibles después de la pasada.
    const antes = await pool.query('SELECT id, name FROM products WHERE bihr_direct_ok IS FALSE');

    // Se actualiza por lotes: una transacción por lote de 1.000 referencias.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const partes = [...valores.keys()];
      for (let i = 0; i < partes.length; i += 1000) {
        const trozo = partes.slice(i, i + 1000);
        const r = await client.query(
          `UPDATE products p
              SET bihr_direct_ok = v.ok, bihr_direct_checked_at = NOW()
             FROM (SELECT unnest($1::text[]) AS parte, unnest($2::boolean[]) AS ok) v
            WHERE p.part_number = v.parte`,
          [trozo, trozo.map((t) => valores.get(t) === true)]
        );
        resultado.actualizadas += r.rowCount || 0;
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const sin = await pool.query('SELECT count(*)::int AS n FROM products WHERE bihr_direct_ok IS FALSE');
    resultado.sinEntregaDirecta = sin.rows[0]?.n || 0;

    const idsAntes = antes.rows.map((r: any) => Number(r.id));
    if (idsAntes.length) {
      const vueltos = await pool.query(
        'SELECT name FROM products WHERE id = ANY($1::int[]) AND bihr_direct_ok IS TRUE ORDER BY id',
        [idsAntes]
      );
      resultado.reactivados = vueltos.rows.length;
      resultado.nombresReactivados = vueltos.rows.slice(0, 5).map((r: any) => String(r.name || ''));
    }
    resultado.ok = true;
  } catch (e: any) {
    resultado.motivo = e?.message || String(e);
  } finally {
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* sin limpieza no pasa nada */ }
    }
    resultado.duracionMs = Date.now() - inicio;
  }
  return resultado;
}
