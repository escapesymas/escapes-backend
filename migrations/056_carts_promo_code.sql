-- Carrito: guardar el cupón que el cliente tiene aplicado (19/12/2026).
-- El cupón vivía solo en el navegador: el panel no podía saber si el cliente
-- tenía un descuento puesto en el carrito (ni el asesor, ni para no apilar
-- rebajas). Ahora la tienda lo manda al guardar el carrito y el chat lo enseña.
ALTER TABLE carts ADD COLUMN IF NOT EXISTS promo_code VARCHAR(50);
