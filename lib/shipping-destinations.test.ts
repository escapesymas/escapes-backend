import { describe, it, expect } from 'vitest';
import { validarDestino } from './shipping-destinations.js';

const ok = (c?: string, cp?: string) => validarDestino(c, cp).ok;
const motivo = (c?: string, cp?: string) => { const d = validarDestino(c, cp); return d.ok ? null : d.motivo; };

describe('destinos de envío permitidos', () => {
  it('España peninsular y Baleares sí', () => {
    expect(ok('ES', '28001')).toBe(true); // Madrid
    expect(ok('ES', '08001')).toBe(true); // Barcelona
    expect(ok('ES', '07001')).toBe(true); // Baleares
    expect(ok('ES', '01001')).toBe(true);
    expect(ok(undefined, '46001')).toBe(true); // sin país = España
    expect(ok('es', ' 28001 ')).toBe(true);
  });

  it('Canarias, Ceuta y Melilla no', () => {
    expect(motivo('ES', '35001')).toBe('canarias');
    expect(motivo('ES', '38001')).toBe('canarias');
    expect(motivo('ES', '51001')).toBe('ceuta_melilla');
    expect(motivo('ES', '52001')).toBe('ceuta_melilla');
  });

  it('códigos postales de España mal formados o inexistentes', () => {
    expect(motivo('ES', '2800')).toBe('codigo_postal');
    expect(motivo('ES', '')).toBe('codigo_postal');
    expect(motivo('ES', '00000')).toBe('codigo_postal');
    expect(motivo('ES', '53000')).toBe('codigo_postal');
    expect(motivo('ES', '1000-001')).toBe('codigo_postal');
  });

  it('Portugal continental sí, con o sin guion', () => {
    const d = validarDestino('PT', '1000001');
    expect(d.ok && d.codigoPostal).toBe('1000-001');
    expect(ok('PT', '4000-001')).toBe(true);
    expect(ok('PT', '8000-100')).toBe(true); // Algarve
    expect(ok('pt', '1000 - 001'.replace(/ /g, ''))).toBe(true);
  });

  it('Madeira y Azores no', () => {
    expect(motivo('PT', '9000-001')).toBe('islas_portugal');
    expect(motivo('PT', '9500-001')).toBe('islas_portugal');
  });

  it('códigos postales de Portugal mal formados', () => {
    expect(motivo('PT', '28001')).toBe('codigo_postal');
    expect(motivo('PT', '')).toBe('codigo_postal');
  });

  it('otros países no (Andorra incluida)', () => {
    expect(motivo('AD', 'AD500')).toBe('pais');
    expect(motivo('FR', '75001')).toBe('pais');
    expect(motivo('DE', '10115')).toBe('pais');
    expect(motivo('GI', 'GX11')).toBe('pais');
  });
});
