-- Carritos abandonados: distinguir «volvió al carrito» de «compró» (7/12/2026).
-- recovered_at se ponía tanto al pulsar el enlace del correo de abandono como al
-- crear el pedido, y el panel lo pintaba como si todo fueran ventas: 41
-- «recuperados» frente a 3 pedidos pagados. purchased_at marca solo la compra.
ALTER TABLE cart_abandoned_emails ADD COLUMN IF NOT EXISTS purchased_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_cart_abandoned_purchased ON cart_abandoned_emails (purchased_at) WHERE purchased_at IS NOT NULL;
