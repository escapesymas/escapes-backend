import {
  BRAND, C, button, eur, fallbackLink, greeting, heading, itemsTable, note, p, shell, totalsTable,
  type EmailItem,
} from '../lib/email-templates.js';

interface AbandonedCartRow {
  id: number;
  user_email: string;
  cart_snapshot: any[];
  cart_total_cents: number;
  discount_cents: number;
  emails_sent: number;
  last_activity_at: Date;
  recovery_token: string;
}

/**
 * Lo que costaría hoy el carrito con el mismo cálculo que el pago (lib/order-pricing → quoteOrder):
 * precios actuales, descuento por importe más el del cupón y el tope de margen, y envío a España.
 */
export interface AbandonedCartQuote {
  /** Precio unitario actual por producto (céntimos). */
  unitPrices: Record<number, number>;
  subtotalCents: number;
  discountCents: number;
  /** Tramo por importe + cupón, en %. */
  discountPercent: number;
  /** El descuento se ha recortado para no bajar del margen mínimo. */
  discountCapped: boolean;
  shippingCents: number;
  totalCents: number;
}

/**
 * Recordatorio de carrito abandonado: un único correo, a las 24 h, SIN descuento.
 *
 * Antes eran tres (a la 1 h, a las 24 h y a las 72 h) y los dos últimos
 * llevaban un cupón de un solo uso con rebaja. Desde el 19/12/2026 solo sale
 * un correo y sin cupón: el descuento se queda solo en el tramo por importe
 * que ya se aplica al pagar.
 */
export function renderAbandonedCartEmail(
  cart: AbandonedCartRow,
  options: {
    siteUrl: string;
    locale?: string;
    customerName?: string;
    /** Enlace alternativo (el envío manual desde el admin usa el carrito de sesión). */
    recoveryUrl?: string;
    /** Importes reales con el descuento; sin ellos solo se enseña el total guardado del carrito. */
    quote?: AbandonedCartQuote | null;
  }
): { subject: string; html: string; text: string } {
  const siteUrl = options.siteUrl.replace(/\/$/, '');
  const recoveryUrl = options.recoveryUrl || `${siteUrl}/checkout?recover=${cart.recovery_token}`;

  const subject = `¿Se te olvidó algo? Tu carrito te espera · ${BRAND}`;

  const snapshot = Array.isArray(cart.cart_snapshot) ? cart.cart_snapshot : [];
  const items: EmailItem[] = snapshot.slice(0, 6).map((item: any) => {
    let priceNum = 0;
    if (typeof item.price === 'number') priceNum = item.price;
    else if (typeof item.price === 'string') priceNum = parseFloat(item.price) || 0;
    else if (typeof item.price_cents === 'number') priceNum = item.price_cents / 100;
    const qty = parseInt(item.quantity) || 1;
    // El snapshot guarda unas veces euros y otras céntimos: se elige la lectura
    // que cuadra con el total del carrito.
    if (priceNum > 0 && Math.abs((priceNum * qty) - (cart.cart_total_cents / 100)) > Math.abs(((priceNum / 100) * qty) - (cart.cart_total_cents / 100)) + 0.05) {
      priceNum = priceNum / 100;
    }
    const slug = item.slug || item.id || '';
    const current = options.quote?.unitPrices[Number(item.id)];
    return {
      name: String(item.title || item.name || 'Producto'),
      quantity: qty,
      priceCents: current ?? Math.round(priceNum * 100),
      image: item.image || item.src || '',
      url: slug ? `${siteUrl}/producto/${slug}` : '',
    };
  });
  const more = snapshot.length - items.length;

  // Desglose con el descuento que se aplicará al pagar (el tramo por importe).
  const q = options.quote;
  const tierPct = q ? q.discountPercent : 0;
  const discountLabel = !q || q.discountCapped ? 'Descuento' : `Descuento (${tierPct} % por importe)`;
  const totalLines: Array<{ label: string; value: string; color?: string }> = [];
  if (q) {
    totalLines.push({ label: 'Subtotal', value: eur(q.subtotalCents) });
    if (q.discountCents > 0) totalLines.push({ label: discountLabel, value: `−${eur(q.discountCents)}`, color: C.ok });
    totalLines.push({ label: 'Envío (España)', value: q.shippingCents > 0 ? eur(q.shippingCents) : 'Gratis' });
  }
  const totalRow = q
    ? { label: q.discountCents > 0 ? 'Total con descuento' : 'Total', value: eur(q.totalCents) }
    : { label: 'Total del carrito', value: eur(cart.cart_total_cents) };

  const intro = 'Hemos guardado los productos que añadiste. Vuelve cuando quieras para completar tu compra antes de que se agoten.';

  const html = shell(`
    ${heading('Has dejado productos en tu carrito')}
    ${greeting(options.customerName)}
    ${p(intro)}
    ${itemsTable(items)}
    ${more > 0 ? note(`Y ${more} producto${more === 1 ? '' : 's'} más en tu carrito.`) : ''}
    ${totalsTable(totalLines, totalRow)}
    ${button(recoveryUrl, 'Recuperar mi carrito')}
    ${fallbackLink(recoveryUrl)}
    ${note('Si no quieres recibir más recordatorios, ignora este correo: no te enviaremos más de uno.')}
  `, 'Hemos guardado los productos de tu carrito.');

  const text = `Hola${options.customerName ? ` ${options.customerName}` : ''},

Has dejado productos en tu carrito en Escapes y Más.

${items.map((i) => `- ${i.quantity} × ${i.name}: ${eur(i.priceCents * i.quantity)}`).join('\n')}
${totalLines.map((l) => `${l.label}: ${l.value}`).join('\n')}${totalLines.length ? '\n' : ''}${totalRow.label}: ${totalRow.value}

Recupera tu carrito aquí: ${recoveryUrl}

El equipo de ${BRAND}
${siteUrl}`;

  return { subject, html, text };
}
