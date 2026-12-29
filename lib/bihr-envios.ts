/**
 * Envíos de un pedido de Bihr: bultos, transportista y seguimiento (29/12/2026).
 *
 * La API v3 da las entregas (`deliveryOrders`) sin número de seguimiento ni fecha de
 * salida: esos datos solo los tiene la v2.1, en `GET /api/v2.1/Order/datalist`, que
 * admite como ticket la petición de la v3 (comprobado con #151 y #153) y devuelve
 * todos los pedidos si Bihr parte un carrito en varios.
 * Solo lee: nunca crea ni confirma nada en Bihr.
 */
// La sesión de la v3 vale también en la v2.1, y sabe esperar: Bihr ha llegado a tardar 52 s en darla.
import { getBihrV3Token } from './bihr-v3.js';

const BIHR_API_BASE = process.env.BIHR_API_BASE || 'https://api.bihr.net';

export interface EnvioBihr {
  seguimiento: string | null;
  url: string | null;
  transportista: string | null;
  fechaSalida: string | null;
}

export interface ResumenEnvios {
  envios: EnvioBihr[];
  /** Bihr da algún dato de salida: fecha, número de seguimiento o enlace. */
  enviado: boolean;
  seguimiento: string | null;
  url: string | null;
}

/** La v2.1 escribe las claves en PascalCase y la v3 en camelCase: vale cualquiera de las dos. */
const campo = (o: any, nombre: string): any => o?.[nombre] ?? o?.[nombre[0].toLowerCase() + nombre.slice(1)];

const texto = (v: unknown): string | null => {
  const s = String(v ?? '').trim();
  return s || null;
};

/** Bihr rellena las fechas vacías con «0001-01-01»: eso es «todavía no». */
const fechaReal = (v: unknown): string | null => {
  const s = texto(v);
  return s && !s.startsWith('0001-') && !isNaN(new Date(s).getTime()) ? s : null;
};

/** Solo enlaces web: esto acaba en un `href` del panel. */
const enlace = (v: unknown): string | null => {
  const s = texto(v);
  return s && /^https?:\/\//i.test(s) ? s : null;
};

/** El número que sirve al cliente: el que va dentro del enlace; si no hay, la referencia del albarán. */
function numeroDe(albaran: any, url: string | null): string | null {
  const candidatos = ['CustomRef1', 'Id', 'PackNumber']
    .map((k) => texto(campo(albaran, k)))
    // «order_151_…» es nuestra propia referencia, no un número de seguimiento.
    .filter((s): s is string => Boolean(s) && !/^order_/i.test(s!));
  return candidatos.find((s) => url?.includes(s)) || candidatos[0] || null;
}

export function resumirEnvios(respuesta: any): ResumenEnvios {
  const pedidos: any[] = (Array.isArray(respuesta) ? respuesta : [respuesta]).filter(Boolean);
  const envios: EnvioBihr[] = [];
  const vistos = new Set<string>();

  for (const pedido of pedidos) {
    for (const entrega of campo(pedido, 'DeliveryOrders') || []) {
      const salida = fechaReal(campo(entrega, 'DispatchDate'));
      let conBultos = false;
      for (const bulto of campo(entrega, 'Packages') || []) {
        const albaran = campo(bulto, 'Waybill') || campo(campo(bulto, 'ParentPackage'), 'Waybill');
        if (!albaran) continue;
        const url = enlace(campo(albaran, 'TrackingUrl'));
        const seguimiento = numeroDe(albaran, url);
        if (!seguimiento && !url) continue;
        conBultos = true;
        const clave = `${seguimiento}|${url}`;
        if (vistos.has(clave)) continue;
        vistos.add(clave);
        envios.push({
          seguimiento,
          url,
          transportista: texto(campo(albaran, 'TransporterId')) || texto(campo(entrega, 'TransporterId')),
          fechaSalida: salida || fechaReal(campo(albaran, 'ShippingDate')) || fechaReal(campo(bulto, 'ShippingDate')),
        });
      }
      // Ha salido pero sin albarán todavía.
      if (!conBultos && salida) {
        envios.push({ seguimiento: null, url: null, transportista: texto(campo(entrega, 'TransporterId')), fechaSalida: salida });
      }
    }
  }

  const principal = envios.find((e) => e.seguimiento || e.url) || null;
  return {
    envios,
    enviado: envios.some((e) => e.fechaSalida || e.seguimiento || e.url),
    seguimiento: principal?.seguimiento || null,
    url: principal?.url || null,
  };
}

/** El enlace que usa Bihr en mybihr.com para los envíos de DHL. */
const DHL = 'https://clientesparcel.dhl.es/LiveTracking/ModificarEnvio/';

/**
 * Lo que pega el administrador: el número de DHL (JJD…) o el enlace de seguimiento entero.
 * Devuelve null si no parece ninguna de las dos cosas.
 */
export function interpretarSeguimiento(entrada: unknown): { seguimiento: string; url: string | null } | null {
  const s = String(entrada ?? '').trim();
  if (/^https?:\/\/\S+$/i.test(s)) {
    if (s.length > 500) return null;
    // El número va al final de la ruta o en un parámetro: se busca el tramo más largo con cifras.
    const numero = (s.match(/[A-Za-z0-9]{8,}/g) || []).filter((t) => /\d{6,}/.test(t)).pop();
    return { seguimiento: (numero || s).slice(0, 255), url: s };
  }
  const numero = s.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z0-9-]{6,60}$/.test(numero) || !/\d{4,}/.test(numero)) return null;
  return { seguimiento: numero, url: numero.startsWith('JJD') ? DHL + numero : null };
}

/** Pregunta a la v2.1 por los envíos (ticket = petición de la v3). Sin datos todavía devuelve una lista vacía. */
export async function pedirEnviosBihr(ticket: string): Promise<ResumenEnvios> {
  const token = await getBihrV3Token();
  const res = await fetch(`${BIHR_API_BASE}/api/v2.1/Order/datalist?orderId=${encodeURIComponent(ticket)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(60000),
  });
  if (res.status === 204) return resumirEnvios(null);
  if (!res.ok) throw new Error(`Bihr v2.1 Order/datalist (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const cuerpo = await res.text();
  return resumirEnvios(cuerpo.trim() ? JSON.parse(cuerpo) : null);
}
