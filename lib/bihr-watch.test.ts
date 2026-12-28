import { describe, it, expect } from 'vitest';
import { cartIdDe, diagnosticarPeticion } from './bihr-watch.js';

describe('carrito de una petición de Bihr', () => {
  it('usa el que trae la petición', () => {
    expect(cartIdDe({ cartId: '000014891271' })).toBe('000014891271');
  });

  it('si la petición no lo trae, usa el que ya tenía el pedido', () => {
    expect(cartIdDe({ status: 'Finished' }, '000014891230')).toBe('000014891230');
  });

  it('si no hay ninguno, lo saca del mensaje de error', () => {
    const peticion = { status: 'Cancelled', errorMessage: 'Cart [000014891470] created partially - [Could not get shipping step]' };
    expect(cartIdDe(peticion, null)).toBe('000014891470');
  });

  it('sin nada devuelve cadena vacía', () => {
    expect(cartIdDe({ status: 'Queued' }, null)).toBe('');
  });
});

describe('diagnóstico de una petición de Bihr', () => {
  it('mientras está en cola o procesando no hay que tocar nada', () => {
    for (const status of ['Queued', 'Processing']) {
      const d = diagnosticarPeticion({ status }, null, '');
      expect(d.enCurso).toBe(true);
      expect(d.problema).toBe(false);
    }
  });

  it('cancelada: problema, y el motivo es lo que ha dicho Bihr', () => {
    const d = diagnosticarPeticion({ status: 'Cancelled', errorMessage: 'Could not get shipping step' }, { status: 'Cancelled' }, '000014891271');
    expect(d.problema).toBe(true);
    expect(d.cancelada).toBe(true);
    expect(d.motivo).toBe('Could not get shipping step');
  });

  it('cancelada pero con carrito y modo de entrega: no es un error (caso del #153)', () => {
    const d = diagnosticarPeticion(
      { status: 'Cancelled', errorMessage: 'Could not get shipping step' },
      { code: '000014892333', deliveryModePerShippingPoint: { ES02: 'Drop Shipping - Home' } },
      '000014892333'
    );
    expect(d.problema).toBe(false);
    expect(d.cancelada).toBe(true);
    expect(d.modoEntregaOk).toBe(true);
  });

  it('fallida (Failed) es siempre un problema, aunque el carrito tenga modo de entrega', () => {
    const d = diagnosticarPeticion({ status: 'Failed' }, { deliveryModePerShippingPoint: { ES02: 'x' } }, '1');
    expect(d.problema).toBe(true);
  });

  it('fallida sin mensaje: problema con motivo genérico', () => {
    const d = diagnosticarPeticion({ status: 'Failed' }, null, '');
    expect(d.problema).toBe(true);
    expect(d.cancelada).toBe(true);
    expect(d.motivo).toBe('Bihr ha cancelado la petición');
  });

  it('terminada sin carrito: problema', () => {
    const d = diagnosticarPeticion({ status: 'Finished' }, null, '');
    expect(d.problema).toBe(true);
    expect(d.cancelada).toBe(false);
    expect(d.motivo).toBe('Bihr no ha creado ningún carrito para este pedido');
  });

  it('terminada y el carrito ya no existe: problema', () => {
    const d = diagnosticarPeticion({ status: 'Finished' }, null, '000014891271');
    expect(d.problema).toBe(true);
    expect(d.motivo).toBe('El carrito 000014891271 ya no existe en Bihr');
  });

  it('carrito sin modo de entrega: problema (es lo que pasó con los pedidos 152 y 153)', () => {
    const d = diagnosticarPeticion(
      { status: 'Finished' },
      { code: '000014891470', status: 'Created', deliveryModePerShippingPoint: {} },
      '000014891470'
    );
    expect(d.problema).toBe(true);
    expect(d.cancelada).toBe(false);
    expect(d.modoEntregaOk).toBe(false);
    expect(d.motivo).toBe('El carrito 000014891470 se ha quedado sin modo de entrega');
  });

  it('carrito con modo de entrega: todo en orden', () => {
    const d = diagnosticarPeticion(
      { status: 'Finished' },
      { code: '000014891271', status: 'Created', deliveryModePerShippingPoint: { ES02: { mode: 'Default' } } },
      '000014891271'
    );
    expect(d.problema).toBe(false);
    expect(d.modoEntregaOk).toBe(true);
    expect(d.motivo).toBeNull();
  });
});
