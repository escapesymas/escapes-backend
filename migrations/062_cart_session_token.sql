-- El carrito que se ha convertido en pedido (25/12/2026).
--
-- Para saber si un carrito ya está comprado se comparaba con los pedidos
-- pagados del mismo correo. Pero si el cliente no deja su correo en el carrito
-- (es opcional: muchos lo ponen solo al pagar), esa comparación no se puede
-- hacer y el carrito volvía a quedar activo en el panel.
--
-- Aquí se guarda el token del carrito en el pedido: es el vínculo exacto.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cart_session_token TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_cart_session ON orders (cart_session_token)
  WHERE cart_session_token IS NOT NULL;
