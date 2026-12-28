-- Pedidos de Bihr sincronizados (28/12/2026).
--
-- Copia de cada pedido tal como lo tiene Bihr (API v3, GET /Orders/{orderId}), para
-- verlos en el panel con todos sus detalles y saber cuándo cambian de estado.
-- La API de Bihr no permite listar pedidos: solo se sincronizan los que hace este
-- panel (los que tienen `orders.bihr_order_id`).
CREATE TABLE IF NOT EXISTS bihr_orders (
  bihr_order_id        TEXT PRIMARY KEY,
  order_id             INTEGER,
  bihr_status          TEXT,
  customer_reference   TEXT,
  bihr_created_at      TIMESTAMPTZ,
  delivery_cost_cents  INTEGER,
  total_cents          INTEGER,
  entries              JSONB,
  delivery_orders      JSONB,
  delivery_address     JSONB,
  raw                  JSONB,
  first_seen           TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synced_at       TIMESTAMPTZ,
  last_status_change_at TIMESTAMPTZ,
  last_error           TEXT
);
CREATE INDEX IF NOT EXISTS bihr_orders_order_id_idx ON bihr_orders (order_id);
