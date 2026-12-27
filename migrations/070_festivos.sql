-- Días festivos (27/12/2026).
--
-- Lista de los días en que el almacén no tramita pedidos. Cuando mañana (o hoy) es
-- festivo y hay pedidos pagados sin enviar, se crea una tarea en el panel para
-- que el administrador decida si avisa a los clientes (no se avisa solo).
--
-- La lista está en `app_settings` (JSON) y se puede editar a mano:
--   UPDATE app_settings SET value = '[{"fecha":"2027-07-25","nombre":"Santiago Apóstol"}]'::jsonb WHERE key = 'festivos';
INSERT INTO app_settings (key, value, updated_at)
VALUES ('festivos', '[
  {"fecha":"2026-12-25","nombre":"Natividad del Señor"},
  {"fecha":"2027-01-01","nombre":"Año Nuevo"},
  {"fecha":"2027-01-06","nombre":"Epifanía del Señor"},
  {"fecha":"2027-03-26","nombre":"Viernes Santo"},
  {"fecha":"2027-03-29","nombre":"Lunes de Pascua"},
  {"fecha":"2027-05-01","nombre":"Fiesta del Trabajo"},
  {"fecha":"2027-08-16","nombre":"Lunes siguiente a la Asunción de la Virgen"},
  {"fecha":"2027-10-12","nombre":"Fiesta Nacional de España"},
  {"fecha":"2027-11-01","nombre":"Todos los Santos"},
  {"fecha":"2027-12-06","nombre":"Día de la Constitución Española"},
  {"fecha":"2027-12-08","nombre":"Inmaculada Concepción"},
  {"fecha":"2027-12-25","nombre":"Natividad del Señor"}
]'::jsonb, NOW())
ON CONFLICT (key) DO NOTHING;
