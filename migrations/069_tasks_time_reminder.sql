-- Las tareas tienen hora y recordatorio (27/12/2026).
--
-- `due_time` es la hora de Madrid a la que hay que hacer la tarea (la fecha y la
-- hora se guardan tal cual las escribe el administrador). `reminder_minutes` es
-- la antelación del aviso (NULL = sin recordatorio) y `reminder_at` el instante
-- exacto en que hay que avisar, ya calculado. `reminder_sent_at` evita repetir
-- el aviso.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_time TIME;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reminder_minutes INTEGER;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reminder_at TIMESTAMPTZ;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;

-- Las tareas que ya existían pasan a las 9:00 con un aviso 30 minutos antes.
UPDATE tasks
   SET due_time = '09:00'
 WHERE due_date IS NOT NULL AND due_time IS NULL;

UPDATE tasks
   SET reminder_minutes = 30
 WHERE due_date IS NOT NULL AND reminder_minutes IS NULL;

UPDATE tasks
   SET reminder_at = ((due_date + due_time) AT TIME ZONE 'Europe/Madrid') - (reminder_minutes || ' minutes')::interval
 WHERE due_date IS NOT NULL AND due_time IS NOT NULL AND reminder_minutes IS NOT NULL AND reminder_at IS NULL;

CREATE INDEX IF NOT EXISTS tasks_reminder_idx ON tasks (reminder_at) WHERE reminder_sent_at IS NULL;
