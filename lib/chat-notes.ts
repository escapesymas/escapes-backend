/**
 * Notas internas que la IA apunta en la ficha del cliente (19/12/2026).
 *
 * MiniMax a veces se cuela palabras en inglés o fragmentos rotos en las notas
 * (19/12/2026: «seeks un descuento superior, pero no accepts})+ porno»). Con
 * los mismos filtros que el chat (inglés, fragmentos rotos y palabras que no
 * existen en español) la nota se descarta y se pide otra.
 */
import { foreignWords, garbledTokens, unknownWords } from '../chatbot/spanishGuard.js';

/** Notas que no dicen nada: «Sin datos de…», «No indica…». */
const VACIA = /^(NINGUNA|sin (datos|informaci)|no (hay|se sabe|indica|consta|menciona|aporta))/i;

/** ¿La nota tiene palabras raras (inglés, fragmentos rotos o inexistentes)? */
export function noteIsDirty(line: string, allowedText: string): boolean {
  if (foreignWords(line, allowedText).length) return true;
  if (garbledTokens(line, allowedText).length) return true;
  // Con una sola palabra desconocida se perdona; con dos o más, la nota no vale.
  if (unknownWords(line, allowedText).length >= 2) return true;
  return false;
}

/**
 * Las notas que se guardan de la respuesta de la IA: una por línea, sin las
 * líneas de relleno y sin las que no están en español.
 */
export function splitNotes(raw: string, allowedText: string): string[] {
  return String(raw || '')
    .split('\n')
    .map((l) => l.replace(/^\s*[-•*\d.)]+\s*/, '').trim())
    .filter((l) => l.length >= 4 && !VACIA.test(l))
    .filter((l) => !noteIsDirty(l, allowedText))
    .slice(0, 3);
}
