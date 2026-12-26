-- ¿Bihr puede entregar este producto directamente al cliente? (26/12/2026)
--
-- Es el campo «Is Drop-Shipping Allowed» del catálogo de Bihr (API v3). Nuestra
-- columna «dropshipping» NO es eso: viene del catálogo antiguo y significa otra
-- cosa (que el fabricante se lo envía a Bihr bajo pedido), por eso no coincide.
--
-- NULL = aún no se ha mirado o no es un producto de Bihr. FALSE = Bihr no lo
-- entrega al cliente final: en la tienda se muestra siempre como agotado.
ALTER TABLE products ADD COLUMN IF NOT EXISTS bihr_direct_ok BOOLEAN;
ALTER TABLE products ADD COLUMN IF NOT EXISTS bihr_direct_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_products_bihr_direct_ok
  ON products (bihr_direct_ok) WHERE bihr_direct_ok IS NOT NULL;
