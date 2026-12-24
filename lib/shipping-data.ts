/**
 * Datos de envío del cliente (24/12/2026).
 *
 * El formulario de la tienda manda la dirección en unas claves concretas
 * («address1», «postcode», «nif»…), pero antes el panel, las facturas y el pedido
 * al proveedor leían otras («address», «zip», «zipCode»): unas claves que no
 * existen. Por eso el pedido salía al proveedor sin calle y en el panel no se
 * veía más que la ciudad.
 *
 * Aquí está el mapa bueno: el que usan el pedido, el panel y las facturas.
 */
export interface ShippingData {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  /** Calle y número (el portal, el piso y la puerta van dentro). */
  address1?: string;
  city?: string;
  postcode?: string;
  nif?: string;
  country?: string;
  companyName?: string;
  [clave: string]: unknown;
}

/**
 * Quita los espacios sueltos del principio y del final de cada texto.
 *
 * Al pegar o al teclear se cuela un espacio al final del NIF, de la ciudad o de
 * la calle («05706878A », «Miguelturra »). El NIF con ese espacio lo rechaza el
 * proveedor de envíos y el resto se ve en el panel y en las etiquetas.
 *
 * Solo se tocan los textos: los números y el resto de valores se dejan igual.
 */
export function trimEspacios<T>(datos: T): T {
  if (!datos || typeof datos !== 'object' || Array.isArray(datos)) return datos;
  const salida: Record<string, unknown> = {};
  for (const [clave, valor] of Object.entries(datos as Record<string, unknown>)) {
    salida[clave] = typeof valor === 'string' ? valor.trim() : valor;
  }
  return salida as unknown as T;
}

/** Dirección en una sola línea, como se muestra en el panel y en las etiquetas. */
export function direccionEnLinea(d: ShippingData | null | undefined): string {
  if (!d) return '';
  return [d.address1, d.postcode, d.city].map((x) => (x || '').trim()).filter(Boolean).join(', ');
}

/**
 * La dirección por partes, ya limpia. Es la que usan las facturas (dos líneas:
 * calle y luego ciudad, código postal y país) y la etiqueta del proveedor.
 */
export function partesDireccion(d: ShippingData | null | undefined) {
  const t = (x: unknown) => (typeof x === 'string' ? x.trim() : '');
  return {
    calle: t(d?.address1),
    cp: t(d?.postcode),
    ciudad: t(d?.city),
    provincia: t(d?.province),
    pais: t(d?.country) || 'ES',
  };
}

