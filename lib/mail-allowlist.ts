/**
 * Lista blanca opcional de destinatarios de correo (26/12/2026).
 *
 * Si se define la variable de entorno `MAIL_ALLOWLIST` (direcciones separadas
 * por comas), solo salen correos a esas direcciones y el resto se descarta.
 * Sirve para probar en producción un flujo que manda correo (por ejemplo, la
 * recuperación de contraseña) sin poder escribir por error a un cliente real.
 * Sin la variable no cambia nada.
 */

export interface DestinatariosFiltrados {
  permitidos: string[];
  bloqueados: string[];
}

/** Separa los destinatarios de un correo según la lista blanca (vacía = todos permitidos). */
export function filtrarPorAllowlist(to: string, lista: string | undefined): DestinatariosFiltrados {
  const allow = String(lista || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const destinatarios = String(to || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allow.length) return { permitidos: destinatarios, bloqueados: [] };
  const permitidos = destinatarios.filter((d) => allow.includes(d.toLowerCase()));
  const bloqueados = destinatarios.filter((d) => !permitidos.includes(d));
  return { permitidos, bloqueados };
}
