/**
 * Destinos a los que la tienda envía (28/12/2026, decisión de Adrián):
 * España peninsular, Baleares y Portugal continental.
 *
 * Quedan fuera Canarias, Ceuta, Melilla, las islas portuguesas (Madeira y Azores),
 * Andorra y cualquier otro país. Bihr aceptó los carritos de prueba de casi todo
 * (con un envío plano de 12,90 €) pero eso no garantiza que el transportista
 * entregue allí; Andorra ni siquiera calculó envío («Could not get shipping step»).
 *
 * Es la única fuente de verdad: el presupuesto del carrito, la creación del pedido
 * y el pago la usan. La tienda lleva una copia sencilla para avisar antes de pagar,
 * pero lo que manda es esto.
 */

export const MENSAJE_DESTINO =
  'De momento solo enviamos a España peninsular, Baleares y Portugal continental.';

/** Resultado de validar un destino. (Sin uniones discriminadas: el proyecto no usa strictNullChecks.) */
export interface DestinoEnvio {
  ok: boolean;
  /** Solo si ok: país y código postal ya normalizados. */
  pais?: 'ES' | 'PT';
  codigoPostal?: string;
  /** Solo si no ok. */
  motivo?: 'pais' | 'codigo_postal' | 'canarias' | 'ceuta_melilla' | 'islas_portugal';
  mensaje?: string;
}

/** Provincias españolas que no enviamos: 35 y 38 Canarias, 51 Ceuta, 52 Melilla. */
const FUERA_ES: Record<string, 'canarias' | 'ceuta_melilla'> = {
  '35': 'canarias', '38': 'canarias', '51': 'ceuta_melilla', '52': 'ceuta_melilla',
};

/** País y código postal tal como llegan del cliente (con espacios, minúsculas, guion opcional en Portugal). */
export function validarDestino(country?: string | null, postcode?: string | null): DestinoEnvio {
  const pais = String(country || 'ES').trim().toUpperCase();
  const cp = String(postcode || '').replace(/\s+/g, '');

  if (pais === 'ES') {
    if (!/^\d{5}$/.test(cp)) return { ok: false, motivo: 'codigo_postal', mensaje: 'El código postal debe tener 5 dígitos (ej. 28001).' };
    const provincia = cp.slice(0, 2);
    if (Number(provincia) < 1 || Number(provincia) > 52) {
      return { ok: false, motivo: 'codigo_postal', mensaje: 'Ese código postal no existe en España.' };
    }
    const fuera = FUERA_ES[provincia];
    if (fuera) {
      return {
        ok: false, motivo: fuera,
        mensaje: `${MENSAJE_DESTINO} No podemos enviar a ${fuera === 'canarias' ? 'Canarias' : 'Ceuta ni Melilla'}.`,
      };
    }
    return { ok: true, pais: 'ES', codigoPostal: cp };
  }

  if (pais === 'PT') {
    const m = /^(\d{4})-?(\d{3})$/.exec(cp);
    if (!m) return { ok: false, motivo: 'codigo_postal', mensaje: 'O código postal de Portugal tiene el formato 1000-001.' };
    // 9000-9999 son Madeira (9000-9499) y Azores (9500-9999).
    if (m[1].startsWith('9')) {
      return { ok: false, motivo: 'islas_portugal', mensaje: `${MENSAJE_DESTINO} No podemos enviar a Madeira ni a las Azores.` };
    }
    return { ok: true, pais: 'PT', codigoPostal: `${m[1]}-${m[2]}` };
  }

  return { ok: false, motivo: 'pais', mensaje: MENSAJE_DESTINO };
}
