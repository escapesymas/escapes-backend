import { describe, it, expect } from 'vitest';
import { leerFestivos, festivoDelDia, fechaMadrid } from './festivos.js';

describe('lista de festivos', () => {
  it('lee la lista guardada', () => {
    const lista = leerFestivos([{ fecha: '2027-01-01', nombre: 'Año Nuevo' }]);
    expect(lista).toHaveLength(1);
    expect(lista[0].nombre).toBe('Año Nuevo');
  });

  it('también la acepta como texto', () => {
    const lista = leerFestivos('[{"fecha":"2027-01-01","nombre":"Año Nuevo"}]');
    expect(lista).toHaveLength(1);
  });

  it('si está mal puesta, no rompe: se queda vacía', () => {
    expect(leerFestivos('esto no es json')).toEqual([]);
    expect(leerFestivos(null)).toEqual([]);
    expect(leerFestivos({})).toEqual([]);
  });

  it('descarta las fechas que no son fechas', () => {
    const lista = leerFestivos([{ fecha: 'mañana', nombre: 'x' }, { fecha: '2027-01-01', nombre: 'Año Nuevo' }]);
    expect(lista).toHaveLength(1);
  });
});

describe('festivo de un día', () => {
  const lista = [
    { fecha: '2027-01-01', nombre: 'Año Nuevo' },
    { fecha: '2027-01-06', nombre: 'Epifanía del Señor' },
  ];

  it('encuentra el festivo de ese día', () => {
    expect(festivoDelDia(lista, '2027-01-06')?.nombre).toBe('Epifanía del Señor');
  });

  it('si no es festivo, no hay ninguno', () => {
    expect(festivoDelDia(lista, '2027-01-07')).toBeNull();
  });
});

describe('fecha de Madrid', () => {
  it('convierte un instante UTC en su fecha de Madrid', () => {
    // En enero Madrid va una hora por delante: las 23:30 UTC del 1 son las 00:30 del 2.
    expect(fechaMadrid(new Date('2027-01-01T23:30:00Z'))).toBe('2027-01-02');
    expect(fechaMadrid(new Date('2027-01-01T22:30:00Z'))).toBe('2027-01-01');
    // En julio va dos horas por delante: las 22:30 UTC del 1 son las 00:30 del 2.
    expect(fechaMadrid(new Date('2027-07-01T22:30:00Z'))).toBe('2027-07-02');
    expect(fechaMadrid(new Date('2027-07-01T21:30:00Z'))).toBe('2027-07-01');
  });
});
