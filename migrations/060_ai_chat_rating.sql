-- Valoración del asistente IA (19/12/2026): la IA cuenta como un asesor más.
-- La valoración del IA vive en su propia sesión (ai_chat_sessions): así se
-- guarda tanto si el cliente solo habló con el asistente como si después pasó
-- a una persona (en ese caso la persona tiene su propia nota en la
-- conversación). La escala es de 0 a 5 estrellas.
ALTER TABLE ai_chat_sessions ADD COLUMN IF NOT EXISTS rating INTEGER;
ALTER TABLE ai_chat_sessions ADD COLUMN IF NOT EXISTS rating_comment TEXT;
ALTER TABLE ai_chat_sessions ADD COLUMN IF NOT EXISTS rated_at TIMESTAMPTZ;
ALTER TABLE ai_chat_sessions
  ADD CONSTRAINT ai_chat_sessions_rating_check CHECK (rating IS NULL OR (rating >= 0 AND rating <= 5));
CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_rated ON ai_chat_sessions (rated_at) WHERE rating IS NOT NULL;
