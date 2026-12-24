/**
 * Smoke test del envío: la dirección del cliente tiene que llegar al panel con
 * sus claves (calle, código postal, ciudad y NIF).
 *
 * El 24/12/2026 el panel, las facturas y el pedido al proveedor leían unas
 * claves que no existen («address», «zip», «zipCode»): el pedido salía al
 * proveedor sin calle, las facturas iban sin dirección y en el panel solo se
 * veía la ciudad. Este smoke lo vigila para que no vuelva a pasar.
 *
 * Uso (entorno local o CI, con los datos de scripts/smoke-seed.sql):
 *   API_BASE=http://localhost:3901 JWT_SECRET=... npx tsx scripts/smoke-shipping.ts
 */
import jwt from 'jsonwebtoken';

const API = (process.env.API_BASE || 'http://localhost:3901').replace(/\/$/, '');
const SECRET = process.env.JWT_SECRET;
if (!SECRET) throw new Error('JWT_SECRET requerido para firmar tokens de prueba');

// El personal necesita el segundo paso hecho (claim mfa); sin él, su token vale como cliente.
const adminToken = jwt.sign(
  { user_id: 900003, email: 'admin@test.local', username: 'admin@test.local', role: 'admin', mfa: true },
  SECRET,
  { expiresIn: '10m' },
);

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
}

async function main() {
  const res = await fetch(`${API}/api/admin?action=orders-list&limit=200`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  check('el listado de pedidos del panel responde', res.status === 200, `estado ${res.status}`);
  if (res.status !== 200) return;

  const body = await res.json();
  const orders: any[] = body.orders || body.data || [];
  const pedido = orders.find((o) => o.id === 900101);
  check('el pedido de prueba está en el listado', Boolean(pedido));
  if (!pedido) return;

  const d = pedido.shippingData || {};
  check('la dirección de envío llega con la calle (address1)', d.address1 === 'Calle de la Prueba 12', `llegó «${d.address1}»`);
  check('llega el código postal (postcode)', d.postcode === '28001', `llegó «${d.postcode}»`);
  check('llega la ciudad (city)', d.city === 'Madrid', `llegó «${d.city}»`);
  check('llega el NIF (nif)', d.nif === '12345678Z', `llegó «${d.nif}»`);
  check('la calle no va en una clave inventada (address)', d.address === undefined, `llegó «${d.address}»`);

  console.log(failed ? `\n${failed} comprobaciones fallidas` : '\nTodo OK');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
