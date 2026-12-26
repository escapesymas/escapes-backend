-- Recuperación de contraseña (26/12/2026).
--
-- El enlace que se envía por correo lleva un token de un solo uso; en la base
-- solo se guarda su hash (igual que el de verificación de email). El token va
-- en el fragmento de la URL (#token), que no llega al servidor: así no queda
-- en el registro de accesos de Traefik.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_reset_token_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_reset_expires TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_reset_sent_at TIMESTAMPTZ;
