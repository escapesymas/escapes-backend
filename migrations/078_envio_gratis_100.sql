-- Envío gratis desde 100 € (antes 200 €), decidido por Adrián el 1/1/2027.
UPDATE shipping_methods SET free_shipping_threshold = 100 WHERE free_shipping_threshold = 200;

-- La respuesta rápida del chat lo dice por escrito.
UPDATE chat_quick_replies SET body = replace(body, 'desde 200 €', 'desde 100 €') WHERE body LIKE '%desde 200 €%';
