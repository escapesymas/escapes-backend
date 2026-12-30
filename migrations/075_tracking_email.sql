-- Correo de seguimiento al cliente (30/12/2026): cuándo se le mandó y con qué número.
-- Sirve para que el panel lo enseñe y para no mandar dos veces el mismo sin querer.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_email_sent_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_email_number VARCHAR(255);
