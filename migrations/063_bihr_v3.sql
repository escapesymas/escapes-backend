-- Pedidos a Bihr con la API v3 (25/12/2026).
--
-- La v3 separa el carrito del pedido: primero se crea el carrito (con la
-- dirección del cliente final), se ven las opciones de envío y su precio, y
-- solo después se convierte en pedido. Aquí se guarda ese estado.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_request_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_cart_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_cart_status TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_delivery_cost INTEGER;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_total INTEGER;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_order_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_dropshipping_ok BOOLEAN;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_message TEXT;
