import { describe, expect, it } from 'vitest';
import { counterpart, isRelevant, mereceAviso, parseAddress } from './customer-mail.js';

const head = (folder: 'Clientes' | 'INBOX' | 'Sent', from: string, to = 'info@escapesymas.com', replyTo = '') =>
  ({ folder, from, to, replyTo });

describe('correos de clientes', () => {
  it('saca la dirección y el nombre', () => {
    expect(parseAddress('"SÁNCHEZ, Ana" <Ana@Example.com>')).toEqual({ address: 'ana@example.com', name: 'SÁNCHEZ, Ana' });
    expect(parseAddress('ana@example.com')).toEqual({ address: 'ana@example.com', name: '' });
    expect(parseAddress('')).toBeNull();
  });

  it('en el formulario de contacto el cliente es el de «responder a»', () => {
    expect(counterpart(head('Clientes', 'Escapes y Más Web <web@escapesymas.com>', 'info@escapesymas.com', 'ana@example.com')))
      .toMatchObject({ direction: 'in', address: 'ana@example.com' });
  });

  it('lo interno no es de un cliente y lo enviado va hacia fuera', () => {
    expect(counterpart(head('INBOX', 'noreply@escapesymas.com'))).toBeNull();
    expect(counterpart(head('Sent', 'info@escapesymas.com', 'ana@example.com'))).toMatchObject({ direction: 'out', address: 'ana@example.com' });
  });

  it('avisa de lo recién llegado y sin leer, no de lo antiguo, lo nuestro ni el formulario', () => {
    const now = Date.parse('2027-01-01T12:00:00Z');
    const base = { ...head('Clientes', 'ana@example.com'), date: '2027-01-01T11:00:00Z', seen: false };
    expect(mereceAviso(base, now)).toBe(true);
    expect(mereceAviso({ ...base, seen: true }, now)).toBe(false);
    expect(mereceAviso({ ...base, date: '2026-12-28T11:00:00Z' }, now)).toBe(false);
    expect(mereceAviso({ ...base, folder: 'Sent', to: 'ana@example.com' }, now)).toBe(false);
    expect(mereceAviso({ ...base, from: 'web@escapesymas.com', replyTo: 'ana@example.com' }, now)).toBe(false);
  });

  it('de la bandeja y de Enviados solo entra quien ya es cliente', () => {
    const known = new Set(['ana@example.com']);
    expect(isRelevant(head('Clientes', 'otro@example.com'), known)).toBe(true);
    expect(isRelevant(head('INBOX', 'ana@example.com'), known)).toBe(true);
    expect(isRelevant(head('INBOX', 'comercial@proveedor.com'), known)).toBe(false);
    expect(isRelevant(head('Sent', 'info@escapesymas.com', 'comercial@proveedor.com'), known)).toBe(false);
  });
});
