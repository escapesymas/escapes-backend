-- Mensajes predefinidos para las notas de pedido (26/12/2026).
--
-- Para no reescribir el mismo aviso cada vez que hay un festivo antes del fin
-- de semana. El texto admite {{nombre}} (el nombre del cliente del pedido) y
-- {{pedido}} (su número de pedido), que el panel rellena al insertarlo.
CREATE TABLE IF NOT EXISTS order_note_templates (
  id         SERIAL PRIMARY KEY,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- El primero: el aviso de días festivos.
INSERT INTO order_note_templates (title, body)
SELECT 'Festivo antes del fin de semana',
       'Por los días festivos, el almacén no está tramitando pedidos. Empezaremos a gestionar el tuyo el próximo día laborable de almacén y te avisaremos en cuanto esté en marcha.

Gracias por tu paciencia y por confiar en Escapes y Más.'
WHERE NOT EXISTS (SELECT 1 FROM order_note_templates);
