import { describe, it, expect, vi } from 'vitest';

vi.mock('../bihrService.js', () => ({ getBihrToken: async () => 'x' }));

const { resumirEnvios, interpretarSeguimiento } = await import('./bihr-envios.js');

describe('interpretarSeguimiento', () => {
  const enlace = 'https://clientesparcel.dhl.es/LiveTracking/ModificarEnvio/JJD00006306023640620001';

  it('con el número de DHL monta el enlace', () => {
    expect(interpretarSeguimiento(' jjd00006306023640620001 ')).toEqual({ seguimiento: 'JJD00006306023640620001', url: enlace });
  });

  it('con el enlace saca el número', () => {
    expect(interpretarSeguimiento(enlace)).toEqual({ seguimiento: 'JJD00006306023640620001', url: enlace });
  });

  it('un número de otro transportista se guarda sin enlace', () => {
    expect(interpretarSeguimiento('PK123456789')).toEqual({ seguimiento: 'PK123456789', url: null });
  });

  it('rechaza lo que no es un seguimiento', () => {
    expect(interpretarSeguimiento('')).toBeNull();
    expect(interpretarSeguimiento('enviado ayer')).toBeNull();
    expect(interpretarSeguimiento('javascript:alert(1)')).toBeNull();
  });
});

describe('resumirEnvios', () => {
  it('sin entregas no hay nada enviado (así responde Bihr antes de publicar la salida)', () => {
    const r = resumirEnvios({ ResultCode: 'Order', DeliveryOrders: [], Code: '0003127025' });
    expect(r).toEqual({ envios: [], enviado: false, seguimiento: null, url: null });
  });

  it('saca el número que va dentro del enlace y la fecha de salida', () => {
    const r = resumirEnvios([{
      DeliveryOrders: [{
        DispatchDate: '2026-12-29T18:00:00',
        Packages: [{ Waybill: {
          Id: '0069690BA208049274248898250G',
          CustomRef1: 'BA208049274FR',
          TransporterId: 'CRNPT12',
          TrackingUrl: 'http://www.chronopost.fr/seguir?listeNumeros=BA208049274FR',
        } }],
      }],
    }]);
    expect(r.enviado).toBe(true);
    expect(r.seguimiento).toBe('BA208049274FR');
    expect(r.url).toContain('chronopost');
    expect(r.envios[0]).toMatchObject({ transportista: 'CRNPT12', fechaSalida: '2026-12-29T18:00:00' });
  });

  it('nuestra referencia no vale como número de seguimiento', () => {
    const r = resumirEnvios({ DeliveryOrders: [{ Packages: [{ Waybill: { CustomRef1: 'order_151_abc', Id: 'JJD123' } }] }] });
    expect(r.seguimiento).toBe('JJD123');
  });

  it('las fechas vacías de Bihr no cuentan como salida', () => {
    const r = resumirEnvios({ DeliveryOrders: [{ DispatchDate: '0001-01-01T00:00:00', Packages: [] }] });
    expect(r.enviado).toBe(false);
  });

  it('con fecha de salida y sin albarán, ya está enviado', () => {
    const r = resumirEnvios({ deliveryOrders: [{ dispatchDate: '2026-12-29T18:00:00' }] });
    expect(r.enviado).toBe(true);
    expect(r.seguimiento).toBeNull();
  });

  it('descarta enlaces que no sean web', () => {
    const r = resumirEnvios({ DeliveryOrders: [{ Packages: [{ Waybill: { Id: 'A1', TrackingUrl: 'javascript:alert(1)' } }] }] });
    expect(r.url).toBeNull();
    expect(r.seguimiento).toBe('A1');
  });
});
