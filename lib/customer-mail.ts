/**
 * Correos con clientes (1/1/2027): copia en la base de datos de lo que los clientes escriben a info@ y de lo que se
 * les contesta, para verlo en el panel («Correos»).
 *
 * La tienda no entra en el buzón ni tiene su contraseña: es el servidor de correo el que los entrega
 * (scripts/correo/correos-clientes.py), en dos pasos: primero solo las cabeceras (`planificar`) y después el contenido
 * de los que hagan falta (`guardar`). Es cliente quien está en la carpeta «Clientes» (la regla Sieve del buzón), quien
 * tiene cuenta o pedido, y quien ya tiene un correo guardado. Lo de proveedores y los avisos automáticos de la bandeja
 * de entrada no se copia.
 */
import { pool } from '../db.js';

export type MailFolder = 'Clientes' | 'INBOX' | 'Sent';

export interface MailHeader {
  folder: MailFolder;
  uid: string;
  messageId: string;
  from: string;
  to: string;
  replyTo: string;
}

export interface CustomerMail extends MailHeader {
  subject: string;
  body: string;
  attachments: string[];
  /** Fecha de llegada al buzón, en ISO. */
  date: string;
  /** Ya leído en el programa de correo. */
  seen: boolean;
}

/** Dominios propios: un correo entre buzones de la tienda no es de un cliente. */
const OWN_DOMAINS = ['escapesymas.com', 'backendescapes.com'];
/** El formulario de contacto, garantías y reembolsos salen de aquí con el cliente en «responder a». */
const WEB_FORMS = 'web@escapesymas.com';
const CHECKED_KEY = 'customer_mail_checked_at';

const isOwn = (address: string) => OWN_DOMAINS.some((d) => address.endsWith(`@${d}`));

/** «Nombre <a@b.com>» → { address, name }. Solo la primera dirección. */
export function parseAddress(value: string): { address: string; name: string } | null {
  const text = String(value || '');
  const m = /<\s*([^<>\s@]+@[^<>\s@]+)\s*>/.exec(text) || /([^<>\s,;"@]+@[^<>\s,;"@]+\.[^<>\s,;"@]+)/.exec(text);
  if (!m) return null;
  return { address: m[1].toLowerCase(), name: text.slice(0, m.index).replace(/["']/g, '').trim() };
}

/** Quién es la otra parte del correo y en qué sentido va; null si no es de ni para alguien de fuera. */
export function counterpart(h: Pick<MailHeader, 'folder' | 'from' | 'to' | 'replyTo'>):
  { direction: 'in' | 'out'; address: string; name: string } | null {
  if (h.folder === 'Sent') {
    const to = parseAddress(h.to);
    return to && !isOwn(to.address) ? { direction: 'out', ...to } : null;
  }
  let who = parseAddress(h.from);
  if (who && isOwn(who.address)) who = who.address === WEB_FORMS ? parseAddress(h.replyTo) : null;
  return who && !isOwn(who.address) ? { direction: 'in', ...who } : null;
}

/** De la carpeta «Clientes» vale todo; de la bandeja y de Enviados, solo lo de alguien ya conocido como cliente. */
export function isRelevant(h: Pick<MailHeader, 'folder' | 'from' | 'to' | 'replyTo'>, known: Set<string>): boolean {
  const c = counterpart(h);
  return !!c && (h.folder === 'Clientes' || known.has(c.address));
}

/** Primer paso: de las cabeceras del buzón, cuáles hay que traer enteras. */
export async function planificar(headers: MailHeader[]): Promise<Array<{ folder: MailFolder; uid: string }>> {
  // Deja constancia de que el buzón se ha revisado: el panel lo enseña y así se nota si la tarea del servidor se para.
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, '1'::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET updated_at = NOW()`,
    [CHECKED_KEY],
  );
  const addresses = [...new Set(headers.map((h) => counterpart(h)?.address).filter(Boolean) as string[])];
  if (!addresses.length) return [];

  const known = new Set(headers.filter((h) => h.folder === 'Clientes').map((h) => counterpart(h)?.address).filter(Boolean) as string[]);
  const rows = await pool.query(
    `SELECT address FROM customer_emails WHERE address = ANY($1)
     UNION SELECT lower(email) FROM users WHERE lower(email) = ANY($1) AND COALESCE(role, '') NOT IN ('admin', 'asesor')
     UNION SELECT lower(trim(CASE WHEN shipping_data LIKE '{%' THEN shipping_data::json->>'email' END)) FROM orders
       WHERE lower(trim(CASE WHEN shipping_data LIKE '{%' THEN shipping_data::json->>'email' END)) = ANY($1)`,
    [addresses],
  );
  for (const row of rows.rows) known.add(row.address);

  const stored = await pool.query(`SELECT message_id FROM customer_emails WHERE message_id = ANY($1)`, [headers.map((h) => h.messageId)]);
  const seenIds = new Set<string>(stored.rows.map((r) => r.message_id));
  return headers
    .filter((h) => h.messageId && !seenIds.has(h.messageId) && isRelevant(h, known))
    .map((h) => ({ folder: h.folder, uid: h.uid }));
}

/**
 * ¿Merece aviso al móvil? Solo lo que llega de un cliente, reciente y sin leer. Lo del formulario de la web ya tiene su
 * aviso («Mensajes de contacto», garantías…), y el margen de un día evita una ristra de avisos al copiar correo antiguo.
 */
export function mereceAviso(m: Pick<CustomerMail, 'folder' | 'from' | 'to' | 'replyTo' | 'date' | 'seen'>, now = Date.now()): boolean {
  if (m.seen || counterpart(m)?.direction !== 'in') return false;
  if (parseAddress(m.from)?.address === WEB_FORMS) return false;
  return now - new Date(m.date).getTime() < 24 * 60 * 60 * 1000;
}

/** Segundo paso: guarda los correos. Devuelve cuántos son nuevos y de cuáles hay que avisar. */
export async function guardar(messages: CustomerMail[]) {
  let nuevos = 0;
  const avisos: Array<{ name: string; address: string; subject: string }> = [];
  for (const m of messages) {
    const c = counterpart(m);
    if (!c || !m.messageId) continue;
    const r = await pool.query(
      `INSERT INTO customer_emails (message_id, direction, address, name, subject, body, attachments, sent_at, read_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::boolean THEN NOW() END)
       ON CONFLICT (message_id) DO NOTHING`,
      [m.messageId, c.direction, c.address, c.name, m.subject || '', m.body || '', m.attachments || [], m.date, c.direction === 'out' || m.seen],
    );
    if (!r.rowCount) continue;
    nuevos += 1;
    if (mereceAviso(m)) avisos.push({ name: c.name, address: c.address, subject: m.subject || '' });
  }
  return { nuevos, avisos };
}

/** Una fila por cliente, con el último correo y cuántos hay sin leer en el panel. */
export async function listThreads() {
  const [threads, checked] = await Promise.all([
    pool.query(
      `SELECT address,
              COALESCE((array_agg(name ORDER BY (direction = 'in') DESC, sent_at DESC) FILTER (WHERE name <> ''))[1], '') AS name,
              (array_agg(subject ORDER BY sent_at DESC))[1] AS subject,
              (array_agg(left(body, 160) ORDER BY sent_at DESC))[1] AS snippet,
              (array_agg(direction ORDER BY sent_at DESC))[1] AS direction,
              max(sent_at) AS "lastAt",
              count(*) FILTER (WHERE direction = 'in' AND read_at IS NULL)::int AS unread
         FROM customer_emails GROUP BY address ORDER BY max(sent_at) DESC LIMIT 200`,
    ),
    pool.query(`SELECT updated_at FROM app_settings WHERE key = $1`, [CHECKED_KEY]),
  ]);
  return { threads: threads.rows, checkedAt: checked.rows[0]?.updated_at || null };
}

/** Los correos con un cliente, del más antiguo al más nuevo. Al abrirlos quedan leídos en el panel. */
export async function openThread(address: string) {
  const who = String(address || '').toLowerCase();
  const r = await pool.query(
    `SELECT id, direction, name, subject, body, attachments, sent_at AS "sentAt"
       FROM customer_emails WHERE address = $1 ORDER BY sent_at, id LIMIT 500`,
    [who],
  );
  await pool.query(`UPDATE customer_emails SET read_at = NOW() WHERE address = $1 AND direction = 'in' AND read_at IS NULL`, [who]);
  return { address: who, messages: r.rows };
}
