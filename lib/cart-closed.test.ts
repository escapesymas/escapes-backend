import { describe, it, expect } from 'vitest';
import { idsDeCarrito, carritoCubierto } from './cart-closed.js';

describe('idsDeCarrito', () => {
  it('saca los ids sin repetir', () => {
    expect(idsDeCarrito([{ id: 10, quantity: 1 }, { id: 10, quantity: 2 }, { id: 20, quantity: 1 }])).toEqual([10, 20]);
  });

  it('ignora los que no sirven', () => {
    expect(idsDeCarrito([{ id: 0 }, { id: 'abc' }, { id: 5 }])).toEqual([5]);
    expect(idsDeCarrito(null)).toEqual([]);
  });
});

describe('carritoCubierto', () => {
  it('dice que sí cuando todo el carrito está comprado', () => {
    expect(carritoCubierto(
      [{ id: 10, quantity: 2 }],
      [{ product_id: 10, quantity: 2 }],
    )).toBe(true);
  });

  it('suma varios pedidos del mismo producto', () => {
    expect(carritoCubierto(
      [{ id: 10, quantity: 3 }],
      [{ product_id: 10, quantity: 1 }, { product_id: 10, quantity: 2 }],
    )).toBe(true);
  });

  it('dice que no si falta cantidad', () => {
    expect(carritoCubierto(
      [{ id: 10, quantity: 3 }],
      [{ product_id: 10, quantity: 2 }],
    )).toBe(false);
  });

  it('dice que no si falta un producto', () => {
    expect(carritoCubierto(
      [{ id: 10, quantity: 1 }, { id: 20, quantity: 1 }],
      [{ product_id: 10, quantity: 1 }],
    )).toBe(false);
  });

  it('no da nada por comprado sin carrito o sin compras', () => {
    expect(carritoCubierto([], [{ product_id: 10, quantity: 1 }])).toBe(false);
    expect(carritoCubierto([{ id: 10, quantity: 1 }], [])).toBe(false);
  });

  it('acepta que la SQL lo llame «qty»', () => {
    expect(carritoCubierto([{ id: 10, quantity: 2 }], [{ product_id: 10, qty: 2 }])).toBe(true);
  });

  it('no se fía de un artículo sin id', () => {
    expect(carritoCubierto([{ quantity: 1 }], [{ product_id: 10, quantity: 1 }])).toBe(false);
  });
});
