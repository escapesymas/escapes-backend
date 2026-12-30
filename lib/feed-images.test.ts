import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { fotosParaGoogle, medidasWebp } from './feed-images.js';

let raiz = '';
const foto = async (nombre: string, width: number, height: number) => {
  await sharp({ create: { width, height, channels: 3, background: '#336699' } }).webp().toFile(path.join(raiz, 'optimized', nombre));
  return `/uploads/optimized/${nombre}`;
};
const medidasDe = async (src: string) => {
  const m = await sharp(path.join(raiz, src.slice('/uploads/'.length))).metadata();
  return [m.width, m.height];
};

beforeAll(async () => {
  raiz = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fotos-'));
  await fs.promises.mkdir(path.join(raiz, 'optimized'));
});
afterAll(() => fs.promises.rm(raiz, { recursive: true, force: true }));

describe('fotos para Google', () => {
  it('lee las medidas de la cabecera', async () => {
    const src = await foto('m_0_800.webp', 640, 301);
    expect(medidasWebp(await fs.promises.readFile(path.join(raiz, src.slice(9))))).toEqual({ width: 640, height: 301 });
  });

  it('si la principal cumple, va primera y las pequeñas no se mandan', async () => {
    const [a, b] = [await foto('a_0_800.webp', 600, 600), await foto('a_1_800.webp', 200, 200)];
    expect(await fotosParaGoogle([a, b], raiz)).toEqual([a]);
  });

  it('si la principal no llega, sube otra suya que sí', async () => {
    const [a, b] = [await foto('b_0_800.webp', 800, 300), await foto('b_1_800.webp', 700, 700)];
    expect(await fotosParaGoogle([a, b], raiz)).toEqual([b]);
  });

  it('apaisada sin alternativa: cuadrada con fondo blanco, sin ampliar', async () => {
    const a = await foto('c_0_800.webp', 800, 300);
    const [r] = await fotosParaGoogle([a], raiz);
    expect(r).toBe('/uploads/optimized/c_0_google.webp');
    expect(await medidasDe(r)).toEqual([800, 800]);
    const { data } = await sharp(path.join(raiz, r.slice(9))).raw().toBuffer({ resolveWithObject: true });
    expect(data[0]).toBeGreaterThan(245);
  });

  it('pequeña: lienzo de 500×500', async () => {
    const a = await foto('d_0_800.webp', 300, 200);
    const [r] = await fotosParaGoogle([a], raiz);
    expect(await medidasDe(r)).toEqual([500, 500]);
  });

  it('lo que no es una foto nuestra se deja como está', async () => {
    const lista = ['/uploads/optimized/no-existe_0_800.webp', '/uploads/optimized/../x.webp'];
    expect(await fotosParaGoogle(lista, raiz)).toEqual(lista);
  });
});
