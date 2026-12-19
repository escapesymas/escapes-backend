-- De dónde viene cada visita cuando el navegador no manda referrer (19/12/2026).
-- Los asistentes de IA (ChatGPT, Perplexity, Claude…) abren los enlaces sin
-- referrer, así que en Umami salen como «directo». Umami no guarda el
-- user-agent, pero nuestro seguimiento de visitas sí lo recibe: aquí se guarda
-- la familia (no el user-agent completo).
CREATE TABLE IF NOT EXISTS visitor_sources (
  session_id  VARCHAR(64) PRIMARY KEY,
  family      VARCHAR(32) NOT NULL DEFAULT 'navegador',
  referrer    TEXT,
  first_seen  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_visitor_sources_first_seen ON visitor_sources (first_seen DESC);
CREATE INDEX IF NOT EXISTS idx_visitor_sources_family ON visitor_sources (family, first_seen DESC);
