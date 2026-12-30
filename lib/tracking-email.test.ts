import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
const enviar = vi.fn();
vi.mock('../db.js', () => ({ pool: { query } }));
vi.mock('./email.js', () => ({ sendTemplatedEmail: enviar }));

const { enviarSeguimientoAlCliente, transportistaDe } = await import('./tracking-email.js');

const URL_DHL = 'https://clientesparcel.dhl.es/LiveTracking/ModificarEnvio/JJD00006306023640610001';
const pedido = {
  status: 'shipped',
  tracking_number: 'JJD00006306023640610001',
  tracking_url: URL_DHL,
  shipping_data: JSON.stringify({ email: 'cliente@pruebas.invalid', firstName: 'Ana' }),
  created_at: '2026-12-27T10:00:00Z',
  tracking_email_sent_at: null,
  tracking_email_number: null,
};
const marcado = { rows: [{ tracking_email_sent_at: '2026-12-30T09:00:00Z' }] };

beforeEach(() => {
  query.mockReset();
  enviar.mockReset();
  enviar.mockResolvedValue({ status: 'sent', attempts: 1 });
});

describe('transportistaDe', () => {
  it('reconoce DHL por el número o por el enlace', () => {
    expect(transportistaDe('JJD0001', null)).toBe('DHL');
    expect(transportistaDe('123', URL_DHL)).toBe('DHL');
    expect(transportistaDe('PK123456789', 'https://correos.es/x')).toBeUndefined();
  });
});

describe('enviarSeguimientoAlCliente', () => {
  it('manda el correo al cliente con su número y el enlace', async () => {
    query.mockResolvedValueOnce({ rows: [pedido] }).mockResolvedValueOnce(marcado);
    const r = await enviarSeguimientoAlCliente(151);
    expect(r.email).toBe('cliente@pruebas.invalid');
    expect(enviar).toHaveBeenCalledWith('order-shipped', 'cliente@pruebas.invalid',
      expect.objectContaining({ trackingNumber: pedido.tracking_number, trackingUrl: URL_DHL, carrier: 'DHL', customerName: 'Ana' }),
      { replyTo: 'info@escapesymas.com' });
  });

  it('no repite el mismo número si no se pide reenviar', async () => {
    query.mockResolvedValueOnce({ rows: [pedido] }).mockResolvedValueOnce({ rows: [] });
    await expect(enviarSeguimientoAlCliente(151)).rejects.toMatchObject({ estado: 409 });
    expect(enviar).not.toHaveBeenCalled();
  });

  it('sin seguimiento, sin correo o cancelado no envía ni marca nada', async () => {
    for (const malo of [
      { ...pedido, tracking_number: null },
      { ...pedido, shipping_data: '{}' },
      { ...pedido, status: 'cancelled' },
    ]) {
      query.mockReset();
      query.mockResolvedValueOnce({ rows: [malo] });
      await expect(enviarSeguimientoAlCliente(151)).rejects.toMatchObject({ estado: 409 });
      expect(query).toHaveBeenCalledTimes(1);
    }
    expect(enviar).not.toHaveBeenCalled();
  });

  it('si el correo falla, deja el pedido como estaba', async () => {
    query.mockResolvedValueOnce({ rows: [pedido] }).mockResolvedValueOnce(marcado).mockResolvedValueOnce({ rows: [] });
    enviar.mockResolvedValue({ status: 'permanent_failure', attempts: 3, lastError: 'ECONNREFUSED' });
    await expect(enviarSeguimientoAlCliente(151)).rejects.toMatchObject({ estado: 502 });
    expect(query.mock.calls[2][1]).toEqual([151, null, null]);
  });
});
