import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Entorno normal (no de pruebas): el módulo solo bloquea los carritos en staging.
vi.mock('./app-env.js', () => ({ isStaging: () => false }));

import {
  createBihrV3Cart,
  getBihrV3Request,
  getBihrV3Cart,
  createBihrV3Order,
  getBihrV3ProductDetails,
  normalizarDireccionBihr,
} from './bihr-v3.js';

let llamadas: Array<{ url: string; init: any }> = [];

beforeEach(() => {
  llamadas = [];
  vi.stubGlobal('fetch', async (url: string, init: any = {}) => {
    llamadas.push({ url, init });
    if (url.includes('/Authentication/Token')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ token: 'tok' }),
        json: async () => ({ token: 'tok' }),
      } as any;
    }
    if (url.includes('/api/v3/Orders/CartRequest')) {
      return { ok: true, status: 202, text: async () => JSON.stringify({ id: 'req-1', status: 'Pending', cartId: 'cart-1' }) } as any;
    }
    if (url.includes('/api/v3/Orders/Carts/cart-1')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'Ready', deliveryCost: 750, totalPrice: 3623 }) } as any;
    }
    if (url.includes('/api/v3/Orders/OrderRequest')) {
      return { ok: true, status: 201, text: async () => JSON.stringify({ id: 'req-1', status: 'Done', orderId: 'ord-1' }) } as any;
    }
    if (url.includes('/api/v3/Products/Details')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ products: [{ partNumber: '1080631', isDropShippingAllowed: true, deliveryPlant: 'Spain Warehouse (Parts)' }] }) } as any;
    }
    return { ok: true, status: 200, text: async () => '{}' } as any;
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('API v3 de Bihr', () => {
  it('crea el carrito con la dirección del cliente final (dropshipping)', async () => {
    const res = await createBihrV3Cart({
      customerReference: 'order_152',
      entries: [{ partNumber: '1080631', quantity: 1 }],
      deliveryMode: 'Default',
      dropShippingAddress: {
        firstName: 'Carlos', lastName: 'de Frutos Herrero',
        line1: 'Avda. Ronda Pío XII 1, Bloque A, 2º 11', line2: '',
        zipCode: '41008', town: 'Sevilla', country: 'ES', phone: '606826014',
      },
    });

    expect(res.id).toBe('req-1');
    const llamada = llamadas.find((c) => c.url.includes('/api/v3/Orders/CartRequest'));
    const cuerpo = JSON.parse(llamada!.init.body);
    expect(cuerpo.customerReference).toBe('order_152');
    expect(cuerpo.entries).toEqual([{ partNumber: '1080631', quantity: 1 }]);
    expect(cuerpo.deliveryMode).toBe('Default');
    // La dirección del cliente final va en «dropShippingAddress» (V3) con estos nombres.
    expect(cuerpo.dropShippingAddress).toEqual({
      firstName: 'Carlos', lastName: 'de Frutos Herrero',
      line1: 'Avda. Ronda Pío XII 1, Bloque A, 2º 11', line2: '',
      zipCode: '41008', town: 'Sevilla', country: 'ES', phone: '606826014',
    });
  });

  it('pregunta el estado de la petición', async () => {
    const res = await getBihrV3Request('req-1');
    expect(res.status).toBe('Pending');
    expect(llamadas.some((c) => c.url.endsWith('/api/v3/Orders/CartRequest/req-1'))).toBe(true);
  });

  it('lee el carrito con su coste de envío', async () => {
    const carrito = await getBihrV3Cart('cart-1');
    expect(carrito.deliveryCost).toBe(750);
    expect(carrito.totalPrice).toBe(3623);
  });

  it('convierte el carrito en pedido', async () => {
    const res = await createBihrV3Order('req-1');
    expect(res.orderId).toBe('ord-1');
    const llamada = llamadas.find((c) => c.url.includes('/api/v3/Orders/OrderRequest'));
    expect(JSON.parse(llamada!.init.body)).toEqual({ requestId: 'req-1' });
  });

  it('dice si una referencia se puede entregar directamente al cliente', async () => {
    const detalles = await getBihrV3ProductDetails(['1080631']);
    expect(detalles[0].isDropShippingAllowed).toBe(true);
  });
});

const base = { firstName: 'A', lastName: 'B', line1: 'Calle Corta 1', line2: '', zipCode: '28005', town: 'Madrid', country: 'ES', phone: '600000000' };

describe('dirección para Bihr', () => {
  it('una calle de hasta 35 caracteres se queda como está', () => {
    expect(normalizarDireccionBihr(base).line1).toBe('Calle Corta 1');
    expect(normalizarDireccionBihr(base).line2).toBe('');
  });

  it('una calle larga se corta por palabra en 35 y el resto va a la línea 2', () => {
    const d = normalizarDireccionBihr({ ...base, line1: 'Calle de los Hermanos Garcia Noblejas Numero 25, 3B' });
    expect(d.line1.length).toBeLessThanOrEqual(35);
    expect(`${d.line1} ${d.line2}`).toBe('Calle de los Hermanos Garcia Noblejas Numero 25, 3B');
  });

  it('lo que ya había en la línea 2 se conserva detrás', () => {
    const d = normalizarDireccionBihr({ ...base, line1: 'Calle de los Hermanos Garcia Noblejas Numero 25', line2: 'Portal 2' });
    expect(d.line2.endsWith('Portal 2')).toBe(true);
  });

  it('el móvil español de 9 cifras recibe +34; los que ya llevan prefijo no cambian', () => {
    expect(normalizarDireccionBihr(base).phone).toBe('+34600000000');
    expect(normalizarDireccionBihr({ ...base, phone: '600 000 000' }).phone).toBe('+34600000000');
    expect(normalizarDireccionBihr({ ...base, phone: '+34600000000' }).phone).toBe('+34600000000');
  });

  it('el teléfono portugués de 9 cifras recibe +351; en otros países no se toca', () => {
    expect(normalizarDireccionBihr({ ...base, country: 'PT', phone: '912345678' }).phone).toBe('+351912345678');
    expect(normalizarDireccionBihr({ ...base, country: 'PT', phone: '+351912345678' }).phone).toBe('+351912345678');
    expect(normalizarDireccionBihr({ ...base, country: 'FR', phone: '912345678' }).phone).toBe('912345678');
  });
});
