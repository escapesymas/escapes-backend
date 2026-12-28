import { describe, it, expect } from 'vitest';
import { cleanModelOutput, isTranslatable, isValidTranslation, looksHtml, parseList, tagSignature, hashText, MAX_CHARS } from './content-translation.js';

describe('cleanModelOutput', () => {
  it('quita el razonamiento y deja la traducción', () => {
    expect(cleanModelOutput('<think>pensando</think>Olá mundo')).toBe('Olá mundo');
    expect(cleanModelOutput('razonamiento…</mm:think>Escape desportivo')).toBe('Escape desportivo');
  });
});

describe('isTranslatable', () => {
  it('acepta texto con letras dentro del límite', () => {
    expect(isTranslatable('Escape deportivo')).toBe(true);
  });
  it('rechaza vacío, solo cifras y textos demasiado largos', () => {
    expect(isTranslatable('   ')).toBe(false);
    expect(isTranslatable('12345 €')).toBe(false);
    expect(isTranslatable('a'.repeat(MAX_CHARS + 1))).toBe(false);
  });
});

describe('tagSignature y looksHtml', () => {
  it('detecta HTML y firma las etiquetas ignorando atributos', () => {
    expect(looksHtml('<p>Hola</p>')).toBe(true);
    expect(looksHtml('Hola')).toBe(false);
    expect(tagSignature('<p class="a">Uno</p><br/>')).toEqual(['/p', 'br', 'p']);
  });
});

describe('isValidTranslation', () => {
  it('acepta una traducción sin etiquetas razonable', () => {
    expect(isValidTranslation('Escape deportivo', 'Escape desportivo')).toBe(true);
  });
  it('rechaza vacío, chino y traducciones desproporcionadas', () => {
    expect(isValidTranslation('Escape deportivo', '  ')).toBe(false);
    expect(isValidTranslation('Escape deportivo', 'Escape 排气管')).toBe(false);
    expect(isValidTranslation('Una descripción bastante larga para el test de longitud', 'X')).toBe(false);
    expect(isValidTranslation('Escape', 42 as unknown)).toBe(false);
  });
  it('en HTML exige las mismas etiquetas (número y tipo)', () => {
    expect(isValidTranslation('<p>Escape <b>sport</b></p>', '<p>Escape <b>desportivo</b></p>', true)).toBe(true);
    expect(isValidTranslation('<p>Escape <b>sport</b></p>', '<p>Escape desportivo</p>', true)).toBe(false);
    expect(isValidTranslation('<p>Uno</p>', '<p>Um</p><p>Dois</p>', true)).toBe(false);
  });
  it('rechaza una salida con etiquetas que el original no tenía', () => {
    expect(isValidTranslation('Escape deportivo', '<b>Escape desportivo</b>')).toBe(false);
  });
});

describe('parseList', () => {
  it('lee un array JSON del largo esperado', () => {
    expect(parseList('["Motor", "Escapes"]', 2)).toEqual(['Motor', 'Escapes']);
    expect(parseList('```json\n["Motor"]\n```', 1)).toEqual(['Motor']);
  });
  it('rechaza un largo distinto o texto que no es JSON', () => {
    expect(parseList('["Motor"]', 2)).toBeNull();
    expect(parseList('no es json', 1)).toBeNull();
  });
});

describe('hashText', () => {
  it('es estable y distingue textos', () => {
    expect(hashText('Escape')).toBe(hashText('Escape'));
    expect(hashText('Escape')).not.toBe(hashText('escape'));
    expect(hashText('Escape')).toHaveLength(64);
  });
});
