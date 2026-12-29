-- Envíos de cada pedido de Bihr (29/12/2026): bultos, seguimiento y fecha de salida,
-- que solo da la API v2.1 (Order/Data). La v3 (`delivery_orders`) no los trae.
ALTER TABLE bihr_orders ADD COLUMN IF NOT EXISTS shipments JSONB;
