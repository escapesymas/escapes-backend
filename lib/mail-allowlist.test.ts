import { describe, it, expect } from 'vitest';
import { filtrarPorAllowlist } from './mail-allowlist.js';

describe('lista blanca de correos (MAIL_ALLOWLIST)', () => {
  it('sin lista deja pasar todos los destinatarios', () => {
    const r = filtrarPorAllowlist('a@x.com, b@y.com', undefined);
    expect(r.permitidos).toEqual(['a@x.com', 'b@y.com']);
    expect(r.bloqueados).toEqual([]);
  });

  it('con lista solo deja pasar los que están, sin distinguir mayúsculas', () => {
    const r = filtrarPorAllowlist('Cliente@Yahoo.es, adrian@escapesymas.com', 'adrian@escapesymas.com');
    expect(r.permitidos).toEqual(['adrian@escapesymas.com']);
    expect(r.bloqueados).toEqual(['Cliente@Yahoo.es']);
  });

  it('una lista vacía o solo con espacios no bloquea nada', () => {
    expect(filtrarPorAllowlist('a@x.com', '  ').bloqueados).toEqual([]);
    expect(filtrarPorAllowlist('a@x.com', '').permitidos).toEqual(['a@x.com']);
  });

  it('no deja pasar nada si la lista no coincide con nadie', () => {
    const r = filtrarPorAllowlist('a@x.com', 'otro@z.com');
    expect(r.permitidos).toEqual([]);
    expect(r.bloqueados).toEqual(['a@x.com']);
  });
});
