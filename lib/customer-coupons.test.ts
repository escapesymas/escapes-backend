import { describe, it, expect, vi } from 'vitest';

// BD simulada: cada consulta devuelve lo que se haya preparado para esa tabla.
const db = vi.hoisted(() => ({
  cart: [] as any[],
  abandoned: [] as any[],
  orders: [] as any[],
  coupons: [] as any[],
}));
vi.mock('../db.js', () => ({
  pool: {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM carts')) return { rows: db.cart };
      if (sql.includes('FROM cart_abandoned_emails')) return { rows: db.abandoned };
      if (sql.includes('FROM orders')) return { rows: db.orders };
      if (sql.includes('FROM coupons')) return { rows: db.coupons };
      return { rows: [{ email: 'cliente@ejemplo.com' }] }; // users
    }),
  },
}));

import { getCustomerCoupons } from './customer-coupons.js';

// Fechas relativas a ahora: con fechas fijas el test caducaba solo (25/12/2026).
const HACE_UN_DIA = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
const DENTRO_DE_UN_AÑO = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

describe('getCustomerCoupons', () => {
  it('cliente sin nada: ni cupón en el carrito ni historial', async () => {
    db.cart = []; db.abandoned = []; db.orders = []; db.coupons = [];
    const c = await getCustomerCoupons(7);
    expect(c.cart).toBeNull();
    expect(c.sent).toEqual([]);
    expect(c.used).toEqual([]);
    expect(c.totalDiscountCents).toBe(0);
  });

  it('el cupón del carrito sale con su descripción y si se puede usar', async () => {
    db.cart = [{ promo_code: 'VUELVE5-AB12CD' }];
    db.abandoned = []; db.orders = [];
    db.coupons = [{ code: 'VUELVE5-AB12CD', type: 'percent', value: 5, active: 1, expires_at: DENTRO_DE_UN_AÑO, max_uses: 1, times_used: 0 }];
    const c = await getCustomerCoupons(7);
    expect(c.cart?.code).toBe('VUELVE5-AB12CD');
    expect(c.cart?.type).toBe('percent');
    expect(c.cart?.value).toBe(5);
    expect(c.cart?.usable).toBe(true);
    expect(c.cart?.note).toBeNull();
  });

  it('un cupón caducado o ya usado se avisa, pero no se esconde', async () => {
    db.cart = [{ promo_code: 'VUELVE5-AB12CD' }];
    db.abandoned = []; db.orders = [];
    db.coupons = [{ code: 'VUELVE5-AB12CD', type: 'percent', value: 5, active: 1, expires_at: HACE_UN_DIA, max_uses: 1, times_used: 0 }];
    const c = await getCustomerCoupons(7);
    expect(c.cart?.code).toBe('VUELVE5-AB12CD');
    expect(c.cart?.usable).toBe(false);
    expect(c.cart?.note).toBe('cupón caducado');
  });

  it('los cupones mandados por correo no se repiten', async () => {
    db.cart = []; db.orders = [];
    db.abandoned = [
      { coupon_code: 'VUELVE5-AB12CD', last_emailed_at: HACE_UN_DIA },
      { coupon_code: 'VUELVE5-AB12CD', last_emailed_at: HACE_UN_DIA },
      { coupon_code: 'OTRO9', last_emailed_at: HACE_UN_DIA },
    ];
    db.coupons = [{ code: 'VUELVE5-AB12CD', type: 'percent', value: 5, active: 1, expires_at: DENTRO_DE_UN_AÑO, max_uses: 1, times_used: 0 }];
    const c = await getCustomerCoupons(7);
    expect(c.sent.map((s) => s.code)).toEqual(['VUELVE5-AB12CD', 'OTRO9']);
    expect(c.sent[0].usable).toBe(true);
    // El que no está en la tabla de cupones tampoco se puede usar.
    expect(c.sent[1].usable).toBe(false);
  });

  it('histórico: códigos usados y total descontado', async () => {
    db.cart = []; db.abandoned = [];
    // La consulta ya agrupa por código.
    db.orders = [
      { code: 'BIENVENIDA5', orders: 2, discount_cents: 500, last_used_at: HACE_UN_DIA },
    ];
    db.coupons = [];
    const c = await getCustomerCoupons(7);
    expect(c.used).toHaveLength(1);
    expect(c.used[0].code).toBe('BIENVENIDA5');
    expect(c.used[0].orders).toBe(2);
    expect(c.used[0].discountCents).toBe(500);
    expect(c.totalDiscountCents).toBe(500);
  });

  it('visitante sin cuenta (user_id 0): no hay nada que enseñar', async () => {
    db.cart = [{ promo_code: 'VUELVE5-AB12CD' }];
    const c = await getCustomerCoupons(0);
    expect(c.cart).toBeNull();
    expect(c.sent).toEqual([]);
  });
});
