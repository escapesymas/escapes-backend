/**
 * Recordatorios de las tareas (27/12/2026).
 *
 * Cada tarea tiene fecha y hora de Madrid. Si lleva recordatorio, `reminder_at`
 * es el instante en que hay que avisar (la antelación la elige el administrador)
 * y el trabajo `enviarRecordatorios` lo manda al móvil una sola vez.
 *
 * Se apaga con `TASK_REMINDERS_DISABLED=true`.
 */
import { pool } from '../db.js';
import { isStaging } from './app-env.js';

/**
 * El instante (UTC) de una fecha y una hora de Madrid. Madrid es UTC+1 o UTC+2
 * según el horario de verano, así que el desfase se calcula para esa fecha.
 */
export function instanteMadrid(fecha: string, hora: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha || '') || !/^\d{2}:\d{2}$/.test(hora || '')) return null;
  const comoUtc = new Date(`${fecha}T${hora}:00Z`);
  if (isNaN(comoUtc.getTime())) return null;
  const partes = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid',
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(comoUtc);
  const n = (tipo: string) => Number(partes.find((p) => p.type === tipo)?.value);
  const comoMadrid = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour') % 24, n('minute'));
  // Lo que Madrid va por delante de UTC en ese momento.
  const desfase = comoMadrid - comoUtc.getTime();
  return new Date(comoUtc.getTime() - desfase);
}

/** Cuándo hay que avisar: la antelación en minutos antes de la fecha y la hora de la tarea. */
export function calcularRecordatorio(dueDate: string | null, dueTime: string | null, reminderMinutes: number | null): Date | null {
  if (!dueDate || !dueTime || reminderMinutes === null || reminderMinutes === undefined) return null;
  if (!Number.isFinite(reminderMinutes) || reminderMinutes < 0) return null;
  const instante = instanteMadrid(dueDate, dueTime);
  if (!instante) return null;
  return new Date(instante.getTime() - reminderMinutes * 60_000);
}

/** ¿Es una hora válida en formato 'HH:MM'? */
export function horaValida(hora: string): boolean {
  const m = /^(\d{2}):(\d{2})$/.exec(hora || '');
  return Boolean(m) && Number(m![1]) <= 23 && Number(m![2]) <= 59;
}

/**
 * Manda los recordatorios que ya tocan. Marca cada tarea como avisada antes de
 * enviar (así no se repite si el servidor se reinicia) y devuelve cuántos ha
 * enviado.
 */
export async function enviarRecordatorios(): Promise<number> {
  if (process.env.TASK_REMINDERS_DISABLED === 'true' || isStaging()) return 0;
  const r = await pool.query(
    `UPDATE tasks
        SET reminder_sent_at = NOW()
      WHERE id IN (
        SELECT id FROM tasks
         WHERE reminder_at IS NOT NULL
           AND reminder_sent_at IS NULL
           AND status <> 'hecha'
           AND reminder_at <= NOW()
         ORDER BY reminder_at
         LIMIT 20
         FOR UPDATE SKIP LOCKED
      )
      RETURNING id, title, area, to_char(due_date, 'YYYY-MM-DD') AS due_date, to_char(due_time, 'HH24:MI') AS due_time`
  );
  if (!r.rows.length) return 0;

  const { notifyTaskReminder } = await import('../pushService.js');
  for (const t of r.rows) {
    try {
      await notifyTaskReminder({
        id: Number(t.id),
        title: String(t.title || ''),
        area: String(t.area || ''),
        dueDate: t.due_date || null,
        dueTime: t.due_time || null,
      });
    } catch (e: any) {
      console.error(`[TAREAS] no se pudo avisar de la tarea ${t.id}:`, e?.message || e);
    }
  }
  console.log(`[TAREAS] ${r.rows.length} recordatorio(s) enviado(s): ${r.rows.map((t: any) => `#${t.id} ${t.title}`).join(', ')}`);
  return r.rows.length;
}
