-- Traducciones bajo demanda del catálogo (portugués de Portugal, 28/12/2026).
--
-- Cada texto nuestro (nombre de producto, descripción, nombre de categoría) se traduce una vez con MiniMax
-- y se guarda aquí por el sha256 del original. El `source` se guarda para poder revisar la traducción.
CREATE TABLE IF NOT EXISTS content_translations (
  hash        TEXT NOT NULL,
  lang        TEXT NOT NULL,
  source      TEXT NOT NULL,
  translated  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hash, lang)
);
CREATE INDEX IF NOT EXISTS content_translations_created_idx ON content_translations (created_at);
