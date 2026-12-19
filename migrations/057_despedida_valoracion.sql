-- Despedida del chat: fuera «¡Buena ruta!» y pidiendo valoración (19/12/2026).
-- Cuando el asesor cierra la conversación, el cliente ve las estrellas de
-- «¿Qué tal te hemos atendido?» en el chat (ChatWidget). La despedida las
-- anuncia, para que el cliente valore la atención recibida.
-- Solo se toca la respuesta por defecto del equipo: si alguien la ha
-- customizeado, no se pisa.
UPDATE chat_quick_replies
   SET body = 'Gracias por escribirnos, {cliente}. Si necesitas algo más, aquí estamos. Al cerrar el chat podrás dejar tu valoración: nos ayuda a saber cómo te hemos atendido. ¡Cuida la moto!'
 WHERE owner_user_id IS NULL
   AND title = 'Despedida'
   AND body LIKE '%Buena ruta%';
