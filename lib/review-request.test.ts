import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const query = vi.fn();
const enviar = vi.fn();
const cambiarEstado = vi.fn();
vi.mock('../db.js', () => ({ pool: { query } }));
vi.mock('./email.js', () => ({ sendTemplatedEmail: enviar }));
vi.mock('./order-status.js', () => ({ setOrdersStatus: cambiarEstado }));

const { pedirOpinion, revisarEntregas, enviarOpinionesPendientes, leerConfig, horaPermitida } = await import('./review-request.js');
const { leerEntrega } = await import('./dhl-tracking.js');
const { renderEmail } = await import('./email-templates.js');

const pedido = {
  status: 'completed',
  shipping_data: JSON.stringify({ email: 'Cliente@pruebas.invalid', firstName: 'Ana' }),
  created_at: '2026-12-27T10:00:00Z',
  review_email_sent_at: null,
};
const lineas = { rows: [{ name: 'Pastillas de freno', sku: 'ABC 1+' }] };
const marcado = { rows: [{ review_email_sent_at: '2026-12-31T10:00:00Z' }] };
const sinGoogle = leerConfig({ enabled: true });

beforeEach(() => {
  query.mockReset();
  enviar.mockReset();
  cambiarEstado.mockReset();
  enviar.mockResolvedValue({ status: 'sent', attempts: 1 });
});
afterEach(() => vi.unstubAllEnvs());

describe('leerConfig y horario', () => {
  it('apagado, sin Google y a las 24 h si no se ha configurado nada', () => {
    expect(leerConfig(undefined)).toEqual({ enabled: false, googleUrl: '', delayHours: 24, optout: [] });
    expect(leerConfig({ enabled: true, googleUrl: 'http://x', delayHours: -3 })).toMatchObject({ googleUrl: '', delayHours: 24 });
  });

  it('solo escribe entre las 10 y las 20 h de Madrid', () => {
    expect(horaPermitida(new Date('2026-12-30T08:59:00Z'))).toBe(false);
    expect(horaPermitida(new Date('2026-12-30T09:00:00Z'))).toBe(true);
    expect(horaPermitida(new Date('2026-12-30T19:00:00Z'))).toBe(false);
  });
});

describe('pedirOpinion', () => {
  it('manda el correo con el enlace a cada producto', async () => {
    query.mockResolvedValueOnce({ rows: [pedido] }).mockResolvedValueOnce(lineas).mockResolvedValueOnce(marcado);
    await pedirOpinion(151, { config: sinGoogle });
    expect(enviar).toHaveBeenCalledWith('order-review', 'Cliente@pruebas.invalid',
      expect.objectContaining({
        googleUrl: undefined,
        products: [{ name: 'Pastillas de freno', url: 'https://escapesymas.com/producto/ABC%201%2B#opiniones' }],
      }),
      { replyTo: 'info@escapesymas.com' });
  });

  it('respeta a quien pidió la baja, los pedidos sin enviar y el ya avisado', async () => {
    query.mockResolvedValueOnce({ rows: [pedido] });
    await expect(pedirOpinion(151, { config: leerConfig({ optout: ['cliente@pruebas.invalid'] }) })).rejects.toMatchObject({ estado: 409 });
    query.mockResolvedValueOnce({ rows: [{ ...pedido, status: 'refunded' }] });
    await expect(pedirOpinion(151, { config: sinGoogle })).rejects.toMatchObject({ estado: 409 });
    query.mockResolvedValueOnce({ rows: [pedido] }).mockResolvedValueOnce(lineas).mockResolvedValueOnce({ rows: [] });
    await expect(pedirOpinion(151, { config: sinGoogle })).rejects.toMatchObject({ estado: 409 });
    expect(enviar).not.toHaveBeenCalled();
  });
});

describe('envío automático', () => {
  it('apagado no consulta ni envía', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    expect(await enviarOpinionesPendientes(new Date('2026-12-30T12:00:00Z'))).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    expect(enviar).not.toHaveBeenCalled();
  });
});

describe('entregas de DHL', () => {
  it('solo da por entregado el estado «delivered»', () => {
    expect(leerEntrega({ shipments: [{ status: { statusCode: 'transit' } }] }).entregado).toBe(false);
    expect(leerEntrega({}).entregado).toBe(false);
    expect(leerEntrega({ shipments: [{ status: { statusCode: 'delivered', timestamp: '2026-12-30T12:00:00Z' } }] }))
      .toEqual({ entregado: true, entregadoEl: new Date('2026-12-30T12:00:00Z') });
  });

  it('sin clave no pregunta nada', async () => {
    vi.stubEnv('DHL_API_KEY', '');
    expect(await revisarEntregas()).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it('al entregar anota la fecha y completa el pedido; con error no toca el estado', async () => {
    vi.stubEnv('DHL_API_KEY', 'clave-de-prueba');
    query.mockResolvedValue({ rows: [] });
    query.mockResolvedValueOnce({ rows: [
      { id: 151, status: 'shipped', tracking_number: 'JJD1' },
      { id: 153, status: 'shipped', tracking_number: 'JJD2' },
    ] });
    const consultar = vi.fn()
      .mockResolvedValueOnce({ entregado: true, entregadoEl: new Date('2026-12-30T12:00:00Z') })
      .mockResolvedValueOnce(null);
    expect(await revisarEntregas(consultar, async () => {})).toBe(1);
    expect(cambiarEstado).toHaveBeenCalledTimes(1);
    expect(cambiarEstado).toHaveBeenCalledWith([151], 'completed', 'DHL (entrega)', 'dhl');
  });
});

describe('plantilla', () => {
  const datos = { orderId: 151, orderDate: '2026-12-27', customerName: 'Ana', products: [{ name: 'Filtro <1>', url: 'https://escapesymas.com/producto/x#opiniones' }] };

  it('sin productos con ficha no ofrece ningún enlace a la web', () => {
    const r = renderEmail('order-review', { ...datos, products: [] });
    expect(r.text).not.toContain('Opina sobre lo que has comprado');
    expect(r.html).not.toContain('Dejar mi opinión');
  });

  it('sin enlace de Google no lo nombra; con él es el botón principal', () => {
    const sin = renderEmail('order-review', datos);
    expect(sin.html).not.toContain('Google');
    expect(sin.html).toContain('Filtro &lt;1&gt;');
    const con = renderEmail('order-review', { ...datos, googleUrl: 'https://g.page/r/abc/review' });
    expect(con.html).toContain('Dejar reseña en Google');
    expect(con.text).toContain('https://g.page/r/abc/review');
  });
});
