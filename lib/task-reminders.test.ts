import { describe, it, expect } from 'vitest';
import { instanteMadrid, calcularRecordatorio, horaValida } from './task-reminders.js';

describe('instante de una fecha y hora de Madrid', () => {
  it('en invierno Madrid va una hora por delante de UTC', () => {
    expect(instanteMadrid('2026-12-28', '09:00')?.toISOString()).toBe('2026-12-28T08:00:00.000Z');
  });

  it('en verano va dos horas por delante', () => {
    expect(instanteMadrid('2027-07-01', '09:00')?.toISOString()).toBe('2027-07-01T07:00:00.000Z');
  });

  it('el cambio de hora de octubre se respeta', () => {
    // La noche del 25/10/2026 Madrid pasa de UTC+2 a UTC+1.
    expect(instanteMadrid('2026-10-24', '23:00')?.toISOString()).toBe('2026-10-24T21:00:00.000Z');
    expect(instanteMadrid('2026-10-25', '04:00')?.toISOString()).toBe('2026-10-25T03:00:00.000Z');
    // La hora repetida (01:00) se resuelve por la segunda vez que ocurre, la de horario de invierno.
    expect(instanteMadrid('2026-10-25', '01:00')?.toISOString()).toBe('2026-10-25T00:00:00.000Z');
  });

  it('rechaza lo que no es una fecha o una hora', () => {
    expect(instanteMadrid('28/12/2026', '09:00')).toBeNull();
    expect(instanteMadrid('2026-12-28', '9')).toBeNull();
    expect(instanteMadrid('', '')).toBeNull();
  });
});

describe('cuándo hay que avisar', () => {
  it('resta la antelación en minutos', () => {
    expect(calcularRecordatorio('2026-12-28', '09:00', 30)?.toISOString()).toBe('2026-12-28T07:30:00.000Z');
    expect(calcularRecordatorio('2026-12-28', '09:00', 0)?.toISOString()).toBe('2026-12-28T08:00:00.000Z');
    expect(calcularRecordatorio('2026-12-28', '09:00', 1440)?.toISOString()).toBe('2026-12-27T08:00:00.000Z');
  });

  it('sin recordatorio, sin fecha o sin hora no hay aviso', () => {
    expect(calcularRecordatorio('2026-12-28', '09:00', null)).toBeNull();
    expect(calcularRecordatorio(null, '09:00', 30)).toBeNull();
    expect(calcularRecordatorio('2026-12-28', null, 30)).toBeNull();
    expect(calcularRecordatorio('2026-12-28', '09:00', -5)).toBeNull();
  });
});

describe('hora válida', () => {
  it('acepta HH:MM dentro del día', () => {
    expect(horaValida('00:00')).toBe(true);
    expect(horaValida('23:59')).toBe(true);
  });

  it('rechaza lo que no es una hora', () => {
    expect(horaValida('24:00')).toBe(false);
    expect(horaValida('09:60')).toBe(false);
    expect(horaValida('9:00')).toBe(false);
    expect(horaValida('')).toBe(false);
  });
});
