import { describe, it, expect, vi } from 'vitest';

vi.mock('../db.js', () => ({ pool: { query: vi.fn() } }));

const { canReplyToOrder, cleanOrderMessage, orderMessageView, ORDER_MESSAGE_MAX } = await import('./order-messages.js');

describe('mensajes del pedido', () => {
  it('el cliente solo contesta si la tienda le ha escrito', () => {
    expect(canReplyToOrder([])).toBe(false);
    expect(canReplyToOrder([{ from_customer: true }])).toBe(false);
    expect(canReplyToOrder([{ from_customer: false }])).toBe(true);
    expect(canReplyToOrder([{ from_customer: false }, { from_customer: true }])).toBe(true);
  });

  it('limpia el texto y rechaza vacíos o demasiado largos', () => {
    expect(cleanOrderMessage('  Hola\r\nvale  ')).toEqual({ text: 'Hola\nvale' });
    expect(cleanOrderMessage('   ')).toHaveProperty('error');
    expect(cleanOrderMessage(undefined)).toHaveProperty('error');
    expect(cleanOrderMessage('x'.repeat(ORDER_MESSAGE_MAX + 1))).toHaveProperty('error');
    expect(cleanOrderMessage('x'.repeat(ORDER_MESSAGE_MAX))).toHaveProperty('text');
  });

  it('no enseña al cliente quién escribió en la tienda', () => {
    const v = orderMessageView({ id: 1, order_id: 140, note: 'Hola', from_customer: false, created_at: '2026-12-04T10:00:00Z' });
    expect(v).toEqual({ id: 1, from: 'shop', text: 'Hola', createdAt: '2026-12-04T10:00:00Z' });
    expect(v).not.toHaveProperty('created_by');
  });
});
