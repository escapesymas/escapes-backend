/**
 * Lo llama scripts/correo/correos-clientes.py desde el servidor, por `docker exec`: JSON por la entrada estándar y JSON
 * por la salida. No es una ruta de la API a propósito: así no hace falta ninguna clave ni se expone nada a Internet.
 *
 *   node dist/lib/customer-mail-cli.js planificar|guardar
 */
import { pool } from '../db.js';
import { notifyCustomerMail } from '../pushService.js';
import { guardar, planificar } from './customer-mail.js';

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);

try {
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const mode = process.argv[2];
  if (mode === 'planificar') console.log(JSON.stringify(await planificar(input)));
  else if (mode === 'guardar') {
    const { nuevos, avisos } = await guardar(input);
    await notifyCustomerMail(avisos);
    console.log(JSON.stringify({ guardados: nuevos }));
  } else throw new Error('Uso: customer-mail-cli.js planificar|guardar');
} finally {
  await pool.end();
}
