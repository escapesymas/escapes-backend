-- Despedida del chat: versión elegida por Adrián (19/12/2026).
-- Pide la valoración de la atención y se despide sin referencias al tema (la
-- tienda no es solo de motos: también hay cascos, ropa y accesorios).
-- Solo se toca la respuesta por defecto del equipo y solo si sigue siendo la
-- de la migración anterior: si alguien la ha customizeado, no se pisa.
UPDATE chat_quick_replies
   SET body = 'Gracias por escribirnos, {cliente}. Si te ha gustado la atención, déjanos una valoración cuando cierres el chat. Aquí estamos para lo que necesites. ¡Hasta la próxima!'
 WHERE owner_user_id IS NULL
   AND title = 'Despedida'
   AND body LIKE '%Al cerrar el chat podrás dejar tu valoración%';
