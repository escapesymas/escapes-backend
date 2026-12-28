-- Origen de cada traducción (28/12/2026).
--  'demand': la pidió un visitante (cuenta contra el cupo diario `I18N_DAILY_LIMIT`).
--  'bulk':   la rellenó la pasada masiva (lib/content-translation-bulk.ts, con su propio tope de caracteres).
ALTER TABLE content_translations ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'demand';
