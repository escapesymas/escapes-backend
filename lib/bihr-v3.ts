/**
 * API v3 de Bihr (api.bihr.net), la actual desde septiembre de 2026.
 *
 * La v2.1 (la que usábamos) solo dejaba carritos: no había forma de elegir el
 * envío ni de convertir el carrito en pedido sin que Bihr activase el «checkout
 * automático» en nuestra cuenta. La v3 lo hace explícito:
 *
 *   1. POST   /api/v3/Orders/CartRequest      → crea el carrito (dirección del cliente final)
 *   2. GET    /api/v3/Orders/CartRequest/{id}  → estado de la petición (y su cartId)
 *   3. GET    /api/v3/Orders/Carts/{cartId}    → el carrito: precio, coste de envío y puntos de envío
 *   4. PATCH  /api/v3/Orders/Carts/{id}        → se ajusta el carrito (modo de envío)
 *   5. POST   /api/v3/Orders/OrderRequest      → convierte el carrito en pedido (esto ya es la compra)
 *   6. GET    /api/v3/Orders/{orderId}         → el pedido
 *
 * Además, `POST /api/v3/Products/Details` dice si una referencia se puede
 * entregar directamente al cliente final (`isDropShippingAllowed`), cosa que el
 * catálogo v2.1 no decía bien.
 */
import { isStaging } from './app-env.js';

const BIHR_API_BASE = process.env.BIHR_API_BASE || 'https://api.bihr.net';
const BIHR_USERNAME = process.env.BIHR_USERNAME || '';
const BIHR_MACKEY = process.env.BIHR_MACKEY || '';

/** Dirección del cliente final (para el dropshipping). */
export interface BihrAddress {
  firstName: string;
  lastName: string;
  line1: string;
  line2?: string;
  zipCode: string;
  town: string;
  country: string;
  phone: string;
}

/** Una línea del carrito. */
export interface BihrCartEntry {
  partNumber: string;
  quantity: number;
}

export interface BihrCartRequest {
  /** Nuestra referencia del pedido (tiene que ser única). */
  customerReference: string;
  entries: BihrCartEntry[];
  /** 'Default' | 'Fastest' | 'Cheapest'. */
  deliveryMode?: 'Default' | 'Fastest' | 'Cheapest';
  /** Dirección del cliente final: con esto Bihr entrega directamente a casa del cliente. */
  dropShippingAddress?: BihrAddress;
}

export interface BihrRequestState {
  id: string;
  status: string;
  link?: string;
  cartId?: string;
  orderId?: string;
  errorMessage?: string;
}

export interface BihrCart {
  type?: string;
  code?: string;
  status?: string;
  customerReference?: string;
  deliveryAddress?: BihrAddress;
  entries?: Array<{ partNumber?: string; quantity?: number; basePrice?: { value?: number }; totalPrice?: { value?: number } }>;
  /** Coste del envío en EUROS (lo que Bihr nos cobra por enviar); en la base se guarda en céntimos. */
  deliveryCost?: number;
  /** Total del carrito en EUROS (en la base, céntimos). */
  totalPrice?: number;
  entriesPerShippingPoint?: Record<string, unknown>;
  deliveryModePerShippingPoint?: Record<string, unknown>;
}

let cachedToken = '';
let tokenExpiry = 0;

/** Token de acceso a la API v3 (el mismo usuario y contraseña que la v2.1). */
export async function getBihrV3Token(): Promise<string> {
  const ahora = Date.now();
  if (cachedToken && ahora < tokenExpiry - 120000) return cachedToken;

  const form = new URLSearchParams();
  form.append('UserName', BIHR_USERNAME);
  form.append('PassWord', BIHR_MACKEY);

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
      await new Promise((r2) => setTimeout(r2, 8000));
    }
  }
  if (!res) throw new Error('Bihr v3: no se pudo iniciar sesión');
  const j: any = await res.json().catch(() => ({}));
  const token = j.token || j.Token || j.bearerToken || j.access_token || j.accessToken;
  if (!token) throw new Error('Bihr v3: la respuesta no trae token de acceso');
  cachedToken = token;
  tokenExpiry = ahora + 45 * 60 * 1000; // la v2.1 dura 60 min; se renueva antes
  return token;
}

async function v3<T>(ruta: string, init: RequestInit = {}): Promise<T> {
  // La API de Bihr se cuelga a menudo (el token ha llegado a tardar 42 s): se
  // reintenta una vez antes de darlo por fallido.
  let res: Response | null = null;
  let ultimoError = '';
  for (let intento = 1; intento <= 2 && !res; intento++) {
    try {
      const token = await getBihrV3Token();
      const r = await fetch(`${BIHR_API_BASE}${ruta}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(init.headers || {}),
        },
        signal: AbortSignal.timeout(90000),
      });
      if (r.ok) res = r;
      else if (intento === 2 || r.status < 500) ultimoError = `Bihr v3 ${ruta} (${r.status}): ${(await r.text()).slice(0, 600)}`;
    } catch (e: any) {
      ultimoError = e?.message || String(e);
    }
    if (!res && intento === 1) await new Promise((r2) => setTimeout(r2, 8000));
  }
  if (!res) throw new Error(ultimoError || `Bihr v3 ${ruta}: sin respuesta`);
  const texto = await res.text();
  if (!res.ok) {
    throw new Error(`Bihr v3 ${ruta} (${res.status}): ${texto.slice(0, 600)}`);
  }
  if (!texto.trim()) return null as unknown as T;
  try {
    return JSON.parse(texto) as T;
  } catch {
    return null as unknown as T;
  }
}

/**
 * Paso 1: crear el carrito con la dirección del cliente final.
 * En pruebas nunca se habla con Bihr (sería una compra real).
 */
export async function createBihrV3Cart(criteria: BihrCartRequest): Promise<BihrRequestState> {
  if (isStaging()) throw new Error('Entorno de pruebas: no se crean carritos reales en Bihr');
  const cuerpo: Record<string, unknown> = {
    customerReference: criteria.customerReference,
    entries: criteria.entries.map((e) => ({ partNumber: e.partNumber, quantity: e.quantity })),
    deliveryMode: criteria.deliveryMode || 'Default',
  };
  if (criteria.dropShippingAddress) {
    const d = criteria.dropShippingAddress;
    cuerpo.dropShippingAddress = {
      firstName: d.firstName, lastName: d.lastName, line1: d.line1, line2: d.line2 || '',
      zipCode: d.zipCode, town: d.town, country: d.country, phone: d.phone,
    };
  }
  return await v3<BihrRequestState>('/api/v3/Orders/CartRequest', {
    method: 'POST',
    body: JSON.stringify(cuerpo),
  });
}

/** Paso 2: estado de la petición (si ya tiene cartId u orderId). */
export async function getBihrV3Request(requestId: string): Promise<BihrRequestState> {
  return await v3<BihrRequestState>(`/api/v3/Orders/CartRequest/${encodeURIComponent(requestId)}`);
}

/** Paso 3: el carrito con sus precios y el coste de envío. */
export async function getBihrV3Cart(cartId: string): Promise<BihrCart> {
  return await v3<BihrCart>(`/api/v3/Orders/Carts/${encodeURIComponent(cartId)}`);
}

/**
 * Igual que getBihrV3Cart, pero si el carrito no existe devuelve null en vez
 * de fallar (Bihr responde 404 o 500 con «Cart ID [...] not found»).
 */
export async function getBihrV3CartSafe(cartId: string): Promise<BihrCart | null> {
  try {
    const carrito = await getBihrV3Cart(cartId);
    return carrito && (carrito.code || carrito.status) ? carrito : null;
  } catch {
    return null;
  }
}

/** Paso 4: ajustar el carrito (por ejemplo, el modo de entrega). */
export async function patchBihrV3Cart(requestId: string, cambios: Record<string, unknown>): Promise<BihrRequestState> {
  return await v3<BihrRequestState>(`/api/v3/Orders/Carts/${encodeURIComponent(requestId)}`, {
    method: 'PATCH',
    body: JSON.stringify(cambios),
  });
}

/**
 * Paso 5: convertir el carrito en pedido. Esto YA es la compra: a partir de
 * aquí Bihr cobra y envía.
 */
export async function createBihrV3Order(requestId: string): Promise<BihrRequestState> {
  if (isStaging()) throw new Error('Entorno de pruebas: no se crean pedidos reales en Bihr');
  return await v3<BihrRequestState>('/api/v3/Orders/OrderRequest', {
    method: 'POST',
    body: JSON.stringify({ requestId }),
  });
}

/** Paso 6: el pedido (líneas, precios, entregas y tracking). */
export async function getBihrV3Order(orderId: string): Promise<BihrCart[]> {
  return await v3<BihrCart[]>(`/api/v3/Orders/${encodeURIComponent(orderId)}`);
}

/** Qué dice Bihr de una referencia: ¿se puede entregar directamente al cliente? */
export async function getBihrV3ProductDetails(partNumbers: string[]): Promise<Array<Record<string, any>>> {
  if (!partNumbers.length) return [];
  const j: any = await v3<any>('/api/v3/Products/Details', {
    method: 'POST',
    body: JSON.stringify({
      productCriteria: partNumbers.map((partNumber) => ({ partNumber })),
      language: 'en',
    }),
  });
  const lista = j?.products || j?.items || j?.data || (Array.isArray(j) ? j : []);
  return Array.isArray(lista) ? lista : [];
}

const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Lo que el panel necesita saber de un carrito de Bihr una vez preparado (importes ya en céntimos). */
export interface CarritoPreparado {
  /** La petición tal como la dejó Bihr (puede seguir en curso si se agotó la espera). */
  peticion: BihrRequestState;
  /** Bihr ya ha terminado con la petición (Finished, Cancelled o Failed). */
  finalizada: boolean;
  cartId: string;
  carrito: BihrCart | null;
  deliveryCost: number | null;
  total: number | null;
  puntoEnvio: string | null;
  modoEntrega: string | null;
  modoEntregaOk: boolean;
}

/**
 * Espera a que Bihr termine de crear el carrito y lo lee hasta que trae el modo
 * de entrega. Bihr calcula el envío con retraso (el 28/12/2026 el carrito del #153
 * tenía modo de entrega minutos después de que la petición saliera «Cancelled»),
 * así que no basta con mirar una vez. Solo lee: nunca crea ni confirma nada.
 */
export async function prepararCarritoBihr(
  inicial: BihrRequestState,
  cartIdPrevio = '',
  presupuestoMs = 50000,
): Promise<CarritoPreparado> {
  const inicio = Date.now();
  const agotado = () => Date.now() - inicio > presupuestoMs;
  const terminada = (p: BihrRequestState) => /^(finished|cancelled|failed)$/i.test(String(p?.status || ''));
  let peticion = inicial;

  // 1) Que Bihr acabe con la petición.
  while (!terminada(peticion) && !agotado()) {
    await pausa(3000);
    peticion = (await getBihrV3Request(inicial.id).catch(() => null as any)) || peticion;
  }
  const cartIdDe = (p: BihrRequestState) =>
    p?.cartId || cartIdPrevio || (/Cart \[([0-9]+)\]/i.exec(p?.errorMessage || '') || [])[1] || '';
  const cartId = cartIdDe(peticion);

  // 2) Que el carrito traiga el modo de entrega (si Bihr no ha fallado del todo).
  const modoOk = (c: BihrCart | null) =>
    Boolean(c?.deliveryModePerShippingPoint && Object.keys(c.deliveryModePerShippingPoint).length > 0);
  let carrito: BihrCart | null = cartId ? await getBihrV3CartSafe(cartId) : null;
  const falloTotal = /failed/i.test(String(peticion?.status || ''));
  while (cartId && !falloTotal && !modoOk(carrito) && !agotado()) {
    await pausa(5000);
    carrito = (await getBihrV3CartSafe(cartId)) || carrito;
  }

  // Bihr da los importes en euros; en la base van en céntimos.
  return {
    peticion,
    finalizada: terminada(peticion),
    cartId,
    carrito,
    deliveryCost: carrito?.deliveryCost != null ? Math.round(Number(carrito.deliveryCost) * 100) : null,
    total: carrito?.totalPrice != null ? Math.round(Number(carrito.totalPrice) * 100) : null,
    puntoEnvio: carrito?.entriesPerShippingPoint ? Object.keys(carrito.entriesPerShippingPoint).join(', ') : null,
    modoEntrega: carrito?.deliveryModePerShippingPoint ? JSON.stringify(carrito.deliveryModePerShippingPoint) : null,
    modoEntregaOk: modoOk(carrito),
  };
}

/**
 * Deja la dirección del cliente final como la espera Bihr (SAP): calle de hasta
 * 35 caracteres (el resto pasa a la línea 2) y teléfono español con prefijo +34.
 * Medido el 28/12/2026: los carritos con la calle entera y el teléfono sin prefijo
 * no calculaban el envío ni con `Cheapest`; con esto y `Cheapest` sí.
 */
export function normalizarDireccionBihr(d: BihrAddress): BihrAddress {
  const MAX = 35;
  let l1 = String(d.line1 || '').replace(/\s+/g, ' ').trim();
  let l2 = String(d.line2 || '').replace(/\s+/g, ' ').trim();
  if (l1.length > MAX) {
    let corte = l1.lastIndexOf(' ', MAX);
    if (corte < 10) corte = MAX;
    l2 = `${l1.slice(corte).trim()}${l2 ? ' ' + l2 : ''}`.trim();
    l1 = l1.slice(0, corte).trim();
  }
  let tel = String(d.phone || '').replace(/[\s.\-()]/g, '');
  const esEspana = !d.country || /^es$/i.test(d.country);
  if (esEspana && /^[6-9]\d{8}$/.test(tel)) tel = `+34${tel}`;
  // Portugal: móviles (9…) y fijos (2…) de 9 cifras sin prefijo.
  if (/^pt$/i.test(d.country || '') && /^[29]\d{8}$/.test(tel)) tel = `+351${tel}`;
  return { ...d, line1: l1, line2: l2, phone: tel };
}

/**
 * Si el carrito se ha quedado sin modo de entrega, prueba a ajustarlo (PATCH) con
 * otros modos. El 28/12/2026 el #153 no calculaba el envío con `Default` y sí tras
 * un PATCH con `Cheapest`. Devuelve el carrito si alguno de los modos lo consigue.
 */
export async function reintentarModosBihr(
  requestId: string,
  cartId: string,
  entries: BihrCartEntry[],
  direccion: BihrAddress,
  modos: Array<'Cheapest' | 'Fastest'> = ['Cheapest', 'Fastest'],
): Promise<{ carrito: BihrCart; modo: string } | null> {
  for (const modo of modos) {
    try {
      await patchBihrV3Cart(requestId, {
        entries: entries.map((e) => ({ partNumber: e.partNumber, quantity: e.quantity })),
        deliveryMode: modo,
        dropShippingAddress: direccion,
      });
    } catch {
      continue; // Bihr responde 500 «Could not get shipping step»: se prueba el siguiente modo
    }
    await pausa(3000);
    const carrito = await getBihrV3CartSafe(cartId);
    if (carrito?.deliveryModePerShippingPoint && Object.keys(carrito.deliveryModePerShippingPoint).length > 0) {
      return { carrito, modo };
    }
  }
  return null;
}
