import { describe, it, expect } from 'vitest';
import { splitContent, segmentsOf, recompose, planBatches, BATCH_MAX_ITEMS, BATCH_MAX_CHARS } from './content-translation-bulk.js';

describe('splitContent y recompose', () => {
  const casos = [
    '<p>Escape deportivo de titanio. Incluye soporte.</p>',
    'Línea uno\nLínea dos<br/>Línea tres <b>negrita</b>.',
    '<ul><li>12 mm</li><li>  Acero inoxidable  </li></ul>',
    '<p>&amp; 15 € &nbsp;</p>',
    'Sin etiquetas ni nada raro',
    '',
  ];
  for (const c of casos) {
    it(`recomponer sin traducir devuelve el original: ${JSON.stringify(c).slice(0, 40)}`, () => {
      const pieces = splitContent(c, true);
      expect(recompose(pieces, () => undefined)).toBe(c);
    });
  }

  it('deja fuera de la traducción etiquetas, cifras y separadores', () => {
    const segs = segmentsOf(splitContent('<p>Escape deportivo. Incluye soporte.</p><p>15 €</p>', true));
    expect(segs).toEqual(['Escape deportivo.', 'Incluye soporte.']);
  });

  it('sustituye solo los trozos traducidos y conserva las etiquetas', () => {
    const d = '<p class="x">Escape deportivo. Incluye soporte.</p>';
    const pieces = splitContent(d, true);
    const tr: Record<string, string> = { 'Escape deportivo.': 'Escape desportivo.', 'Incluye soporte.': 'Inclui suporte.' };
    expect(recompose(pieces, (t) => tr[t])).toBe('<p class="x">Escape desportivo. Inclui suporte.</p>');
  });

  it('texto plano sin html se trocea igual', () => {
    const pieces = splitContent('Primera frase. Segunda frase.', false);
    expect(segmentsOf(pieces)).toEqual(['Primera frase.', 'Segunda frase.']);
    expect(recompose(pieces, () => undefined)).toBe('Primera frase. Segunda frase.');
  });
});

describe('planBatches', () => {
  it('agrupa hasta 40 textos y 3000 caracteres por lote', () => {
    const items = Array.from({ length: 95 }, (_, i) => `t${i}`);
    const lotes = planBatches(items);
    expect(lotes.every((l) => l.length <= BATCH_MAX_ITEMS)).toBe(true);
    expect(lotes.flat()).toEqual(items);
  });
  it('respeta el tope de caracteres y deja un texto largo en su propio lote', () => {
    const largo = 'a'.repeat(BATCH_MAX_CHARS - 2);
    const lotes = planBatches(['corto', largo, 'otro corto']);
    expect(lotes).toEqual([['corto'], [largo], ['otro corto']]);
  });
});
