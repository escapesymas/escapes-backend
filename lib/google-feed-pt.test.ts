import { describe, it, expect, vi } from 'vitest';

vi.mock('../db.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));

const { feedItem } = await import('./google-feed.js');

const row = (over: Record<string, unknown> = {}) => ({
  id: 1, sku: '1076063006', name: 'Rueda trasera completa HAAN WHEELS 18x2.50x36T', brand: 'HAAN WHEELS',
  description: '<p>Rueda lista para montar.</p>', price: 112730, sale_price: null, promo_price: null, stock: 6,
  images: [{ src: '/uploads/optimized/1076063006_0_800.webp' }], barcode: '4006381333931', supplier_code: 'HAA00018A',
  weight_g: 4200, category_id: 7, compat_top: ['KTM 300 EXC (1997-2003)'], compat_models: 3, ...over,
});
const cat = () => 'Neumáticos y llantas > Llantas';

describe('feed de Portugal', () => {
  it('título y descripción en portugués, enlace /pt/producto/ y el mismo g:id que el español', () => {
    const es = (feedItem(row() as any, cat) as { xml: string }).xml;
    const pt = (feedItem(row() as any, cat, { name: 'Roda traseira completa HAAN WHEELS', description: '<p>Roda pronta a montar.</p>' }) as { xml: string }).xml;
    expect(pt).toContain('<g:id>1076063006</g:id>');
    expect(pt).toContain('<title>Roda traseira completa HAAN WHEELS</title>');
    expect(pt).toContain('<description>Roda pronta a montar. Compatível com KTM 300 EXC (1997-2003) e 2 modelos mais.</description>');
    expect(pt).toContain('<link>https://escapesymas.com/pt/producto/1076063006</link>');
    expect(pt).toContain('<g:price>1127.30 EUR</g:price>');
    expect(es).toContain('<g:id>1076063006</g:id>');
    expect(es).toContain('<link>https://escapesymas.com/producto/1076063006</link>');
  });

  it('sin descripción traducida usa el título, nunca el texto español', () => {
    const pt = (feedItem(row() as any, cat, { name: 'Roda traseira', description: null }) as { xml: string }).xml;
    expect(pt).toContain('<description>Roda traseira Compatível com');
    expect(pt).not.toContain('Rueda lista');
  });

  it('sin nombre traducido no entra; Bihr sigue fuera', () => {
    expect(feedItem(row() as any, cat, { name: '', description: null })).toEqual({ skip: 'sin_traduccion' });
    expect(feedItem(row({ brand: 'BIHR' }) as any, cat, { name: 'Roda', description: null })).toEqual({ skip: 'bihr' });
  });
});
