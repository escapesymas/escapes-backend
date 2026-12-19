import { describe, it, expect } from 'vitest';

import { noteIsDirty, splitNotes } from './chat-notes.js';

// Lo que la IA tenía delante: el chat y las notas que ya había.
const CHAT = `Cliente: Hola, estoy interesado en 4 intermitentes para mi Suzuki GSX 750 F del 1989 (2 delanteros y 2 traseros), con envío a Portugal.
Asesor: Claro, hacemos envíos a Portugal.
Cliente: ¿Me podeis dar más descuento?`;

describe('noteIsDirty', () => {
  it('una nota normal en español vale', () => {
    expect(noteIsDirty('Quiere cuatro intermitentes, dos delanteros y dos traseros, con envío a Portugal.', CHAT)).toBe(false);
    expect(noteIsDirty('Suzuki GSX 750 F de 1989.', CHAT)).toBe(false);
    expect(noteIsDirty('Se le contactará por correo electrónico cuando el proveedor responda sobre el stock.', CHAT)).toBe(false);
  });

  it('una nota con inglés o fragmentos rotos no vale', () => {
    expect(noteIsDirty('El precio incluye 18% y un 5% adicional; seeks un descuento superior, pero no accepts})+ porno', CHAT)).toBe(true);
    expect(noteIsDirty('Pendiente el stock de los intermitentes delanteros', CHAT)).toBe(false);
  });
});

describe('splitNotes', () => {
  it('una nota por línea, sin las líneas de relleno', () => {
    const out = splitNotes(
      '- Suzuki GSX 750 F de 1989.\n- Quiere cuatro intermitentes, dos delanteros y dos traseros.\n- Sin datos de su presupuesto.\nNINGUNA',
      CHAT);
    expect(out).toEqual([
      'Suzuki GSX 750 F de 1989.',
      'Quiere cuatro intermitentes, dos delanteros y dos traseros.',
    ]);
  });

  it('descarta las notas que no están en español y se queda con las buenas', () => {
    const out = splitNotes(
      '- El precio incluye 18% y un 5% adicional; seeks un descuento superior, pero no accepts})+ porno\n- Quiere cuatro intermitentes, dos delanteros y dos traseros, con envío a Portugal.',
      CHAT);
    expect(out).toEqual(['Quiere cuatro intermitentes, dos delanteros y dos traseros, con envío a Portugal.']);
  });

  it('como mucho tres notas', () => {
    const out = splitNotes('- Uno.\n- Dos.\n- Tres.\n- Cuatro.', CHAT);
    expect(out).toHaveLength(3);
  });

  it('una respuesta vacía no da ninguna nota', () => {
    expect(splitNotes('', CHAT)).toEqual([]);
    expect(splitNotes('NINGUNA', CHAT)).toEqual([]);
  });
});
