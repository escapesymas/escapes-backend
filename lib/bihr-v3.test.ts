import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Entorno normal (no de pruebas): el módulo solo bloquea los carritos en staging.
vi.mock('./app-env.js', () => ({ isStaging: () => false }));

import {
  createBihrV3Cart,
  getBihrV3Request,
  getBihrV3Cart,
  createBihrV3Order,
  getBihrV3ProductDetails,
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
