-- Tareas pendientes del equipo, con fecha para verlas en el calendario (27/12/2026).
--
-- `status` tiene tres valores: 'pendiente', 'en_curso' y 'hecha' (las columnas del
-- tablero). `due_date` es la fecha en la que hay que hacerla y puede ir vacía:
-- una tarea sin fecha sigue saliendo en el tablero.
CREATE TABLE IF NOT EXISTS tasks (
  id         SERIAL PRIMARY KEY,
  title      TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  area       TEXT NOT NULL DEFAULT 'General',
  priority   TEXT NOT NULL DEFAULT 'media',
  status     TEXT NOT NULL DEFAULT 'pendiente',
  due_date   DATE,
  done_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS tasks_status_due_idx ON tasks (status, due_date);
