-- 053_order_status_log.sql
-- Historial de cambios de estado de los pedidos: qué cambió, cuándo y quién lo hizo.
-- Lo rellena un trigger sobre orders, así que recoge cualquier cambio de `status` (panel, aviso de Stripe, reembolsos…).
-- Los cambios hechos desde el panel indican responsable y origen con set_config('app.actor' / 'app.source', …, true)
-- dentro de su transacción (lib/order-status.ts); el resto quedan sin actor.
-- El trigger nunca debe impedir un cambio de estado: si el historial falla, el cambio sigue adelante.

CREATE TABLE IF NOT EXISTS order_status_log (
  id          BIGSERIAL PRIMARY KEY,
  order_id    INTEGER     NOT NULL,
  old_status  TEXT,
  new_status  TEXT        NOT NULL,
  source      TEXT,                                  -- panel | lote | (vacío: aviso de Stripe, reembolso, sistema)
  actor       TEXT,                                  -- correo del administrador que lo cambió desde el panel
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS order_status_log_order_idx ON order_status_log (order_id, created_at);

CREATE OR REPLACE FUNCTION log_order_status_change() RETURNS trigger AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    BEGIN
      INSERT INTO order_status_log (order_id, old_status, new_status, source, actor)
      VALUES (
        NEW.id, OLD.status, NEW.status,
        NULLIF(current_setting('app.source', true), ''),
        NULLIF(current_setting('app.actor', true), '')
      );
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS orders_status_log ON orders;
CREATE TRIGGER orders_status_log
  AFTER UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION log_order_status_change();
