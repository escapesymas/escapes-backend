import { describe, it, expect } from 'vitest';

import { validRating, isBadRating } from './rating.js';

describe('validRating', () => {
  it('acepta la escala completa, del 0 al 5', () => {
    for (const n of [0, 1, 2, 3, 4, 5]) expect(validRating(n)).toBe(n);
  });

  it('acepta el número como texto (viene del cuerpo de la petición)', () => {
    expect(validRating('4')).toBe(4);
    expect(validRating(' 5 ')).toBe(5);
  });

  it('rechaza lo que está fuera de la escala', () => {
    expect(validRating(-1)).toBeNull();
    expect(validRating(6)).toBeNull();
    expect(validRating(99)).toBeNull();
    expect(validRating('abc')).toBeNull();
    expect(validRating(undefined)).toBeNull();
    expect(validRating(null)).toBeNull();
  });
});

describe('isBadRating', () => {
  it('avisa al equipo con las notas de 0 a 2', () => {
    expect(isBadRating(0)).toBe(true);
    expect(isBadRating(1)).toBe(true);
    expect(isBadRating(2)).toBe(true);
  });

  it('no avisa con las notas de 3 a 5', () => {
    expect(isBadRating(3)).toBe(false);
    expect(isBadRating(4)).toBe(false);
    expect(isBadRating(5)).toBe(false);
  });
});
