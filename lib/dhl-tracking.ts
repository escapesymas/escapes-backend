/**
 * ¿Ha entregado DHL un envío? Con su API oficial («Shipment Tracking - Unified», que incluye
 * eCommerce Iberia). La clave es gratuita y va en DHL_API_KEY: 250 consultas al día, una cada 5 s.
 */
export interface EntregaDhl {
  entregado: boolean;
  entregadoEl: Date | null;
}

export function leerEntrega(json: unknown): EntregaDhl {
  const estado = (json as { shipments?: Array<{ status?: { statusCode?: string; timestamp?: string } }> })
    ?.shipments?.[0]?.status;
  if (estado?.statusCode !== 'delivered') return { entregado: false, entregadoEl: null };
  const fecha = new Date(estado.timestamp || '');
  return { entregado: true, entregadoEl: Number.isNaN(fecha.getTime()) ? null : fecha };
}

/** `null` si DHL no contesta o no conoce el número: nunca se da por entregado por un error. */
export async function consultarEntregaDhl(seguimiento: string): Promise<EntregaDhl | null> {
  const clave = process.env.DHL_API_KEY;
  if (!clave) return null;
  try {
    const r = await fetch(`https://api-eu.dhl.com/track/shipments?trackingNumber=${encodeURIComponent(seguimiento)}`, {
      headers: { 'DHL-API-Key': clave, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) {
      console.warn(`[DHL] ${seguimiento}: respuesta ${r.status}`);
      return null;
    }
    return leerEntrega(await r.json());
  } catch (e) {
    console.warn(`[DHL] ${seguimiento}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
