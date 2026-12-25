-- ¿El carrito de Bihr tiene ya modo de entrega? (25/12/2026)
--
-- Sin modo de entrega Bihr no sabe cómo enviar el carrito («Could not get
-- shipping step»). Confirmar un carrito así sería comprar sin envío, así que
-- el panel solo deja confirmar cuando esto está en TRUE.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS bihr_delivery_mode_ok BOOLEAN;
