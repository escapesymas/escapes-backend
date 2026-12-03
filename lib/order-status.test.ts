import { describe, it, expect, vi, beforeEach } from 'vitest';

// Conexión simulada: apunta cada consulta para comprobar el orden (BEGIN → set_config → UPDATE → COMMIT).
const h = vi.hoisted(() => ({ calls: [] as Array<{ sql: string; params?: any[] }>, failOn: '' as string, released: 0 }));
vi.mock('../db.js', () => ({
  pool: {
    connect: vi.fn(async () => ({
      query: vi.fn(async (sql: string, params?: any[]) => {
        h.calls.push({ sql, params });
        if (h.failOn && sql.includes(h.failOn)) throw new Error('fallo simulado');
        return { rowCount: sql.startsWith('UPDATE') ? (params?.[1]?.length ?? 0) : 0 };
      }),
      release: vi.fn(() => { h.released++; }),
    })),
  },
}));

import { setOrdersStatus } from './order-status.js';

beforeEach(() => { h.calls = []; h.failOn = ''; h.released = 0; });

describe('setOrdersStatus', () => {
  it('anota quién lo cambia antes del UPDATE y todo va en una transacción', async () => {
    const n = await setOrdersStatus([140], 'pending', 'admin@escapesymas.com', 'panel');
    expect(n).toBe(1);
    expect(h.calls.map((c) => c.sql.split(' ')[0])).toEqual(['BEGIN', 'SELECT', 'UPDATE', 'COMMIT']);
    expect(h.calls[1].sql).toContain("set_config('app.actor'");
    expect(h.calls[1].params).toEqual(['admin@escapesymas.com', 'panel']);
    expect(h.calls[2].params).toEqual(['pending', [140]]);
    expect(h.released).toBe(1);
  });

  it('el cambio en lote queda marcado como «lote» y descarta ids repetidos o no válidos', async () => {
    const n = await setOrdersStatus([1, 2, 2, 0, -3, NaN, 4.5], 'completed', 'a@b.c', 'lote');
    expect(n).toBe(2);
    expect(h.calls[1].params?.[1]).toBe('lote');
    expect(h.calls[2].params?.[1]).toEqual([1, 2]);
  });

  it('sin ids válidos no abre ninguna transacción', async () => {
    expect(await setOrdersStatus([NaN, 0], 'pending', 'a@b.c', 'panel')).toBe(0);
    expect(h.calls).toHaveLength(0);
  });

  it('si el UPDATE falla hace ROLLBACK, libera la conexión y propaga el error', async () => {
    h.failOn = 'UPDATE';
    await expect(setOrdersStatus([140], 'pending', 'a@b.c', 'panel')).rejects.toThrow('fallo simulado');
    expect(h.calls.map((c) => c.sql.split(' ')[0])).toEqual(['BEGIN', 'SELECT', 'UPDATE', 'ROLLBACK']);
    expect(h.released).toBe(1);
  });

  it('recorta un actor larguísimo', async () => {
    await setOrdersStatus([1], 'pending', 'x'.repeat(500), 'panel');
    expect((h.calls[1].params?.[0] as string).length).toBe(120);
  });
});
