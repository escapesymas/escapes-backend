import { describe, expect, it } from 'vitest';
import { customerInvoicesEnabled } from './customer-invoices.js';

describe('customerInvoicesEnabled', () => {
  it('está apagado si no se define la variable (no se entregan facturas con datos de relleno)', () => {
    expect(customerInvoicesEnabled({})).toBe(false);
    expect(customerInvoicesEnabled({ CUSTOMER_INVOICES: '' })).toBe(false);
    expect(customerInvoicesEnabled({ CUSTOMER_INVOICES: 'off' })).toBe(false);
    expect(customerInvoicesEnabled({ CUSTOMER_INVOICES: 'true' })).toBe(false);
  });

  it('solo se enciende con CUSTOMER_INVOICES=on', () => {
    expect(customerInvoicesEnabled({ CUSTOMER_INVOICES: 'on' })).toBe(true);
    expect(customerInvoicesEnabled({ CUSTOMER_INVOICES: ' ON ' })).toBe(true);
  });
});
