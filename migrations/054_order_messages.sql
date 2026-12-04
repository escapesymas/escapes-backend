-- Mensajes del pedido (4/12/2026): las notas «para el cliente» se ven en «Mis pedidos»
-- de su cuenta y el cliente las contesta desde ahí (antes solo salían por correo).
-- from_customer = la escribió el cliente; is_customer_note = la ve el cliente.
ALTER TABLE order_notes ADD COLUMN IF NOT EXISTS from_customer BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS order_notes_order_id_idx ON order_notes (order_id, created_at);
