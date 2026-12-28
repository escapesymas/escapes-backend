import { describe, it, expect, vi } from 'vitest';

// Las funciones puras no necesitan base de datos ni Bihr.
vi.mock('../db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('./app-env.js', () => ({ isStaging: () => false }));

import { resumirPedidoBihr, estadoBihrLegible } from './bihr-orders.js';

describe('pedido de Bihr', () => {
  // Lo que devolvió Bihr para el #153 el 28/12/2026 (sin datos del cliente).
  const real = {
    type: 'Order', created: '2026-12-28T17:11:33.0000000+00:00', customerReference: 'order_153_my7jac6r',
    status: 'ORDER_RECEIVED_AT_ERP', deliveryCost: 12.9, totalPrice: 46.379999999999995,
    entries: [{ partNumber: '1092791', quantity: 1 }], deliveryOrders: [],
  };

  it('resume un pedido: estado, referencia, importes en céntimos y líneas', () => {
    const r = resumirPedidoBihr(real);
    expect(r.estado).toBe('ORDER_RECEIVED_AT_ERP');
    expect(r.referencia).toBe('order_153_my7jac6r');
    expect(r.envioCents).toBe(1290);
    expect(r.totalCents).toBe(4638);
    expect(r.lineas).toHaveLength(1);
    expect(r.entregas).toHaveLength(0);
    expect(r.pedidos).toBe(1);
  });

  it('si Bihr devuelve una lista (un carrito con varios pedidos), suma importes y junta entregas', () => {
    const r = resumirPedidoBihr([
      { ...real, deliveryCost: 10, totalPrice: 30, deliveryOrders: [{ status: 'A' }] },
      { ...real, deliveryCost: 2.5, totalPrice: 20, deliveryOrders: [{ status: 'B' }] },
    ]);
    expect(r.pedidos).toBe(2);
    expect(r.envioCents).toBe(1250);
    expect(r.totalCents).toBe(5000);
    expect(r.entregas).toHaveLength(2);
  });

  it('una respuesta vacía no rompe', () => {
    const r = resumirPedidoBihr(null);
    expect(r.estado).toBeNull();
    expect(r.totalCents).toBeNull();
  });

  it('el estado conocido sale en español y el desconocido tal cual', () => {
    expect(estadoBihrLegible('ORDER_RECEIVED_AT_ERP')).toBe('Recibido por Bihr (en tramitación)');
    expect(estadoBihrLegible('ORDER_CREATED_AT_ERP')).toBe('Registrado en el sistema de Bihr (pedido creado)');
    expect(estadoBihrLegible('CREATED')).toBe('Creado en Bihr');
    expect(estadoBihrLegible('ALGO_NUEVO')).toBe('ALGO_NUEVO');
    expect(estadoBihrLegible(null)).toBe('Sin estado');
  });
});
