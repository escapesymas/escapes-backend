/**
 * Carrito que ya se compró (24/12/2026).
 *
 * Cuando el cliente paga, el carrito que queda en su navegador puede volver a
 * enviarse (el navegador lo guarda y lo restaura al volver a la tienda). Ese
 * carrito ya está comprado, pero el backend lo volvía a apuntar como «abandonado»
 * y a los 24 h le mandaba un correo de «te dejaste esto en el carrito» por un
 * producto que ya tenía en casa.
 *
 * Aquí se decide si los artículos del carrito están ya cubiertos por pedidos
 * pagados del mismo cliente.
 */

/** Un artículo del carrito: id de producto y cantidad. */
export interface ArticuloCarrito {
  id?: number | string;
  quantity?: number | string;
}

/** Un artículo comprado: id de producto y cantidad (varios pedidos juntos). */
export interface ArticuloComprado {
  product_id: number | string;
  quantity?: number | string;
  /** La SQL lo llama «qty»: se acepta cualquiera de los dos nombres. */
  qty?: number | string;
}

const aEntero = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};

/** Los ids de producto del carrito, sin repetir y sin los que no sean válidos. */
export function idsDeCarrito(items: ArticuloCarrito[] | null | undefined): number[] {
  if (!Array.isArray(items)) return [];
  const ids = items.map((it) => aEntero(it?.id)).filter((n) => n > 0);
  return [...new Set(ids)];
}

/**
 * ¿Está todo el carrito ya comprado?
 *
 * Cada artículo del carrito tiene que estar cubierto por los pedidos pagados
 * (mismo producto y al menos la misma cantidad). Si el cliente compró una
 * unidad y dejó dos en el carrito, el carrito sigue siendo suyo.
 */
export function carritoCubierto(
  items: ArticuloCarrito[] | null | undefined,
  comprados: ArticuloComprado[] | null | undefined,
): boolean {
  if (!Array.isArray(items) || items.length === 0) return false;
  if (!Array.isArray(comprados) || comprados.length === 0) return false;

  const porProducto = new Map<number, number>();
  for (const c of comprados) {
    const id = aEntero(c?.product_id);
    if (id <= 0) continue;
    const cantidad = c?.quantity !== undefined ? c.quantity : c?.qty;
    porProducto.set(id, (porProducto.get(id) || 0) + aEntero(cantidad));
  }

  for (const it of items) {
    const id = aEntero(it?.id);
    if (id <= 0) return false; // un artículo sin id no se puede dar por comprado
    const cantidad = Math.max(1, aEntero(it?.quantity));
    if ((porProducto.get(id) || 0) < cantidad) return false;
  }
  return true;
}
