import { describe, it, expect } from 'vitest';
import { trimEspacios, direccionEnLinea, partesDireccion } from './shipping-data.js';

describe('trimEspacios', () => {
  it('quita los espacios sueltos del principio y del final de cada texto', () => {
    const datos = {
      firstName: 'Oscar',
      lastName: 'Nieto ',
      nif: ' 05706878A ',
      city: 'Miguelturra ',
      postcode: '13170',
    };
    expect(trimEspacios(datos)).toEqual({
      firstName: 'Oscar',
      lastName: 'Nieto',
      nif: '05706878A',
      city: 'Miguelturra',
      postcode: '13170',
    });
  });

  it('no toca los espacios de dentro de un texto', () => {
    expect(trimEspacios({ address1: ' Calle Francisco Fernández Ordóñez N°39 ' }).address1)
      .toBe('Calle Francisco Fernández Ordóñez N°39');
  });

  it('deja intactos los valores que no son textos', () => {
    const datos = { cantidad: 3, pagado: true, lista: ['a', 'b '] };
    expect(trimEspacios(datos)).toEqual({ cantidad: 3, pagado: true, lista: ['a', 'b '] });
  });

  it('no rompe con datos que no son un objeto', () => {
    expect(trimEspacios(null as any)).toBeNull();
    expect(trimEspacios(undefined as any)).toBeUndefined();
    expect(trimEspacios('texto' as any)).toBe('texto');
  });
});

describe('direccionEnLinea', () => {
  it('junta calle, código postal y ciudad', () => {
    expect(direccionEnLinea({
      address1: 'Calle Francisco Fernández Ordóñez N°39',
      postcode: '13170',
      city: 'Miguelturra',
    })).toBe('Calle Francisco Fernández Ordóñez N°39, 13170, Miguelturra');
  });

  it('deja fuera lo que falte', () => {
    expect(direccionEnLinea({ city: 'Miguelturra' })).toBe('Miguelturra');
    expect(direccionEnLinea(null)).toBe('');
  });
});

describe('partesDireccion', () => {
  it('devuelve la calle, el código postal y la ciudad limpios', () => {
    expect(partesDireccion({
      address1: ' Calle Francisco Fernández Ordóñez N°39 ',
      postcode: ' 13170 ',
      city: ' Miguelturra ',
    })).toEqual({ calle: 'Calle Francisco Fernández Ordóñez N°39', cp: '13170', ciudad: 'Miguelturra', provincia: '', pais: 'ES' });
  });

  it('usa el país que viene y, si no, España', () => {
    expect(partesDireccion({ country: 'PT' }).pais).toBe('PT');
    expect(partesDireccion({}).pais).toBe('ES');
  });

  it('aguanta que no haya datos', () => {
    expect(partesDireccion(null).calle).toBe('');
  });
});
