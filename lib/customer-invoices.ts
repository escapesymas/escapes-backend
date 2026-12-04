/**
 * Facturas al cliente: apagadas hasta tener los datos fiscales reales (Adrián, 3/12/2026: «No enviamos facturas aún»).
 *
 * El PDF lleva todavía CIF y dirección de relleno («B-XXXXXXXX», «C/ Ejemplo 1» en `createInvoiceForOrder`). Mientras tanto la
 * tienda sigue numerando y guardando las facturas (Contabilidad y la descarga del panel no cambian), pero no se adjuntan al
 * correo de confirmación, el correo no las nombra y el cliente no puede descargarlas.
 *
 * Se encienden con CUSTOMER_INVOICES=on (variable de la API en Coolify) cuando el PDF lleve los datos de verdad.
 */
export function customerInvoicesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return String(env.CUSTOMER_INVOICES || '').trim().toLowerCase() === 'on';
}
