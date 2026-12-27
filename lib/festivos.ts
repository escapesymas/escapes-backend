/**
 * Días festivos (27/12/2026).
 *
 * Cuando mañana (o hoy) es festivo y hay pedidos pagados sin enviar al cliente,
 * se crea una tarea en el panel para que el administrador decida si avisa a los
 * clientes: **no se avisa solo**. El texto predefinido que hay que usar es
 * «Festivo antes del fin de semana» (mensajes predefinidos de las notas de pedido).
 *
 * La lista de festivos está en `app_settings` con la clave `festivos`.
 * Se apaga con `FESTIVOS_DISABLED=true`.
 */
import { pool } from '../db.js';
import { isStaging } from './app-env.js';
import { calcularRecordatorio } from './task-reminders.js';

export interface Festivo {
  fecha: string; // 'YYYY-MM-DD'
  nombre: string;
}

/** Lee la lista de festivos guardada (si está mal puesta, se ignora en vez de romper). */
export function leerFestivos(valor: any): Festivo[] {
  let datos: any = valor;
  if (typeof datos === 'string') {
    try { datos = JSON.parse(datos); } catch { return []; }
  }
  if (!Array.isArray(datos)) return [];
  const lista: Festivo[] = [];
  for (const f of datos) {
    const fecha = String(f?.fecha || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) continue;
    lista.push({ fecha, nombre: String(f?.nombre || 'Festivo').slice(0, 80) });
  }
  return lista;
}

/** El festivo de un día concreto, si lo hay. */
export function festivoDelDia(lista: Festivo[], fecha: string): Festivo | null {
  return lista.find((f) => f.fecha === fecha) || null;
}

/** La fecha (en Madrid) de un instante. */
export function fechaMadrid(d: Date): string {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const n = (t: string) => partes.find((p) => p.type === t)?.value || '';
  return `${n('year')}-${n('month')}-${n('day')}`;
}

export async function festivosGuardados(): Promise<Festivo[]> {
  const r = await pool
    .query(`SELECT value FROM app_settings WHERE key = 'festivos' LIMIT 1`)
    .catch(() => ({ rows: [] as any[] }));
  return leerFestivos(r.rows[0]?.value);
}

/**
 * Mira si hoy o mañana es festivo y, si además hay pedidos pagados sin enviar,
 * crea la tarea para avisar a los clientes. Devuelve cuántas tareas ha creado.
 */
export async function comprobarFestivos(): Promise<number> {
  if (process.env.FESTIVOS_DISABLED === 'true' || isStaging()) return 0;
  const lista = await festivosGuardados();
  if (!lista.length) return 0;

  const ahora = new Date();
  const hoy = fechaMadrid(ahora);
  const manana = fechaMadrid(new Date(ahora.getTime() + 24 * 60 * 60 * 1000));
  const festivo = festivoDelDia(lista, manana) || festivoDelDia(lista, hoy);
  if (!festivo) return 0;

  // Un aviso por festivo: si ya se avisó, no se repite.
  const clave = `festivo_aviso_${festivo.fecha}`;
  const ya = await pool.query(`SELECT value FROM app_settings WHERE key = $1 LIMIT 1`, [clave]);
  if (ya.rows.length) return 0;

  // Pedidos cobrados que todavía no se han enviado al cliente. Solo los recientes
  // (un mes): los antiguos ya los avisa el resumen de pedidos sin pedir a Bihr.
  const pendientes = await pool.query(
    `SELECT id FROM orders
      WHERE (paid_at IS NOT NULL OR status IN ('paid', 'processing'))
        AND status NOT IN ('cancelled', 'refunded', 'partially_refunded')
        AND COALESCE(dropshipping_status, 'not_sent') NOT IN ('ordered', 'shipped')
        AND COALESCE(paid_at, created_at) >= NOW() - INTERVAL '30 days'
      ORDER BY id`
  );
  if (!pendientes.rows.length) {
    await marcarHecho(clave);
    return 0;
  }

  const ids = pendientes.rows.map((r: any) => `#${r.id}`);
  // Si el festivo es mañana, la tarea salta esta tarde; si es hoy, a primera hora.
  const esMañana = festivo.fecha === manana;
  const hora = esMañana ? '17:00' : '09:00';
  const aviso = calcularRecordatorio(hoy, hora, 0);

  const detalle =
    `Festivo: ${festivo.nombre} (${festivo.fecha}). Hay ${ids.length} pedido(s) pagado(s) sin enviar al cliente: ${ids.join(', ')}. ` +
    `Si el almacén no va a tramitarlos, avisa a los clientes con el mensaje predefinido «Festivo antes del fin de semana» (notas del pedido).`;

  // Con `pool.query` los valores van como parámetros ($1, $2…): si se interpolan en
  // el texto, una coma o dos puntos en el título rompe la consulta (27/12/2026).
  await pool.query(
    `INSERT INTO tasks (title, detail, area, priority, status, due_date, due_time, reminder_minutes, reminder_at)
     VALUES ($1, $2, $3, $4, $5, $6::date, $7::time, $8, $9)`,
    [
      'Festivo: avisar a los clientes de los pedidos pendientes',
      detalle,
      'Clientes',
      'alta',
      'pendiente',
      hoy,
      hora,
      0,
      aviso,
    ]
  );
  await marcarHecho(clave);

  try {
    const { notifyFestivo } = await import('../pushService.js');
    await notifyFestivo({ nombre: festivo.nombre, pedidos: ids.length, detalle: ids.join(', ') });
  } catch (e: any) {
    console.error('[FESTIVOS] no se pudo avisar:', e?.message || e);
  }
  console.log(`[FESTIVOS] ${festivo.nombre}: tarea creada por ${ids.length} pedido(s) pendiente(s): ${ids.join(', ')}`);
  return 1;
}

async function marcarHecho(clave: string): Promise<void> {
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, '1'::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [clave]
  );
}
