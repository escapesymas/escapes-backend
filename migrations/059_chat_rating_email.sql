-- Recordatorio de valoración del chat (19/12/2026): si el cliente cierra la
-- conversación con el asesor y no deja valoración en los 10 minutos
-- siguientes, se le manda un correo para que la deje.
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS rating_email_sent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_chat_rating_pending
  ON chat_conversations (closed_at)
  WHERE rating IS NULL AND rating_email_sent_at IS NULL AND closed_by = 'agent';
