/**
 * Fotos que se mandan a Google: desde el 31/1/2027 la principal debe medir al menos 500×500.
 * Si la principal no llega, va delante otra suya que sí; y si ninguna llega, se rellena en blanco
 * hasta un cuadrado (sin ampliar la foto) en un fichero aparte, `…_google.webp`. La web no cambia.
 */
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

export const LADO_MINIMO = 500;

type Medidas = { width: number; height: number };

/** Ancho y alto leídos de la cabecera de un WebP (sin abrir la imagen: se miran decenas de miles). */
export function medidasWebp(h: Buffer): Medidas | null {
  if (h.length < 30 || h.toString('latin1', 0, 4) !== 'RIFF' || h.toString('latin1', 8, 12) !== 'WEBP') return null;
  const tipo = h.toString('latin1', 12, 16);
  if (tipo === 'VP8 ') return { width: h.readUInt16LE(26) & 0x3fff, height: h.readUInt16LE(28) & 0x3fff };
  if (tipo === 'VP8L') {
    const b = h.readUInt32LE(21);
    return { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
  }
  if (tipo === 'VP8X') return { width: h.readUIntLE(24, 3) + 1, height: h.readUIntLE(27, 3) + 1 };
  return null;
}

const UPLOADS = path.join(process.cwd(), 'uploads');

/** Ruta en disco de una foto nuestra; solo las de `optimized/`. */
function enDisco(src: string, raiz: string): string | null {
  return src.startsWith('/uploads/optimized/') && !src.includes('..') ? path.join(raiz, src.slice('/uploads/'.length)) : null;
}

async function medidas(src: string, raiz: string): Promise<Medidas | null> {
  const file = enDisco(src, raiz);
  if (!file) return null;
  let f: fs.promises.FileHandle | undefined;
  try {
    f = await fs.promises.open(file, 'r');
    const { buffer } = await f.read(Buffer.alloc(32), 0, 32, 0);
    return medidasWebp(buffer);
  } catch {
    return null;
  } finally {
    await f?.close();
  }
}

const vale = (m: Medidas | null) => !!m && m.width >= LADO_MINIMO && m.height >= LADO_MINIMO;

/** Crea (o reutiliza) la versión cuadrada con fondo blanco y devuelve su ruta pública. */
async function cuadrada(src: string, m: Medidas, raiz: string): Promise<string | null> {
  const destino = src.replace(/(_800)?\.webp$/i, '_google.webp');
  const origen = enDisco(src, raiz);
  const salida = enDisco(destino, raiz);
  if (!origen || !salida || destino === src) return null;
  try {
    const [o, s] = await Promise.all([fs.promises.stat(origen), fs.promises.stat(salida).catch(() => null)]);
    if (s && s.mtimeMs >= o.mtimeMs) return destino;
    const lado = Math.max(LADO_MINIMO, m.width, m.height);
    const top = Math.floor((lado - m.height) / 2);
    const left = Math.floor((lado - m.width) / 2);
    const tmp = `${salida}.${process.pid}.tmp`;
    await sharp(origen)
      .flatten({ background: '#ffffff' })
      .extend({ top, bottom: lado - m.height - top, left, right: lado - m.width - left, background: '#ffffff' })
      .webp({ quality: 85 })
      .toFile(tmp);
    await fs.promises.rename(tmp, salida);
    return destino;
  } catch (e) {
    console.warn(`[GOOGLE FEED] no se ha podido preparar ${src}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Las fotos de un producto tal como van al feed: la primera es la principal. */
export async function fotosParaGoogle(fotos: string[], raiz = UPLOADS): Promise<string[]> {
  if (!fotos.length) return fotos;
  const lista = await Promise.all(fotos.slice(0, 11).map((src) => medidas(src, raiz)));
  // Sin medidas (no es un WebP nuestro) no se toca nada.
  if (!lista[0]) return fotos;
  const validas = fotos.filter((_, i) => vale(lista[i]));
  if (validas.length) return validas;
  const rellena = await cuadrada(fotos[0], lista[0], raiz);
  return rellena ? [rellena] : fotos;
}
