/**
 * Valoración de la atención (19/12/2026).
 *
 * La escala es de **0 a 5** estrellas: el 0 es la peor nota (no «sin elegir»).
 * Al llegar al formulario no hay ninguna marcada, así que el valor «sin nota»
 * se maneja aparte (null en la tienda).
 */

/** Devuelve la nota si es válida (0-5) o null si no lo es. */
export function validRating(value: unknown): number | null {
  const n = parseInt(String(value), 10);
  return Number.isInteger(n) && n >= 0 && n <= 5 ? n : null;
}

/** ¿La nota es lo bastante mala como para avisar al equipo? */
export function isBadRating(rating: number): boolean {
  return rating <= 2;
}
