-- Correos con clientes (1/1/2027): copia de lo que los clientes escriben a info@ y de lo que se les contesta, para verlo en el panel.
CREATE TABLE IF NOT EXISTS customer_emails (
  id          SERIAL PRIMARY KEY,
  message_id  TEXT NOT NULL UNIQUE,
  direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  address     TEXT NOT NULL,              -- la dirección del cliente, en minúsculas
  name        TEXT NOT NULL DEFAULT '',
  subject     TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',   -- solo texto plano
  attachments TEXT[] NOT NULL DEFAULT '{}',
  sent_at     TIMESTAMPTZ NOT NULL,
  read_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS customer_emails_address_idx ON customer_emails (address, sent_at);
CREATE INDEX IF NOT EXISTS customer_emails_unread_idx ON customer_emails (address) WHERE direction = 'in' AND read_at IS NULL;
