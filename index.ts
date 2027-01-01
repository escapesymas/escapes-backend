import 'dotenv/config';
// Entorno de pruebas: debe ir antes que cualquier otro módulo (aborta si hay claves de producción y cierra la salida a Internet).
import './lib/staging-guard.js';
import { isStaging, jobEnabled, scheduleJob, deferJob } from './lib/app-env.js';
import { taxInTotal } from './lib/tax.js';
import { trimEspacios, partesDireccion } from './lib/shipping-data.js';
import { validarDestino } from './lib/shipping-destinations.js';
import { idsDeCarrito, carritoCubierto } from './lib/cart-closed.js';
import express from 'express';
import fs from 'fs';
import zlib from 'zlib';
import os from 'os';
import { execSync, exec, spawn } from 'child_process';
import util from 'util';
const execPromise = util.promisify(exec);
import path from 'path';
import cors from 'cors';
import { pool as sharedPool, db as sharedDb } from './db.js';
import { sql, eq, desc, and, type SQL } from 'drizzle-orm';
import {
  pgTable, serial, text, varchar, timestamp, integer
} from 'drizzle-orm/pg-core';
import crypto from 'crypto';
import { parseBrowserContext, sendTikTokPurchase, TIKTOK_EVENTS_ENABLED } from './lib/tiktok-events.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { fileURLToPath } from 'url';
import PDFDocument from 'pdfkit';
import {
  getLiveStockLevel, getLiveStockValue, checkProductsInfo, createBihrOrder, syncBihrCatalog
} from './bihrService.js';
import { checkRateLimit } from './redis.js';
import { cacheGet, cacheSet, cacheBust } from './lib/cache.js';
import { initSentry, sentryErrorHandler } from './lib/sentry.js';
import { cdnUrl, cdnBanner } from './lib/uploads-cdn.js';
import { syncBihrStock, startBihrStockCron, lastBihrStockSync } from './lib/bihr-stock-sync.js';
import { refreshLiveStock } from './lib/live-stock.js';
import { listThreads, openThread } from './lib/customer-mail.js';
import { meiliSearchProducts, reindexMeilisearch, lastReindexSummary, isMeilisearchEnabled, meilisearchBanner } from './lib/search.js';
import { processStripeEvent, processStripeWebhookRetryQueue, stripeWebhookStats } from './lib/stripe-webhook.js';
import { constructStripeEvent, handleStripeWebhookEvent } from './lib/stripe-webhook-service.js';
import { processEmailRetryQueue, recordOpen, emailStats, sendEmail, sendTemplatedEmail } from './lib/email.js';
import { orderEmailItems } from './lib/order-emails.js';
import { processImage, detectImageType, ImageRejected, IMAGE_MIME } from './lib/image-sandbox.js';
import { formatOrderNumber } from './lib/email-templates.js';
import { REFUND_REASONS, REFUNDABLE_STATUSES, REFUND_REASON_MIN, REFUND_REASON_MAX, refundEstimate, refundRequestsByOrder, refundRequestView, type RefundLine } from './lib/refunds.js';
import { orderMessagesByOrder, orderMessageView, canReplyToOrder, cleanOrderMessage } from './lib/order-messages.js';
import Stripe from 'stripe';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { quoteOrder, shippingFor, hasPreviousPaidOrder } from './lib/order-pricing.js';
import { repriceProducts, pricingAuto, refreshDto2, applyPromotions, suggestBrandRules, saveBrandRules } from './lib/pricing.js';
import { isIP } from 'node:net';
import { catalogRouter } from './routes/catalog.js';
import { ordersRouter } from './routes/orders.js';
import { authRouter } from './routes/auth.js';
import { bihrRouter } from './routes/bihr.js';
import { adminRouter } from './routes/admin.js';
import { pushRouter } from './routes/pushRoutes.js';
import { liveChatRouter, linkChatOrder, chatOrderPaid, proposalOverrides } from './routes/liveChatRoutes.js';
import { agentRouter } from './routes/agentRoutes.js';
import { chatToolsRouter, startChatJobs } from './routes/chatToolsRoutes.js';
import { mfaRouter } from './routes/mfaRoutes.js';
import { motoAlertRouter } from './routes/motoAlertRoutes.js';
import { analyticsRouter } from './routes/analyticsRoutes.js';
import { overviewRouter } from './routes/overviewRoutes.js';
import { startOverviewEmailJob } from './lib/overview-email.js';
import { cpuMonitor } from './lib/cpu-usage.js';
import { andreaniRouter } from './routes/andreani.js';
import { startAndreaniStockCron } from './lib/andreani-service.js';
import { ensureCompatModels } from './lib/compat.js';
import { runMigrations } from './lib/migrate.js';
import { backfillCatalogColumns } from './lib/catalog-backfill.js';
import { setOrdersStatus } from './lib/order-status.js';
import { getOrderInsight } from './lib/order-insight.js';

// Initialize Sentry as early as possible so subsequent unhandled errors are
// captured. No-op when SENTRY_DSN is unset (local dev).
initSentry();

// Surface CDN config on boot so the operator can verify at a glance.
console.log(cdnBanner());
console.log(meilisearchBanner());

// En el entorno de pruebas «la clave real» es siempre la de prueba de Stripe (nunca se cobra de verdad).
const stripeLiveKey = isStaging() ? (process.env.STRIPE_TEST_SECRET_KEY || process.env.STRIPE_SECRET_KEY) : process.env.STRIPE_SECRET_KEY;
if (!stripeLiveKey) {
  console.warn('[WARNING] STRIPE_SECRET_KEY not set — Stripe payments will fail. Set it in .env');
}

const stripeLive = new Stripe(stripeLiveKey || 'sk_missing_set_env', {
  apiVersion: '2024-11-20.acacia' as any,
});

const stripeTestKey = process.env.STRIPE_TEST_SECRET_KEY;
const stripeTest = stripeTestKey
  ? new Stripe(stripeTestKey, { apiVersion: '2024-11-20.acacia' as any })
  : stripeLive;


// Audit 2026-08-15, finding #52: VITE_ADMIN_KEY was bundled into the admin
// frontend. The admin UI now authenticates as a real admin user and passes
// the JWT in `Authorization: Bearer ...`. La ruta X-Admin-Key ya no existe:
// ADMIN_KEY no se usa y puede borrarse del entorno.
//
// Migration rule for new endpoints: prefer `requireAdmin` (JWT only) and
// reserve this helper for the legacy Bihr/inventory cron surface.
function requireAdminKey(req: any, res: any): boolean {
  // 1) Admin JWT (preferred path).
  const authHeader = req.headers?.authorization;
  if (authHeader?.startsWith?.('Bearer ')) {
    const token = authHeader.substring(7);
    const user = verifyJWT(token);
    if (user && user.role === 'admin') return true;
  }
  const cookieHeader = req.headers?.cookie || '';
  const cookies: Record<string, string> = {};
  cookieHeader.split(';').forEach((part: string) => {
    const [k, ...v] = part.trim().split('=');
    if (k) cookies[k] = decodeURIComponent(v.join('='));
  });
  if (cookies.eym_jwt) {
    const user = verifyJWT(cookies.eym_jwt);
    if (user && user.role === 'admin') return true;
  }

  // La antigua cabecera X-Admin-Key se ha eliminado: su valor por defecto
  // estaba publicado en git y seguía activo en producción.

  res.status(401).json({ error: 'No autorizado' });
  return false;
}

function getStripeClient(req: any): any {
  // Always use live mode in production.
  return stripeLive;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_SITE_URL = (process.env.SITE_URL || process.env.PUBLIC_BASE_URL || 'https://escapesymas.com').replace(/\/$/, '');

/** Firma del enlace de pago de un pedido manual (evita recorrer ids ajenos). */
function payToken(orderId: number): string {
  return crypto.createHmac('sha256', process.env.JWT_SECRET || 'escapes').update(`pay:${orderId}`).digest('hex').slice(0, 32);
}

/** Enlace permanente de pago de un pedido: crea la sesión de Stripe al abrirlo. */
function paymentUrlFor(orderId: number): string {
  return `${PUBLIC_SITE_URL}/api/pay/${orderId}?t=${payToken(orderId)}`;
}

/** Email y nombre del cliente de un pedido (guardados en shipping_data). */
function orderContact(order: any): { email: string; firstName: string } {
  try {
    const sd = typeof order.shipping_data === 'string' ? JSON.parse(order.shipping_data || '{}') : (order.shipping_data || {});
    return { email: String(sd.email || ''), firstName: String(sd.firstName || sd.name || '') };
  } catch { return { email: '', firstName: '' }; }
}

class RefundError extends Error {}

/**
 * Reembolsa por Stripe parte o todo un pedido y actualiza refunded_amount y el
 * estado. Se reembolsa por PaymentIntent (tarjeta, Bizum y Klarna) y, si no lo
 * hay, por el cargo (ch_ o py_). Importes en céntimos.
 */
async function refundOrderPayment(orderId: number, amountCents: number, reason = 'requested_by_customer') {
  const r = await pool.query('SELECT id, stripe_charge_id, payment_id, total, refunded_amount, shipping_data, created_at FROM orders WHERE id = $1', [orderId]);
  const order = r.rows[0];
  if (!order) throw new RefundError('Pedido no encontrado');
  if (!(amountCents > 0)) throw new RefundError('Indica un importe a reembolsar mayor que 0.');

  const pi = [order.payment_id, order.stripe_charge_id].find((x: any) => typeof x === 'string' && x.startsWith('pi_'));
  const charge = [order.stripe_charge_id, order.payment_id].find((x: any) => typeof x === 'string' && /^(ch|py)_/.test(x));
  if (!pi && !charge) throw new RefundError('El pedido no tiene un pago de Stripe asociado que se pueda reembolsar.');

  const totalCents = Math.round(Number(order.total) || 0);
  const alreadyCents = Math.round(Number(order.refunded_amount) || 0);
  const remainingCents = totalCents - alreadyCents;
  if (amountCents > remainingCents) {
    throw new RefundError(`Solo quedan ${(remainingCents / 100).toFixed(2)} € por reembolsar en este pedido.`);
  }

  const refund = await stripeLive.refunds.create({
    ...(pi ? { payment_intent: pi } : { charge }),
    amount: amountCents,
    reason: (['duplicate', 'fraudulent', 'requested_by_customer'].includes(reason) ? reason : 'requested_by_customer') as any,
    metadata: { orderId: String(orderId) },
  });

  const full = alreadyCents + amountCents >= totalCents;
  await pool.query(
    `UPDATE orders SET refunded_amount = COALESCE(refunded_amount, 0) + $1, status = $2 WHERE id = $3`,
    [amountCents, full ? 'refunded' : 'partially_refunded', orderId]);
  return { refund, full, order };
}

/** Aviso al cliente de un reembolso hecho (no bloquea si falla). */
function notifyRefund(order: any, amountCents: number, full: boolean, note?: string | null) {
  const c = orderContact(order);
  if (!c.email) return;
  sendTemplatedEmail('refund-processed', c.email, {
    orderId: order.id, orderDate: order.created_at, customerName: c.firstName, amount: amountCents, full, note: note || null,
  }).catch((e) => console.error('[REFUND EMAIL]', e.message));
}

async function sendMail(to: string, subject: string, text: string, html?: string) {
  // Usa el transporte compartido de lib/email.ts (pool de conexiones y reintentos).
  const r = await sendEmail({ to, subject, text, html });
  if (r.status !== 'sent') console.error(`[EMAIL ERROR] Failed to send email to ${to}: ${r.lastError || r.status}`);
}


// ================================================================
// CONFIGURACIÓN
// ================================================================
const PORT = process.env.PORT || 3001;
const WP_URL = process.env.WP_URL || 'https://backendescapes.com';
const WOO_KEY = process.env.WOO_KEY;
const WOO_SECRET = process.env.WOO_SECRET;

// Startup validation: fail fast in production if critical vars are missing
const isProduction = process.env.NODE_ENV === 'production';
const requiredVars = [
  'DATABASE_URL',
  'JWT_SECRET',
  'REDIS_URL',
];
const missingRequired = requiredVars.filter(v => !process.env[v]);
if (missingRequired.length > 0) {
  const msg = `[FATAL] Missing required env vars: ${missingRequired.join(', ')}`;
  if (isProduction) {
    console.error(msg);
    process.exit(1);
  } else {
    console.warn(msg);
  }
}

// Warn on placeholder values in production
const placeholders = ['placeholder', 'change-me', '__', 'sk_test_placeholder', 'whsec_placeholder'];
const allVars = Object.entries(process.env);
for (const [key, value] of allVars) {
  if (!value) continue;
  if (isProduction && placeholders.some(p => value.includes(p))) {
    console.warn(`[WARNING] ${key} looks like a placeholder: ${value.slice(0, 20)}...`);
  }
}

// ================================================================
// BASE DE DATOS (PostgreSQL localhost en VPS)
// ================================================================
// Pool compartido (db.ts): keepalive y manejador de errores de conexiones ociosas.
// Un pool propio aquí sin ese manejador tumbaba la API con cada «read ETIMEDOUT».
const pool = sharedPool;
const db = sharedDb;

// Startup Database Alignment for Accounting Columns
(async () => {
  try {
    console.log('🔌 Aligning database schema for accounting and moderation...');
    await pool.query(`
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal INTEGER DEFAULT 0;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_amount INTEGER DEFAULT 0;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_cost INTEGER DEFAULT 0;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS promo_code VARCHAR(50);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_charge_id VARCHAR(255);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS last_payment_error TEXT;

      CREATE TABLE IF NOT EXISTS coupons (
        id SERIAL PRIMARY KEY,
        code VARCHAR(50) NOT NULL UNIQUE,
        type VARCHAR(20) NOT NULL,
        value INTEGER NOT NULL,
        active INTEGER DEFAULT 1,
        expires_at TIMESTAMP,
        max_uses INTEGER DEFAULT 999999,
        times_used INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS carts (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        session_token VARCHAR(255) UNIQUE NOT NULL,
        items TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS invoices (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL UNIQUE,
        invoice_number VARCHAR(50) NOT NULL UNIQUE,
        subtotal INTEGER DEFAULT 0,
        tax_amount INTEGER DEFAULT 0,
        shipping_cost INTEGER DEFAULT 0,
        discount_amount INTEGER DEFAULT 0,
        total INTEGER NOT NULL,
        pdf_path TEXT,
        issued_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS admin_push_tokens (
        id SERIAL PRIMARY KEY,
        token VARCHAR(255) NOT NULL UNIQUE,
        device_name VARCHAR(100),
        platform VARCHAR(50) DEFAULT 'ios',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS image_regen_state (
        id SERIAL PRIMARY KEY,
        status VARCHAR(50) DEFAULT 'idle',
        processed INTEGER DEFAULT 0,
        success INTEGER DEFAULT 0,
        failed INTEGER DEFAULT 0,
        skipped INTEGER DEFAULT 0,
        total INTEGER DEFAULT 0,
        current_sku VARCHAR(255) DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS product_attributes (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS product_attribute_terms (
        id SERIAL PRIMARY KEY,
        attribute_id INTEGER REFERENCES product_attributes(id) ON DELETE CASCADE,
        name VARCHAR(100) NOT NULL,
        UNIQUE(attribute_id, name)
      );

      CREATE TABLE IF NOT EXISTS product_variations (
        id SERIAL PRIMARY KEY,
        parent_product_id INTEGER NOT NULL,
        sku VARCHAR(255) UNIQUE,
        price INTEGER NOT NULL,
        stock_status VARCHAR(50) DEFAULT 'instock',
        stock_quantity INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS product_variation_attributes (
        id SERIAL PRIMARY KEY,
        variation_id INTEGER REFERENCES product_variations(id) ON DELETE CASCADE,
        attribute_id INTEGER REFERENCES product_attributes(id) ON DELETE CASCADE,
        term_id INTEGER REFERENCES product_attribute_terms(id) ON DELETE CASCADE,
        UNIQUE(variation_id, attribute_id)
      );
      
      INSERT INTO image_regen_state (id, status) VALUES (1, 'idle') ON CONFLICT (id) DO NOTHING;

      CREATE TABLE IF NOT EXISTS stock_notifications (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL,
        email VARCHAR(255) NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        notified BOOLEAN DEFAULT FALSE,
        UNIQUE(product_id, email)
      );
    `);
    console.log('✅ Database schema aligned successfully!');
    // Cargar mapa de categorías en segundo plano. (El antiguo índice de
    // compatibilidades en memoria, ~1 GB con el catálogo actual, solo lo usaba
    // una copia muerta de /api/vehicles y se ha eliminado.)
    initCategoryMap().catch(e => console.error('[CATEGORY MAP INITIAL LOAD ERROR]:', e));
    // Migraciones versionadas (migrations/008+), después rellenos por lotes.
    runMigrations()
      .then(() => backfillCatalogColumns())
      .catch(e => console.error('[MIGRATIONS ERROR]:', e));
    // Vista de modelos compatibles (lib/compat.ts). Solo tarda la primera vez.
    ensureCompatModels().catch(e => console.error('[COMPAT MODELS INIT ERROR]:', e));
  } catch (err) {
    // Al arrancar en un despliegue nuevo, la red de Docker todavía puede no
    // tener ruta hacia la base de datos (salía un ENETUNREACH y la puerta de
    // calidad lo tomaba por un fallo grave). Se reintenta unos segundos.
    console.warn('⚠️  La base de datos aún no responde; se reintenta en 5 s…');
    await new Promise(r => setTimeout(r, 5000));
    try {
      await pool.query('SELECT 1');
      console.log('✅ Base de datos accesible en el reintento; el esquema ya lo alinean las migraciones.');
    } catch (err2) {
      console.error('❌ Failed to align database schema:', err);
      console.error('❌ Tampoco se pudo conectar en el reintento:', err2);
    }
  }
})();

// Esquema inline (replica de lib/schema.ts)
const users = pgTable('users', {
  id: serial('id').primaryKey(),
  wpId: integer('wp_id').unique(),
  username: varchar('username', { length: 255 }).notNull().unique(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  passwordHash: varchar('password_hash', { length: 255 }),
  firstName: varchar('first_name', { length: 255 }),
  lastName: varchar('last_name', { length: 255 }),
  avatarUrl: text('avatar_url'),
  rankLevel: integer('rank_level').default(1),
  rankXp: integer('rank_xp').default(0),
  role: varchar('role', { length: 20 }).default('customer'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

const garage = pgTable('garage', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').notNull(),
  brand: varchar('brand', { length: 100 }).notNull(),
  model: varchar('model', { length: 100 }).notNull(),
  year: varchar('year', { length: 20 }).notNull(),
  isPrimary: integer('is_primary').default(0),
  createdAt: timestamp('created_at').defaultNow(),
});

const orders = pgTable('orders', {
  id: serial('id').primaryKey(),
  userId: integer('user_id'),
  total: integer('total').notNull(),
  status: varchar('status', { length: 50 }).default('pending'),
  paymentId: varchar('payment_id', { length: 255 }),
  shippingData: text('shipping_data'),
  subtotal: integer('subtotal').default(0),
  discountAmount: integer('discount_amount').default(0),
  shippingCost: integer('shipping_cost').default(0),
  promoCode: varchar('promo_code', { length: 50 }),
  createdAt: timestamp('created_at').defaultNow(),
  bihrTicketId: varchar('bihr_ticket_id', { length: 255 }),
  dropshippingStatus: varchar('dropshipping_status', { length: 50 }).default('not_sent'),
  trackingNumber: varchar('tracking_number', { length: 255 }),
  trackingUrl: varchar('tracking_url', { length: 500 }),
  costTotal: integer('cost_total').default(0),
  paidAt: timestamp('paid_at'),
  paymentMethod: varchar('payment_method', { length: 50 }),
  stripeChargeId: varchar('stripe_charge_id', { length: 255 }),
  lastPaymentError: text('last_payment_error'),
});

const orderItems = pgTable('order_items', {
  id: serial('id').primaryKey(),
  orderId: integer('order_id'),
  productId: integer('product_id'),
  quantity: integer('quantity').notNull(),
  price: integer('price').notNull(),
});

const coupons = pgTable('coupons', {
  id: serial('id').primaryKey(),
  code: varchar('code', { length: 50 }).notNull().unique(),
  type: varchar('type', { length: 20 }).notNull(),
  value: integer('value').notNull(),
  active: integer('active').default(1),
  expiresAt: timestamp('expires_at'),
  maxUses: integer('max_uses').default(999999),
  timesUsed: integer('times_used').default(0),
  createdAt: timestamp('created_at').defaultNow(),
});

const pricingRules = pgTable('pricing_rules', {
  id: serial('id').primaryKey(),
  ruleType: varchar('rule_type', { length: 50 }).notNull(), // 'global', 'category', 'brand'
  targetId: varchar('target_id', { length: 100 }), // brand name or category ID
  marginPercent: integer('margin_percent').notNull(),
  active: integer('active').default(1),
  createdAt: timestamp('created_at').defaultNow(),
});


// ================================================================
// EXPRESS APP
// ================================================================
const app: any = express();
// IP real del cliente: se saltan los proxies propios (Traefik y la red interna de
// Docker, y el propio VPS cuando el frontend reenvía /api). Con `1` todas las
// peticiones que llegaban vía escapesymas.com compartían la IP del servidor y,
// con ella, el mismo cupo del rate limit. Se confía en la IP pública del VPS actual
// (Contabo, desde el 5/11/2026) y en la del anterior (Piensasolutions), que mientras
// caduca el DNS reenvía al nuevo y debe conservar la IP real del cliente.
app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal', '13.140.220.42', '212.227.134.161']);
app.disable('x-powered-by');

// Las llamadas a /api desde la web pasan por Next (escapesymas.com/api → reescritura
// → api.escapesymas.com) y Traefik descarta su X-Forwarded-For: llegan con la IP de
// la red interna. src/proxy.ts del frontend envía la IP del cliente en X-Client-IP;
// solo se acepta si la petición viene de la red interna (desde fuera, Traefik pone
// siempre la IP real, así que nadie puede suplantarla).
const INTERNAL_IP = /^(::ffff:)?(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|127\.)|^::1$/;
app.use((req: any, _res: any, next: any) => {
  const forwarded = String(req.headers['x-client-ip'] || '').trim();
  req.clientIp = INTERNAL_IP.test(req.ip || '') && isIP(forwarded) ? forwarded : req.ip;
  next();
});
const clientKey = (req: any) => ipKeyGenerator(req.clientIp || req.ip || 'unknown');
// Rutas públicas fuera del límite global (catálogo e imágenes) que llaman a
// Bihr o escriben en disco: un tope propio por IP.
const heavyPublicLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas peticiones. Inténtalo de nuevo en un minuto.' }
});

app.use((_req: any, res: any, next: any) => {
  // El entorno de pruebas nunca debe indexarse.
  if (isStaging()) res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

const allowedOrigins = isProduction
  ? [
      'https://escapesymas.com',
      'https://www.escapesymas.com',
      'https://admin.escapesymas.com',
      'https://asesores.escapesymas.com',
      'https://backendescapes.com',
    ]
  : [
      'https://escapesymas.com',
      'https://www.escapesymas.com',
      'https://admin.escapesymas.com',
      'https://backendescapes.com',
      'https://test.escapesymas.com',
      'http://localhost:5173',
      'http://localhost:5174',
      'http://localhost:5175',
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:3002',
    ];

// Entorno de pruebas: solo se aceptan SUS orígenes (STAGING_ORIGINS, https), no los de producción.
const stagingOrigins = String(process.env.STAGING_ORIGINS || '').split(',').map((s) => s.trim()).filter((s) => /^https:\/\//.test(s));

app.use(cors({
  origin: isStaging() ? stagingOrigins : allowedOrigins,
  credentials: true,
  exposedHeaders: ['X-WP-Total', 'X-WP-TotalPages']
}));

// Attach authenticated user to req.user when a valid JWT is present
app.use((req: any, _res, next) => {
  const user = authenticateRequest(req);
  if (user) {
    req.user = user;
    req.userId = user.user_id;
  }
  next();
});

// Configuración de directorio de uploads
const uploadDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Subdir para imágenes optimizadas (Bihr/Andreani)
const OPTIMIZED_DIR = path.join(uploadDir, 'optimized');
if (!fs.existsSync(OPTIMIZED_DIR)) {
  fs.mkdirSync(OPTIMIZED_DIR, { recursive: true });
}

// Sanitiza un SKU para usarlo como nombre de archivo (reemplaza caracteres no seguros por _)
function sanitizeSkuForFilename(sku: string | null | undefined): string {
  if (!sku) return '';
  return String(sku).replace(/[^A-Za-z0-9._-]/g, '_');
}

// ¿Es una URL de imagen remota que deberíamos intentar reescribir a local?
function isRemoteImageUrl(s: string | null | undefined): boolean {
  if (!s) return false;
  if (typeof s !== 'string') return false;
  if (!/^https?:\/\//.test(s)) return false;
  if (s.includes('/uploads/optimized/')) return false;
  if (s.includes('placehold.co')) return false;
  return true;
}

// Helper: devuelve la URL local "/uploads/optimized/{sku}_{idx}_{size}.webp" si el archivo existe.
// Patrón nuevo (download_images_local.ts): {SKU}_{idx}_{size}.{format}
// idx=0 es imagen principal, idx>0 son galerías adicionales.
// Usa caché en memoria con TTL para evitar miles de stat por petición de catálogo.
const VARIANT_TO_SIZE: Record<ImageVariant, number> = {
  'desktop': 800,
  'mobile': 600,
  'card-desktop': 400,
  'card-mobile': 200,
};
type ImageVariant = 'desktop' | 'mobile' | 'card-desktop' | 'card-mobile';
const localImageCache = new Map<string, { result: string | null; expiresAt: number }>();
const LOCAL_IMAGE_CACHE_TTL_MS = 60_000;
const LOCAL_IMAGE_CACHE_MAX = 50_000;

function localImageForSku(sku: string | null | undefined, variant: ImageVariant = 'desktop', idx: number = 0): string | null {
  if (!sku) return null;
  const safeSku = sanitizeSkuForFilename(sku);
  if (!safeSku) return null;
  const size = VARIANT_TO_SIZE[variant];
  const key = `${safeSku}:${idx}:${size}`;
  const cached = localImageCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  if (localImageCache.size > LOCAL_IMAGE_CACHE_MAX) localImageCache.clear();

  const filename = `${safeSku}_${idx}_${size}.webp`;
  let exists = false;
  try {
    exists = fs.existsSync(path.join(OPTIMIZED_DIR, filename));
  } catch {}
  const result = exists ? `/uploads/optimized/${filename}` : null;
  localImageCache.set(key, { result, expiresAt: Date.now() + LOCAL_IMAGE_CACHE_TTL_MS });
  return result;
}

// Archivos estáticos ANTES del rate limiting.
// Solo se sirven las imágenes que usa la web: fotos de producto (optimized/),
// avatares, chat y contenido de redes. En la raíz de uploads también hay
// ficheros internos (catálogo de Bihr con los precios de compra, zips, logs,
// CSV): nunca deben ser públicos.
// La carpeta «social-content» (contenido de TikTok) se archivó el 19/12/2026 y
// ya no se sirve: sus archivos siguen en el disco, a la espera de borrarlos.
const PUBLIC_UPLOAD_RE = /^\/(?:(?:optimized|chat)\/[\w./-]+|avatar-[\w.-]+)\.(?:webp|png|jpe?g|gif|mp4|mov|webm|heic)$/i;
app.use('/uploads', (req: any, res: any, next: any) => {
  const p = decodeURIComponent(String(req.path || ''));
  if (p.includes('..') || !PUBLIC_UPLOAD_RE.test(p)) return res.status(404).end();
  next();
});
app.use('/uploads', express.static(uploadDir, {
  dotfiles: 'deny',
  index: false,
  // Las fotos de producto (optimized/) se dejan indexar: Google Shopping las rechazaba («actualiza tu robots.txt
  // para Googlebot-Image») por este noindex. Chat, avatares y contenido de redes siguen sin indexarse.
  setHeaders: (res, filePath) => {
    if (!filePath.startsWith(path.join(uploadDir, 'optimized') + path.sep)) res.set('X-Robots-Tag', 'noindex, nofollow');
  }
}));

// ================================================================
// RATE LIMITING BÁSICO (100 req/min por IP) - Excluye uploads y health
// Usa Redis para funcionar correctamente en cluster PM2
// ================================================================
const RATE_LIMIT_MAX = 100;
const RATE_LIMIT_WINDOW_MS = 60000;

const rateLimitSkipPaths = ['/uploads', '/api/catalog', '/api/image-proxy', '/api/admin'];

app.use((req: any, res: any, next: any) => {
  const path = req.path || req.url || '';

  // /api/health exacto (healthcheck de Docker): con startsWith se saltaba también /api/health/stripe.
  if (path === '/api/health' || rateLimitSkipPaths.some(p => path.startsWith(p))) {
    return next();
  }

  const ip = req.clientIp || req.ip || req.connection.remoteAddress || 'unknown';

  checkRateLimit(`global:${ip}`, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS)
    .then(({ allowed, remaining, resetTime }) => {
      res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(resetTime));

      if (!allowed) {
        return res.status(429).json({ error: 'Demasiadas solicitudes. Intenta más tarde.' });
      }
      next();
    })
    .catch(() => {
      next();
    });
});

// ================================================================
// STRIPE WEBHOOKS (Registrado ANTES de express.json() para conservar el req.body Buffer crudo)
// ================================================================
const stripeWebhookEndpointHandler = async (req: any, res: any) => {
  const sig = req.headers['stripe-signature'];
  let event: any;

  try {
    event = constructStripeEvent(req.body, sig);
  } catch (err: any) {
    console.error('[STRIPE WEBHOOK SIGNATURE ERROR]:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`[STRIPE WEBHOOK] Evento verificado: ${event.type} (${event.id})`);

  try {
    const result = await handleStripeWebhookEvent(event);
    return res.status(200).json({ received: true, status: result.status });
  } catch (err: any) {
    console.error('[STRIPE WEBHOOK PROCESSING ERROR]:', err.message);
    return res.status(500).json({ error: err.message });
  }
};

app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), stripeWebhookEndpointHandler);
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), stripeWebhookEndpointHandler);

app.use(express.json({ limit: '10mb' }));

app.use('/api', catalogRouter);
app.use('/api', ordersRouter);
// Login, registro y cambios de contraseña: límite estricto por IP (solo cuentan los fallos).
const AUTH_LIMITED_ACTIONS = new Set(['login', 'register', 'social-login', 'change-password', 'delete-account', 'verify-email', 'resend-verification', 'confirm-email-change']);
app.post('/api/auth', (req: any, res: any, next: any) =>
  AUTH_LIMITED_ACTIONS.has(String(req.query?.action || '')) ? authLimiter(req, res, next) : next());
app.use('/api', authRouter);
app.use('/api', bihrRouter);
app.use('/api', adminRouter);
app.use('/api', pushRouter);
app.use('/api', liveChatRouter);
app.use('/api', agentRouter);
app.use('/api', chatToolsRouter);
app.use('/api', mfaRouter);
app.use('/api', motoAlertRouter);
app.use('/api', analyticsRouter);
app.use('/api', overviewRouter);
app.use('/api', andreaniRouter);

// Subidas a disco con nombre aleatorio y extensión controlada por el servidor:
// /uploads se sirve como estático en el mismo origen, así que nunca se debe
// conservar la extensión que manda el cliente (.html, .svg → XSS almacenado).
// Los avatares se guardan siempre como WebP cuadrado de 512 px (la web pide
// recortar antes de subir; aquí se asegura aunque llegue otra cosa) y sin
// metadatos de la foto (GPS, cámara…).
const AVATAR_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const AVATAR_SIZE = 512;
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, AVATAR_MIMES.has(file.mimetype)),
});
const avatarLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Has cambiado la foto muchas veces seguidas. Espera 15 minutos.' }
});
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, _file, cb) => cb(null, `upload-${crypto.randomUUID()}.zip`),
  }),
  limits: { fileSize: 300 * 1024 * 1024, files: 1 },
});
// requireAdminKey como middleware, para comprobar ANTES de que multer escriba.
const requireAdminKeyMw = (req: any, res: any, next: any) => {
  if (requireAdminKey(req, res)) next();
};

app.post('/api/upload/avatar', requireAuth, avatarLimiter, avatarUpload.single('avatar'), async (req: any, res: any) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'Sube una imagen JPG, PNG o WebP de máximo 5 MB' });

    let webp: Buffer;
    try {
      ({ data: webp } = await processImage(file.buffer, {
        width: AVATAR_SIZE, height: AVATAR_SIZE, fit: 'cover', quality: 85, formats: ['jpeg', 'png', 'webp'],
      }));
    } catch (err) {
      if (err instanceof ImageRejected) {
        return res.status(400).json({ error: 'No hemos podido leer la imagen. Prueba con otra en JPG, PNG o WebP.' });
      }
      console.error('[UPLOAD AVATAR]', (err as Error).message);
      return res.status(503).json({ error: 'Ahora mismo no podemos procesar fotos. Inténtalo en unos minutos.' });
    }
    const filename = `avatar-${crypto.randomUUID()}.webp`;
    await fs.promises.writeFile(path.join(uploadDir, filename), webp);

    const url = `/uploads/${filename}`;
    // Siempre el avatar del usuario autenticado, nunca un userId del body.
    const prev = await db.execute(sql`SELECT avatar_url FROM users WHERE id = ${req.user.user_id}`);
    await db.execute(sql`
      UPDATE users
      SET avatar_url = ${url}
      WHERE id = ${req.user.user_id}
    `);
    // La foto anterior ya no la usa nadie: fuera del disco.
    const old = String((prev.rows[0] as any)?.avatar_url || '').match(/^\/uploads\/(avatar-[\w-]+\.(?:webp|png|jpe?g))$/);
    if (old) fs.promises.unlink(path.join(uploadDir, old[1])).catch(() => {});

    return res.json({ success: true, url });
  } catch (err: any) {
    console.error('[UPLOAD ERROR]:', err);
    return res.status(500).json({ error: err.message });
  }
});

// Admin-only: upload the Bihr catalog CSV zip and extract it to
// /app/server/catalog-csv/. Used to recover after container restarts when
// the CSV dir is not on a persistent volume.
// Body: multipart/form-data with field "file" = cat-extended-full-*.zip
// Optional form field: "clean" = "1" to wipe the dir before extracting.
app.post(
  '/api/admin/upload-csv-zip',
  requireAdminKeyMw,
  upload.single('file'),
  async (req: any, res: any) => {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No se ha subido ningún archivo (campo "file")' });
    if (!/\.zip$/i.test(file.originalname)) {
      try { fs.unlinkSync(file.path); } catch {}
      return res.status(400).json({ error: 'El archivo debe ser un .zip' });
    }
    // El destino lo decide el servidor: con 'clean' activo, un csvDir arbitrario
    // permitiría borrar cualquier directorio escribible.
    const csvDir = resolveCsvDir();
    const shouldClean = req.body?.clean === '1' || req.body?.clean === 'true';

    try {
      // Make sure the target dir exists and is writable by the backend user.
      // Older images may not have /app/server/catalog-csv pre-created.
      try {
        fs.mkdirSync(csvDir, { recursive: true });
        // The container runs as the `backend` user; only /app/server/uploads and
        // /app/server/invoices are pre-chowned in the Dockerfile. If we can't
        // write to the requested dir, fall back to /app/server/uploads/catalog-csv.
        fs.accessSync(csvDir, fs.constants.W_OK);
      } catch (permErr) {
        const fallback = path.join(uploadDir, 'catalog-csv');
        console.warn(`[CSV UPLOAD] ${csvDir} not writable (${permErr.message}); using ${fallback}`);
        fs.mkdirSync(fallback, { recursive: true });
      }

      const finalDir = fs.existsSync(csvDir) && (() => {
        try { fs.accessSync(csvDir, fs.constants.W_OK); return true; } catch { return false; }
      })() ? csvDir : path.join(uploadDir, 'catalog-csv');

      if (shouldClean && fs.existsSync(finalDir)) {
        for (const f of fs.readdirSync(finalDir)) {
          try { fs.unlinkSync(path.join(finalDir, f)); } catch {}
        }
      }
      fs.mkdirSync(finalDir, { recursive: true });

      // Extract using `unzip` (already present in the alpine image since curl).
      const { execSync } = await import('node:child_process');
      execSync(`unzip -o -q '${file.path}' -d '${finalDir}'`, { stdio: 'inherit' });

      const csvCount = fs.existsSync(finalDir)
        ? fs.readdirSync(finalDir).filter((f) => f.endsWith('.csv')).length
        : 0;

      try { fs.unlinkSync(file.path); } catch {}

      console.log(`[CSV UPLOAD] extracted ${csvCount} csv files into ${finalDir}`);
      return res.json({
        success: true,
        csvDir: finalDir,
        csvCount,
        message: `Extraídos ${csvCount} CSVs en ${finalDir}`,
      });
    } catch (err: any) {
      console.error('[CSV UPLOAD ERROR]', err);
      try { fs.unlinkSync(file.path); } catch {}
      return res.status(500).json({ error: err.message || 'Error extrayendo el zip' });
    }
  },
);

// Admin debug endpoint: inspect catalog CSV presence, sample PartNumbers and DB SKUs.
// Helps diagnose why image regen reports "no image in catalog".
app.get('/api/admin/inspect-catalog', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  try {
    const dirUsed = resolveCsvDir();
    const candidates = [CSV_DIR_DEFAULT, CSV_DIR_FALLBACK];
    const dirs: Record<string, { exists: boolean; csvCount: number; sampleFiles: string[]; sampleHeaders: string[] | null; samplePartNumbers: string[] | null }> = {};
    for (const dir of candidates) {
      const entry: any = { exists: fs.existsSync(dir), csvCount: 0, sampleFiles: [], sampleHeaders: null, samplePartNumbers: null };
      if (entry.exists) {
        try {
          const all = fs.readdirSync(dir);
          const csvs = all.filter((f) => f.endsWith('.csv'));
          entry.csvCount = csvs.length;
          entry.sampleFiles = csvs.slice(0, 3);
          if (csvs.length > 0) {
            const first = csvs[0];
            const txt = fs.readFileSync(path.join(dir, first), 'utf-8');
            const firstLine = txt.split(/\r?\n/)[0] || '';
            entry.sampleHeaders = firstLine.split(',').slice(0, 8);
            const rows = txt.split(/\r?\n/).slice(1, 6);
            const pnIdx = entry.sampleHeaders.indexOf('PartNumber');
            if (pnIdx >= 0) {
              entry.samplePartNumbers = rows
                .map((r) => r.split(',')[pnIdx] || '')
                .filter(Boolean)
                .slice(0, 5);
            }
          }
        } catch (e: any) {
          entry.error = e.message;
        }
      }
      dirs[dir] = entry;
    }

    const sampleDb = await pool.query(
      `SELECT sku, supplier_code FROM products WHERE sku IS NOT NULL AND sku <> '' ORDER BY id LIMIT 5`,
    );
    const missingCount = await pool.query(
      `SELECT COUNT(*)::int AS total FROM products WHERE (images IS NULL OR images::text = '[]') AND sku IS NOT NULL AND sku <> ''`,
    );

    // Check whether /app/server/uploads/optimized is on a persistent volume.
    // If the container was just rebuilt and this dir already has thousands of
    // files, then uploads IS persistent; if it's empty, it isn't.
    const optimizedDir = path.join(uploadDir, 'optimized');
    let optimizedStats: any = { exists: false };
    try {
      if (fs.existsSync(optimizedDir)) {
        const files = fs.readdirSync(optimizedDir);
        optimizedStats = { exists: true, fileCount: files.length, sample: files.slice(0, 3) };
      }
    } catch (e: any) {
      optimizedStats = { exists: false, error: e.message };
    }

    return res.json({
      success: true,
      dirUsed,
      dirs,
      uploadDir,
      optimizedStats,
      dbSample: sampleDb.rows,
      dbMissing: missingCount.rows[0]?.total ?? 0,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Debug: return products whose SKU does NOT match any catalog PartNumber
// (helps explain why image regen reports so many "no image in catalog").
app.get('/api/admin/debug-sku-mismatch', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  try {
    const csvDir = resolveCsvDir();
    const map = new Set<string>();
    if (fs.existsSync(csvDir)) {
      for (const file of fs.readdirSync(csvDir).filter((f) => f.endsWith('.csv'))) {
        const txt = fs.readFileSync(path.join(csvDir, file), 'utf-8');
        const lines = txt.split(/\r?\n/);
        const header = (lines[0] || '').split(',');
        const pnIdx = header.indexOf('PartNumber');
        const supIdx = header.indexOf('SupplierProductCode');
        for (let i = 1; i < lines.length; i++) {
          const line = lines[i];
          // Use a tiny CSV splitter for the PartNumber/SupplierProductCode cells
          // (they're never quoted with commas in the catalog).
          let depth = 0, cell = '', cells: string[] = [];
          for (const ch of line + ',') {
            if (ch === '"') depth = 1 - depth;
            else if (ch === ',' && depth === 0) { cells.push(cell); cell = ''; }
            else cell += ch;
          }
          if (pnIdx >= 0 && cells[pnIdx]) map.add(cells[pnIdx].trim());
          if (supIdx >= 0 && cells[supIdx]) map.add(cells[supIdx].trim());
        }
      }
    }

    const sample = await pool.query(
      `SELECT id, sku, supplier_code, name, LENGTH(sku) AS sku_len
       FROM products
       WHERE (images IS NULL OR images::text = '[]')
         AND sku IS NOT NULL AND sku <> ''
       ORDER BY id LIMIT 20`,
    );
    const matched = sample.rows.filter((r: any) => map.has(r.sku) || map.has(r.supplier_code));
    const unmatched = sample.rows.filter((r: any) => !map.has(r.sku) && !map.has(r.supplier_code));

    const dbSkus = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE sku IS NULL OR sku = '')::int AS empty_sku,
              COUNT(*) FILTER (WHERE sku ~ '^[0-9]+$')::int AS numeric_only,
              COUNT(*) FILTER (WHERE LENGTH(sku) < 5)::int AS short_sku
       FROM products WHERE (images IS NULL OR images::text = '[]')`,
    );

    return res.json({
      success: true,
      catalogMapSize: map.size,
      sampleSize: sample.rows.length,
      matchedCount: matched.length,
      unmatchedCount: unmatched.length,
      sampleMatched: matched.slice(0, 5),
      sampleUnmatched: unmatched.slice(0, 5),
      dbSkuStats: dbSkus.rows[0],
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Trace a single product's image resolution: what URL the downloader would
// try, and whether it actually returns 200 from Bihr. Helps debug the
// success=0 / failed=104k problem without SSH'ing into the container.
app.get('/api/admin/trace-image', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  try {
    const productId = Number(req.query.productId);
    if (!productId) return res.status(400).json({ error: 'productId is required' });

    const prod = await pool.query(
      `SELECT id, sku, supplier_code, name, images FROM products WHERE id = $1`,
      [productId],
    );
    if (prod.rows.length === 0) return res.status(404).json({ error: 'product not found' });
    const p = prod.rows[0];

    // Build the downloader's catalog map (only rows with non-empty Picture1).
    // IMPORTANT: use a multi-line-aware CSV parser. CSVs have quoted cells
    // (HtmlDescription, Description) containing newlines, so a naive
    // `text.split(/\r?\n/)` followed by per-line comma split produces
    // mis-aligned rows and drops most of the catalog.
    const csvDir = resolveCsvDir();
    const map = new Map<string, { url: string; source: string }>();
    if (fs.existsSync(csvDir)) {
      for (const file of fs.readdirSync(csvDir).filter((f: string) => f.endsWith('.csv'))) {
        const txt = fs.readFileSync(path.join(csvDir, file), 'utf-8');
        const rows = parseCsvText(txt);
        if (rows.length < 2) continue;
        const header = rows[0];
        const partIdx = header.indexOf('PartNumber');
        const picIdx = header.indexOf('Picture1');
        const supIdx = header.indexOf('SupplierProductCode');
        if (partIdx === -1 || picIdx === -1) continue;
        for (let i = 1; i < rows.length; i++) {
          const r = rows[i];
          const part = (r[partIdx] || '').trim();
          const pic = (r[picIdx] || '').trim();
          const sup = supIdx !== -1 ? (r[supIdx] || '').trim() : '';
          if (part && pic && !map.has(part)) {
            map.set(part, { url: pic, source: `${file}:PartNumber` });
          }
          if (sup && pic && !map.has(sup)) {
            map.set(sup, { url: pic, source: `${file}:SupplierProductCode` });
          }
        }
      }
    }

    const bySku = p.sku ? map.get(p.sku) : null;
    const bySupplier = p.supplier_code ? map.get(p.supplier_code) : null;
    const picked = bySku || bySupplier;
    const trace: any = {
      productId,
      sku: p.sku,
      supplier_code: p.supplier_code,
      mapSize: map.size,
      mapHasSku: !!bySku,
      mapHasSupplier: !!bySupplier,
      pickedSource: picked?.source ?? null,
      pickedUrlPrefix: picked ? picked.url.slice(0, 140) : null,
    };

    if (picked) {
      const headers = {
        Accept: 'image/avif,image/webp,image/jpeg,image/png,image/*',
        'User-Agent': 'EscapesYMas-Bihr-Image-Downloader/3.0',
      };
      try {
        const r = await fetch(picked.url, {
          headers,
          redirect: 'follow',
          signal: AbortSignal.timeout(20_000),
        });
        trace.fetchStatus = r.status;
        trace.fetchContentType = r.headers.get('content-type');
        const buf = Buffer.from(await r.arrayBuffer());
        trace.fetchSize = buf.length;
        trace.fetchIsJpeg = buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8;
      } catch (err: any) {
        trace.fetchError = err.message;
      }

      // Try the authenticated Bihr API endpoint as a fallback.
      // Historical scripts (regenerate_images.py) used:
      //   GET https://api.bihr.net/api/v2.1/Products/Image/{product_code}
      //   Authorization: Bearer <token from /Authentication/Token>
      // The catalog URLs from api.mybihr.com may be invalid/expired.
      try {
        const bihrBase = process.env.BIHR_API_BASE || 'https://api.bihr.net';
        const bihrUser = process.env.BIHR_USERNAME || '';
        const bihrKey = process.env.BIHR_MACKEY || '';
        if (bihrUser && bihrKey) {
          const tokenResp = await fetch(`${bihrBase}/api/v2.1/Authentication/Token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ UserName: bihrUser, PassWord: bihrKey }).toString(),
            signal: AbortSignal.timeout(15_000),
          });
          if (tokenResp.ok) {
            const tj = await tokenResp.json() as any;
            const token = tj.access_token;
            trace.authTokenObtained = true;
            trace.authTokenExpiresIn = tj.expires_in;
            const candidates: string[] = [];
            if (p.sku) candidates.push(`${bihrBase}/api/v2.1/Products/Image/${encodeURIComponent(p.sku)}`);
            if (p.supplier_code && p.supplier_code !== p.sku) {
              candidates.push(`${bihrBase}/api/v2.1/Products/Image/${encodeURIComponent(p.supplier_code)}`);
            }
            trace.authResults = [];
            for (const u of candidates) {
              try {
                const ar = await fetch(u, {
                  headers: { Authorization: `Bearer ${token}` },
                  signal: AbortSignal.timeout(15_000),
                });
                const ab = Buffer.from(await ar.arrayBuffer());
                trace.authResults.push({
                  url: u,
                  status: ar.status,
                  contentType: ar.headers.get('content-type'),
                  size: ab.length,
                  isJpeg: ab.length > 4 && ab[0] === 0xff && ab[1] === 0xd8,
                });
              } catch (e: any) {
                trace.authResults.push({ url: u, error: e.message });
              }
            }
          } else {
            trace.authTokenError = `${tokenResp.status}: ${(await tokenResp.text()).slice(0, 200)}`;
          }
        } else {
          trace.authTokenMissing = 'BIHR_USERNAME/BIHR_MACKEY not set';
        }
      } catch (err: any) {
        trace.authError = err.message;
      }
    }

    return res.json(trace);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ================================================================
// SISTEMA DE CACHÉ EN MEMORIA (SWR - Stale While Revalidate)
app.get('/api/admin/image-regen-state', async (_req: any, res: any) => {
  if (!requireAdminKey(_req, res)) return;
  try {
    const r = await pool.query('SELECT * FROM image_regen_state WHERE id = 1');
    res.json(r.rows[0] || null);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/image-downloader-log', async (_req: any, res: any) => {
  if (!requireAdminKey(_req, res)) return;
  try {
    const path = '/app/server/uploads/image-dl-v5.log';
    if (!fs.existsSync(path)) return res.json({ exists: false, content: '' });
    const stat = fs.statSync(path);
    // Tail last 200KB
    const maxBytes = 200 * 1024;
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(path, 'r');
    const len = stat.size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    res.json({
      exists: true,
      sizeBytes: stat.size,
      truncated: stat.size > maxBytes,
      content: buf.toString('utf-8'),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/uploads-listing', async (_req: any, res: any) => {
  if (!requireAdminKey(_req, res)) return;
  try {
    const dir = '/app/server/uploads';
    const exists = fs.existsSync(dir);
    if (!exists) return res.json({ exists: false, dir, files: [], error: 'uploads dir missing' });
    const files = fs.readdirSync(dir, { withFileTypes: true }).map((d) => ({
      name: d.name,
      isFile: d.isFile(),
      isDir: d.isDirectory(),
      size: d.isFile() ? fs.statSync(path.join(dir, d.name)).size : null,
    }));
    let stat: { uid: number; gid: number; mode: string } | null = null;
    try {
      const s = fs.statSync(dir);
      stat = { uid: s.uid, gid: s.gid, mode: '0' + (s.mode & 0o777).toString(8) };
    } catch {}
    res.json({ exists: true, dir, files, stat, cwd: process.cwd() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/image-downloader-log-self', async (_req: any, res: any) => {
  if (!requireAdminKey(_req, res)) return;
  try {
    const path = '/app/server/uploads/image-dl-v5-self.log';
    if (!fs.existsSync(path)) return res.json({ exists: false, content: '' });
    const stat = fs.statSync(path);
    const maxBytes = 200 * 1024;
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(path, 'r');
    const len = stat.size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    res.json({ exists: true, sizeBytes: stat.size, truncated: stat.size > maxBytes, content: buf.toString('utf-8') });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
interface CacheEntry<T> {
  data: T;
  expiresAt: number;
  staleAt: number;
}

class SWRMemoryCache {
  private cache = new Map<string, CacheEntry<any>>();
  private maxEntries = 1000;

  public get<T>(key: string): { data: T; isStale: boolean } | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (now > entry.staleAt) {
      this.cache.delete(key);
      return null;
    }
    return {
      data: entry.data,
      isStale: now > entry.expiresAt
    };
  }

  public set(key: string, data: any, ttlSeconds: number, staleGraceSeconds: number): void {
    if (this.cache.size >= this.maxEntries) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey) this.cache.delete(firstKey);
    }
    const now = Date.now();
    this.cache.set(key, {
      data,
      expiresAt: now + (ttlSeconds * 1000),
      staleAt: now + ((ttlSeconds + staleGraceSeconds) * 1000)
    });
  }

  public invalidatePattern(pattern: string): void {
    for (const key of this.cache.keys()) {
      if (key.includes(pattern)) {
        this.cache.delete(key);
      }
    }
  }
}

const swrCache = new SWRMemoryCache();

async function executeSWR<T>(
  key: string,
  fetchFn: () => Promise<T>,
  ttlSeconds: number,
  staleGraceSeconds: number
): Promise<T> {
  const cached = swrCache.get<T>(key);

  if (cached) {
    if (cached.isStale) {
      fetchFn()
        .then(freshData => {
          swrCache.set(key, freshData, ttlSeconds, staleGraceSeconds);
        })
        .catch(err => {
          console.error(`[SWR] Background fetch failed for key ${key}:`, err);
        });
    }
    return cached.data;
  }

  const freshData = await fetchFn();
  swrCache.set(key, freshData, ttlSeconds, staleGraceSeconds);
  return freshData;
}


// ================================================================
// HELPERS DE SEGURIDAD
// ================================================================
function sanitizeString(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function buildInClause<T extends string | number>(values: T[]): SQL {
  if (values.length === 0) return sql`1=0`;
  if (values.length === 1) return sql`${values[0]}`;
  return sql.join(values.map(v => sql`${v}`), sql`, `);
}

function sanitizeLike(str: string): string {
  return sanitizeString(str).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function parseIntSafe(value: any): number | null {
  const parsed = parseInt(value);
  return isNaN(parsed) ? null : parsed;
}

function isLegacyPasswordHash(hash: string): boolean {
  return /^[a-f0-9]{64}$/i.test(hash);
}

async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!hash) return false;
  if (isLegacyPasswordHash(hash)) {
    const legacyHash = crypto.createHash('sha256').update(password).digest('hex');
    return legacyHash === hash;
  }
  return bcrypt.compare(password, hash);
}

// JWT helpers (generateJWT, verifyJWT, authenticateRequest) live in utils.ts
// as the single source of truth. This file used to ship its own copies with
// hardcoded fallback secrets — they have been removed to eliminate a critical
// auth-bypass class (see audit 2026-08-15, finding #4).
import {
  generateJWT,
  verifyJWT,
  authenticateRequest,
  requireAuth,
  requireAdmin,
} from './utils.js';

function setAuthCookie(res: any, token: string) {
  res.cookie('eym_jwt', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

function clearAuthCookie(res: any) {
  res.cookie('eym_jwt', '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 0,
    path: '/',
  });
}

// ================================================================
// HEALTH CHECK
// ================================================================
// Público y mínimo (lo usa el healthcheck de Docker): el estado de la base de datos va en /api/health/diag.
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Diagnostic endpoint: shows env state without exposing secrets.
app.get('/api/health/diag', requireAdmin, async (_req, res) => {
  let dbStatus = 'disconnected';
  let dbLatencyMs = 0;
  try {
    const start = Date.now();
    await pool.query('SELECT 1');
    dbLatencyMs = Date.now() - start;
    dbStatus = 'connected';
  } catch (e) {
    dbStatus = 'error';
  }

  // Audit 2026-08-15, finding #52: this endpoint used to expose
  // `ADMIN_KEY_starts`, `ADMIN_KEY_matches_expected`, etc. — which let an
  // unauthenticated attacker confirm whether the bundled default
  // `escapes-admin-sync-key-2026-change-me` was still in use. Now it returns
  // only booleans, never the value or any prefix.
  res.json({
    ok: true,
    db: dbStatus,
    dbLatencyMs,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      PORT: process.env.PORT,
      ADMIN_KEY_set: !!process.env.ADMIN_KEY,
      REDIS_URL_set: !!process.env.REDIS_URL,
      DATABASE_URL_set: !!process.env.DATABASE_URL,
      BIHR_USERNAME_set: !!process.env.BIHR_USERNAME,
    },
    cwd: process.cwd(),
    pid: process.pid,
    uptimeSec: process.uptime(),
  });
});

// Solo administradores: cada llamada consulta Stripe en vivo y revela el modo (live/test).
app.get('/api/health/stripe', requireAdmin, async (_req: any, res: any) => {
  try {
    if (!stripeLiveKey) {
      return res.status(503).json({
        stripe: 'not_configured',
        message: 'STRIPE_SECRET_KEY no está configurada en .env del servidor',
        action: 'Configurar STRIPE_SECRET_KEY y reiniciar el proceso',
      });
    }
    const balance = await stripeLive.balance.retrieve();
    res.json({
      stripe: 'ok',
      mode: stripeLiveKey.startsWith('sk_live_') ? 'live' : stripeLiveKey.startsWith('sk_test_') ? 'test' : 'unknown',
      livemode: balance.livemode,
      currency: balance.available?.[0]?.currency || 'unknown',
      timestamp: new Date().toISOString(),
    });
  } catch (e: any) {
    const msg = e?.message || 'Unknown error';
    const isExpired = msg.includes('Expired API Key');
    const isInvalid = msg.includes('Invalid API Key');
    res.status(isExpired || isInvalid ? 503 : 500).json({
      stripe: isExpired ? 'expired' : isInvalid ? 'invalid' : 'error',
      mode: stripeLiveKey?.startsWith('sk_live_') ? 'live' : stripeLiveKey?.startsWith('sk_test_') ? 'test' : 'unknown',
      message: msg,
      action: isExpired
        ? 'Renovar la clave en https://dashboard.stripe.com/apikeys y actualizar STRIPE_SECRET_KEY en ecosystem.config.cjs'
        : isInvalid
        ? 'Verificar que STRIPE_SECRET_KEY es correcta en ecosystem.config.cjs'
        : 'Revisar logs del backend para más detalles',
      requires_admin_action: true,
      timestamp: new Date().toISOString(),
    });
  }
});

// ================================================================
// IMAGE PROXY (Cloudflare-bypass for catalog images)
// El CDN Bihr bloquea con 403 a navegadores de usuarios finales.
// El VPS sí tiene acceso. Cacheamos en disco + optimizamos en el procesador aislado.
// ================================================================
const IMAGE_PROXY_CACHE_DIR = path.join(os.tmpdir(), 'image-proxy-cache');
if (!fs.existsSync(IMAGE_PROXY_CACHE_DIR)) {
  fs.mkdirSync(IMAGE_PROXY_CACHE_DIR, { recursive: true });
}

const imageProxyCache = new Map<string, { buffer: Buffer; contentType: string; expiresAt: number }>();
const IMAGE_PROXY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 días
const IMAGE_PROXY_MAX_ENTRIES = 5000;
const ALLOWED_IMAGE_HOSTS = ['api.mybihr.com', 'bihr.net', 'cdn.mybihr.com'];
const IMAGE_PROXY_MAX_BYTES = 15 * 1024 * 1024;

/** SVG «Imagen no disponible» para que la web no muestre una imagen rota. */
function imagePlaceholder(res: any, width: number, reason: string) {
  res.set('Content-Type', 'image/svg+xml');
  res.set('Cache-Control', 'public, max-age=3600');
  res.set('X-Image-Proxy', `PLACEHOLDER-${reason}`);
  return res.end(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}" viewBox="0 0 ${width} ${width}">` +
    `<rect width="100%" height="100%" fill="#1a1a1a"/>` +
    `<text x="50%" y="50%" text-anchor="middle" dy=".3em" fill="#666" font-family="monospace" font-size="14">Imagen no disponible</text>` +
    `</svg>`
  ));
}
const ALLOWED_SIZES = new Set([200, 400, 600, 800]);

function diskPathFor(rawUrl: string, width: number): string {
  const hash = crypto.createHash('sha1').update(rawUrl).digest('hex');
  const subdir = hash.slice(0, 2);
  const dir = path.join(IMAGE_PROXY_CACHE_DIR, subdir);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${hash}-${width}.webp`);
}

app.get('/api/image-proxy', heavyPublicLimiter, async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '');
    if (!rawUrl) return res.status(400).json({ error: 'Missing url param' });

    let parsed: URL;
    try { parsed = new URL(rawUrl); } catch { return res.status(400).json({ error: 'Invalid url' }); }
    if (!ALLOWED_IMAGE_HOSTS.includes(parsed.hostname)) {
      return res.status(400).json({ error: 'Host not allowed' });
    }

    const width = Math.max(100, Math.min(1600, parseInt(String(req.query.w || '400'), 10) || 400));
    const cacheKey = `${width}|${rawUrl}`;
    const diskFile = diskPathFor(rawUrl, width);

    // 1) Disco: archivo ya optimizado
    try {
      if (fs.existsSync(diskFile)) {
        const buf = fs.readFileSync(diskFile);
        res.set('Content-Type', 'image/webp');
        res.set('Cache-Control', 'public, max-age=2592000, immutable');
        res.set('X-Image-Proxy', 'DISK-HIT');
        return res.end(buf);
      }
    } catch {}

    // 2) Memoria: archivo recién optimizado
    const cached = imageProxyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.set('Content-Type', cached.contentType);
      res.set('Cache-Control', 'public, max-age=2592000, immutable');
      res.set('X-Image-Proxy', 'MEM-HIT');
      return res.end(cached.buffer);
    }

    // 3) Upstream
    const upstream = await fetch(rawUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; EscapesYMas/1.0; +https://escapesymas.com)',
        'Accept': 'image/jpeg,image/png,image/webp,image/*',
      },
    });

    if (!upstream.ok) {
      console.warn(`[image-proxy] upstream ${upstream.status} for ${rawUrl.substring(0, 80)}`);
      return imagePlaceholder(res, width, 'UPSTREAM');
    }
    if (Number(upstream.headers.get('content-length') || 0) > IMAGE_PROXY_MAX_BYTES) {
      return imagePlaceholder(res, width, 'TOO-LARGE');
    }

    const ab = await upstream.arrayBuffer();
    if (ab.byteLength > IMAGE_PROXY_MAX_BYTES) return imagePlaceholder(res, width, 'TOO-LARGE');
    const originalBuffer = Buffer.from(ab);
    // Lo que no sea una imagen de verdad (HTML de error, otro formato…) no se reenvía.
    const originalType = detectImageType(originalBuffer);
    if (!originalType || originalType === 'heif') return imagePlaceholder(res, width, 'NOT-IMAGE');

    // Se abre en el procesador aislado (lib/image-sandbox.ts), nunca en este proceso.
    let optimized: Buffer;
    try {
      ({ data: optimized } = await processImage(originalBuffer, {
        width, fit: 'inside', quality: 80, formats: ['jpeg', 'png', 'webp', 'gif'],
      }));
    } catch (err: any) {
      if (err instanceof ImageRejected) return imagePlaceholder(res, width, 'INVALID');
      // Procesador caído: la original va tal cual (la decodifica el navegador) y no
      // se guarda, para optimizarla en la próxima visita.
      console.error('[image-proxy] procesador no disponible, se sirve la original:', err.message);
      res.set('Content-Type', IMAGE_MIME[originalType]);
      res.set('Cache-Control', 'public, max-age=3600');
      res.set('X-Image-Proxy', 'ORIGINAL');
      return res.end(originalBuffer);
    }

    // Persistir en disco (fire & forget)
    fs.promises.writeFile(diskFile, optimized).catch(() => {});

    // Cache memoria
    if (imageProxyCache.size > IMAGE_PROXY_MAX_ENTRIES) imageProxyCache.clear();
    imageProxyCache.set(cacheKey, {
      buffer: optimized,
      contentType: 'image/webp',
      expiresAt: Date.now() + IMAGE_PROXY_TTL_MS,
    });

    res.set('Content-Type', 'image/webp');
    res.set('Cache-Control', 'public, max-age=2592000, immutable');
    res.set('X-Image-Proxy', 'MISS');
    res.end(optimized);
  } catch (err: any) {
    console.error('[image-proxy] error:', err.message);
    res.status(502).json({ error: 'Proxy error' });
  }
});

app.post('/api/bihr/sync-catalog', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  const { catalogType } = req.body;
  try {
    syncBihrCatalog(catalogType || 'HardPart')
      .then(async success => {
        console.log(`[BIHR SYNC BACKGROUND]: Sincronización finalizada con éxito: ${success}`);
        // Bust catalog caches after the background sync finishes: imports
        // upsert products/categories and pricing, so every cached page that
        // serves from them must be invalidated once the run is done.
        await cacheBust('cache:products');
        await cacheBust('cache:categories');
        await cacheBust('cache:filters');
      })
      .catch(err => {
        console.error('[BIHR SYNC BACKGROUND ERROR]:', err);
      });

    res.json({
      success: true,
      message: 'Sincronización iniciada en segundo plano. Puedes monitorear el progreso en el panel.'
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Error al iniciar la sincronización', details: error.message });
  }
});

// Image downloader v2 child process state (declared early so it can be
// referenced by /api/bihr/sync-status above and by the v2 endpoints below).
let imageDownloaderChild: ReturnType<typeof spawn> | null = null;
let imageDownloaderPid: number | null = null;

function isImageDownloaderRunning(): boolean {
  return imageDownloaderChild !== null && imageDownloaderChild.exitCode === null;
}

app.get('/api/bihr/sync-status', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  try {
    // 1. Leer estado de imágenes desde PostgreSQL (migrado de /tmp/image_regen_state.json)
    let imageStats: any = null;
    try {
      const stateResult = await pool.query('SELECT * FROM image_regen_state WHERE id = 1');
      if (stateResult.rows.length > 0) {
        imageStats = stateResult.rows[0];
      }
    } catch (e) {
      // Fallback a fichero legacy si existe
      const imageStateFile = '/tmp/image_regen_state.json';
      if (fs.existsSync(imageStateFile)) {
        try {
          imageStats = JSON.parse(fs.readFileSync(imageStateFile, 'utf-8'));
        } catch {} 
      }
    }

    // 2. Leer estado de catálogo
    let catalogStats: any = null;
    const catalogStateFile = '/tmp/catalog_sync_state.json';
    if (fs.existsSync(catalogStateFile)) {
      try {
        catalogStats = JSON.parse(fs.readFileSync(catalogStateFile, 'utf-8'));
      } catch (e) {}
    }

    // 3. Comprobar si el child process del image_downloader v2 está activo.
    //    (PM2 no se usa en el contenedor de producción; el script se lanza
    //    como child process desde /api/bihr/sync-images-v2/start.)
    const imageDownloaderRunning = isImageDownloaderRunning();
    const pm2Status = imageDownloaderRunning ? 'online' : 'stopped';

    res.json({
      success: true,
      images: {
        ...(imageStats || { status: 'idle' }),
        pm2Status,
        running: imageDownloaderRunning,
        pid: imageDownloaderPid,
      },
      catalog: catalogStats || { status: 'idle' }
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Error al obtener estado de sincronización', details: error.message });
  }
});

app.post('/api/bihr/sync-images/control', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  const { action } = req.body;
  if (!['start', 'stop', 'restart'].includes(action)) {
    return res.status(400).json({ error: 'Acción no válida. Use: start, stop o restart' });
  }

  try {
    // Comprobar si el proceso está registrado en PM2
    let exists = false;
    try {
      const { stdout } = await execPromise('pm2 jlist');
      const pm2List = JSON.parse(stdout);
      exists = pm2List.some((p: any) => p.name === 'image_downloader');
    } catch (e) {}

    let command = '';
    if (action === 'start') {
      if (exists) {
        command = 'pm2 start image_downloader';
      } else {
        // Registrar e iniciar si no existe
        const scriptPath = path.join(process.cwd(), 'scripts', 'download_images_from_zip.py');
        command = `pm2 start "${scriptPath}" --name image_downloader --interpreter python3 -- --zip /tmp/bihr_catalog.zip --delay 0.3`;
      }
    } else if (action === 'stop') {
      command = 'pm2 stop image_downloader';
    } else if (action === 'restart') {
      command = 'pm2 restart image_downloader';
    }

    console.log(`[BIHR CONTROL]: Ejecutando comando: ${command}`);
    const { stdout } = await execPromise(command);
    res.json({ success: true, message: `Acción ${action} ejecutada correctamente`, output: stdout });
  } catch (error: any) {
    res.status(500).json({ error: `Fallo al ejecutar acción ${action} de imágenes`, details: error.message });
  }
});

// Estado del downloader de imágenes Andreani (lee BD + PM2)
app.get('/api/andreani/sync-images/status', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  try {
    let imageDownloaderRunning = false;
    let pm2Status = 'stopped';
    try {
      // Timeout 3s para evitar cuelgues si PM2 daemon no responde
      const proc = await Promise.race([
        execPromise('pm2 jlist'),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('pm2 timeout')), 3000)),
      ]).then(r => r.stdout).catch(() => '[]');
      const pm2List = JSON.parse(proc);
      const p = pm2List.find((x: any) => x.name === 'image_downloader_andreani');
      if (p) {
        pm2Status = p.pm2_env?.status || 'stopped';
        imageDownloaderRunning = pm2Status === 'online';
      }
    } catch (e) {
      // PM2 no disponible en local dev — no es error
    }
    res.json({ success: true, running: imageDownloaderRunning, pm2Status });
  } catch (error: any) {
    res.status(500).json({ error: 'Error al obtener estado Andreani', details: error.message });
  }
});

app.post('/api/andreani/sync-images/control', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  const { action } = req.body;
  if (!['start', 'stop', 'restart'].includes(action)) {
    return res.status(400).json({ error: 'Acción no válida. Use: start, stop o restart' });
  }

  try {
    let exists = false;
    try {
      const out = await Promise.race([
        execPromise('pm2 jlist'),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('pm2 timeout')), 3000)),
      ]).then(r => r.stdout).catch(() => '[]');
      const pm2List = JSON.parse(out);
      exists = pm2List.some((p: any) => p.name === 'image_downloader_andreani');
    } catch (e) {}

    let command = '';
    if (action === 'start') {
      if (exists) {
        command = 'pm2 start image_downloader_andreani';
      } else {
        const scriptPath = path.join(process.cwd(), 'scripts', 'download_images_andreani.ts');
        command = `pm2 start "${scriptPath}" --name image_downloader_andreani --interpreter "npx" --interpreter-args "tsx"`;
      }
    } else if (action === 'stop') {
      command = 'pm2 stop image_downloader_andreani';
    } else if (action === 'restart') {
      command = 'pm2 restart image_downloader_andreani';
    }

    console.log(`[ANDREANI CONTROL]: Ejecutando comando: ${command}`);
    const { stdout } = await execPromise(command);
    res.json({ success: true, message: `Acción ${action} ejecutada correctamente`, output: stdout });
  } catch (error: any) {
    res.status(500).json({ error: `Fallo al ejecutar acción ${action} de imágenes Andreani`, details: error.message });
  }
});

// ---------------------------------------------------------------------------
// Image downloader v2 (download-missing-images.ts)
// Spawns the script as a child process. The script writes progress to the
// `image_regen_state` table, which is read by `/api/bihr/sync-status`.
// (State declarations are above the /api/bihr/sync-status endpoint so it can
// reference them.)
// ---------------------------------------------------------------------------
app.post('/api/bihr/sync-images-v2/start', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  if (isImageDownloaderRunning()) {
    return res.status(409).json({ error: 'El descargador ya está en ejecución', running: true });
  }

  const batch = Number(req.body?.batch) || 50;
  const concurrency = Number(req.body?.concurrency) || 8;
  const dryRun = req.body?.dryRun === true;

  const scriptPath = path.join(process.cwd(), 'scripts', 'download-missing-images.ts');
  if (!fs.existsSync(scriptPath)) {
    return res.status(500).json({ error: `Script no encontrado: ${scriptPath}` });
  }

  const args = [scriptPath, `--batch=${batch}`, `--concurrency=${concurrency}`];
  if (dryRun) args.push('--dry-run');

  console.log(`[IMAGE DOWNLOADER V2] spawn: npx tsx ${args.join(' ')}`);
  const child = spawn('npx', ['tsx', ...args], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  imageDownloaderChild = child;
  imageDownloaderPid = child.pid ?? null;

  child.stdout.on('data', (chunk: Buffer) => {
    process.stdout.write(`[IMAGE-DL] ${chunk}`);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(`[IMAGE-DL] ${chunk}`);
  });

  child.on('exit', (code, signal) => {
    console.log(`[IMAGE DOWNLOADER V2] exited code=${code} signal=${signal}`);
    if (imageDownloaderChild === child) {
      imageDownloaderChild = null;
      imageDownloaderPid = null;
    }
    if (code !== 0 && code !== null) {
      pool.query(
        `UPDATE image_regen_state SET status='failed', updated_at=NOW() WHERE id=1`,
      ).catch((err) => console.error('[IMAGE DOWNLOADER V2] failed state update', err));
    }
  });

  res.json({
    success: true,
    message: 'Descargador de imágenes iniciado',
    pid: imageDownloaderPid,
    script: scriptPath,
  });
});

app.post('/api/bihr/sync-images-v2/stop', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  if (!isImageDownloaderRunning()) {
    return res.status(404).json({ error: 'El descargador no está en ejecución', running: false });
  }
  try {
    imageDownloaderChild?.kill('SIGTERM');
    res.json({ success: true, message: 'Señal SIGTERM enviada al descargador' });
  } catch (error: any) {
    res.status(500).json({ error: 'Error al detener el descargador', details: error.message });
  }
});

app.get('/api/bihr/sync-images-v2/status', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  res.json({
    running: isImageDownloaderRunning(),
    pid: imageDownloaderPid,
  });
});

// ---------------------------------------------------------------------------
// Meilisearch reindex (admin-only, P2 #10)
// Pushes every published product into the Meilisearch index so the catalog
// search endpoint can serve typo-tolerant queries. The index name defaults to
// "products" and is overridable via MEILISEARCH_INDEX. Idempotent — safe to
// re-run; Meilisearch upserts by primary key.
// ---------------------------------------------------------------------------
app.post('/api/admin/reindex-search', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  try {
    const summary = await reindexMeilisearch();
    res.json(summary);
  } catch (err: any) {
    res.status(500).json({ error: 'Error al reindexar el buscador', details: err?.message || String(err) });
  }
});

app.get('/api/admin/reindex-search/status', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  res.json(lastReindexSummary() || { message: 'never run', enabled: isMeilisearchEnabled() });
});

// ---------------------------------------------------------------------------
// Image downloader v4 (download-images-from-csv.ts)
// Reads image URLs from the Bihr extended catalog (CSV files per brand).
// This is the richest data source (Picture1-6 columns, multi-image products).
// ---------------------------------------------------------------------------
// Primary CSV location lives inside /app/server/uploads, which is the persistent
// volume in Coolify. CSVs therefore survive container restarts.
const CSV_DIR_DEFAULT = '/app/server/uploads/catalog-csv';
// Legacy / fallback path (ephemeral). Kept as a search target in case some
// older deployment wrote CSVs there.
const CSV_DIR_FALLBACK = '/app/server/catalog-csv';

function resolveCsvDir(): string {
  for (const dir of [CSV_DIR_DEFAULT, CSV_DIR_FALLBACK]) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith('.csv'))) {
        return dir;
      }
    } catch {}
  }
  // No CSVs found anywhere — return the persistent location so the downloader
  // and the upload endpoint know where to write.
  return CSV_DIR_DEFAULT;
}

/** Parse a CSV that may contain multi-line quoted fields (Bihr catalog uses these
 * for HtmlDescription/Description). Returns array of rows (first row is header). */
function parseCsvText(text: string): string[][] {
  const rows: string[][] = [];
  let current: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        current.push(field);
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        current.push(field);
        field = '';
        if (current.some((v) => v !== '')) rows.push(current);
        current = [];
      } else {
        field += ch;
      }
    }
  }
  if (field !== '' || current.length > 0) {
    current.push(field);
    if (current.some((v) => v !== '')) rows.push(current);
  }
  return rows;
}

app.post('/api/bihr/sync-images-v4/start', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  if (isImageDownloaderRunning()) {
    return res.status(409).json({ error: 'El descargador ya está en ejecución', running: true });
  }

  const batch = Number(req.body?.batch) || 50;
  const concurrency = Number(req.body?.concurrency) || 8;
  const loopAll = req.body?.loopAll === true;
  const csvDir = String(req.body?.csvDir || resolveCsvDir());

  const scriptPath = path.join(process.cwd(), 'scripts', 'download-images-from-csv.ts');
  if (!fs.existsSync(scriptPath)) {
    return res.status(500).json({ error: `Script no encontrado: ${scriptPath}` });
  }
  if (!fs.existsSync(csvDir)) {
    return res.status(400).json({
      error: `No se encontró el directorio CSV en ${csvDir}. Sube los CSVs primero.`,
    });
  }

  const args = [scriptPath, `--batch=${batch}`, `--concurrency=${concurrency}`, `--csv-dir=${csvDir}`];
  if (loopAll) args.push('--all');

  console.log(`[IMAGE DOWNLOADER V4] spawn: npx tsx ${args.join(' ')}`);
  const child = spawn('npx', ['tsx', ...args], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  imageDownloaderChild = child;
  imageDownloaderPid = child.pid ?? null;

  child.stdout.on('data', (chunk: Buffer) => {
    process.stdout.write(`[IMAGE-DL] ${chunk}`);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(`[IMAGE-DL] ${chunk}`);
  });

  child.on('exit', (code, signal) => {
    console.log(`[IMAGE DOWNLOADER V4] exited code=${code} signal=${signal}`);
    if (imageDownloaderChild === child) {
      imageDownloaderChild = null;
      imageDownloaderPid = null;
    }
    if (code !== 0 && code !== null) {
      pool.query(
        `UPDATE image_regen_state SET status='failed', updated_at=NOW() WHERE id=1`,
      ).catch((err) => console.error('[IMAGE DOWNLOADER V4] failed state update', err));
    }
  });

  res.json({
    success: true,
    message: 'Descargador de imágenes v4 iniciado (catálogo CSV Bihr)',
    pid: imageDownloaderPid,
    script: scriptPath,
    csvDir,
  });
});

// Image downloader v5 — uses Bihr's per-brand AllPicturesZIP + HTTP Range to fetch
// images one at a time (no full zip download). See docs/BIHR_IMAGE_SOURCES.md.
app.post('/api/bihr/sync-images-v5/start', async (req: any, res: any) => {
  if (!requireAdminKey(req, res)) return;
  if (isImageDownloaderRunning()) {
    return res.status(409).json({ error: 'El descargador ya está en ejecución', running: true });
  }

  const batch = Number(req.body?.batch) || 50;
  const concurrency = Number(req.body?.concurrency) || 4;
  const loopAll = req.body?.loopAll === true;
  const recheckFiles = req.body?.recheckFiles === true;
  const csvDir = String(req.body?.csvDir || resolveCsvDir());

  const scriptPath = path.join(process.cwd(), 'scripts', 'download-images-from-zip.ts');
  if (!fs.existsSync(scriptPath)) {
    return res.status(500).json({ error: `Script no encontrado: ${scriptPath}` });
  }
  if (!fs.existsSync(csvDir)) {
    return res.status(400).json({
      error: `No se encontró el directorio CSV en ${csvDir}. Sube los CSVs primero.`,
    });
  }

  const args = [scriptPath, `--batch=${batch}`, `--concurrency=${concurrency}`, `--csv-dir=${csvDir}`];
  if (loopAll) args.push('--all');
  if (recheckFiles) args.push('--recheck-files');

  console.log(`[IMAGE DOWNLOADER V5] spawn: npx tsx ${args.join(' ')}`);
  // Tee child stdout/stderr to a file the admin can inspect via /api/admin/image-downloader-log.
  // Use /app/server/uploads (the persistent volume) instead of /tmp because the runtime
  // user can't write to /tmp in this container.
  const logPath = '/app/server/uploads/image-dl-v5.log';
  // Init log file with header so we can confirm the spawn code path ran.
  const initHeader = `[SPAWN ${new Date().toISOString()}] batch=${batch} concurrency=${concurrency} loopAll=${loopAll} csvDir=${csvDir}\n`;
  try {
    fs.writeFileSync(logPath, initHeader);
  } catch (e: any) {
    console.error('[V5 LOG INIT]', e?.message || e);
  }
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  // Use 'inherit' for stdio so output is captured reliably — Node pipes can lose data
  // when the consumer disconnects. With inherit, stdout/stderr go to the parent's
  // stdout/stderr directly, AND we tee to the log file via 'pipe' below.
  const child = spawn('npx', ['tsx', ...args], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  imageDownloaderChild = child;
  imageDownloaderPid = child.pid ?? null;

  child.stdout.on('data', (chunk: Buffer) => {
    process.stdout.write(`[IMAGE-DL] ${chunk}`);
    logStream.write(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(`[IMAGE-DL] ${chunk}`);
    logStream.write(chunk);
  });
  child.on('exit', () => {
    logStream.end();
    // Append an exit marker so we can detect when the log is current vs stale.
    try {
      fs.appendFileSync(logPath, `[EXIT ${new Date().toISOString()}]\n`);
    } catch {}
  });

  child.on('exit', (code, signal) => {
    console.log(`[IMAGE DOWNLOADER V5] exited code=${code} signal=${signal}`);
    if (imageDownloaderChild === child) {
      imageDownloaderChild = null;
      imageDownloaderPid = null;
    }
    if (code !== 0 && code !== null) {
      pool.query(
        `UPDATE image_regen_state SET status='failed', updated_at=NOW() WHERE id=1`,
      ).catch((err) => console.error('[IMAGE DOWNLOADER V5] failed state update', err));
    }
  });

  res.json({
    success: true,
    message: 'Descargador de imágenes v5 iniciado (Bihr AllPicturesZIP via Range)',
    pid: imageDownloaderPid,
    script: scriptPath,
    csvDir,
  });
});

let categoryMap: Record<number, { name: string; slug: string }> = {};
let categoryMapLoading = false;

async function initCategoryMap() {
  if (categoryMapLoading) return;
  categoryMapLoading = true;
  try {
    const res = await pool.query(
      `SELECT id, name, slug FROM categories WHERE status = 'active'`
    );
    const map: Record<number, { name: string; slug: string }> = {};
    for (const row of res.rows) {
      map[row.id] = { name: row.name, slug: row.slug };
    }
    categoryMap = map;
  } catch (err) {
    console.error('❌ Failed to load category map:', err);
  } finally {
    categoryMapLoading = false;
  }
}

// ================================================================
// VEHICLE DISCOVERY & COMPATIBILITY
// ================================================================
let catalog: any = null;
function getCatalog() {
  if (catalog) return catalog;

  let currentDir = process.cwd();
  try {
    if (typeof __dirname !== 'undefined') {
      currentDir = __dirname;
    } else if (import.meta && import.meta.url) {
      currentDir = path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // fallback process.cwd()
  }

  const candidates = [
    path.join(currentDir, 'moto_catalog.json'),
    path.join(currentDir, '..', 'moto_catalog.json'),
    path.join(process.cwd(), 'moto_catalog.json'),
    path.join(process.cwd(), 'escapes-backend', 'moto_catalog.json'),
    path.join(process.cwd(), 'server', 'moto_catalog.json'),
    '/app/server/moto_catalog.json',
  ];

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        catalog = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        console.log(`[CATALOG] Loaded moto_catalog.json from ${filePath}`);
        return catalog;
      }
    } catch (err: any) {
      console.warn(`[CATALOG] Failed to parse ${filePath}:`, err.message);
    }
  }

  console.warn('[CATALOG] moto_catalog.json not found in any candidate path. Returning empty hierarchy.');
  catalog = { hierarchy: {}, compatibility: {} };
  return catalog;
}

// ================================================================
// CATÁLOGO PÚBLICO (sin autenticación)
// ================================================================

// ═══════════════════════════════════════════════════════════════════════════════
// RATE LIMITING
// ═══════════════════════════════════════════════════════════════════════════════
const adminLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 15 * 60 * 1000,
  max: 6000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas acciones administrativas. Inténtalo más tarde.' }
});

const adminDestructiveLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas acciones destructivas. Espera una hora.' }
});

async function logAdminAction(req: any, action: string, details: Record<string, any> = {}) {
  try {
    const admin = authenticateRequest(req);
    const adminEmail = admin?.email || 'unknown';
    const adminId = admin?.user_id || null;
    const ip = req.clientIp || req.ip || req.connection?.remoteAddress || '';
    console.log(`[ADMIN AUDIT] ${new Date().toISOString()} action=${action} admin_email=${adminEmail} admin_id=${adminId} ip=${ip}`, JSON.stringify(details));
  } catch {
    // no-op
  }
}

const catalogLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas peticiones al catálogo. Inténtalo de nuevo.' }
});

import { chatHandler, chatHealthHandler } from './chatbot/index.js';
import { translateText, categoryTranslations, startCategoryTranslation, readCached, hashText } from './lib/content-translation.js';
import { runBulkPass } from './lib/content-translation-bulk.js';

const chatLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Has alcanzado el límite de mensajes del asistente. Espera 10 minutos.' }
});

const formsLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados envíos. Por favor, espera 15 minutos.' }
});

// Respuestas del cliente a los mensajes de su pedido: aparte de formsLimiter para que
// una conversación no le bloquee el formulario de contacto ni las garantías.
const orderMessageLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Has enviado muchos mensajes seguidos. Espera unos minutos.' }
});

// Validación de cupones: frena la búsqueda de códigos a base de probar.
const couponLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos con cupones. Espera 15 minutos.' }
});

const authLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos. Por favor, espera 15 minutos.' }
});


// ================================================================
// FILTER OPTIONS
// ================================================================
const FILTER_ATTR_KEYS = new Set([
  'Talla', 'Color',
  'Estilo de casco', 'Tipo de cierre', 'Modelo de casco',
  'Estilo de pintura', 'Acabado de la pintura',
  'Composición', 'Homologación', 'Colección',
  'Tipo de pieza de repuesto'
]);

// ---------------------------------------------------------------------------
// /api/products/[id]/image — on-the-fly image cache (P2 #9)
//
// Behavior:
//   1. If /uploads/optimized/{sku}-{w}.webp exists on disk, serve it
//      directly with a long max-age header. Same filename convention used by
//      the v5 image downloader, so anything already downloaded is hit.
//   2. Otherwise fetch the Bihr CDN URL for picture number `n` (default 1,
//      max 6 — matching the Picture1..Picture6 columns in the Bihr catalog),
//      pipe through Sharp to resize + convert to WebP at the requested
//      width, persist to /uploads/optimized so subsequent requests hit step
//      1, and return the buffer.
//   3. If neither works (no images, Bihr 404), return a 1x1 JPEG so the
//      frontend never sees a broken image.
//
// Query params:
//   w — width (allowed: 200, 400, 800). Default 800.
//   n — picture number 1..6 (default 1).
// ---------------------------------------------------------------------------
const ALLOWED_IMAGE_WIDTHS = new Set([200, 400, 800]);
// 1x1 transparent JPEG so the frontend's <img> tag doesn't show a broken icon
// even when Bihr is unreachable. 95 bytes, content-type image/jpeg.
const PLACEHOLDER_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wgARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQBAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhADEAAAAVOf/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABCf/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=',
  'base64',
);

function servePlaceholder(res: any, reason: string): void {
  res.set('Content-Type', 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=300');
  res.set('X-Image-Cache', `PLACEHOLDER:${reason}`);
  res.end(PLACEHOLDER_JPEG);
}

const fbCache = new Map<string, { data: any[]; expiresAt: number }>();
const FB_TTL_MS = 5 * 60 * 1000;

// ================================================================
// COMPARTIDO & FACTURACIÓN PDF
// ================================================================
async function createInvoiceForOrder(orderId: number) {
  // Check if invoice already exists
  const existingInv = await db.execute(sql`SELECT * FROM invoices WHERE order_id = ${orderId}`);
  if (existingInv.rows.length > 0) {
    return existingInv.rows[0];
  }

  // Load order
  const orderRes = await db.execute(sql`SELECT * FROM orders WHERE id = ${orderId}`);
  const order = orderRes.rows[0] as any;
  if (!order) throw new Error('Pedido no encontrado');

  // Generate invoice number: EYMAS-YYYY-NNNNNN
  const year = new Date().getFullYear();
  const countRes = await db.execute(sql`SELECT COUNT(*) as cnt FROM invoices WHERE issued_at >= date_trunc('year', NOW())`);
  const seqNum = String((Number((countRes.rows[0] as any).cnt) + 1)).padStart(6, '0');
  const invoiceNumber = `EYMAS-${year}-${seqNum}`;

  // Fetch items from database (order_items table!)
  const itemsRes = await db.execute(sql`
    SELECT oi.*, p.name as product_name
    FROM order_items oi
    LEFT JOIN products p ON oi.product_id = p.id
    WHERE oi.order_id = ${orderId}
  `);
  const items = itemsRes.rows as any[];

  const shippingData = trimEspacios((() => { try { return JSON.parse(order.shipping_data || '{}'); } catch { return {}; } })());
  const dir = partesDireccion(shippingData);
  const subtotal = order.subtotal || order.total || 0;
  const shippingCost = order.shipping_cost || 0;
  const discountAmount = order.discount_amount || 0;
  const totalCents = order.total || 0;

  // COGS (cost_total) update: let's also update order.cost_total if not set!
  let calculatedCostTotal = 0;
  for (const item of items) {
    const pCostRes = await db.execute(sql`SELECT cost FROM products WHERE id = ${item.product_id}`);
    const costVal = pCostRes.rows[0] ? (pCostRes.rows[0] as any).cost || 0 : 0;
    calculatedCostTotal += costVal * (item.quantity || 1);
  }
  
  if (calculatedCostTotal > 0 && (!order.cost_total || order.cost_total === 0)) {
    await db.execute(sql`UPDATE orders SET cost_total = ${calculatedCostTotal} WHERE id = ${orderId}`);
  }

  // Impuesto del destino guardado en el pedido (0 % en Canarias, Ceuta y Melilla);
  // los pedidos anteriores a la migración 010 no lo tienen y llevan IVA 21 %.
  const taxRate = order.tax_rate != null ? Number(order.tax_rate) : 21;
  const taxAmount = order.tax_amount != null ? Number(order.tax_amount) : taxInTotal(totalCents, taxRate);
  const taxLabel = order.tax_label || `IVA (${taxRate}%)`;

  // Generate PDF
  const invoicesDir = path.join(process.cwd(), 'invoices');
  if (!fs.existsSync(invoicesDir)) fs.mkdirSync(invoicesDir, { recursive: true });
  const pdfFileName = `${invoiceNumber}.pdf`;
  const pdfPath = path.join(invoicesDir, pdfFileName);

  await new Promise<void>((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);

    // ── HEADER ──────────────────────────────────────────────────
    doc.fontSize(22).font('Helvetica-Bold').text('ESCAPES Y MÁS', 50, 50);
    doc.fontSize(9).font('Helvetica').fillColor('#666666')
      .text('info@escapesymas.com  |  www.escapesymas.com', 50, 78)
      .text('CIF: B-XXXXXXXX  |  Dirección fiscal: C/ Ejemplo 1, 28001 Madrid', 50, 90);

    // Invoice title block
    doc.fillColor('#FF6B00').roundedRect(400, 45, 145, 55, 4).fill();
    doc.fillColor('#FFFFFF').fontSize(11).font('Helvetica-Bold')
      .text('FACTURA', 415, 55)
      .fontSize(10).font('Helvetica')
      .text(invoiceNumber, 415, 72)
      .text(new Date().toLocaleDateString('es-ES'), 415, 86);

    doc.fillColor('#000000');

    // ── DIVIDER ──────────────────────────────────────────────────
    doc.moveTo(50, 115).lineTo(545, 115).strokeColor('#EEEEEE').lineWidth(1).stroke();

    // ── BILLING DATA ─────────────────────────────────────────────
    doc.fontSize(8).font('Helvetica-Bold').fillColor('#888888').text('FACTURAR A:', 50, 130);
    doc.fontSize(10).font('Helvetica').fillColor('#000000')
      .text(`${shippingData.firstName || ''} ${shippingData.lastName || ''}`, 50, 145)
      .text(shippingData.email || '', 50, 158)
      .text(dir.calle, 50, 171)
      .text(`${dir.ciudad} ${dir.cp} ${dir.pais}`, 50, 184);

    doc.fontSize(8).font('Helvetica-Bold').fillColor('#888888').text('PEDIDO Nº:', 350, 130);
    doc.fontSize(10).font('Helvetica').fillColor('#000000')
      .text(`#${order.id}`, 350, 145)
      .text(new Date(order.created_at).toLocaleDateString('es-ES'), 350, 158);

    // ── LINE ITEMS ────────────────────────────────────────────────
    const tableTop = 220;
    doc.fillColor('#1A1A1A').rect(50, tableTop, 495, 20).fill();
    doc.fillColor('#FFFFFF').fontSize(8).font('Helvetica-Bold')
      .text('DESCRIPCIÓN', 58, tableTop + 6)
      .text('CANT.', 370, tableTop + 6)
      .text('PRECIO UNIT.', 410, tableTop + 6)
      .text('TOTAL', 475, tableTop + 6);

    doc.fillColor('#000000');
    let yPos = tableTop + 28;
    let lineNum = 0;

    for (const item of items) {
      if (lineNum % 2 === 0) {
        doc.fillColor('#F9F9F9').rect(50, yPos - 4, 495, 18).fill();
      }
      const unitPrice = ((item.price || 0) / 100).toFixed(2);
      const lineTotal = (((item.price || 0) * (item.quantity || 1)) / 100).toFixed(2);
      doc.fillColor('#222222').fontSize(9).font('Helvetica')
        .text(item.product_name || item.name || 'Producto', 58, yPos, { width: 300 })
        .text(String(item.quantity || 1), 380, yPos)
        .text(`${unitPrice}€`, 415, yPos)
        .text(`${lineTotal}€`, 472, yPos);
      yPos += 20;
      lineNum++;
    }

    // ── TOTALS ────────────────────────────────────────────────────
    yPos += 10;
    doc.moveTo(50, yPos).lineTo(545, yPos).strokeColor('#EEEEEE').lineWidth(0.5).stroke();
    yPos += 12;

    const totalBlock = (label: string, val: string, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9)
        .fillColor(bold ? '#FF6B00' : '#333333')
        .text(label, 350, yPos)
        .text(val, 472, yPos);
      yPos += bold ? 18 : 16;
    };

    if (discountAmount > 0) totalBlock('Descuento:', `-${(discountAmount / 100).toFixed(2)}€`);
    if (shippingCost > 0) totalBlock('Envío:', `${(shippingCost / 100).toFixed(2)}€`);
    totalBlock('Base imponible:', `${((totalCents - taxAmount) / 100).toFixed(2)}€`);
    totalBlock(`${taxLabel}:`, `${(taxAmount / 100).toFixed(2)}€`);
    totalBlock('TOTAL:', `${(totalCents / 100).toFixed(2)}€`, true);
    // Operaciones exentas (Canarias, Ceuta, Melilla): la factura debe indicar el motivo.
    if (order.tax_note) {
      doc.fontSize(7).font('Helvetica').fillColor('#555555').text(String(order.tax_note), 50, yPos + 10, { width: 495 });
    }

    // ── FOOTER ────────────────────────────────────────────────────
    doc.fontSize(7).fillColor('#AAAAAA')
      .text('Gracias por tu confianza en Escapes y Más. Esta factura es el documento legal de tu compra.', 50, 760, { align: 'center', width: 495 });

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  // Save invoice record
  try {
    await db.execute(sql`
      INSERT INTO invoices (order_id, invoice_number, subtotal, tax_amount, shipping_cost, discount_amount, total, pdf_path)
      VALUES (${orderId}, ${invoiceNumber}, ${subtotal}, ${taxAmount}, ${shippingCost}, ${discountAmount}, ${totalCents}, ${pdfPath})
    `);
  } catch (err: any) {
    if (err.code === '23505') { // Unique constraint violation in postgres
      const dup = await db.execute(sql`SELECT * FROM invoices WHERE order_id = ${orderId}`);
      return dup.rows[0];
    }
    throw err;
  }

  const invRes = await db.execute(sql`SELECT * FROM invoices WHERE order_id = ${orderId}`);
  return invRes.rows[0];
}

// Guarda el modelo (family_code) y los ejes de variante de un producto desde
// el admin. Solo toca lo que viene en el payload.
async function saveProductVariant(productId: number, b: any) {
  if (!productId) return;
  if (b.familyCode !== undefined) {
    const code = String(b.familyCode || '').trim().slice(0, 60);
    await pool.query(`UPDATE products SET family_code = COALESCE(NULLIF($1, ''), sku) WHERE id = $2`, [code, productId]);
  }
  if (b.variantOptions !== undefined) {
    const opts: Record<string, string> = {};
    if (b.variantOptions && typeof b.variantOptions === 'object') {
      for (const [k, v] of Object.entries(b.variantOptions).slice(0, 6)) {
        const key = String(k).trim().slice(0, 40);
        const val = String(v ?? '').trim().slice(0, 60);
        if (key && val) opts[key] = key === 'Talla' ? val.toUpperCase() : val;
      }
    }
    await pool.query(`UPDATE products SET variant_options = $1::jsonb WHERE id = $2`,
      [Object.keys(opts).length ? JSON.stringify(opts) : null, productId]);
  }
}

// Contadores de imágenes del dashboard. El panel los pide cada 15 s y antes eran 9 recorridos
// completos de products (images::text LIKE), ~4 s de CPU de Postgres por petición. Ahora es un
// solo recorrido (images::text se calcula una vez por fila) y el resultado se guarda unos minutos.
const IMAGE_COUNTS_TTL_MS = 3 * 60 * 1000;
let imageCountsCache: { at: number; value: any } | null = null;
let imageCountsInflight: Promise<any> | null = null;

async function getImageCounts(): Promise<any> {
  if (imageCountsCache && Date.now() - imageCountsCache.at < IMAGE_COUNTS_TTL_MS) return imageCountsCache.value;
  if (!imageCountsInflight) {
    imageCountsInflight = pool.query(`
      SELECT
        count(*) FILTER (WHERE t LIKE '%/uploads/optimized/%') AS opt,
        count(*) FILTER (WHERE t LIKE '%api.mybihr.com%' OR t LIKE '%static.bihr.pro%') AS pending,
        count(*) FILTER (WHERE t LIKE '%placehold.co%') AS place,
        count(*) FILTER (WHERE t LIKE '%srcCardDesktop%') AS card,
        count(*) FILTER (WHERE (provider_id IS NULL OR provider_id = 'bihr') AND t LIKE '%/uploads/optimized/%') AS bihr_opt,
        count(*) FILTER (WHERE (provider_id IS NULL OR provider_id = 'bihr') AND (t LIKE '%api.mybihr.com%' OR t LIKE '%static.bihr.pro%')) AS bihr_pend,
        count(*) FILTER (WHERE provider_id = 'andreani' AND t LIKE '%/uploads/optimized/%') AS andr_opt,
        count(*) FILTER (WHERE provider_id = 'andreani' AND t LIKE '%andreanimhs.com%') AS andr_pend,
        count(*) FILTER (WHERE provider_id = 'andreani' AND (images = '[]'::jsonb OR images IS NULL OR t = '[]')) AS andr_empty
      FROM (SELECT provider_id, images, images::text AS t FROM products OFFSET 0) p`)
      .then((r) => {
        imageCountsCache = { at: Date.now(), value: r.rows[0] };
        return r.rows[0];
      })
      .finally(() => { imageCountsInflight = null; });
  }
  return imageCountsInflight;
}

app.all('/api/admin', adminLimiter, async (req, res) => {
  const { action, userId, email } = req.query as any;

  let isAdmin = false;
  let jwtUser: any = null;

  const auth = authenticateRequest(req);
  if (auth && auth.role === 'admin') {
    isAdmin = true;
    jwtUser = auth;
  }

  // Rutas públicas del catálogo (legacy compat)
  if (action?.startsWith('catalog-')) {
    // Redirigir internamente
    if (action === 'catalog-products') {
      req.query = { ...req.query, ...{ search: req.query.search, page: req.query.page, per_page: req.query.per_page } };
      return app._router.handle(Object.assign(req, { url: '/api/catalog/products', method: 'GET' }), res, () => {});
    }
  }

  if (!isAdmin) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  try {
    switch (action) {
      case 'dashboard-stats': {
        const uR = await db.execute(sql`SELECT count(*) as count FROM users`);
        const oR = await db.execute(sql`SELECT count(*) as count FROM orders`);
        const sR = await db.execute(sql`SELECT COALESCE(SUM(total), 0) as total FROM orders`);
        
        // VPS Telemetry
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;
        const memPercent = Math.round((usedMem / totalMem) * 100);
        
        // CPU real (media del último minuto, lib/cpu-usage.ts). La carga media NO es uso de CPU: cuenta procesos en cola y esperando
        // disco (marcaba 87 % con la CPU al 27 %). Si el muestreo aún no tiene dos muestras (recién arrancado), se usa la carga como aproximación.
        const cpuLoad = os.loadavg()[0];
        const cpuCores = os.cpus().length;
        const cpuPercent = cpuMonitor.current() ?? Math.min(Math.round((cpuLoad / cpuCores) * 100), 100);

        let diskStats = { total: "115G", used: "20.5G", free: "94.5G", percent: "18%" };
        try {
          const { stdout: dfOutput } = await execPromise("df -h / | tail -n 1", { timeout: 5000 });
          const parts = dfOutput.trim().split(/\s+/);
          if (parts.length >= 5) {
            diskStats = {
              total: parts[1],
              used: parts[2],
              free: parts[3],
              percent: parts[4]
            };
          }
        } catch (e) {}

        // Image Optimization stats - lee estado del script Python
        let imageStats: any = {
          status: "En Proceso",
          optimized: 0,
          omitted: 0,
          failed: 0,
          total: 103989,
          purged: 0,
          purgedTotal: 0,
          cardOptimized: 0,
          cardPending: 0,
          cardTotal: 0,
          regenerating: false,
          regenProcessed: 0,
          regenSuccess: 0,
          regenFailed: 0,
          regenSkipped: 0,
          regenCurrentSku: '',
          regenPercent: 0
        };
        
        // Leer estado del script de regeneración de imágenes
        try {
          let usedFallback = false;
          const stateResult = await pool.query('SELECT * FROM image_regen_state WHERE id = 1');
          if (stateResult.rows.length > 0) {
            const state = stateResult.rows[0];
            if (state.status !== 'idle') {
              imageStats.regenerating = state.status === 'running';
              imageStats.regenProcessed = state.processed || 0;
              imageStats.regenSuccess = state.success || 0;
              imageStats.regenFailed = state.failed || 0;
              imageStats.regenSkipped = state.skipped || 0;
              imageStats.regenCurrentSku = state.current_sku || '';
              if (state.total > 0) {
                imageStats.regenPercent = Math.round((state.processed / state.total) * 100);
              }
              if (state.status === 'completed') {
                imageStats.status = "Finalizado";
              } else if (state.status === 'running') {
                imageStats.status = `Regenerando imágenes (${imageStats.regenPercent}%)`;
              }
            } else {
              usedFallback = true;
            }
          } else {
            usedFallback = true;
          }

          if (usedFallback) {
            // Fallback: leer fichero de /tmp/image_regen_state.json generado por python script
            const stateFile = '/tmp/image_regen_state.json';
            if (fs.existsSync(stateFile)) {
              const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
              imageStats.regenerating = state.status === 'running';
              imageStats.regenProcessed = state.processed || 0;
              imageStats.regenSuccess = state.success || 0;
              imageStats.regenFailed = state.failed || 0;
              imageStats.regenSkipped = state.skipped || 0;
              imageStats.regenCurrentSku = state.current_sku || '';
              if (state.total > 0) {
                imageStats.regenPercent = Math.round((state.processed / state.total) * 100);
              }
              if (state.status === 'completed') {
                imageStats.status = "Finalizado";
              } else if (state.status === 'running') {
                imageStats.status = `Regenerando imágenes (${imageStats.regenPercent}%)`;
              }
            }
          }
        } catch (e) {
          console.error('Error reading regen state from DB or FS:', e);
        }

        // Stats de la base de datos
        try {
          const c = await getImageCounts();

          const optCount = Number(c.opt || 0);
          const pendingCount = Number(c.pending || 0);
          const placeCount = Number(c.place || 0);
          const cardOptCount = Number(c.card || 0);

          imageStats.optimized = optCount;
          imageStats.omitted = placeCount;
          imageStats.failed = 0; // Fallbacks are placeholders
          imageStats.total = optCount + pendingCount + placeCount;

          // Card specific stats
          imageStats.cardOptimized = cardOptCount;
          imageStats.cardPending = Math.max(0, optCount - cardOptCount);
          imageStats.cardTotal = optCount;

          // Purged images can be approximated or set as:
          imageStats.purged = optCount;
          imageStats.purgedTotal = optCount;

          // Por proveedor
          imageStats.bihrOptimized = Number(c.bihr_opt || 0);
          imageStats.bihrPending = Number(c.bihr_pend || 0);
          imageStats.andreaniOptimized = Number(c.andr_opt || 0);
          imageStats.andreaniPending = Number(c.andr_pend || 0);
          imageStats.andreaniEmpty = Number(c.andr_empty || 0);
          imageStats.andreaniTotal = imageStats.andreaniOptimized + imageStats.andreaniPending + imageStats.andreaniEmpty;

          if (pendingCount === 0 && optCount > 0 && imageStats.cardPending === 0) {
            imageStats.status = "Finalizado";
          } else if (imageStats.cardPending > 0) {
            imageStats.status = `Generando tarjetas 1:1 (${imageStats.cardPending} pendientes)`;
          }
        } catch (e) {
          console.error("Error fetching dynamic image stats:", e);
        }

        return res.json({
          users: Number(uR.rows[0]?.count || 0),
          orders: Number(oR.rows[0]?.count || 0),
          sales: Number(sR.rows[0]?.total || 0),
          vps: {
            cpu: cpuPercent,
            cores: cpuCores,
            ramTotal: `${Math.round(totalMem / (1024 * 1024 * 1024))}GB`,
            ramUsed: `${Math.round(usedMem / (1024 * 1024 * 1024))}GB`,
            ramPercent: memPercent,
            disk: diskStats,
            os: `${os.type()} ${os.release()}`,
            uptime: `${Math.round(os.uptime() / 3600)} horas`,
            imageStats
          }
        });
      }

      
      case 'get-attributes': {
        const attrsRes = await pool.query('SELECT * FROM product_attributes ORDER BY id ASC');
        const termsRes = await pool.query('SELECT * FROM product_attribute_terms ORDER BY id ASC');
        
        // Group terms by attribute_id
        const attributes = attrsRes.rows.map(a => {
          return {
            ...a,
            terms: termsRes.rows.filter(t => t.attribute_id === a.id)
          };
        });
        
        return res.json(attributes);
      }

      case 'add-attribute': {
        const { name } = req.body;
        if (!name) return res.status(400).json({ error: 'Nombre requerido' });
        const r = await pool.query('INSERT INTO product_attributes (name) VALUES ($1) RETURNING *', [name]);
        return res.json(r.rows[0]);
      }

      case 'add-attribute-term': {
        const { attribute_id, name } = req.body;
        if (!attribute_id || !name) return res.status(400).json({ error: 'Faltan datos' });
        const r = await pool.query('INSERT INTO product_attribute_terms (attribute_id, name) VALUES ($1, $2) RETURNING *', [attribute_id, name]);
        return res.json(r.rows[0]);
      }

      case 'product-family': {
        // Variantes del mismo modelo (family_code) que el producto indicado.
        const pid = parseIntSafe(req.query.product_id);
        if (!pid) return res.status(400).json({ error: 'Falta product_id' });
        const fam = await pool.query(
          `SELECT v.id, v.sku, v.name, v.price, v.sale_price, v.stock, v.status, v.variant_options
           FROM products p JOIN products v ON v.family_code = p.family_code
           WHERE p.id = $1 AND v.status IN ('published', 'draft')
           ORDER BY v.id LIMIT 300`, [pid]);
        return res.json(fam.rows);
      }

      case 'products-list': {
        const {
          search, brand, category_id, category2_id, category3_id,
          stock_min, stock_max, price_min, price_max,
          dropshipping, ondemand, status,
          barcode, supplier_code, has_pending_reviews,
          limit = '100', page = '1', sort = 'created_at', order = 'DESC'
        } = req.query as any;
        const lim = Math.min(parseIntSafe(limit) || 100, 500);
        const p = parseIntSafe(page) || 1;
        const offset = (p - 1) * lim;

        const conditions = sql``;
        let hasConditions = false;

      if (search) {
        if (!/^[a-zA-Z0-9áéíóúüñÁÉÍÓÚÜÑ\s\-_,.]+$/.test(search)) {
          return res.status(400).json({ error: 'Búsqueda inválida' });
        }
          const s = `%${search}%`;
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; }
          conditions.append(sql`(
            LOWER(name) LIKE LOWER(${s})
            OR LOWER(sku) LIKE LOWER(${s})
            OR LOWER(description) LIKE LOWER(${s})
            OR LOWER(supplier_code) LIKE LOWER(${s})
            OR LOWER(barcode) LIKE LOWER(${s})
            OR LOWER(old_part_number) LIKE LOWER(${s})
          )`);
        }
        if (brand) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`LOWER(brand) = LOWER(${brand})`);
        }
        const selectedCatId = category3_id ? parseInt(category3_id) : (category2_id ? parseInt(category2_id) : (category_id ? parseInt(category_id) : null));
        if (selectedCatId && !isNaN(selectedCatId)) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`category_id IN (
            WITH RECURSIVE descendants AS (
              SELECT id FROM categories WHERE id = ${selectedCatId}
              UNION ALL
              SELECT c.id FROM categories c JOIN descendants d ON c.parent_id = d.id
            )
            SELECT id FROM descendants
          )`);
        }
        if (stock_min) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`stock >= ${parseInt(stock_min)}`);
        }
        if (stock_max) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`stock <= ${parseInt(stock_max)}`);
        }
        if (price_min) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`price >= ${Math.round(parseFloat(price_min) * 100)}`);
        }
        if (price_max) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`price <= ${Math.round(parseFloat(price_max) * 100)}`);
        }
        if (dropshipping === 'true' || dropshipping === '1') {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`dropshipping = true`);
        } else if (dropshipping === 'false' || dropshipping === '0') {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`dropshipping = false`);
        }
        if (ondemand === 'true' || ondemand === '1') {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`ondemand = true`);
        } else if (ondemand === 'false' || ondemand === '0') {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`ondemand = false`);
        }
        if (status) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`status = ${status}`);
        }
        if (barcode) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`barcode LIKE ${'%' + barcode + '%'}`);
        }
        if (supplier_code) {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`supplier_code LIKE ${'%' + supplier_code + '%'}`);
        }
        // Productos con reseñas sin moderar (las reseñas se moderan en la ficha del producto).
        if (has_pending_reviews === '1' || has_pending_reviews === 'true') {
          if (!hasConditions) { conditions.append(sql` WHERE `); hasConditions = true; } else { conditions.append(sql` AND `); }
          conditions.append(sql`id IN (SELECT product_id FROM product_reviews WHERE status <> 'approved')`);
        }

        const allowedSorts = ['created_at', 'name', 'sku', 'price', 'stock', 'brand', 'barcode', 'supplier_code'];
        const safeSort = allowedSorts.includes(sort) ? sort : 'created_at';
        const safeOrder = order === 'ASC' ? 'ASC' : 'DESC';

        const query = sql`
          SELECT p.*,
                 (SELECT count(*) FROM product_reviews r WHERE r.product_id = p.id)::int AS review_count,
                 (SELECT count(*) FROM product_reviews r WHERE r.product_id = p.id AND r.status <> 'approved')::int AS pending_reviews
            FROM products p ${conditions}
           ORDER BY ${sql.raw(safeSort)} ${sql.raw(safeOrder)} LIMIT ${lim} OFFSET ${offset}`;
        const products = await db.execute(query);
        const rows = products.rows;

        // Total count for pagination — separate query so the client can
        // render server-side pagination controls (total/total_pages).
        const countQuery = sql`SELECT COUNT(*)::int AS total FROM products ${conditions}`;
        const totalRes = await db.execute(countQuery);
        const total = Number((totalRes.rows[0] as any)?.total || 0);
        
        if (rows.length > 0) {
          try {
            const productIds = rows.map(r => r.id);
            const linksRes = await pool.query(`
              SELECT pl.id as link_id, pl.linked_product_id as id, pl.product_id, pl.link_type, p.name, p.sku 
              FROM product_links pl 
              JOIN products p ON pl.linked_product_id = p.id 
              WHERE pl.product_id = ANY($1)
            `, [productIds]);
            
            rows.forEach(r => {
              const productLinks = linksRes.rows.filter(l => l.product_id === r.id);
              r.upsells = productLinks.filter(l => l.link_type === 'upsell');
              r.cross_sells = productLinks.filter(l => l.link_type === 'cross_sell');
            });
          } catch (e) {
            console.error('Error fetching product links:', e);
          }
        }

        return res.json({ products: rows, total, page: p, limit: lim, sort: safeSort, order: safeOrder });
      }

      case 'product-detail': {
        const { id } = req.query as any;
        const productId = parseIntSafe(id);
        if (!productId) return res.status(400).json({ error: 'Falta id' });

        // ── Product row ────────────────────────────────────────────────
        const productRes = await pool.query('SELECT * FROM products WHERE id = $1', [productId]);
        if (productRes.rows.length === 0) {
          return res.status(404).json({ error: 'Producto no encontrado' });
        }
        const product = productRes.rows[0] as any;

        // Parse JSONB columns if the client sends them as strings (it does — products.images
        // and products.compatibility are stored as JSONB and pg returns them as parsed objects
        // for jsonb, but some setups stringify; normalize for the admin client).
        if (typeof product.images === 'string') {
          try { product.images = JSON.parse(product.images); } catch { product.images = []; }
        }
        if (typeof product.compatibility === 'string') {
          try { product.compatibility = JSON.parse(product.compatibility); } catch { product.compatibility = []; }
        }

        // ── Period stats: current 30d and previous 30d ──────────────────
        // All-time aggregates (excluding cancelled/refunded) for headline numbers.
        const allTimeRes = await pool.query(`
          SELECT
            COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
            COALESCE(SUM(oi.price * oi.quantity), 0)::bigint AS revenue_cents,
            COUNT(DISTINCT oi.order_id)::int AS order_count
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
          WHERE oi.product_id = $1
            AND o.status NOT IN ('cancelled', 'refunded')
        `, [productId]);

        const currentRes = await pool.query(`
          SELECT
            COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
            COALESCE(SUM(oi.price * oi.quantity), 0)::bigint AS revenue_cents,
            COUNT(DISTINCT oi.order_id)::int AS order_count
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
          WHERE oi.product_id = $1
            AND o.created_at >= NOW() - INTERVAL '30 days'
            AND o.status NOT IN ('cancelled', 'refunded')
        `, [productId]);

        const previousRes = await pool.query(`
          SELECT
            COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
            COALESCE(SUM(oi.price * oi.quantity), 0)::bigint AS revenue_cents,
            COUNT(DISTINCT oi.order_id)::int AS order_count
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
          WHERE oi.product_id = $1
            AND o.created_at >= NOW() - INTERVAL '60 days'
            AND o.created_at <  NOW() - INTERVAL '30 days'
            AND o.status NOT IN ('cancelled', 'refunded')
        `, [productId]);

        // ── Daily revenue last 30 days (for chart) ──────────────────────
        const dailyRes = await pool.query(`
          SELECT
            DATE(o.created_at) AS date,
            COALESCE(SUM(oi.quantity), 0)::int AS units,
            COALESCE(SUM(oi.price * oi.quantity), 0)::bigint AS revenue_cents,
            COUNT(DISTINCT oi.order_id)::int AS order_count
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
          WHERE oi.product_id = $1
            AND o.created_at >= NOW() - INTERVAL '30 days'
            AND o.status NOT IN ('cancelled', 'refunded')
          GROUP BY DATE(o.created_at)
          ORDER BY date ASC
        `, [productId]);

        // ── Return rate: refunded orders containing this product / total orders with it
        const refundsRes = await pool.query(`
          SELECT
            COUNT(DISTINCT CASE WHEN o.status IN ('refunded') THEN oi.order_id END)::int AS refunded_orders,
            COUNT(DISTINCT oi.order_id)::int AS total_orders
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
          WHERE oi.product_id = $1
        `, [productId]);

        // ── Average order value when this product is in the cart ───────
        const aovRes = await pool.query(`
          SELECT COALESCE(AVG(o.total), 0)::bigint AS avg_order_total_cents
          FROM orders o
          WHERE o.id IN (
            SELECT DISTINCT order_id FROM order_items WHERE product_id = $1
          )
          AND o.status NOT IN ('cancelled', 'refunded')
        `, [productId]);

        // ── Recent orders with this product (last 10) ───────────────────
        const recentRes = await pool.query(`
          SELECT
            o.id AS order_id,
            o.created_at,
            o.status,
            o.total::bigint AS total_cents,
            oi.quantity,
            oi.price::bigint AS unit_price_cents,
            u.email AS customer_email
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
          LEFT JOIN users u ON u.id = o.user_id
          WHERE oi.product_id = $1
          ORDER BY o.created_at DESC
          LIMIT 10
        `, [productId]);

        // ── Margin: revenue minus cost-of-goods-sold using current product cost
        const unitsSold = Number(allTimeRes.rows[0]?.units_sold || 0);
        const revenueCents = Number(allTimeRes.rows[0]?.revenue_cents || 0);
        const productCostCents = Number(product.cost || 0);
        const cogsCents = unitsSold * productCostCents;
        const marginCents = revenueCents - cogsCents;
        const marginPct = revenueCents > 0 ? (marginCents / revenueCents) * 100 : 0;

        // Stock turnover = units sold all-time / current stock (treat 0 stock as N/A)
        const currentStock = Number(product.stock || 0);
        const stockTurnover = currentStock > 0 ? +(unitsSold / currentStock).toFixed(2) : null;

        const currentUnits = Number(currentRes.rows[0]?.units_sold || 0);
        const currentRevenue = Number(currentRes.rows[0]?.revenue_cents || 0);
        const previousUnits = Number(previousRes.rows[0]?.units_sold || 0);
        const previousRevenue = Number(previousRes.rows[0]?.revenue_cents || 0);

        // Build the daily chart with zero-fills so the client can render a contiguous timeline
        const dailyMap = new Map<string, { units: number; revenue_cents: number; order_count: number }>();
        for (const r of dailyRes.rows) {
          const dateStr = (r.date instanceof Date ? r.date.toISOString() : String(r.date)).slice(0, 10);
          dailyMap.set(dateStr, {
            units: Number(r.units || 0),
            revenue_cents: Number(r.revenue_cents || 0),
            order_count: Number(r.order_count || 0),
          });
        }
        const dailyChart: Array<{ date: string; units: number; revenue_cents: number; order_count: number }> = [];
        const today = new Date();
        for (let i = 29; i >= 0; i--) {
          const d = new Date(today);
          d.setUTCDate(d.getUTCDate() - i);
          const dateStr = d.toISOString().slice(0, 10);
          const row = dailyMap.get(dateStr);
          dailyChart.push({
            date: dateStr,
            units: row?.units ?? 0,
            revenue_cents: row?.revenue_cents ?? 0,
            order_count: row?.order_count ?? 0,
          });
        }

        const refundedOrders = Number(refundsRes.rows[0]?.refunded_orders || 0);
        const totalOrdersWithProduct = Number(refundsRes.rows[0]?.total_orders || 0);
        const returnRate = totalOrdersWithProduct > 0
          ? +((refundedOrders / totalOrdersWithProduct) * 100).toFixed(1)
          : 0;

        const avgOrderTotalCents = Number(aovRes.rows[0]?.avg_order_total_cents || 0);

        // ── Stock en vivo del proveedor (Bihr por part_number, Andreani por su referencia; lib/live-stock.ts). ──
        let liveStock = { quantity: null as number | null, status: null as string | null, restockDate: null as string | null };
        {
          const live = (await refreshLiveStock([product.id], { ttlSec: 60 })).get(product.id);
          if (live) {
            liveStock = {
              quantity: live.stock,
              status: live.stock > 0 ? 'InStock' : live.restockDate ? 'Reaprovisionando' : 'OutOfStock',
              restockDate: live.restockDate,
            };
          }
        }

        // Nº de reseñas del producto (las modera el panel en su ficha).
        const reviewCountRes = await pool.query(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE status <> 'approved')::int AS pending
             FROM product_reviews WHERE product_id = $1`, [productId]);

        return res.json({
          product,
          live_stock: liveStock,
          review_count: Number(reviewCountRes.rows[0]?.total || 0),
          pending_reviews: Number(reviewCountRes.rows[0]?.pending || 0),
          stats: {
            all_time: {
              units_sold: unitsSold,
              revenue_cents: revenueCents,
              order_count: Number(allTimeRes.rows[0]?.order_count || 0),
            },
            current_30d: {
              units_sold: currentUnits,
              revenue_cents: currentRevenue,
              order_count: Number(currentRes.rows[0]?.order_count || 0),
            },
            previous_30d: {
              units_sold: previousUnits,
              revenue_cents: previousRevenue,
              order_count: Number(previousRes.rows[0]?.order_count || 0),
            },
            delta: {
              units_pct: previousUnits > 0 ? +(((currentUnits - previousUnits) / previousUnits) * 100).toFixed(1) : null,
              revenue_pct: previousRevenue > 0 ? +(((currentRevenue - previousRevenue) / previousRevenue) * 100).toFixed(1) : null,
            },
            daily_30d: dailyChart,
            margin_cents: marginCents,
            margin_pct: +marginPct.toFixed(1),
            cogs_cents: cogsCents,
            stock_turnover: stockTurnover,
            return_rate_pct: returnRate,
            refunded_orders: refundedOrders,
            total_orders_with_product: totalOrdersWithProduct,
            avg_order_total_cents: avgOrderTotalCents,
          },
          recent_orders: recentRes.rows.map((r: any) => ({
            order_id: r.order_id,
            created_at: r.created_at,
            status: r.status,
            total_cents: Number(r.total_cents || 0),
            quantity: Number(r.quantity || 0),
            unit_price_cents: Number(r.unit_price_cents || 0),
            customer_email: r.customer_email || null,
          })),
        });
      }

      case 'create-product': {
        if (req.method !== 'POST') return res.status(405).end();
        const b = req.body;
        const safeName = (b.name || "Sin nombre").substring(0, 255);
        const safeSku = (b.sku || `SKU-${Date.now()}`).substring(0, 100);
        // Audit 2026-08-15, finding #16: payload ahora llega en CENTS (no EUR).
        // El form ya aplica la conversión con `toCents()`. Aceptamos números y
        // strings numéricos para tolerancia con scripts legacy / curl.
        const toCents = (v: any): number => {
          if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
          const n = parseFloat(v);
          return Number.isFinite(n) ? Math.round(n) : 0;
        };
        const priceInCents = toCents(b.price);
        const saleCents = b.salePrice == null || b.salePrice === '' ? null : toCents(b.salePrice);
        const stock = parseInt(b.stock) || 0;
        const desc = b.description || null;
        const imgs = b.images?.length > 0 ? JSON.stringify(b.images) : null;
        const compat = b.compatibility?.length > 0 ? JSON.stringify(b.compatibility) : null;
        const status = b.status || 'published';
        const brand = b.brand || '';
        const cost = b.cost ? toCents(b.cost) : null;
        const categoryId = b.categoryId ? parseInt(b.categoryId) : null;
        const category2Id = b.category2Id ? parseInt(b.category2Id) : null;
        const category3Id = b.category3Id ? parseInt(b.category3Id) : null;

        const stockStatus = b.stock_status || 'in_stock';
        const lowStockThreshold = b.low_stock_threshold ? parseInt(b.low_stock_threshold) : null;

        const insertRes = await pool.query(`
          INSERT INTO products (name, sku, price, sale_price, stock, description, images, compatibility, status, brand, cost, category_id, category2_id, category3_id, type, stock_status, low_stock_threshold)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id
        `, [safeName, safeSku, priceInCents, saleCents, stock, desc, imgs, compat, status, brand, cost, categoryId, category2Id, category3Id, b.type || 'simple', stockStatus, lowStockThreshold]);
        
        const newId = insertRes.rows[0].id;
        
        // Save variations if variable
        if (b.type === 'variable' && b.variations) {
          for (const v of b.variations) {
            const resVar = await pool.query(`
              INSERT INTO product_variations (parent_product_id, sku, price, stock_status, stock_quantity)
              VALUES ($1, $2, $3, $4, $5) RETURNING id
            `, [newId, v.sku || null, v.price ? toCents(v.price) : 0, v.stock_status || 'instock', v.stock_quantity || 0]);
            
            const newVarId = resVar.rows[0].id;
            
            if (v.attributes && Array.isArray(v.attributes)) {
              for (const attr of v.attributes) {
                if (attr.attribute_id && attr.term_id) {
                  await pool.query(`
                    INSERT INTO product_variation_attributes (variation_id, attribute_id, term_id)
                    VALUES ($1, $2, $3)
                  `, [newVarId, attr.attribute_id, attr.term_id]);
                }
              }
            }
          }
        }
        
        if (b.upsells && Array.isArray(b.upsells)) {
          for (const u of b.upsells) {
            await pool.query('INSERT INTO product_links (product_id, linked_product_id, link_type) VALUES ($1, $2, $3)', [newId, u.id, 'upsell']);
          }
        }
        if (b.crossSells && Array.isArray(b.crossSells)) {
          for (const c of b.crossSells) {
            await pool.query('INSERT INTO product_links (product_id, linked_product_id, link_type) VALUES ($1, $2, $3)', [newId, c.id, 'cross_sell']);
          }
        }

        // Bust product + filter cache: a new product changes both the
        // catalog listings and any aggregated brand/category filter facets.
        await saveProductVariant(newId, b);

        await cacheBust('cache:products');
        await cacheBust('cache:filters');

        return res.json({ success: true, id: newId });
      }

      // Pedidos de un cliente (19/12/2026): la ficha del cliente los pedía de la
      // lista general, que viene truncada a 50 y se queda corta con clientes
      // antiguos. Aquí van todos los suyos.
      case 'user-orders': {
        const userId = parseIntSafe((req.query as any).userId);
        if (!userId) return res.status(400).json({ error: 'Falta userId' });
        const ordersRes = await db.execute(sql`
          SELECT * FROM orders WHERE user_id = ${userId} ORDER BY created_at DESC LIMIT 200
        `);
        const result = [];
        for (const rawOrder of ordersRes.rows) {
          const order = rawOrder as any;
          const itemsRes = await db.execute(sql`
            SELECT oi.*, p.name as product_name
            FROM order_items oi
            LEFT JOIN products p ON oi.product_id = p.id
            WHERE oi.order_id = ${order.id}
          `);
          result.push({
            id: order.id,
            userId: order.user_id,
            total: order.total,
            subtotal: order.subtotal,
            shippingCost: order.shipping_cost,
            discountAmount: order.discount_amount,
            status: order.status,
            paymentId: order.payment_id,
            shippingData: order.shipping_data ? JSON.parse(order.shipping_data as string) : {},
            createdAt: order.created_at,
            items: itemsRes.rows,
            bihrTicketId: order.bihr_ticket_id,
            bihrRequestId: order.bihr_request_id,
            bihrCartId: order.bihr_cart_id,
            bihrCartStatus: order.bihr_cart_status,
            bihrOrderId: order.bihr_order_id,
            bihrDeliveryCost: order.bihr_delivery_cost,
            bihrTotal: order.bihr_total,
            bihrDropshippingOk: order.bihr_dropshipping_ok,
            bihrDeliveryModeOk: order.bihr_delivery_mode_ok,
            bihrMessage: order.bihr_message,
            dropshippingStatus: order.dropshipping_status || 'not_sent',
            trackingNumber: order.tracking_number,
            trackingUrl: order.tracking_url,
            costTotal: order.cost_total || 0,
            notes: [],
            invoiceNumber: null,
            refunded_amount: Number(order.refunded_amount) || 0,
            paidAt: order.paid_at ? new Date(order.paid_at).toISOString() : null,
            paymentMethod: order.payment_method || null,
            lastPaymentError: order.last_payment_error || null,
            promo_code: order.promo_code || null,
          });
        }
        return res.json(result);
      }

      // Tablero de pedidos (Kanban del panel): una sola consulta con lo justo para
      // pintar las tarjetas. `orders-list` hace una consulta por pedido y no sirve
      // para refrescar cada pocos segundos (26/12/2026).
      case 'orders-board': {
        const { days = '120', limit = '400' } = req.query as any;
        const d = Math.min(Math.max(parseIntSafe(days) || 120, 1), 400);
        const lim = Math.min(parseIntSafe(limit) || 400, 500);
        const r = await db.execute(sql`
          SELECT o.id, o.status, o.total, o.created_at, o.paid_at, o.shipping_data,
                 o.dropshipping_status, o.bihr_cart_id, o.bihr_cart_status, o.bihr_delivery_mode_ok,
                 o.tracking_number, o.refunded_amount,
                 (SELECT count(*) FROM order_items oi WHERE oi.order_id = o.id)::int AS lineas
          FROM orders o
          WHERE o.created_at >= NOW() - (${d}::int * INTERVAL '1 day')
          ORDER BY o.created_at DESC
          LIMIT ${lim}
        `);
        const tarjetas = r.rows.map((o: any) => {
          let sd: any = {};
          try { sd = o.shipping_data ? JSON.parse(o.shipping_data) : {}; } catch { sd = {}; }
          return {
            id: o.id,
            status: o.status,
            total: o.total,
            createdAt: o.created_at,
            paidAt: o.paid_at ? new Date(o.paid_at).toISOString() : null,
            nombre: `${sd.firstName || ''} ${sd.lastName || ''}`.trim(),
            email: sd.email || '',
            dropshippingStatus: o.dropshipping_status || 'not_sent',
            bihrCartId: o.bihr_cart_id || null,
            bihrCartStatus: o.bihr_cart_status || null,
            bihrDeliveryModeOk: o.bihr_delivery_mode_ok,
            trackingNumber: o.tracking_number || null,
            refundedAmount: Number(o.refunded_amount) || 0,
            lineas: Number(o.lineas) || 0,
          };
        });
        return res.json({ orders: tarjetas, generado: new Date().toISOString() });
      }

      case 'orders-list': {
        const { limit = '50', page = '1', status, orderId } = req.query as any;
        const lim = Math.min(parseIntSafe(limit) || 50, 200);
        const p = parseIntSafe(page) || 1;
        const offset = (p - 1) * lim;

        let statusFilter = sql``;
        if (status && status !== 'all') {
          statusFilter = sql` WHERE status = ${status}`;
        }
        // Un pedido concreto: lo usa el tablero de pedidos para abrir el detalle sin recargar la lista entera.
        if (orderId) {
          statusFilter = sql` WHERE id = ${parseIntSafe(orderId)}`;
        }

        const countRes = await db.execute(sql`SELECT count(*) as total FROM orders${statusFilter}`);
        const total = Number(countRes.rows[0]?.total || 0);
        const totalPages = Math.ceil(total / lim);

        const ordersRes = await db.execute(sql`
          SELECT * FROM orders${statusFilter} ORDER BY created_at DESC LIMIT ${lim} OFFSET ${offset}
        `);
        const result = [];
        const refundReqs = await refundRequestsByOrder(ordersRes.rows.map((o: any) => o.id));
        for (const rawOrder of ordersRes.rows) {
          const order = rawOrder as any;
          const itemsRes = await db.execute(sql`
            SELECT oi.*, p.name as product_name
            FROM order_items oi
            LEFT JOIN products p ON oi.product_id = p.id
            WHERE oi.order_id = ${order.id}
          `);
          const notesRes = await db.execute(sql`SELECT * FROM order_notes WHERE order_id = ${order.id} ORDER BY created_at DESC`);
          // Check if invoice exists
          const invCheck = await db.execute(sql`SELECT invoice_number FROM invoices WHERE order_id = ${order.id}`);
          result.push({
            id: order.id,
            userId: order.user_id,
            total: order.total,
            subtotal: order.subtotal,
            shippingCost: order.shipping_cost,
            discountAmount: order.discount_amount,
            status: order.status,
            paymentId: order.payment_id,
            shippingData: order.shipping_data ? JSON.parse(order.shipping_data as string) : {},
            createdAt: order.created_at,
            items: itemsRes.rows,
            bihrTicketId: order.bihr_ticket_id,
            bihrRequestId: order.bihr_request_id,
            bihrCartId: order.bihr_cart_id,
            bihrCartStatus: order.bihr_cart_status,
            bihrOrderId: order.bihr_order_id,
            bihrDeliveryCost: order.bihr_delivery_cost,
            bihrTotal: order.bihr_total,
            bihrDropshippingOk: order.bihr_dropshipping_ok,
            bihrDeliveryModeOk: order.bihr_delivery_mode_ok,
            bihrMessage: order.bihr_message,
            dropshippingStatus: order.dropshipping_status || 'not_sent',
            trackingNumber: order.tracking_number,
            trackingUrl: order.tracking_url,
            trackingEmailSentAt: order.tracking_email_sent_at ? new Date(order.tracking_email_sent_at).toISOString() : null,
            trackingEmailNumber: order.tracking_email_number || null,
            deliveredAt: order.delivered_at ? new Date(order.delivered_at).toISOString() : null,
            reviewEmailSentAt: order.review_email_sent_at ? new Date(order.review_email_sent_at).toISOString() : null,
            costTotal: order.cost_total || 0,
            notes: notesRes.rows,
            invoiceNumber: invCheck.rows.length > 0 ? (invCheck.rows[0] as any).invoice_number : null,
            refunded_amount: Number(order.refunded_amount) || 0,
            stripe_charge_id: order.stripe_charge_id,
            // Pago según la tienda (sin consultar Stripe): permite ver de un vistazo qué pedidos no están cobrados.
            paidAt: order.paid_at ? new Date(order.paid_at).toISOString() : null,
            paymentMethod: order.payment_method || null,
            lastPaymentError: order.last_payment_error || null,
            refundRequests: (refundReqs.get(order.id) || []).map(refundRequestView),
          });
        }
        return res.json({
          orders: result,
          pagination: {
            page: p,
            limit: lim,
            total,
            totalPages
          }
        });
      }

      case 'update-order-status': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderId, status, reason } = req.body;
        if (!orderId || !status) return res.status(400).json({ error: 'Faltan datos' });
        const prev = (await pool.query('SELECT id, status, shipping_data, created_at FROM orders WHERE id = $1', [parseInt(orderId)])).rows[0];
        // El responsable sale del token de sesión (nunca de lo que mande el cliente): queda en el historial del pedido.
        await setOrdersStatus([parseInt(orderId)], String(status), String(jwtUser?.email || `usuario ${jwtUser?.user_id ?? '?'}`), 'panel');

        // Aviso al cliente al cancelar (solo la primera vez).
        if (status === 'cancelled' && prev && prev.status !== 'cancelled') {
          const c = orderContact(prev);
          if (c.email) {
            sendTemplatedEmail('order-cancelled', c.email, {
              orderId: prev.id, orderDate: prev.created_at, customerName: c.firstName,
              reason: reason ? String(reason).slice(0, 500) : undefined,
            }).catch((e) => console.error('[CANCEL EMAIL]', e.message));
          }
        }

        // Auto-generate invoice if manually moved to paid status
        if (status === 'processing' || status === 'completed') {
          try {
            await createInvoiceForOrder(parseInt(orderId));
            console.log(`[AUTO-INVOICE] Invoice auto-generated on manual status update for Order ${orderId}`);
          } catch (e: any) {
            console.error(`[AUTO-INVOICE ERROR] Failed to auto-generate invoice on manual status update for Order ${orderId}:`, e);
          }
        }
        return res.json({ success: true });
      }

      case 'update-order-items': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderId, items } = req.body;
        if (!orderId || !Array.isArray(items)) return res.status(400).json({ error: 'Faltan datos o ítems inválidos' });

        const parsedOrderId = parseInt(orderId);
        if (isNaN(parsedOrderId)) return res.status(400).json({ error: 'orderId no es válido' });

        // Obtener el pedido actual para preservar shipping_cost y discount_amount
        const existingOrderRes = await db.execute(sql`SELECT shipping_cost, discount_amount FROM orders WHERE id = ${parsedOrderId}`);
        if (existingOrderRes.rows.length === 0) {
          return res.status(404).json({ error: 'Pedido no encontrado' });
        }
        const existingOrder = existingOrderRes.rows[0] as any;
        const shippingCost = parseFloat(existingOrder.shipping_cost || 0);
        const discountAmount = parseFloat(existingOrder.discount_amount || 0);

        // Recalcular subtotal y costTotal
        let subtotal = 0;
        let costTotal = 0;
        for (const item of items) {
          const qty = Math.max(1, parseInt(item.quantity) || 1);
          const price = parseFloat(item.price) || 0;
          subtotal += (price * qty);

          if (item.product_id) {
            const pRes = await db.execute(sql`SELECT cost FROM products WHERE id = ${item.product_id}`);
            if (pRes.rows[0] && (pRes.rows[0] as any).cost) {
              costTotal += (parseFloat((pRes.rows[0] as any).cost as string) * qty);
            }
          }
        }

        const newTotal = Math.max(0, subtotal + shippingCost - discountAmount);

        // Borrar items antiguos e insertar los nuevos
        await db.execute(sql`DELETE FROM order_items WHERE order_id = ${parsedOrderId}`);
        for (const item of items) {
          const qty = Math.max(1, parseInt(item.quantity) || 1);
          const price = parseFloat(item.price) || 0;
          const productId = item.product_id ? parseInt(item.product_id) : null;
          await db.execute(sql`
            INSERT INTO order_items (order_id, product_id, quantity, price)
            VALUES (${parsedOrderId}, ${productId}, ${qty}, ${price})
          `);
        }

        // Actualizar order
        await db.execute(sql`
          UPDATE orders
          SET subtotal = ${subtotal},
              total = ${newTotal},
              cost_total = ${costTotal}
          WHERE id = ${parsedOrderId}
        `);

        // Devolver los items actualizados con los nombres de productos
        const itemsRes = await db.execute(sql`
          SELECT oi.*, p.name as product_name
          FROM order_items oi
          LEFT JOIN products p ON oi.product_id = p.id
          WHERE oi.order_id = ${parsedOrderId}
        `);

        return res.json({ 
          success: true, 
          subtotal, 
          total: newTotal, 
          costTotal, 
          items: itemsRes.rows 
        });
      }

      case 'bulk-update-orders': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderIds, status } = req.body;
        if (!orderIds || !Array.isArray(orderIds) || !status) return res.status(400).json({ error: 'Faltan datos' });
        
        await setOrdersStatus(orderIds.map((x: any) => parseInt(x)), String(status), String(jwtUser?.email || `usuario ${jwtUser?.user_id ?? '?'}`), 'lote');

        if (status === 'processing' || status === 'completed') {
          for (const id of orderIds) {
            try {
              await createInvoiceForOrder(parseInt(id));
            } catch (e: any) {
              console.error(`[AUTO-INVOICE ERROR] Failed for Order ${id}:`, e);
            }
          }
        }
        return res.json({ success: true });
      }

      // Ficha ampliada del pedido: estado REAL del pago en Stripe (en vivo, solo lectura), línea de tiempo, cliente, importes y origen.
      case 'order-insight': {
        const oid = parseIntSafe((req.query as any).orderId);
        if (!oid) return res.status(400).json({ error: 'Falta orderId' });
        const mode = String(stripeLiveKey || '').startsWith('sk_test_') ? 'test' : 'live';
        const insight = await getOrderInsight(oid, getStripeClient(req), mode);
        if (!insight) return res.status(404).json({ error: 'Pedido no encontrado' });
        return res.json(insight);
      }

      case 'get-order-notes': {
        const { orderId } = req.query as any;
        if (!orderId) return res.status(400).json({ error: 'Falta orderId' });
        const notesRes = await pool.query('SELECT * FROM order_notes WHERE order_id = $1 ORDER BY created_at DESC', [orderId]);
        return res.json(notesRes.rows);
      }

      case 'add-order-note': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderId, note, isCustomerNote } = req.body;
        if (!orderId || !note) return res.status(400).json({ error: 'Faltan datos' });
        
        const noteRes = await pool.query(
          'INSERT INTO order_notes (order_id, note, is_customer_note, created_by) VALUES ($1, $2, $3, $4) RETURNING *',
          [orderId, note, isCustomerNote ? true : false, email || 'Admin']
        );
        
        if (isCustomerNote) {
          try {
            const orderRes = await pool.query('SELECT user_id, shipping_data, created_at FROM orders WHERE id = $1', [orderId]);
            let toEmail = '';
            if (orderRes.rows.length > 0) {
              const order = orderRes.rows[0];
              if (order.shipping_data) {
                const sdata = JSON.parse(order.shipping_data);
                toEmail = sdata.email || '';
              }
            }
            if (toEmail) {
              const order = orderRes.rows[0];
              let customerName = '';
              try { customerName = JSON.parse(order.shipping_data || '{}').firstName || ''; } catch {}
              // Con cuenta, el cliente contesta desde «Mis pedidos» (la nota ya está allí). El «responder a»
              // es la red de seguridad: sale desde web@, buzón que solo recibe informes DMARC y nadie lee.
              await sendTemplatedEmail('order-note', toEmail, {
                orderId, orderDate: order.created_at, customerName, note: String(note), inAccount: Boolean(order.user_id),
              }, { replyTo: 'info@escapesymas.com' });
            }
          } catch(e) {
            console.error('Error sending note email:', e);
          }
        }
        return res.json(noteRes.rows[0]);
      }

      case 'resolve-refund-request': {
        if (req.method !== 'POST') return res.status(405).end();
        const { requestId, decision, amount, note } = req.body || {};
        const rr = (await pool.query('SELECT * FROM refund_requests WHERE id = $1', [parseInt(requestId)])).rows[0];
        if (!rr) return res.status(404).json({ error: 'Solicitud no encontrada' });
        if (rr.status !== 'pending') return res.status(409).json({ error: 'Esta solicitud ya está resuelta' });
        const cleanNote = String(note || '').trim().slice(0, 2000);

        if (decision === 'reject') {
          if (cleanNote.length < 5) return res.status(400).json({ error: 'Explica al cliente por qué se rechaza.' });
          await pool.query(`UPDATE refund_requests SET status = 'rejected', admin_note = $1, resolved_at = NOW() WHERE id = $2`, [cleanNote, rr.id]);
          const order = (await pool.query('SELECT id, shipping_data, created_at FROM orders WHERE id = $1', [rr.order_id])).rows[0];
          const c = orderContact(order);
          if (c.email) {
            sendTemplatedEmail('refund-rejected', c.email, {
              orderId: order.id, orderDate: order.created_at, customerName: c.firstName, note: cleanNote,
            }).catch((e) => console.error('[REFUND EMAIL]', e.message));
          }
          return res.json({ success: true, status: 'rejected' });
        }

        if (decision !== 'approve') return res.status(400).json({ error: 'Decisión no válida' });
        // El importe lo decide el equipo (por defecto, el estimado de la solicitud).
        const amountCents = amount != null && amount !== '' ? Math.round((parseFloat(amount) || 0) * 100) : rr.amount_cents;
        try {
          const { full, order } = await refundOrderPayment(rr.order_id, amountCents, 'requested_by_customer');
          await pool.query(
            `UPDATE refund_requests SET status = 'refunded', refunded_cents = $1, admin_note = NULLIF($2, ''), resolved_at = NOW() WHERE id = $3`,
            [amountCents, cleanNote, rr.id]);
          notifyRefund(order, amountCents, full, cleanNote);
          return res.json({ success: true, status: 'refunded', full });
        } catch (error: any) {
          if (!(error instanceof RefundError)) console.error('[STRIPE REFUND ERROR]', error.message);
          return res.status(400).json({ error: error.message });
        }
      }

      case 'refund-order': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderId, amount, reason, note } = req.body;
        const amountCents = Math.round((parseFloat(amount) || 0) * 100);
        if (!orderId) return res.status(400).json({ error: 'Faltan datos' });
        try {
          const { refund, full, order } = await refundOrderPayment(parseInt(orderId), amountCents, reason);
          notifyRefund(order, amountCents, full, note);
          return res.json({ success: true, refund: { id: refund.id, amount: refund.amount, status: refund.status }, full });
        } catch (error: any) {
          if (!(error instanceof RefundError)) console.error('[STRIPE REFUND ERROR]', error.message);
          return res.status(400).json({ error: error.message });
        }
      }

      case 'create-manual-order': {
        if (req.method !== 'POST') return res.status(405).end();
        const { customerData, items, shippingCost, generatePaymentLink } = req.body;
        if (!customerData || !items || items.length === 0) return res.status(400).json({ error: 'Faltan datos' });

        // calculate totals
        let subtotal = 0;
        let costTotal = 0;
        for (const it of items) {
           subtotal += (it.price * it.quantity);
           // get original cost
           const pRes = await db.execute(sql`SELECT cost FROM products WHERE id = ${it.id}`);
           if (pRes.rows[0] && (pRes.rows[0] as any).cost) {
             costTotal += (parseFloat((pRes.rows[0] as any).cost as string) * it.quantity);
           }
        }
        
        const total = subtotal + parseFloat(shippingCost || 0);

        try {
          // create order
          const oRes = await db.execute(sql`
            INSERT INTO orders (
              user_id, total, subtotal, shipping_cost, status, shipping_data, cost_total
            ) VALUES (
              ${customerData.userId || null}, ${total}, ${subtotal}, ${parseFloat(shippingCost || 0)}, 
              ${generatePaymentLink ? 'pending_payment' : 'processing'}, 
              ${JSON.stringify(customerData)}, ${costTotal}
            ) RETURNING id
          `);
          const orderId = oRes.rows[0].id;

          for (const it of items) {
             await db.execute(sql`
               INSERT INTO order_items (order_id, product_id, quantity, price)
               VALUES (${orderId}, ${it.id}, ${it.quantity}, ${it.price})
             `);
          }

          // El cobro se crea al abrir el enlace (/api/pay), con los importes
          // guardados en el pedido: los precios del admin ya vienen en céntimos.
          let paymentLinkUrl: string | null = null;
          if (generatePaymentLink) {
            paymentLinkUrl = paymentUrlFor(Number(orderId));
            if (customerData.email) {
              const created = await pool.query('SELECT created_at FROM orders WHERE id = $1', [orderId]);
              const emailItems = await orderEmailItems(Number(orderId));
              sendTemplatedEmail('payment-link', customerData.email, {
                orderId, orderDate: created.rows[0]?.created_at,
                customerName: customerData.firstName || customerData.name || '',
                url: paymentLinkUrl, total, items: emailItems,
              }).catch((e) => console.error('[EMAIL BACKGROUND ERROR]', e));
            }
          }

          return res.json({ success: true, orderId, paymentLinkUrl });

        } catch(e: any) {
          console.error('[MANUAL ORDER ERROR]', e);
          return res.status(400).json({ error: e.message });
        }
      }

      case 'search-customer': {
        const query = req.query.q as string;
        if (!query || query.length < 4) return res.json(null);
        
        try {
          const sqlQuery = sql`
            SELECT shipping_data FROM orders 
            WHERE shipping_data::text ILIKE ${'%' + query + '%'}
            ORDER BY created_at DESC 
            LIMIT 1
          `;
          const result = await db.execute(sqlQuery);
          if (result.rows.length > 0 && result.rows[0].shipping_data) {
            let data = typeof result.rows[0].shipping_data === 'string' ? JSON.parse(result.rows[0].shipping_data) : result.rows[0].shipping_data;
            if (data && (data.email?.includes(query) || data.phone?.includes(query))) {
              return res.json(data);
            }
          }
          return res.json(null);
        } catch(e) {
          console.error('[SEARCH CUSTOMER ERROR]', e);
          return res.status(500).json({ error: 'Error searching customer' });
        }
      }

      case 'delete-order': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderId } = req.body;
        if (!orderId) return res.status(400).json({ error: 'Faltan datos' });
        await db.execute(sql`
          DELETE FROM order_items
          WHERE order_id = ${parseInt(orderId)}
        `);
        await db.execute(sql`
          DELETE FROM orders
          WHERE id = ${parseInt(orderId)}
        `);
        return res.json({ success: true });
      }

      // ==========================================
      // REVIEWS ADMIN MANAGEMENT
      // ==========================================
      case 'reviews-list': {
        const { search = '', status = 'all', rating = 'all', page = '1', limit = '20', productId = '' } = req.query as any;
        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.max(1, Math.min(100, parseInt(limit) || 20));
        const offsetNum = (pageNum - 1) * limitNum;

        let whereConditions = [];
        // Filtro por producto: la ficha de producto del panel muestra sus reseñas.
        if (productId && parseInt(productId) > 0) {
          whereConditions.push(sql`r.product_id = ${parseInt(productId)}`);
        }
        if (status && status !== 'all') {
          whereConditions.push(sql`r.status = ${status}`);
        }
        if (rating && rating !== 'all' && !isNaN(parseInt(rating))) {
          whereConditions.push(sql`r.rating = ${parseInt(rating)}`);
        }
        if (search && search.trim() !== '') {
          const s = `%${search.trim()}%`;
          whereConditions.push(sql`(
            r.title ILIKE ${s} OR 
            r.content ILIKE ${s} OR 
            p.name ILIKE ${s} OR 
            p.sku ILIKE ${s} OR 
            u.email ILIKE ${s} OR 
            u.first_name ILIKE ${s} OR 
            u.last_name ILIKE ${s}
          )`);
        }

        const whereClause = whereConditions.length > 0
          ? sql`WHERE ${sql.join(whereConditions, sql` AND `)}`
          : sql``;

        const reviewsRes = await db.execute(sql`
          SELECT 
            r.id, r.product_id, r.user_id, r.order_id, r.rating, r.title, r.content,
            r.verified_purchase, r.status, r.created_at, r.updated_at,
            p.name as product_name, p.sku as product_sku, p.images as product_images,
            u.email as user_email, COALESCE(u.username, CONCAT(u.first_name, ' ', u.last_name), 'Usuario') as username
          FROM product_reviews r
          LEFT JOIN products p ON r.product_id = p.id
          LEFT JOIN users u ON r.user_id = u.id
          ${whereClause}
          ORDER BY r.created_at DESC
          LIMIT ${limitNum} OFFSET ${offsetNum}
        `);

        const countRes = await db.execute(sql`
          SELECT COUNT(*) as total FROM product_reviews r
          LEFT JOIN products p ON r.product_id = p.id
          LEFT JOIN users u ON r.user_id = u.id
          ${whereClause}
        `);

        const statsRes = await db.execute(sql`
          SELECT 
            COUNT(*) as total,
            COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending,
            COUNT(CASE WHEN status = 'approved' THEN 1 END) as approved,
            COUNT(CASE WHEN status = 'rejected' THEN 1 END) as rejected,
            COALESCE(AVG(rating)::numeric(2,1), 0) as average
          FROM product_reviews
        `);

        const statsRow = statsRes.rows[0] as any;

        return res.json({
          reviews: reviewsRes.rows,
          total: parseInt((countRes.rows[0] as any)?.total || '0'),
          stats: {
            total: parseInt(statsRow?.total || '0'),
            pending: parseInt(statsRow?.pending || '0'),
            approved: parseInt(statsRow?.approved || '0'),
            rejected: parseInt(statsRow?.rejected || '0'),
            average: parseFloat(statsRow?.average || '0')
          }
        });
      }

      case 'update-review-status': {
        if (req.method !== 'POST') return res.status(405).end();
        const { reviewId, status } = req.body;
        if (!reviewId || !['pending', 'approved', 'rejected'].includes(status)) {
          return res.status(400).json({ error: 'reviewId y status válidos son requeridos' });
        }

        const updateRes = await db.execute(sql`
          UPDATE product_reviews 
          SET status = ${status}, updated_at = NOW()
          WHERE id = ${parseInt(reviewId)}
          RETURNING product_id
        `);

        if (updateRes.rows.length === 0) {
          return res.status(404).json({ error: 'Reseña no encontrada' });
        }

        const productId = (updateRes.rows[0] as any).product_id;

        // Recalcular estadísticas del producto afectado
        const pStats = await db.execute(sql`
          SELECT 
            COALESCE(AVG(rating)::numeric(2,1), 0) as avg_rating,
            COUNT(*) as review_count
          FROM product_reviews
          WHERE product_id = ${productId} AND status = 'approved'
        `);

        const avg = parseFloat((pStats.rows[0] as any)?.avg_rating || '0');
        const count = parseInt((pStats.rows[0] as any)?.review_count || '0');

        return res.json({ success: true, productId, avg_rating: avg, review_count: count });
      }

      case 'delete-review': {
        if (req.method !== 'POST') return res.status(405).end();
        const { reviewId } = req.body;
        if (!reviewId) return res.status(400).json({ error: 'reviewId es requerido' });

        const reviewRes = await db.execute(sql`
          SELECT product_id FROM product_reviews WHERE id = ${parseInt(reviewId)}
        `);

        if (reviewRes.rows.length === 0) {
          return res.status(404).json({ error: 'Reseña no encontrada' });
        }

        const productId = (reviewRes.rows[0] as any).product_id;

        await db.execute(sql`DELETE FROM product_reviews WHERE id = ${parseInt(reviewId)}`);

        // Recalcular estadísticas
        const pStats = await db.execute(sql`
          SELECT 
            COALESCE(AVG(rating)::numeric(2,1), 0) as avg_rating,
            COUNT(*) as review_count
          FROM product_reviews
          WHERE product_id = ${productId} AND status = 'approved'
        `);

        const avg = parseFloat((pStats.rows[0] as any)?.avg_rating || '0');
        const count = parseInt((pStats.rows[0] as any)?.review_count || '0');

        return res.json({ success: true, productId, avg_rating: avg, review_count: count });
      }

      case 'send-dropshipping-order': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderId } = req.body;
        if (!orderId) return res.status(400).json({ error: 'Falta orderId' });

        const orderIdInt = parseInt(orderId);
        const orderRes = await db.execute(sql`SELECT * FROM orders WHERE id = ${orderIdInt}`);
        if (orderRes.rows.length === 0) {
          return res.status(404).json({ error: 'Pedido no encontrado' });
        }
        const order = orderRes.rows[0] as any;

        // La referencia de Bihr es «part_number» (p. ej. 1080631), no nuestro
        // sku (el código del fabricante, p. ej. 010465): mandando el sku, Bihr no
        // encontraba la referencia y el carrito se quedaba sin envío.
        const itemsRes = await db.execute(sql`
          SELECT oi.*, p.sku, p.part_number
          FROM order_items oi
          LEFT JOIN products p ON oi.product_id = p.id
          WHERE oi.order_id = ${orderIdInt}
        `);

        if (itemsRes.rows.length === 0) {
          return res.status(400).json({ error: 'El pedido no tiene artículos' });
        }

        const shippingData = trimEspacios(order.shipping_data ? JSON.parse(order.shipping_data as string) : {});

        const dir = partesDireccion(shippingData);
        const deliveryAddress = {
          firstName: shippingData.firstName || '',
          lastName: shippingData.lastName || '',
          companyName: shippingData.companyName || '',
          street: dir.calle,
          zipCode: dir.cp,
          city: dir.ciudad,
          countryCode: dir.pais,
          phoneNumber: shippingData.phone || '',
          email: shippingData.email || '',
        };

        const items = itemsRes.rows.map((item: any) => ({
          productCode: item.part_number || item.sku,
          quantity: item.quantity,
        }));

        // ¿Bihr puede entregar esta referencia directamente al cliente?
        // (en la v3 se llama isDropShippingAllowed; el catálogo v2.1 no lo decía bien)
        // Si la consulta falla, se deja sin dato (null): no es lo mismo «no lo
        // entrega» que «no se ha podido preguntar».
        let dropeable: boolean | null = null;
        try {
          const { getBihrV3ProductDetails } = await import('./lib/bihr-v3.js');
          const detalles = await getBihrV3ProductDetails(items.map((i: any) => i.productCode));
          dropeable = detalles.length > 0 ? detalles.every((d: any) => d.isDropShippingAllowed === true) : null;
        } catch (detErr: any) {
          console.error('[BIHR DROPSHIP CHECK ERROR]:', detErr.message);
        }

        // Un pedido que Bihr ya ha comprado no se vuelve a enviar.
        if (order.bihr_order_id) {
          return res.status(400).json({ error: 'Este pedido ya está confirmado en Bihr' });
        }

        try {
          const { createBihrV3Cart, prepararCarritoBihr, normalizarDireccionBihr, reintentarModosBihr } = await import('./lib/bihr-v3.js');
          // Calle de ≤35 caracteres (el resto a la línea 2) y teléfono con +34: así lo espera Bihr.
          const direccion = normalizarDireccionBihr({
            firstName: deliveryAddress.firstName,
            lastName: deliveryAddress.lastName,
            line1: deliveryAddress.street,
            line2: deliveryAddress.companyName || '',
            zipCode: deliveryAddress.zipCode,
            town: deliveryAddress.city,
            country: deliveryAddress.countryCode,
            phone: deliveryAddress.phoneNumber,
          });
          // Bihr exige una referencia única por carrito (desde junio de 2026): la primera vez es
          // `order_<id>`; al reenviar (o si Bihr dice que ya existe) se le añade un sufijo.
          const referencia = (reenvio: boolean) =>
            reenvio ? `order_${order.id}_${Date.now().toString(36)}` : `order_${order.id}`;
          const crear = (ref: string) => createBihrV3Cart({
            customerReference: ref,
            entries: items.map((it: any) => ({ partNumber: it.productCode, quantity: it.quantity })),
            // «Default» no calculaba el envío de los carritos con cliente final (28/12/2026): con «Cheapest» sí.
            deliveryMode: 'Cheapest',
            // Con esta dirección, Bihr entrega directamente al cliente final.
            dropShippingAddress: direccion,
          });
          const esReenvio = Boolean(order.bihr_request_id);
          let creada;
          try {
            creada = await crear(referencia(esReenvio));
          } catch (e1: any) {
            if (esReenvio || !/referen|unique|duplic|already/i.test(String(e1?.message || ''))) throw e1;
            creada = await crear(referencia(true));
          }

          // Se espera a que Bihr termine y a que el carrito traiga el modo de entrega (hasta ~25 s; si no, PATCH con otros modos).
          const listo = await prepararCarritoBihr(creada, '', 25000);
          // Si Bihr aun así no calcula el envío, se ajusta el carrito con otros modos de entrega (PATCH).
          if (listo.cartId && !listo.modoEntregaOk && !/fail/i.test(String(listo.peticion.status || ''))) {
            const extra = await reintentarModosBihr(
              listo.peticion.id || creada.id,
              listo.cartId,
              items.map((it: any) => ({ partNumber: it.productCode, quantity: it.quantity })),
              direccion,
            );
            if (extra) {
              const c = extra.carrito;
              listo.carrito = c;
              listo.modoEntregaOk = true;
              listo.deliveryCost = c.deliveryCost != null ? Math.round(Number(c.deliveryCost) * 100) : null;
              listo.total = c.totalPrice != null ? Math.round(Number(c.totalPrice) * 100) : null;
              listo.puntoEnvio = c.entriesPerShippingPoint ? Object.keys(c.entriesPerShippingPoint).join(', ') : null;
              listo.modoEntrega = JSON.stringify(c.deliveryModePerShippingPoint);
            }
          }
          const peticion = listo.peticion;
          const requestId = peticion.id || creada.id || '';
          const estado = peticion.status || creada.status || 'unknown';
          const cartId = listo.cartId;
          // Bihr marca «Cancelled» el carrito aunque quede utilizable (manual: «parcialmente listo»):
          // el pedido solo es un error si no hay carrito o no tiene modo de entrega.
          const fallida = /fail|error/i.test(estado);
          const utilizable = Boolean(listo.carrito) && listo.modoEntregaOk && !fallida;
          const enCurso = !listo.finalizada;
          const nuevoEstado = utilizable || enCurso ? 'pending_bihr' : 'error';
          const motivo = utilizable
            ? null
            : peticion.errorMessage
              || (enCurso ? 'Bihr aún no ha terminado de preparar el carrito' : 'Bihr no ha preparado el carrito')
              + (listo.carrito && !listo.modoEntregaOk ? ' (sin modo de entrega)' : '');

          await db.execute(sql`
            UPDATE orders
            SET bihr_request_id = ${requestId || null},
                bihr_cart_id = ${cartId || null},
                bihr_cart_status = ${listo.carrito?.status || estado},
                bihr_dropshipping_ok = ${dropeable},
                bihr_delivery_cost = ${listo.deliveryCost},
                bihr_total = ${listo.total},
                bihr_delivery_mode_ok = ${utilizable},
                bihr_message = ${peticion.errorMessage || null},
                dropshipping_status = ${nuevoEstado}
            WHERE id = ${orderIdInt}
          `);

          // Solo se avisa al móvil de los problemas: quien pulsa el botón ya está viendo el resultado.
          if (nuevoEstado === 'error') {
            try {
              const { notifyDropshippingStatus } = await import('./pushService.js');
              await notifyDropshippingStatus({ orderId: orderIdInt, status: 'error', motivo: motivo || undefined });
            } catch (pushErr: any) {
              console.error('[DROPSHIPPING PUSH ERROR]:', pushErr.message);
            }
          }

          const eur = (c: number | null) => (c == null ? '—' : `${(c / 100).toFixed(2).replace('.', ',')} €`);
          return res.json({
            success: true,
            requestId,
            cartId,
            status: estado,
            cartStatus: listo.carrito?.status || estado,
            // «listo» = se puede confirmar: carrito con modo de entrega.
            listo: utilizable,
            enCurso,
            cancelado: /cancel|fail|error/i.test(estado),
            deliveryCost: listo.deliveryCost,
            total: listo.total,
            puntoEnvio: listo.puntoEnvio,
            modoEntregaOk: utilizable,
            dropshippingStatus: nuevoEstado,
            dropshippingAllowed: dropeable,
            message: peticion.errorMessage || null,
            resumen: utilizable
              ? `Carrito ${cartId} listo en Bihr: envío ${eur(listo.deliveryCost)} · total ${eur(listo.total)}${listo.puntoEnvio ? ` · punto de envío ${listo.puntoEnvio}` : ''}`
              : (motivo || 'Bihr no ha preparado el carrito'),
          });
        } catch (e: any) {
          console.error('[DROPSHIPPING SEND ERROR]:', e);
          await db.execute(sql`
            UPDATE orders SET bihr_message = ${String(e.message || e).slice(0, 500)} WHERE id = ${orderIdInt}
          `);
          return res.status(500).json({ error: e.message || 'Error al enviar pedido a Bihr' });
        }
      }

      // Pedidos de Bihr sincronizados con su API (28/12/2026): GET = lo que tenemos guardado (copia de Bihr),
      // POST = pregunta ahora a Bihr (todos o uno con {bihrOrderId}). Solo lee de Bihr: nunca compra.
      case 'bihr-orders': {
        const { estadoBihrLegible, sincronizarPedidosBihr } = await import('./lib/bihr-orders.js');
        if (req.method === 'POST') {
          const { bihrOrderId } = req.body || {};
          const r = await sincronizarPedidosBihr(bihrOrderId ? String(bihrOrderId) : undefined);
          return res.json({ success: true, ...r });
        }
        const confirmados = await db.execute(sql`
          SELECT o.id AS order_id, o.status AS our_status, o.dropshipping_status, o.shipping_data, o.created_at AS our_created,
                 o.bihr_order_id, o.bihr_request_id, o.tracking_number,
                 b.bihr_status, b.customer_reference, b.bihr_created_at, b.delivery_cost_cents, b.total_cents,
                 b.entries, b.delivery_orders, b.delivery_address, b.raw, b.last_synced_at, b.last_status_change_at, b.last_error,
                 b.shipments, o.tracking_url
          FROM orders o
          LEFT JOIN bihr_orders b ON b.bihr_order_id = o.bihr_order_id
          WHERE coalesce(o.bihr_order_id, '') <> ''
          ORDER BY o.id DESC
          LIMIT 200
        `);
        const pendientes = await db.execute(sql`
          SELECT id, status, dropshipping_status, shipping_data, created_at, bihr_cart_id, bihr_cart_status,
                 bihr_delivery_cost, bihr_total, bihr_delivery_mode_ok, bihr_message
          FROM orders
          WHERE coalesce(bihr_request_id, '') <> '' AND coalesce(bihr_order_id, '') = ''
            AND created_at >= now() - interval '60 days'
          ORDER BY id DESC
          LIMIT 100
        `);
        const nombreDe = (sd: any) => {
          try { const j = typeof sd === 'string' ? JSON.parse(sd) : (sd || {}); return `${j.firstName || ''} ${j.lastName || ''}`.trim(); } catch { return ''; }
        };
        const pedidos = confirmados.rows.map((o: any) => ({
          orderId: Number(o.order_id),
          cliente: nombreDe(o.shipping_data),
          ourStatus: o.our_status,
          dropshippingStatus: o.dropshipping_status,
          bihrOrderId: o.bihr_order_id,
          estado: o.bihr_status || null,
          estadoLegible: o.bihr_status ? estadoBihrLegible(o.bihr_status) : 'Aún sin sincronizar',
          referencia: o.customer_reference || null,
          creadoBihr: o.bihr_created_at ? new Date(o.bihr_created_at).toISOString() : null,
          envioCents: o.delivery_cost_cents,
          totalCents: o.total_cents,
          lineas: o.entries || [],
          entregas: o.delivery_orders || [],
          direccion: o.delivery_address || null,
          raw: o.raw || null,
          tracking: o.tracking_number || null,
          trackingUrl: o.tracking_url || null,
          envios: o.shipments || [],
          // El número con el que Bihr lo llama en sus correos, facturas y en mybihr.com.
          numeroBihr: (Array.isArray(o.raw) ? o.raw : []).map((r: any) => r?.code).filter(Boolean),
          sincronizado: o.last_synced_at ? new Date(o.last_synced_at).toISOString() : null,
          cambioEstado: o.last_status_change_at ? new Date(o.last_status_change_at).toISOString() : null,
          error: o.last_error || null,
        }));
        const carritos = pendientes.rows.map((o: any) => ({
          orderId: Number(o.id),
          cliente: nombreDe(o.shipping_data),
          ourStatus: o.status,
          dropshippingStatus: o.dropshipping_status || 'not_sent',
          cartId: o.bihr_cart_id,
          cartStatus: o.bihr_cart_status,
          envioCents: o.bihr_delivery_cost,
          totalCents: o.bihr_total,
          modoEntregaOk: o.bihr_delivery_mode_ok === true,
          mensaje: o.bihr_message || null,
          creado: o.created_at ? new Date(o.created_at).toISOString() : null,
        }));
        return res.json({ pedidos, carritos, generado: new Date().toISOString() });
      }

      // Tareas pendientes del equipo (27/12/2026): tablero por estado y calendario por fecha y hora.
      case 'tasks': {
        const prioridades = ['alta', 'media', 'baja'];
        const estados = ['pendiente', 'en_curso', 'hecha'];
        // Una fecha de calendario ('YYYY-MM-DD') o null si no lleva fecha.
        const fechaISO = (v: any): string | null => {
          const s = String(v ?? '').trim();
          return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(`${s}T00:00:00Z`).getTime()) ? s : null;
        };
        const aISO = (v: any): string | null => {
          const d = v ? new Date(v) : null;
          return d && !isNaN(d.getTime()) ? d.toISOString() : null;
        };
        // La antelación del recordatorio en minutos (null = sin recordatorio), con tope de una semana.
        const minutosDe = (v: any): number | null =>
          v === null || v === undefined || v === '' ? null : Math.min(Math.max(parseIntSafe(v) || 0, 0), 10080);
        const fila = (t: any) => ({
          id: Number(t.id),
          title: t.title,
          detail: t.detail,
          area: t.area,
          priority: t.priority,
          status: t.status,
          dueDate: t.due_date || null,
          dueTime: t.due_time || null,
          reminderMinutes: t.reminder_minutes ?? null,
          reminderAt: aISO(t.reminder_at),
          reminderSentAt: aISO(t.reminder_sent_at),
          doneAt: aISO(t.done_at),
          createdAt: aISO(t.created_at),
        });

        if (req.method === 'GET') {
          const r = await db.execute(sql`
            SELECT id, title, detail, area, priority, status,
                   to_char(due_date, 'YYYY-MM-DD') AS due_date, to_char(due_time, 'HH24:MI') AS due_time,
                   reminder_minutes, reminder_at, reminder_sent_at, done_at, created_at
            FROM tasks
            ORDER BY (status = 'hecha'),
                     due_date NULLS LAST,
                     due_time NULLS LAST,
                     CASE priority WHEN 'alta' THEN 0 WHEN 'media' THEN 1 ELSE 2 END,
                     id DESC
          `);
          return res.json(r.rows.map(fila));
        }

        if (req.method === 'POST') {
          const { title, detail, area, priority, due_date, due_time, reminder_minutes } = req.body || {};
          const t = String(title || '').trim().slice(0, 200);
          if (!t) return res.status(400).json({ error: 'Falta el título de la tarea' });
          const fecha = fechaISO(due_date);
          if (!fecha) return res.status(400).json({ error: 'Falta la fecha de la tarea' });
          const { calcularRecordatorio, horaValida } = await import('./lib/task-reminders.js');
          const hora = String(due_time || '09:00').trim();
          if (!horaValida(hora)) return res.status(400).json({ error: 'La hora no es válida' });
          const minutos = minutosDe(reminder_minutes);
          const d = String(detail || '').trim().slice(0, 2000);
          const a = String(area || '').trim().slice(0, 60) || 'General';
          const p = prioridades.includes(priority) ? priority : 'media';
          const aviso = calcularRecordatorio(fecha, hora, minutos);
          const r = await db.execute(sql`
            INSERT INTO tasks (title, detail, area, priority, due_date, due_time, reminder_minutes, reminder_at)
            VALUES (${t}, ${d}, ${a}, ${p}, ${fecha}::date, ${hora}::time, ${minutos}, ${aviso})
            RETURNING id
          `);
          return res.json({ success: true, id: Number(r.rows[0]?.id) });
        }

        if (req.method === 'PATCH') {
          const { id, title, detail, area, priority, status, due_date, due_time, reminder_minutes } = req.body || {};
          const idInt = parseIntSafe(id);
          if (!idInt) return res.status(400).json({ error: 'Falta la tarea' });
          const prev = await db.execute(sql`
            SELECT id, title, detail, area, priority, status,
                   to_char(due_date, 'YYYY-MM-DD') AS due_date, to_char(due_time, 'HH24:MI') AS due_time,
                   reminder_minutes, reminder_sent_at, done_at
            FROM tasks WHERE id = ${idInt}
          `);
          if (!prev.rows.length) return res.status(404).json({ error: 'Tarea no encontrada' });
          const t = prev.rows[0] as any;
          const { calcularRecordatorio, horaValida } = await import('./lib/task-reminders.js');

          const nuevoTitulo = title !== undefined ? (String(title).trim().slice(0, 200) || t.title) : t.title;
          const nuevoDetalle = detail !== undefined ? String(detail).trim().slice(0, 2000) : t.detail;
          const nuevaArea = area !== undefined ? (String(area).trim().slice(0, 60) || 'General') : t.area;
          const nuevaPrioridad = prioridades.includes(priority) ? priority : t.priority;
          const nuevoEstado = estados.includes(status) ? status : t.status;
          const nuevaFecha = due_date !== undefined ? fechaISO(due_date) : (t.due_date || null);
          if (!nuevaFecha) return res.status(400).json({ error: 'Falta la fecha de la tarea' });
          const horaPrevia = t.due_time || '09:00';
          const nuevaHora = due_time !== undefined ? String(due_time || '').trim() : horaPrevia;
          if (!horaValida(nuevaHora)) return res.status(400).json({ error: 'La hora no es válida' });
          const minutosPrevios = t.reminder_minutes ?? null;
          const nuevosMinutos = reminder_minutes !== undefined ? minutosDe(reminder_minutes) : minutosPrevios;

          // Si cambia la fecha, la hora o la antelación, el recordatorio se recalcula y se vuelve a avisar.
          const cambiaAviso = nuevaFecha !== (t.due_date || null) || nuevaHora !== horaPrevia || nuevosMinutos !== minutosPrevios;
          const nuevoAviso = calcularRecordatorio(nuevaFecha, nuevaHora, nuevosMinutos);
          const cambiaEstado = nuevoEstado !== t.status;
          // «done_at» solo cambia cuando cambia el estado: al editar una tarea ya hecha no se pierde su fecha.
          const hecho = nuevoEstado === 'hecha' ? (cambiaEstado ? new Date() : t.done_at) : null;
          // Reabierta y con un aviso aún por llegar: se vuelve a avisar.
          const reabre = cambiaEstado && t.status === 'hecha' && nuevoEstado !== 'hecha'
            && Boolean(nuevoAviso) && nuevoAviso!.getTime() > Date.now();
          const avisoEnviado = (cambiaAviso || reabre) ? null : t.reminder_sent_at;

          await db.execute(sql`
            UPDATE tasks
            SET title = ${nuevoTitulo}, detail = ${nuevoDetalle}, area = ${nuevaArea},
                priority = ${nuevaPrioridad}, status = ${nuevoEstado},
                due_date = ${nuevaFecha}::date, due_time = ${nuevaHora}::time,
                reminder_minutes = ${nuevosMinutos}, reminder_at = ${nuevoAviso}, reminder_sent_at = ${avisoEnviado},
                done_at = ${hecho}, updated_at = NOW()
            WHERE id = ${idInt}
          `);
          return res.json({ success: true });
        }

        if (req.method === 'DELETE') {
          const id = req.query.id ?? (req.body || {}).id;
          const idInt = parseIntSafe(id);
          if (!idInt) return res.status(400).json({ error: 'Falta la tarea' });
          await db.execute(sql`DELETE FROM tasks WHERE id = ${idInt}`);
          return res.json({ success: true });
        }

        return res.status(405).end();
      }

      // Mensajes predefinidos para las notas de pedido (con {{nombre}} y {{pedido}}).
      case 'order-note-templates': {
        if (req.method === 'GET') {
          const r = await db.execute(sql`SELECT id, title, body, updated_at FROM order_note_templates ORDER BY id`);
          return res.json(r.rows);
        }
        if (req.method === 'POST') {
          const { id, title, body, borrar } = req.body || {};
          if (borrar) {
            await db.execute(sql`DELETE FROM order_note_templates WHERE id = ${parseIntSafe(id)}`);
            return res.json({ success: true });
          }
          const t = String(title || '').trim();
          const b = String(body || '').trim();
          if (!t || !b) return res.status(400).json({ error: 'Faltan el título o el texto' });
          if (id) {
            await db.execute(sql`UPDATE order_note_templates SET title = ${t}, body = ${b}, updated_at = NOW() WHERE id = ${parseIntSafe(id)}`);
          } else {
            await db.execute(sql`INSERT INTO order_note_templates (title, body) VALUES (${t}, ${b})`);
          }
          return res.json({ success: true });
        }
        return res.status(405).end();
      }

      // Margen del pedido y, por línea, si Bihr lo entrega directamente al cliente.
      case 'order-margin': {
        const { orderId } = req.query as any;
        if (!orderId) return res.status(400).json({ error: 'Falta orderId' });
        const orderIdInt = parseInt(orderId);
        const oRes = await db.execute(sql`
          SELECT id, total, subtotal, shipping_cost, discount_amount, tax_amount, tax_rate,
                 bihr_delivery_cost, bihr_total, bihr_cart_id, bihr_order_id
          FROM orders WHERE id = ${orderIdInt}`);
        if (oRes.rows.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' });
        const o = oRes.rows[0] as any;

        const iRes = await db.execute(sql`
          SELECT oi.product_id, oi.quantity, oi.price,
                 p.name, p.sku, p.part_number, p.cost, p.stock,
                 p.bihr_direct_ok, p.bihr_direct_checked_at, p.delivery_plant, p.dropshipping
          FROM order_items oi
          LEFT JOIN products p ON p.id = oi.product_id
          WHERE oi.order_id = ${orderIdInt}`);

        const total = Number(o.total) || 0;
        const iva = Number(o.tax_amount) || 0;
        const baseImponible = total - iva;
        const costeProductos = (iRes.rows as any[]).reduce((s, it) => s + (Number(it.cost) || 0) * (Number(it.quantity) || 0), 0);
        // Comisión de Stripe: 1,5 % + 0,25 € (la misma que usa lib/chat-commission.ts).
        const comisionStripe = Math.round(total * 0.015) + 25;
        // Lo que Bihr cobra por el envío, si el carrito ya lo trae; si no, no se sabe.
        const costeEnvio = o.bihr_delivery_cost != null ? Number(o.bihr_delivery_cost) : null;
        const margen = baseImponible - costeProductos - comisionStripe - (costeEnvio || 0);

        return res.json({
          success: true,
          total,
          iva,
          baseImponible,
          costeProductos,
          comisionStripe,
          costeEnvio,
          margen,
          margenPct: baseImponible > 0 ? Math.round((margen / baseImponible) * 1000) / 10 : null,
          lineas: (iRes.rows as any[]).map((it) => ({
            productId: it.product_id,
            nombre: it.name,
            sku: it.sku,
            partNumber: it.part_number,
            cantidad: Number(it.quantity) || 0,
            precioUnitario: Number(it.price) || 0,
            costeUnitario: Number(it.cost) || 0,
            stock: Number(it.stock) || 0,
            entregaDirecta: it.bihr_direct_ok === null || it.bihr_direct_ok === undefined ? null : it.bihr_direct_ok === true,
            checkedAt: it.bihr_direct_checked_at || null,
            planta: it.delivery_plant || null,
          })),
        });
      }

      // Lanzar a mano la sincronización de «¿Bihr entrega el producto al cliente?».
      // Corre en segundo plano (tarda minutos) y se consulta con sync-bihr-direct-status.
      case 'sync-bihr-direct': {
        if (req.method !== 'POST') return res.status(405).end();
        const { lanzarSyncBihrDirectEnSegundoPlano } = await import('./lib/bihr-direct.js');
        const r = lanzarSyncBihrDirectEnSegundoPlano();
        await pool.query(
          `INSERT INTO catalog_meta (key, value) VALUES ('bihr_direct_daily', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date())]
        ).catch(() => {});
        return res.json({ ...r, mensaje: r.started ? 'Sincronización lanzada en segundo plano' : 'Ya hay una en marcha' });
      }

      case 'sync-bihr-direct-status': {
        const { estadoSyncBihrDirect } = await import('./lib/bihr-direct.js');
        const e = estadoSyncBihrDirect();
        const sin = await pool.query('SELECT count(*)::int AS n FROM products WHERE bihr_direct_ok IS FALSE');
        const con = await pool.query('SELECT count(*)::int AS n FROM products WHERE bihr_direct_ok IS TRUE');
        return res.json({ ...e, sinEntregaDirecta: sin.rows[0]?.n || 0, conEntregaDirecta: con.rows[0]?.n || 0 });
      }

      // Verificar el carrito en Bihr: si sigue existiendo, cuánto cuesta el
      // envío y qué le falta. También sirve cuando se ha borrado en Bihr.
      case 'check-bihr-cart': {
        const { orderId } = req.query as any;
        if (!orderId) return res.status(400).json({ error: 'Falta orderId' });
        const orderIdInt = parseInt(orderId);
        const orderRes = await db.execute(sql`SELECT * FROM orders WHERE id = ${orderIdInt}`);
        if (orderRes.rows.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' });
        const order = orderRes.rows[0] as any;
        if (!order.bihr_request_id && !order.bihr_cart_id) {
          return res.json({ success: true, existe: false, motivo: 'Este pedido aún no se ha enviado a Bihr' });
        }

        try {
          const { getBihrV3Request, getBihrV3CartSafe } = await import('./lib/bihr-v3.js');

          let estado = '';
          let mensaje: string | null = null;
          let cartId = order.bihr_cart_id || '';

          if (order.bihr_request_id) {
            const peticion = await getBihrV3Request(order.bihr_request_id).catch(() => null as any);
            if (peticion) {
              estado = peticion.status || '';
              mensaje = peticion.errorMessage || null;
              cartId = peticion.cartId || cartId;
              const parcial = /Cart \[([0-9]+)\]/i.exec(mensaje || '');
              if (!cartId && parcial) cartId = parcial[1];
            }
          }

          const carrito = cartId ? await getBihrV3CartSafe(cartId) : null;
          const existe = Boolean(carrito);

          // Bihr devuelve los importes en euros y las columnas son enteros en céntimos:
          // sin convertir, Postgres rechaza el decimal y no se guarda nada (26/12/2026).
          const deliveryCost = carrito?.deliveryCost != null ? Math.round(Number(carrito.deliveryCost) * 100) : null;
          const total = carrito?.totalPrice != null ? Math.round(Number(carrito.totalPrice) * 100) : null;
          const puntoEnvio = carrito?.entriesPerShippingPoint
            ? Object.keys(carrito.entriesPerShippingPoint).join(', ')
            : null;
          const modoEntrega = carrito?.deliveryModePerShippingPoint
            ? JSON.stringify(carrito.deliveryModePerShippingPoint)
            : null;
          // Sin modo de entrega Bihr no sabe cómo enviar: no se puede confirmar.
          const modoEntregaOk = Boolean(
            carrito?.deliveryModePerShippingPoint
            && Object.keys(carrito.deliveryModePerShippingPoint).length > 0
          );
          const lineas = (carrito?.entries || []).map((e: any) => ({
            partNumber: e.partNumber, quantity: e.quantity,
            totalPrice: e.totalPrice?.value ?? e.totalPrice ?? null,
          }));

          const resumen = !existe
            ? (cartId ? `El carrito ${cartId} ya no existe en Bihr` : 'Bihr no ha creado ningún carrito para este pedido')
            : `Carrito ${carrito?.code || cartId}: ${carrito?.status || 'sin estado'}` +
              (typeof deliveryCost === 'number' ? ` · envío ${(deliveryCost / 100).toFixed(2).replace('.', ',')} €` : '') +
              (typeof total === 'number' ? ` · total ${(total / 100).toFixed(2).replace('.', ',')} €` : '') +
              (puntoEnvio ? ` · punto de envío ${puntoEnvio}` : '') +
              (!modoEntrega || modoEntrega === '{}' ? ' · SIN modo de entrega' : '');

          // Estado del pedido: carrito borrado o sin modo de entrega = error de Bihr.
          const nuevoEstado = !existe || !modoEntregaOk ? 'error' : 'pending_bihr';

          await db.execute(sql`
            UPDATE orders
            SET bihr_cart_id = ${existe ? (carrito?.code || cartId) : (cartId || null)},
                bihr_cart_status = ${existe ? (carrito?.status || estado || null) : 'borrado'},
                bihr_delivery_cost = ${deliveryCost},
                bihr_total = ${total},
                bihr_message = ${mensaje},
                bihr_delivery_mode_ok = ${existe && modoEntregaOk},
                dropshipping_status = ${nuevoEstado}
            WHERE id = ${orderIdInt}
          `);

          return res.json({
            success: true,
            existe,
            cartId: carrito?.code || cartId || null,
            estado: estado || null,
            status: carrito?.status || null,
            deliveryCost,
            total,
            puntoEnvio,
            modoEntrega,
            modoEntregaOk,
            lineas,
            mensaje,
            resumen,
            dropshippingStatus: nuevoEstado,
          });
        } catch (e: any) {
          console.error('[BIHR CART CHECK ERROR]:', e);
          return res.status(500).json({ error: e.message || 'Error al verificar el carrito en Bihr' });
        }
      }

      // Convertir el carrito de Bihr en pedido. Esto YA es la compra: Bihr cobra
      // y entrega. Lo pulsa el administrador en el panel, a mano.
      case 'confirm-bihr-order': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderId } = req.body;
        if (!orderId) return res.status(400).json({ error: 'Falta orderId' });
        const orderIdInt = parseInt(orderId);
        const orderRes = await db.execute(sql`SELECT * FROM orders WHERE id = ${orderIdInt}`);
        if (orderRes.rows.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' });
        const order = orderRes.rows[0] as any;
        if (!order.bihr_request_id) {
          return res.status(400).json({ error: 'Este pedido no tiene carrito en Bihr: envíalo antes a Bihr' });
        }
        if (order.bihr_order_id) {
          return res.json({ success: true, orderId: order.bihr_order_id, yaConfirmado: true });
        }

        try {
          const { createBihrV3Order } = await import('./lib/bihr-v3.js');
          const peticion = await createBihrV3Order(order.bihr_request_id);
          const bihrOrderId = peticion.orderId || '';
          await db.execute(sql`
            UPDATE orders
            SET bihr_order_id = ${bihrOrderId || null},
                bihr_cart_status = ${peticion.status || 'unknown'},
                bihr_message = ${peticion.errorMessage || null},
                dropshipping_status = 'ordered'
            WHERE id = ${orderIdInt}
          `);
          return res.json({ success: true, orderId: bihrOrderId, status: peticion.status, message: peticion.errorMessage || null });
        } catch (e: any) {
          console.error('[BIHR CONFIRM ERROR]:', e);
          await db.execute(sql`
            UPDATE orders SET bihr_message = ${String(e.message || e).slice(0, 500)} WHERE id = ${orderIdInt}
          `);
          return res.status(500).json({ error: e.message || 'Error al confirmar el pedido en Bihr' });
        }
      }

      // Seguimiento a mano: se pega el número de DHL (o su enlace) y el pedido pasa a «Enviado».
      // No escribe al cliente.
      case 'set-tracking': {
        if (req.method !== 'POST') return res.status(405).end();
        const orderIdInt = parseInt(req.body?.orderId);
        if (!orderIdInt) return res.status(400).json({ error: 'Falta orderId' });
        const { interpretarSeguimiento } = await import('./lib/bihr-envios.js');
        const dato = interpretarSeguimiento(req.body?.tracking);
        if (!dato) return res.status(400).json({ error: 'Pega el número de seguimiento (por ejemplo JJD…) o el enlace completo' });
        const existe = await pool.query('SELECT id FROM orders WHERE id = $1', [orderIdInt]);
        if (existe.rows.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' });
        const { anotarSeguimientoManual } = await import('./lib/bihr-orders.js');
        await anotarSeguimientoManual(orderIdInt, dato, String(jwtUser?.email || `usuario ${jwtUser?.user_id ?? '?'}`));
        const r = (await pool.query(
          'SELECT status, dropshipping_status, tracking_number, tracking_url FROM orders WHERE id = $1', [orderIdInt])).rows[0];
        return res.json({
          success: true,
          status: r.status,
          dropshippingStatus: r.dropshipping_status,
          trackingNumber: r.tracking_number,
          trackingUrl: r.tracking_url,
        });
      }

      // Correo al cliente con su número de seguimiento. Solo sale cuando se pulsa el botón.
      case 'send-tracking': {
        if (req.method !== 'POST') return res.status(405).end();
        const orderIdInt = parseInt(req.body?.orderId);
        if (!orderIdInt) return res.status(400).json({ error: 'Falta orderId' });
        const { enviarSeguimientoAlCliente, SeguimientoNoEnviado } = await import('./lib/tracking-email.js');
        try {
          const r = await enviarSeguimientoAlCliente(orderIdInt, { reenviar: req.body?.reenviar === true });
          return res.json({ success: true, ...r });
        } catch (e) {
          if (e instanceof SeguimientoNoEnviado) return res.status(e.estado).json({ error: e.message });
          throw e;
        }
      }

      case 'send-review-request': {
        if (req.method !== 'POST') return res.status(405).end();
        const orderIdInt = parseInt(req.body?.orderId);
        if (!orderIdInt) return res.status(400).json({ error: 'Falta orderId' });
        const { pedirOpinion, OpinionNoPedida } = await import('./lib/review-request.js');
        try {
          const r = await pedirOpinion(orderIdInt, { reenviar: req.body?.reenviar === true });
          return res.json({ success: true, ...r });
        } catch (e) {
          if (e instanceof OpinionNoPedida) return res.status(e.estado).json({ error: e.message });
          throw e;
        }
      }

      case 'query-dropshipping-status': {
        const { orderId } = req.query as any;
        if (!orderId) return res.status(400).json({ error: 'Falta orderId' });

        const orderIdInt = parseInt(orderId);
        const orderRes = await db.execute(sql`SELECT * FROM orders WHERE id = ${orderIdInt}`);
        if (orderRes.rows.length === 0) {
          return res.status(404).json({ error: 'Pedido no encontrado' });
        }
        const order = orderRes.rows[0] as any;
        // Los pedidos de la v3 llevan bihr_request_id; el ticket es solo de la v2.1.
        if (!order.bihr_ticket_id && !order.bihr_request_id) {
          return res.status(400).json({ error: 'El pedido no tiene un ticket ni una petición de Bihr asociados' });
        }

        try {
          // Con la v3: si ya hay pedido, se consulta el pedido; si no, el carrito.
          const { getBihrV3Request, getBihrV3Cart } = await import('./lib/bihr-v3.js');

          let bihrStatus = '';
          let cartId = order.bihr_cart_id || '';
          let deliveryCost: number | null = order.bihr_delivery_cost ?? null;
          let totalBihr: number | null = order.bihr_total ?? null;
          let cartStatus = order.bihr_cart_status || '';
          let mensaje = order.bihr_message || null;
          let trackingNumber = order.tracking_number || null;
          let trackingUrl = order.tracking_url || null;
          let dropshippingStatus = order.dropshipping_status || 'pending_bihr';

          if (order.bihr_request_id) {
            const peticion = await getBihrV3Request(order.bihr_request_id);
            bihrStatus = peticion.status || '';
            cartId = peticion.cartId || cartId;
            mensaje = peticion.errorMessage || mensaje;
            // Bihr a veces crea el carrito a medias y lo dice en el mensaje de
            // error: «Cart [000014891212] created partially - [...]». Con ese
            // código se puede leer el carrito y ver qué le falta.
            const parcial = /Cart \[([0-9]+)\]/i.exec(mensaje || '');
            if (!cartId && parcial) cartId = parcial[1];
            if (peticion.status && /cancel|error|fail/i.test(peticion.status)) {
              dropshippingStatus = 'error';
            }
            if (peticion.orderId) {
              // Ya es un pedido: se sincroniza como en «Pedidos Bihr» (copia, envío y seguimiento).
              const { sincronizarPedidoBihr } = await import('./lib/bihr-orders.js');
              await sincronizarPedidoBihr(peticion.orderId, orderIdInt);
              const al = (await pool.query(
                `SELECT o.dropshipping_status, o.tracking_number, o.tracking_url, b.total_cents, b.delivery_cost_cents
                   FROM orders o LEFT JOIN bihr_orders b ON b.bihr_order_id = $2
                  WHERE o.id = $1`, [orderIdInt, peticion.orderId])).rows[0];
              deliveryCost = al?.delivery_cost_cents ?? deliveryCost;
              totalBihr = al?.total_cents ?? totalBihr;
              dropshippingStatus = al?.dropshipping_status || dropshippingStatus;
              trackingNumber = al?.tracking_number || null;
              trackingUrl = al?.tracking_url || null;
            } else if (cartId) {
              // El carrito: aquí se ve lo que Bihr cobra por el envío.
              const carrito = await getBihrV3Cart(cartId).catch(() => null as any);
              if (carrito) {
                // Bihr da los importes en euros; aquí se guardan en céntimos.
                deliveryCost = carrito.deliveryCost != null ? Math.round(Number(carrito.deliveryCost) * 100) : deliveryCost;
                totalBihr = carrito.totalPrice != null ? Math.round(Number(carrito.totalPrice) * 100) : totalBihr;
                cartStatus = carrito.status || cartStatus;
                if (carrito.deliveryOrders && carrito.deliveryOrders.length) dropshippingStatus = 'ordered';
              }
            }
          } else if (order.bihr_ticket_id) {
            // Pedidos antiguos, creados con la v2.1.
            const { getBihrOrderStatus } = await import('./bihrService.js');
            const statusData = await getBihrOrderStatus(order.bihr_ticket_id);
            bihrStatus = String(statusData.RequestStatus || statusData.requestStatus || '');
          }

          if (bihrStatus && /error|fail/i.test(bihrStatus)) dropshippingStatus = 'error';

          await db.execute(sql`
            UPDATE orders
            SET dropshipping_status = ${dropshippingStatus},
                bihr_cart_id = ${cartId || null},
                bihr_cart_status = ${bihrStatus || cartStatus || null},
                bihr_delivery_cost = ${deliveryCost},
                bihr_total = ${totalBihr},
                bihr_message = ${mensaje},
                tracking_number = ${trackingNumber},
                tracking_url = ${trackingUrl}
            WHERE id = ${orderIdInt}
          `);

          return res.json({
            success: true,
            dropshippingStatus,
            bihrStatus,
            cartId,
            cartStatus,
            deliveryCost,
            totalBihr,
            message: mensaje,
            trackingNumber,
            trackingUrl,
          });
        } catch (e: any) {
          console.error('[QUERY DROPSHIPPING STATUS ERROR]:', e);
          return res.status(500).json({ error: e.message || 'Error al consultar estado en Bihr' });
        }
      }

      case 'pricing-rules-list': {
        const rules = await db.execute(sql`SELECT * FROM pricing_rules ORDER BY created_at DESC`);
        return res.json(rules.rows);
      }

      case 'save-pricing-rule': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, ruleType, targetId, active } = req.body;
        const activeVal = active === false || active === 0 ? 0 : 1;
        const discount = Number(req.body.discountPercent ?? 0);
        const minMargin = Number(req.body.minMarginPercent ?? 15);
        const marginPercent = 0; // columna antigua (coste × margen), ya no se usa

        if (!['global', 'category', 'brand'].includes(ruleType)
            || !(discount >= 0 && discount <= 60) || !(minMargin >= 0 && minMargin <= 60)) {
          return res.status(400).json({ error: 'Regla inválida: descuento y margen mínimo entre 0 y 60 %' });
        }

        if (id) {
          await db.execute(sql`
            UPDATE pricing_rules
            SET rule_type = ${ruleType},
                target_id = ${targetId || null},
                margin_percent = ${marginPercent},
                discount_percent = ${discount},
                min_margin_percent = ${minMargin},
                active = ${activeVal}
            WHERE id = ${parseInt(id)}
          `);
        } else {
          await db.execute(sql`
            INSERT INTO pricing_rules (rule_type, target_id, margin_percent, discount_percent, min_margin_percent, active)
            VALUES (${ruleType}, ${targetId || null}, ${marginPercent}, ${discount}, ${minMargin}, ${activeVal})
          `);
        }
        return res.json({ success: true });
      }

      case 'delete-pricing-rule': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id } = req.body;
        if (!id) return res.status(400).json({ error: 'Falta ID de regla' });
        
        await db.execute(sql`DELETE FROM pricing_rules WHERE id = ${parseInt(id)}`);
        return res.json({ success: true });
      }

      case 'recalculate-all-prices': {
        if (req.method !== 'POST') return res.status(405).end();
        // Motor de precios: PVP − descuento de la regla, con suelo de margen mínimo
        // (lib/pricing.ts). Antes: coste × (1 + margen) sin IVA (con la tabla
        // vacía, margen 20 %: todo el catálogo por debajo de coste).
        const stats = await repriceProducts({ dryRun: false });
        await cacheBust('cache:products');
        await cacheBust('cache:filters');
        await logAdminAction(req, 'recalculate-all-prices', { changed: stats.changed });
        return res.json({ success: true, updatedCount: stats.changed, stats });
      }

      case 'pricing-preview': {
        return res.json(await repriceProducts({ dryRun: true }));
      }

      // ── DTO1 por marca: descuento sugerido para un margen medio objetivo ──
      case 'brand-rules-suggest':
      case 'brand-rules-save': {
        const src = req.method === 'POST' ? (req.body || {}) : (req.query || {});
        const targetMargin = Number(src.targetMargin ?? 30);
        const minMargin = Number(src.minMargin ?? 15);
        const maxDiscount = Number(src.maxDiscount ?? 40);
        if (!(targetMargin >= 0 && targetMargin <= 60) || !(minMargin >= 0 && minMargin <= targetMargin) || !(maxDiscount > 0 && maxDiscount <= 60)) {
          return res.status(400).json({ error: 'Margen objetivo 0–60 %, mínimo ≤ objetivo y descuento máximo ≤ 60 %' });
        }
        const list = await suggestBrandRules({ targetMargin, minMargin, maxDiscount });
        if (action === 'brand-rules-suggest') return res.json(list);
        if (req.method !== 'POST') return res.status(405).end();
        const saved = await saveBrandRules(list, minMargin);
        await logAdminAction(req, 'brand-rules-save', { targetMargin, minMargin, maxDiscount, saved });
        return res.json({ success: true, saved });
      }

      // ── Promociones (DTO2: precio mínimo sin pérdidas) ──────────────
      case 'promotions-list': {
        const r = await pool.query(`
          SELECT pr.*, (SELECT count(*)::int FROM products p WHERE p.promo_id = pr.id) AS products
          FROM promotions pr ORDER BY pr.active DESC, pr.starts_at DESC NULLS LAST, pr.id DESC`);
        return res.json(r.rows);
      }

      case 'save-promotion': {
        if (req.method !== 'POST') return res.status(405).end();
        const b = req.body || {};
        const scope = String(b.scope || '');
        const level = b.level === 'percent' ? 'percent' : 'dto2';
        const percent = level === 'percent' ? Number(b.percent) : null;
        const name = sanitizeString(String(b.name || '')).slice(0, 120);
        const target = scope === 'all' ? null : String(b.target || '').trim().slice(0, 4000);
        const startsAt = b.startsAt ? new Date(b.startsAt) : null;
        const endsAt = b.endsAt ? new Date(b.endsAt) : null;
        if (!name || !['all', 'category', 'brand', 'skus'].includes(scope) || (scope !== 'all' && !target)
            || (level === 'percent' && !(percent! > 0 && percent! < 90))
            || (startsAt && isNaN(startsAt.getTime())) || (endsAt && isNaN(endsAt.getTime()))
            || (startsAt && endsAt && endsAt <= startsAt)) {
          return res.status(400).json({ error: 'Promoción incompleta: nombre, ámbito, nivel y fechas válidas' });
        }
        const active = b.active !== false;
        if (b.id) {
          await pool.query(`UPDATE promotions SET name=$1, scope=$2, target=$3, level=$4, percent=$5, starts_at=$6, ends_at=$7, active=$8 WHERE id=$9`,
            [name, scope, target, level, percent, startsAt, endsAt, active, parseInt(b.id)]);
        } else {
          await pool.query(`INSERT INTO promotions (name, scope, target, level, percent, starts_at, ends_at, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [name, scope, target, level, percent, startsAt, endsAt, active]);
        }
        const r = await applyPromotions();
        await cacheBust('cache:products');
        await logAdminAction(req, 'save-promotion', { name, scope, level, ...r });
        return res.json({ success: true, ...r });
      }

      case 'delete-promotion': {
        if (req.method !== 'POST') return res.status(405).end();
        const id = parseInt(req.body?.id);
        if (!id) return res.status(400).json({ error: 'Falta ID' });
        await pool.query('DELETE FROM promotions WHERE id = $1', [id]);
        const r = await applyPromotions();
        await cacheBust('cache:products');
        await logAdminAction(req, 'delete-promotion', { id, ...r });
        return res.json({ success: true, ...r });
      }

      case 'pricing-auto': {
        if (req.method === 'POST') {
          const on = req.body?.enabled === true;
          await db.execute(sql`INSERT INTO catalog_meta (key, value) VALUES ('pricing_auto', ${on ? 'on' : 'off'})
                               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
          await logAdminAction(req, 'pricing-auto', { enabled: on });
        }
        return res.json({ enabled: await pricingAuto() });
      }

      case 'generate-invoice': {
        if (req.method !== 'POST') return res.status(405).end();
        const { orderId } = req.body;
        if (!orderId) return res.status(400).json({ error: 'Falta orderId' });

        try {
          const invoice = await createInvoiceForOrder(parseInt(orderId));
          return res.json({ success: true, invoice });
        } catch (e: any) {
          console.error('[GENERATE INVOICE ERROR]:', e);
          return res.status(500).json({ error: e.message || 'Error al generar la factura' });
        }
      }

      case 'download-invoice': {
        const { orderId: dlOrderId } = req.query as any;
        if (!dlOrderId) return res.status(400).json({ error: 'Falta orderId' });

        const invRow = await db.execute(sql`SELECT * FROM invoices WHERE order_id = ${parseInt(dlOrderId)}`);
        if (!invRow.rows.length) return res.status(404).json({ error: 'Factura no generada. Genérala primero.' });

        const inv = invRow.rows[0] as any;
        const pdfFile = inv.pdf_path;

        if (!pdfFile || !fs.existsSync(pdfFile)) {
          return res.status(404).json({ error: 'Archivo PDF no encontrado en el servidor.' });
        }

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${inv.invoice_number}.pdf"`);
        fs.createReadStream(pdfFile).pipe(res);
        return;
      }

      case 'invoices-list': {
        const invList = await db.execute(sql`
          SELECT i.*, o.shipping_data
          FROM invoices i
          LEFT JOIN orders o ON i.order_id = o.id
          ORDER BY i.issued_at DESC
          LIMIT 200
        `);
        return res.json(invList.rows.map((r: any) => {
          const sd = (() => { try { return JSON.parse(r.shipping_data || '{}'); } catch { return {}; } })();
          return {
            id: r.id,
            orderId: r.order_id,
            invoiceNumber: r.invoice_number,
            subtotal: r.subtotal,
            taxAmount: r.tax_amount,
            shippingCost: r.shipping_cost,
            discountAmount: r.discount_amount,
            total: r.total,
            issuedAt: r.issued_at,
            customerName: `${sd.firstName || ''} ${sd.lastName || ''}`.trim(),
            customerEmail: sd.email || '',
          };
        }));
      }

      case 'financial-analytics': {
        const { period = '30d' } = req.query as any;
        let intervalExpr = sql`NOW() - INTERVAL '30 days'`;
        if (period === '7d') intervalExpr = sql`NOW() - INTERVAL '7 days'`;
        else if (period === '90d') intervalExpr = sql`NOW() - INTERVAL '90 days'`;
        else if (period === '365d') intervalExpr = sql`NOW() - INTERVAL '365 days'`;

        // Revenue over time (daily)
        const revenueByDay = await db.execute(sql`
          SELECT 
            DATE(created_at) as date,
            SUM(total) as revenue,
            SUM(COALESCE(shipping_cost, 0)) as shipping,
            SUM(COALESCE(discount_amount, 0)) as discounts,
            COUNT(*) as order_count
          FROM orders
          WHERE created_at >= ${intervalExpr}
            AND status NOT IN ('cancelled', 'refunded')
          GROUP BY DATE(created_at)
          ORDER BY date ASC
        `);

        // Summary totals
        const summaryRes = await db.execute(sql`
          SELECT 
            COUNT(*) as total_orders,
            COALESCE(SUM(total), 0) as gross_revenue,
            COALESCE(SUM(COALESCE(shipping_cost, 0)), 0) as total_shipping,
            COALESCE(SUM(COALESCE(discount_amount, 0)), 0) as total_discounts,
            COALESCE(AVG(total), 0) as avg_order_value
          FROM orders
          WHERE created_at >= ${intervalExpr}
            AND status NOT IN ('cancelled', 'refunded')
        `);

        // COGS (cost of goods sold) from products table
        const cogsRes = await db.execute(sql`
          SELECT COALESCE(SUM(p.cost * oi.quantity), 0) as cogs
          FROM orders o
          LEFT JOIN order_items oi ON oi.order_id = o.id
          LEFT JOIN products p ON p.id = oi.product_id
          WHERE o.created_at >= ${intervalExpr}
            AND o.status NOT IN ('cancelled', 'refunded')
        `).catch(() => ({ rows: [{ cogs: 0 }] }));

        // Top products by revenue
        const topProductsRes = await db.execute(sql`
          SELECT 
            p.name,
            p.sku,
            SUM(oi.price * oi.quantity) as revenue,
            SUM(oi.quantity) as units_sold
          FROM orders o
          LEFT JOIN order_items oi ON oi.order_id = o.id
          LEFT JOIN products p ON p.id = oi.product_id
          WHERE o.created_at >= ${intervalExpr}
            AND o.status NOT IN ('cancelled', 'refunded')
            AND p.name IS NOT NULL
          GROUP BY p.name, p.sku
          ORDER BY revenue DESC
          LIMIT 10
        `).catch(() => ({ rows: [] }));

        // Orders by status
        const statusBreakdown = await db.execute(sql`
          SELECT status, COUNT(*) as count, SUM(total) as revenue
          FROM orders
          WHERE created_at >= ${intervalExpr}
          GROUP BY status
        `);

        // Monthly revenue comparison (current vs previous period)
        const prevSummary = await db.execute(sql`
          SELECT COALESCE(SUM(total), 0) as gross_revenue, COUNT(*) as total_orders
          FROM orders
          WHERE created_at >= ${intervalExpr} - (${intervalExpr} - NOW())
            AND created_at < ${intervalExpr}
            AND status NOT IN ('cancelled', 'refunded')
        `).catch(() => ({ rows: [{ gross_revenue: 0, total_orders: 0 }] }));

        const summary = summaryRes.rows[0] as any;
        const grossRevenue = Number(summary.gross_revenue || 0);
        const cogs = Number((cogsRes.rows[0] as any)?.cogs || 0);
        const taxBase = Math.round(grossRevenue / 1.21);
        const vatCollected = grossRevenue - taxBase;
        const grossProfit = grossRevenue - cogs;

        return res.json({
          period,
          summary: {
            totalOrders: Number(summary.total_orders || 0),
            grossRevenue,
            totalShipping: Number(summary.total_shipping || 0),
            totalDiscounts: Number(summary.total_discounts || 0),
            avgOrderValue: Math.round(Number(summary.avg_order_value || 0)),
            cogs,
            grossProfit,
            vatCollected,
            taxBase,
          },
          prevPeriod: {
            grossRevenue: Number((prevSummary.rows[0] as any)?.gross_revenue || 0),
            totalOrders: Number((prevSummary.rows[0] as any)?.total_orders || 0),
          },
          revenueByDay: revenueByDay.rows.map((r: any) => ({
            date: r.date,
            revenue: Number(r.revenue || 0),
            shipping: Number(r.shipping || 0),
            discounts: Number(r.discounts || 0),
            orderCount: Number(r.order_count || 0),
          })),
          topProducts: topProductsRes.rows.map((r: any) => ({
            name: r.name,
            sku: r.sku,
            revenue: Number(r.revenue || 0),
            unitsSold: Number(r.units_sold || 0),
          })),
          statusBreakdown: statusBreakdown.rows.map((r: any) => ({
            status: r.status,
            count: Number(r.count || 0),
            revenue: Number(r.revenue || 0),
          })),
        });
      }

      case 'export-accounting-csv': {
        const { period: csvPeriod = '30d' } = req.query as any;
        let csvIntervalExpr = sql`NOW() - INTERVAL '30 days'`;
        if (csvPeriod === '7d') csvIntervalExpr = sql`NOW() - INTERVAL '7 days'`;
        else if (csvPeriod === '90d') csvIntervalExpr = sql`NOW() - INTERVAL '90 days'`;
        else if (csvPeriod === '365d') csvIntervalExpr = sql`NOW() - INTERVAL '365 days'`;

        const csvOrders = await db.execute(sql`
          SELECT 
            o.id, o.created_at, o.status, o.total, 
            o.subtotal, o.shipping_cost, o.discount_amount, o.promo_code,
            o.shipping_data,
            i.invoice_number,
            i.tax_amount
          FROM orders o
          LEFT JOIN invoices i ON i.order_id = o.id
          WHERE o.created_at >= ${csvIntervalExpr}
          ORDER BY o.created_at DESC
        `);

        const csvRows = csvOrders.rows.map((r: any) => {
          const sd = (() => { try { return JSON.parse(r.shipping_data || '{}'); } catch { return {}; } })();
          const total = Number(r.total || 0);
          const taxAmt = r.tax_amount ? Number(r.tax_amount) : Math.round(total * 21 / 121);
          const taxBase = total - taxAmt;
          return [
            r.id,
            new Date(r.created_at).toLocaleDateString('es-ES'),
            r.status,
            r.invoice_number || '',
            `${sd.firstName || ''} ${sd.lastName || ''}`.trim(),
            sd.email || '',
            (Number(r.subtotal || total) / 100).toFixed(2),
            (Number(r.shipping_cost || 0) / 100).toFixed(2),
            (Number(r.discount_amount || 0) / 100).toFixed(2),
            (taxBase / 100).toFixed(2),
            (taxAmt / 100).toFixed(2),
            (total / 100).toFixed(2),
            r.promo_code || '',
          ].join(';');
        });

        const header = 'ID Pedido;Fecha;Estado;Nº Factura;Cliente;Email;Base Subtotal;Envío;Descuento;Base Imponible;IVA 21%;Total EUR;Cupón';
        const csvContent = [header, ...csvRows].join('\n');

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="libro_ventas_${csvPeriod}_${new Date().toISOString().slice(0,10)}.csv"`);
        return res.send('\uFEFF' + csvContent); // BOM for Excel UTF-8
      }

      case 'carts-list': {
        const cartsRes = await db.execute(sql`
          SELECT c.*, u.email as user_email, u.first_name as user_firstname, u.last_name as user_lastname, u.username as user_username
          FROM carts c
          LEFT JOIN users u ON c.user_id = u.wp_id OR c.user_id = u.id
          WHERE (c.is_deleted = 0 OR c.is_deleted IS NULL)
            AND c.items IS NOT NULL
            AND c.items != ''
            AND c.items != '[]'
          ORDER BY c.updated_at DESC
        `);
        const result = [];
        for (const row of cartsRes.rows) {
          const cart = row as any;
          result.push({
            id: cart.id,
            userId: cart.user_id,
            userEmail: cart.user_email || 'Invitado',
            userFirstName: cart.user_firstname,
            userLastName: cart.user_lastname,
            userUsername: cart.user_username,
            sessionToken: cart.session_token,
            isDeleted: cart.is_deleted || 0,
            items: cart.items ? JSON.parse(cart.items as string) : [],
            updatedAt: cart.updated_at
          });
        }
        const { enrichCartsWithMargin } = await import('./lib/cart-margin.js');
        const enriched = await enrichCartsWithMargin(result);
        return res.json(enriched);
      }

      case 'delete-cart': {
        if (req.method !== 'POST') return res.status(405).end();
        const { cartId } = req.body;
        if (!cartId) return res.status(400).json({ error: 'Falta cartId' });
        await db.execute(sql`
          UPDATE carts
          SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ${parseInt(cartId)}
        `);
        return res.json({ success: true });
      }

      case 'permanently-delete-cart': {
        if (req.method !== 'POST') return res.status(405).end();
        const { cartId } = req.body;
        if (!cartId) return res.status(400).json({ error: 'Falta cartId' });
        await db.execute(sql`
          DELETE FROM carts
          WHERE id = ${parseInt(cartId)}
        `);
        return res.json({ success: true });
      }

      case 'send-cart-recovery-email':
      case 'send-abandoned-email': {
        if (req.method !== 'POST') return res.status(405).end();
        const { cartId, email, firstName, items } = req.body;
        if (!cartId || !email) return res.status(400).json({ error: 'Faltan datos' });

        try {
          const cartDb = await db.execute(sql`
            SELECT session_token, items FROM carts WHERE id = ${parseInt(cartId)}
          `);
          const sessionToken = cartDb.rows[0] ? (cartDb.rows[0] as any).session_token : '';

          let itemsList = Array.isArray(items) ? items : [];
          if (itemsList.length === 0 && cartDb.rows[0] && (cartDb.rows[0] as any).items) {
            try {
              itemsList = JSON.parse((cartDb.rows[0] as any).items);
            } catch {}
          }
          // Los precios del carrito de sesión vienen en euros.
          let total = 0;
          for (const item of itemsList) total += (parseFloat(item.price || 0) || 0) * (parseInt(item.quantity || 1) || 1);
          const totalCents = Math.round(total * 100);
          const { subject, html, text } = renderAbandonedCartEmail(
            {
              id: parseInt(cartId), user_email: email,
              cart_snapshot: itemsList.map((it: any) => ({ ...it, slug: it.sku || it.slug || it.id })),
              cart_total_cents: totalCents, discount_cents: 0, emails_sent: 0,
              last_activity_at: new Date(), recovery_token: '',
            },
            {
              siteUrl: PUBLIC_SITE_URL, customerName: firstName || '', quote: await abandonedCartQuote(itemsList),
              recoveryUrl: `${PUBLIC_SITE_URL}/?tab=cart${sessionToken ? `&sessionToken=${encodeURIComponent(sessionToken)}` : ''}`,
            },
          );
          const sent = await sendEmail({ to: email, subject, text, html });
          if (sent.status !== 'sent') throw new Error(sent.lastError || 'No se pudo enviar el correo');

          // Disparar Notificación Push para el Admin sobre carrito abandonado
          try {
            const { notifyAbandonedCart } = await import('./pushService.js');
            await notifyAbandonedCart({
              id: parseInt(cartId),
              customerName: firstName || '',
              total: Math.round((total || 0) * 100)
            });
          } catch (pushErr: any) {
            console.error('[ABANDONED CART PUSH ERROR]:', pushErr.message);
          }

          return res.json({ success: true });
        } catch (e: any) {
          console.error('[SEND ABANDONED EMAIL ERROR]:', e);
          return res.status(500).json({ error: e.message });
        }
      }

      case 'users-list': {
        const usersRes = await db.execute(sql`
          SELECT 
            u.id, 
            u.wp_id as "wpId",
            u.email, 
            u.username,
            u.first_name as "firstName", 
            u.last_name as "lastName", 
            u.role, 
            u.rank_level as "rankLevel", 
            u.rank_xp as "rankXp", 
            u.created_at as "createdAt", 
            u.billing,
            u.garage as "userGarageJson",
            u.cart as "userCart",
            (
              SELECT COALESCE(
                json_agg(
                  json_build_object(
                    'id', g.id,
                    'brand', g.brand,
                    'model', g.model,
                    'year', g.year,
                    'isPrimary', g.is_primary
                  )
                ), '[]'::json
              )
              FROM garage g
              WHERE g.user_id = u.id
            ) as "garageTable",
            COALESCE(COUNT(o.id), 0)::int as "totalOrders",
            -- El mismo criterio que la ficha del chat (PAID_STATUSES): antes solo
            -- contaba 'paid' y el mismo cliente salía con 0 € gastados.
            COALESCE(SUM(CASE WHEN o.status = ANY(ARRAY['paid','processing','shipped','delivered','completed','partially_refunded']) THEN o.total ELSE 0 END), 0)::int as "totalSpentCents"
          FROM users u
          LEFT JOIN orders o ON o.user_id = u.id
          GROUP BY u.id
          ORDER BY u.id ASC
        `);

        const rows = usersRes.rows.map((row: any) => {
          let rawBikes: any[] = [];
          
          // 1. Motos de la tabla `garage`
          if (Array.isArray(row.garageTable) && row.garageTable.length > 0) {
            rawBikes.push(...row.garageTable);
          }

          // 2. Motos de la columna JSONB `users.garage`
          if (row.userGarageJson) {
            try {
              const parsed = typeof row.userGarageJson === 'string' ? JSON.parse(row.userGarageJson) : row.userGarageJson;
              if (Array.isArray(parsed)) {
                parsed.forEach((b: any) => {
                  if (typeof b === 'string' && b.trim()) {
                    rawBikes.push(b.trim());
                  } else if (b && typeof b === 'object') {
                    rawBikes.push(b);
                  }
                });
              }
            } catch {}
          }
          // 3. Deduplicación por clave única normalizada
          const seen = new Set<string>();
          const uniqueBikes: any[] = [];

          for (const item of rawBikes) {
            let labelKey = '';
            if (typeof item === 'string') {
              labelKey = item.toLowerCase().trim();
            } else if (item && typeof item === 'object') {
              labelKey = `${item.brand || ''} ${item.model || ''} ${item.year || ''}`.toLowerCase().trim();
            }
            if (labelKey && !seen.has(labelKey)) {
              seen.add(labelKey);
              uniqueBikes.push(item);
            }
          }

          return {
            ...row,
            garage: uniqueBikes
          };
        });

        return res.json(rows);
      }

      case 'delete-user': {
        if (req.method !== 'POST') return res.status(405).end();
        const { userId: targetUserId } = req.body;
        if (!targetUserId) return res.status(400).json({ error: 'Falta userId' });
        await logAdminAction(req, 'delete-user', { targetUserId });
        
        try {
          await db.execute(sql`DELETE FROM users WHERE id = ${parseInt(targetUserId)}`);
        } catch (err) {
          // Si tiene pedidos asociados y restricciones FK, anonimizar los datos del usuario
          await db.execute(sql`
            UPDATE users SET
              username = ${`eliminado_${targetUserId}`},
              email = ${`eliminado_${targetUserId}@escapesymas.com`},
              first_name = 'Usuario',
              last_name = 'Eliminado',
              password_hash = '',
              avatar_url = '',
              billing = null,
              garage = null,
              cart = null,
              role = 'customer'
            WHERE id = ${parseInt(targetUserId)}
          `);
        }
        return res.json({ success: true, message: 'Cliente eliminado correctamente' });
      }

      case 'admin-add-garage-bike': {
        if (req.method !== 'POST') return res.status(405).end();
        const { userId, bike } = req.body;
        if (!userId || !bike) return res.status(400).json({ error: 'Faltan datos (userId, bike)' });

        const bikeStr = typeof bike === 'string'
          ? bike.trim()
          : `${bike.brand || ''} ${bike.model || ''} ${bike.year ? `(${bike.year})` : ''}`.trim();

        if (!bikeStr) return res.status(400).json({ error: 'Moto no válida' });

        // 1. Insertar en la tabla `garage`
        let brand = typeof bike === 'object' ? bike.brand || 'Moto' : bikeStr.split(' ')[0] || 'Moto';
        let model = typeof bike === 'object' ? bike.model || 'Modelo' : bikeStr.split(' ').slice(1).join(' ') || 'Modelo';
        let year = typeof bike === 'object' ? bike.year || '' : '';

        await db.execute(sql`
          INSERT INTO garage (user_id, brand, model, year, is_primary)
          VALUES (${parseInt(userId)}, ${brand}, ${model}, ${year}, 0)
        `);

        // 2. Sincronizar en la columna `users.garage` JSONB
        const uRes = await db.execute(sql`SELECT garage FROM users WHERE id = ${parseInt(userId)}`);
        if (uRes.rows.length > 0) {
          let currentGarage: string[] = [];
          try {
            const raw = uRes.rows[0].garage;
            currentGarage = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []);
          } catch {}
          if (!currentGarage.includes(bikeStr)) {
            currentGarage.unshift(bikeStr);
            await db.execute(sql`
              UPDATE users SET garage = ${JSON.stringify(currentGarage)} WHERE id = ${parseInt(userId)}
            `);
          }
        }

        return res.json({ success: true });
      }

      case 'admin-remove-garage-bike': {
        if (req.method !== 'POST') return res.status(405).end();
        const { userId, bikeLabel } = req.body;
        if (!userId || !bikeLabel) return res.status(400).json({ error: 'Faltan datos' });

        const searchKey = bikeLabel.toLowerCase().trim();

        // 1. Eliminar de la tabla `garage`
        await db.execute(sql`
          DELETE FROM garage 
          WHERE user_id = ${parseInt(userId)} 
            AND (
              LOWER(TRIM(CONCAT(brand, ' ', model, ' ', year))) LIKE ${`%${searchKey}%`}
              OR LOWER(TRIM(CONCAT(brand, ' ', model))) LIKE ${`%${searchKey}%`}
            )
        `);

        // 2. Eliminar de la columna JSONB `users.garage`
        const uRes = await db.execute(sql`SELECT garage FROM users WHERE id = ${parseInt(userId)}`);
        if (uRes.rows.length > 0) {
          let currentGarage: any[] = [];
          try {
            const raw = uRes.rows[0].garage;
            currentGarage = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []);
          } catch {}

          const updatedGarage = currentGarage.filter((item: any) => {
            const label = typeof item === 'string'
              ? item.trim()
              : `${item.brand || ''} ${item.model || ''} ${item.year || ''}`.trim();
            return !label.toLowerCase().includes(searchKey);
          });

          await db.execute(sql`
            UPDATE users SET garage = ${JSON.stringify(updatedGarage)} WHERE id = ${parseInt(userId)}
          `);
        }

        return res.json({ success: true });
      }

      case 'admin-save-address': {
        if (req.method !== 'POST') return res.status(405).end();
        const { userId, address } = req.body;
        if (!userId || !address) return res.status(400).json({ error: 'Faltan datos obligatorios' });

        const uRes = await db.execute(sql`SELECT billing FROM users WHERE id = ${parseInt(userId)}`);
        if (uRes.rows.length === 0) return res.status(404).json({ error: 'Usuario no encontrado' });

        let currentBilling: any = {};
        try {
          const raw = uRes.rows[0].billing;
          currentBilling = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
        } catch {}

        const addresses: any[] = Array.isArray(currentBilling.addresses) ? currentBilling.addresses : [];

        if (address.id) {
          // Actualizar dirección existente
          const idx = addresses.findIndex((a: any) => a.id === address.id);
          if (idx !== -1) {
            addresses[idx] = { ...addresses[idx], ...address };
          } else {
            addresses.push(address);
          }
        } else {
          // Crear nueva dirección
          address.id = `addr-${Date.now()}`;
          addresses.push(address);
        }

        currentBilling.addresses = addresses;

        // Actualizar campos principales si no estaban o si se está editando la primera
        if (!currentBilling.address_1 || addresses.length === 1) {
          currentBilling.address_1 = address.address_1 || currentBilling.address_1 || '';
          currentBilling.city = address.city || currentBilling.city || '';
          currentBilling.postcode = address.postcode || currentBilling.postcode || '';
          currentBilling.phone = address.phone || currentBilling.phone || '';
        }

        const billingJson = JSON.stringify(currentBilling);

        await db.execute(sql`
          UPDATE users SET billing = ${billingJson} WHERE id = ${parseInt(userId)}
        `);

        return res.json({ success: true, address, billing: currentBilling });
      }

      case 'admin-delete-address': {
        if (req.method !== 'POST') return res.status(405).end();
        const { userId, addressId } = req.body;
        if (!userId || !addressId) return res.status(400).json({ error: 'Faltan datos obligatorios' });

        const uRes = await db.execute(sql`SELECT billing FROM users WHERE id = ${parseInt(userId)}`);
        if (uRes.rows.length === 0) return res.status(404).json({ error: 'Usuario no encontrado' });

        let currentBilling: any = {};
        try {
          const raw = uRes.rows[0].billing;
          currentBilling = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
        } catch {}

        const addresses: any[] = Array.isArray(currentBilling.addresses) ? currentBilling.addresses : [];
        currentBilling.addresses = addresses.filter((a: any) => a.id !== addressId);

        await db.execute(sql`
          UPDATE users SET billing = ${JSON.stringify(currentBilling)} WHERE id = ${parseInt(userId)}
        `);

        return res.json({ success: true, billing: currentBilling });
      }

      case 'delete-product': {
        if (req.method !== 'POST') return res.status(405).end();
        const { productId } = req.body;
        if (!productId) return res.status(400).json({ error: 'Falta productId' });

        await db.execute(sql`
          DELETE FROM order_items WHERE product_id = ${parseInt(productId)}
        `);
        await db.execute(sql`
          DELETE FROM products WHERE id = ${parseInt(productId)}
        `);

        // Bust product + filter cache: removing a product invalidates the
        // catalog listing and any aggregated filter facets that included it.
        await cacheBust('cache:products');
        await cacheBust('cache:filters');

        return res.json({ success: true });
      }

      case 'update-product': {
        if (req.method !== 'POST') return res.status(405).end();
        const b = req.body;
        const productId = parseInt(b.id);
        if (!productId) return res.status(400).json({ error: 'Falta productId' });

        const safeName = (b.name || "Sin nombre").substring(0, 255);
        const safeSku = (b.sku || `SKU-${Date.now()}`).substring(0, 100);
        // Misma regla que create-product: payload en CENTS (audit 2026-08-15, #16).
        const toCents = (v: any): number => {
          if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
          const n = parseFloat(v);
          return Number.isFinite(n) ? Math.round(n) : 0;
        };
        const priceInCents = toCents(b.price);
        const saleCents = b.salePrice == null || b.salePrice === '' ? null : toCents(b.salePrice);
        const stock = parseInt(b.stock) || 0;
        const desc = b.description || null;
        // Handle images: only update when content is provided; preserve existing if empty array sent
        let imgsToSet: string | undefined | null = undefined;
        if (b.images !== undefined) {
          // Una foto sin `src` ni `url` no sirve para nada: no puede borrar las que ya hay.
          const usableImages = Array.isArray(b.images)
            ? b.images.filter((im: any) => (typeof im === 'string' ? im.trim() : im?.src || im?.url))
            : [];
          if (usableImages.length > 0) {
            imgsToSet = JSON.stringify(usableImages);
          } else {
            const existing = await db.execute(sql`SELECT images FROM products WHERE id = ${productId}`);
            if (existing.rows.length > 0 && existing.rows[0].images) {
              imgsToSet = undefined;
            } else {
              imgsToSet = null;
            }
          }
        }
        const compat = b.compatibility?.length > 0 ? JSON.stringify(b.compatibility) : null;
        const status = b.status || 'published';
        const brand = b.brand || '';
        const cost = b.cost ? toCents(b.cost) : null;
        const categoryId = b.categoryId ? parseInt(b.categoryId) : null;
        const category2Id = b.category2Id ? parseInt(b.category2Id) : null;
        const category3Id = b.category3Id ? parseInt(b.category3Id) : null;
        const dropshipping = b.dropshipping === true || b.dropshipping === 'true';
        const ondemand = b.ondemand === true || b.ondemand === 'true';
        const barcode = b.barcode || '';
        const supplierCode = b.supplierCode || '';
        const weightG = b.weight_g ? parseInt(b.weight_g) : null;
        const lengthMm = b.length_mm ? parseInt(b.length_mm) : null;
        const widthMm = b.width_mm ? parseInt(b.width_mm) : null;
        const heightMm = b.height_mm ? parseInt(b.height_mm) : null;
        const deliveryPlant = b.deliveryPlant || '';

        const stockStatus = b.stock_status || 'in_stock';
        const lowStockThreshold = b.low_stock_threshold ? parseInt(b.low_stock_threshold) : null;

        const setClauses = [
          sql`name = ${safeName}`,
          sql`sku = ${safeSku}`,
          sql`price = ${priceInCents}`,
          // Precio cambiado a mano: el motor de precios (lib/pricing.ts) ya no lo toca,
          // salvo que se pida volver al precio automático (priceAuto).
          b.priceAuto === true
            ? sql`price_manual = FALSE`
            : sql`price_manual = (price_manual OR price IS DISTINCT FROM ${priceInCents} OR COALESCE(sale_price, 0) IS DISTINCT FROM COALESCE(${saleCents}, 0))`,
          sql`sale_price = ${saleCents}`,
          sql`stock = ${stock}`,
          sql`stock_status = ${stockStatus}`,
          sql`low_stock_threshold = ${lowStockThreshold}`,
          sql`description = ${desc}`,
          // Si se cambia a mano deja de ser la del proveedor (lib/bihr-descriptions.ts ya no la toca).
          sql`description_source = CASE WHEN description IS DISTINCT FROM ${desc} THEN NULL ELSE description_source END`,
          sql`compatibility = ${compat}`,
          sql`status = ${status}`,
          sql`brand = ${brand}`,
          sql`cost = ${cost}`,
          sql`category_id = ${categoryId}`,
          sql`category2_id = ${category2Id}`,
          sql`category3_id = ${category3Id}`,
          sql`dropshipping = ${dropshipping}`,
          sql`ondemand = ${ondemand}`,
          sql`barcode = ${barcode}`,
          sql`supplier_code = ${supplierCode}`,
          sql`weight_g = ${weightG}`,
          sql`length_mm = ${lengthMm}`,
          sql`width_mm = ${widthMm}`,
          sql`height_mm = ${heightMm}`,
          sql`delivery_plant = ${deliveryPlant}`,
          sql`type = ${b.type || 'simple'}`,
        ];
        if (imgsToSet !== undefined) {
          setClauses.push(sql`images = ${imgsToSet}`);
        }

        await db.execute(sql`
          UPDATE products
          SET ${sql.join(setClauses, sql`, `)}
          WHERE id = ${productId}
        `);

        // Save variations if variable
        if (b.type === 'variable' && b.variations) {
          await pool.query('DELETE FROM product_variations WHERE parent_product_id = $1', [productId]);
          for (const v of b.variations) {
            const resVar = await pool.query(`
              INSERT INTO product_variations (parent_product_id, sku, price, stock_status, stock_quantity)
              VALUES ($1, $2, $3, $4, $5) RETURNING id
            `, [productId, v.sku || null, v.price ? toCents(v.price) : 0, v.stock_status || 'instock', v.stock_quantity || 0]);
            
            const newVarId = resVar.rows[0].id;
            
            if (v.attributes && Array.isArray(v.attributes)) {
              for (const attr of v.attributes) {
                if (attr.attribute_id && attr.term_id) {
                  await pool.query(`
                    INSERT INTO product_variation_attributes (variation_id, attribute_id, term_id)
                    VALUES ($1, $2, $3)
                  `, [newVarId, attr.attribute_id, attr.term_id]);
                }
              }
            }
          }
        } else {
          // If changed to simple, delete any existing variations
          await pool.query('DELETE FROM product_variations WHERE parent_product_id = $1', [productId]);
        }

        await pool.query('DELETE FROM product_links WHERE product_id = $1', [productId]);
        if (b.upsells && Array.isArray(b.upsells)) {
          for (const u of b.upsells) {
            await pool.query('INSERT INTO product_links (product_id, linked_product_id, link_type) VALUES ($1, $2, $3)', [productId, u.id, 'upsell']);
          }
        }
        if (b.crossSells && Array.isArray(b.crossSells)) {
          for (const c of b.crossSells) {
            await pool.query('INSERT INTO product_links (product_id, linked_product_id, link_type) VALUES ($1, $2, $3)', [productId, c.id, 'cross_sell']);
          }
        }

        // Bust product + filter cache: any field change (price, stock, brand,
        // category, status, etc.) can shift both the listing and the filter
        // facets computed from it.
        await saveProductVariant(productId, b);

        await cacheBust('cache:products');
        await cacheBust('cache:filters');

        return res.json({ success: true, id: productId });
      }

      case 'coupons-list': {
        const couponsRes = await db.execute(sql`
          SELECT * FROM coupons ORDER BY created_at DESC
        `);
        return res.json(couponsRes.rows);
      }


      case 'create-coupon': {
        if (req.method !== 'POST') return res.status(405).end();
        const { code, type, value, active, expiresAt, maxUses, minAmount } = req.body;
        if (!code || !type || value === undefined) {
          return res.status(400).json({ error: 'Faltan datos obligatorios' });
        }
        const codeUpper = code.trim().toUpperCase();
        const expiresVal = expiresAt ? new Date(expiresAt) : null;
        const minCents = Math.max(0, Math.round((parseFloat(minAmount) || 0) * 100));

        await db.execute(sql`
          INSERT INTO coupons (code, type, value, active, expires_at, max_uses, times_used, min_amount)
          VALUES (${codeUpper}, ${type}, ${parseInt(value)}, ${active !== undefined ? parseInt(active) : 1}, ${expiresVal}, ${maxUses !== undefined ? parseInt(maxUses) : 999999}, 0, ${minCents})
        `);
        return res.json({ success: true });
      }

      // Cambios en un cupón existente sin perder su historial de usos.
      case 'update-coupon': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, minAmount, active } = req.body || {};
        if (!id) return res.status(400).json({ error: 'Falta el cupón' });
        const sets: string[] = []; const vals: any[] = [];
        if (minAmount !== undefined) { vals.push(Math.max(0, Math.round((parseFloat(minAmount) || 0) * 100))); sets.push(`min_amount = $${vals.length}`); }
        if (active !== undefined) { vals.push(active ? 1 : 0); sets.push(`active = $${vals.length}`); }
        if (!sets.length) return res.status(400).json({ error: 'Nada que cambiar' });
        vals.push(parseInt(id));
        const r = await pool.query(`UPDATE coupons SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
        if (!r.rows.length) return res.status(404).json({ error: 'Cupón no encontrado' });
        return res.json({ success: true, coupon: r.rows[0] });
      }

      // --- TAXONOMÍAS: CATEGORÍAS ---
      case 'get-categories': {
        const catRes = await pool.query(`
          WITH RECURSIVE category_tree AS (
            -- Base case: L1 categories (parent_id IS NULL)
            SELECT 
              c.*, 
              1 as depth,
              ARRAY[c.name]::text[] AS path_names
            FROM categories c
            WHERE c.parent_id IS NULL
            
            UNION ALL
            
            -- Recursive step
            SELECT 
              c.*, 
              t.depth + 1 as depth,
              t.path_names || c.name AS path_names
            FROM categories c
            JOIN category_tree t ON c.parent_id = t.id
          )
          SELECT 
            ct.*,
            COALESCE(pc.cnt, 0) as product_count
          FROM category_tree ct
          LEFT JOIN (
            SELECT category_id, COUNT(*) as cnt
            FROM products
            GROUP BY category_id
          ) pc ON ct.id = pc.category_id
          ORDER BY ct.path_names ASC
        `);
        return res.json(catRes.rows);
      }
      case 'save-category': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, name, slug, parent_id, description } = req.body;
        if (!name || !slug) return res.status(400).json({ error: 'Faltan datos obligatorios' });

        if (id) {
          await pool.query(
            'UPDATE categories SET name = $1, slug = $2, parent_id = $3, description = $4, updated_at = NOW() WHERE id = $5',
            [name, slug, parent_id || null, description || null, id]
          );
        } else {
          await pool.query(
            'INSERT INTO categories (name, slug, parent_id, description, created_at, updated_at) VALUES ($1, $2, $3, $4, NOW(), NOW())',
            [name, slug, parent_id || null, description || null]
          );
        }

        // Bust category + filter cache: a category rename/reparent changes
        // the navigation tree and any filter UI grouped by category.
        await cacheBust('cache:categories');
        await cacheBust('cache:filters');

        return res.json({ success: true });
      }
      case 'delete-category': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id } = req.body;
        await pool.query('DELETE FROM categories WHERE id = $1', [id]);

        // Bust category + filter cache: removing a category affects the
        // navigation tree and any product filter facets that referenced it.
        await cacheBust('cache:categories');
        await cacheBust('cache:filters');

        return res.json({ success: true });
      }

      // --- TAXONOMÍAS: ETIQUETAS ---
      case 'get-tags': {
        const tagRes = await pool.query('SELECT * FROM tags ORDER BY name ASC');
        return res.json(tagRes.rows);
      }
      case 'save-tag': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, name, slug } = req.body;
        if (!name || !slug) return res.status(400).json({ error: 'Faltan datos obligatorios' });
        
        if (id) {
          await pool.query('UPDATE tags SET name = $1, slug = $2 WHERE id = $3', [name, slug, id]);
        } else {
          await pool.query('INSERT INTO tags (name, slug) VALUES ($1, $2)', [name, slug]);
        }
        return res.json({ success: true });
      }
      case 'delete-tag': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id } = req.body;
        await pool.query('DELETE FROM tags WHERE id = $1', [id]);
        return res.json({ success: true });
      }

      // --- TAXONOMÍAS: VEHÍCULOS (MARCAS Y MODELOS) ---
      case 'get-vehicle-brands': {
        const brRes = await pool.query('SELECT * FROM vehicle_brands ORDER BY name ASC');
        return res.json(brRes.rows);
      }
      case 'save-vehicle-brand': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, name } = req.body;
        if (!name) return res.status(400).json({ error: 'Faltan datos obligatorios' });

        if (id) {
          await pool.query('UPDATE vehicle_brands SET name = $1 WHERE id = $2', [name, id]);
        } else {
          await pool.query('INSERT INTO vehicle_brands (name) VALUES ($1)', [name]);
        }

        // Bust vehicle cache: brand changes propagate to vehicle-fitment
        // selectors across the storefront.
        await cacheBust('cache:vehicles');

        return res.json({ success: true });
      }
      case 'delete-vehicle-brand': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id } = req.body;
        await pool.query('DELETE FROM vehicle_brands WHERE id = $1', [id]);

        // Bust vehicle cache: removing a brand invalidates the fitment
        // selector and any model listings that depended on it.
        await cacheBust('cache:vehicles');

        return res.json({ success: true });
      }
      
      case 'get-vehicle-models': {
        const { brand_id } = req.query;
        let query = 'SELECT m.*, b.name as brand_name FROM vehicle_models m JOIN vehicle_brands b ON m.brand_id = b.id ORDER BY b.name ASC, m.name ASC';
        let params: any[] = [];
        if (brand_id) {
          query = 'SELECT m.*, b.name as brand_name FROM vehicle_models m JOIN vehicle_brands b ON m.brand_id = b.id WHERE m.brand_id = $1 ORDER BY m.name ASC';
          params = [brand_id];
        }
        const modRes = await pool.query(query, params);
        return res.json(modRes.rows);
      }
      case 'save-vehicle-model': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, brand_id, name } = req.body;
        if (!name || !brand_id) return res.status(400).json({ error: 'Faltan datos obligatorios' });

        if (id) {
          await pool.query('UPDATE vehicle_models SET brand_id = $1, name = $2 WHERE id = $3', [brand_id, name, id]);
        } else {
          await pool.query('INSERT INTO vehicle_models (brand_id, name) VALUES ($1, $2)', [brand_id, name]);
        }

        // Bust vehicle cache: model changes affect the vehicle-fitment
        // selectors used in product compatibility filters.
        await cacheBust('cache:vehicles');

        return res.json({ success: true });
      }
      case 'delete-vehicle-model': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id } = req.body;
        await pool.query('DELETE FROM vehicle_models WHERE id = $1', [id]);

        // Bust vehicle cache: removing a model invalidates fitment selectors
        // and any cached compatibility listings that included it.
        await cacheBust('cache:vehicles');

        return res.json({ success: true });
      }

      case 'delete-coupon': {
        if (req.method !== 'POST') return res.status(405).end();
        const { couponId } = req.body;
        if (!couponId) return res.status(400).json({ error: 'Falta couponId' });
        await db.execute(sql`
          DELETE FROM coupons WHERE id = ${parseInt(couponId)}
        `);
        return res.json({ success: true });
      }

      case 'shipping-zones-list': {
        const zonesRes = await db.execute(sql`SELECT * FROM shipping_zones ORDER BY id ASC`);
        const methodsRes = await db.execute(sql`SELECT * FROM shipping_methods ORDER BY id ASC`);
        
        const result = zonesRes.rows.map((z: any) => {
          return {
            ...z,
            methods: methodsRes.rows.filter((m: any) => m.zone_id === z.id)
          };
        });
        
        return res.json(result);
      }

      case 'save-shipping-zone': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, name, regions } = req.body;
        if (!name || !regions) return res.status(400).json({ error: 'Faltan datos' });
        
        if (id) {
          await db.execute(sql`UPDATE shipping_zones SET name = ${sanitizeString(name)}, regions = ${JSON.stringify(regions)} WHERE id = ${parseIntSafe(id)}`);
        } else {
          await db.execute(sql`INSERT INTO shipping_zones (name, regions) VALUES (${sanitizeString(name)}, ${JSON.stringify(regions)})`);
        }
        return res.json({ success: true });
      }

      case 'delete-shipping-zone': {
        if (req.method !== 'POST') return res.status(405).end();
        const { zoneId } = req.body;
        if (!zoneId) return res.status(400).json({ error: 'Falta zoneId' });
        await db.execute(sql`DELETE FROM shipping_zones WHERE id = ${parseIntSafe(zoneId)}`);
        return res.json({ success: true });
      }

      case 'save-shipping-method': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, zoneId, name, cost, active, freeShippingThreshold } = req.body;
        if (!zoneId || !name || cost === undefined) return res.status(400).json({ error: 'Faltan datos' });
        
        if (id) {
          await db.execute(sql`UPDATE shipping_methods SET name = ${sanitizeString(name)}, cost = ${Number(cost)}, active = ${Number(active || 1)}, free_shipping_threshold = ${freeShippingThreshold === null ? null : Number(freeShippingThreshold)} WHERE id = ${parseIntSafe(id)}`);
        } else {
          await db.execute(sql`INSERT INTO shipping_methods (zone_id, name, cost, active, free_shipping_threshold) VALUES (${parseIntSafe(zoneId)}, ${sanitizeString(name)}, ${Number(cost)}, ${Number(active || 1)}, ${freeShippingThreshold === null ? null : Number(freeShippingThreshold)})`);
        }
        return res.json({ success: true });
      }

      case 'delete-shipping-method': {
        if (req.method !== 'POST') return res.status(405).end();
        const { methodId } = req.body;
        if (!methodId) return res.status(400).json({ error: 'Falta methodId' });
        await db.execute(sql`DELETE FROM shipping_methods WHERE id = ${parseIntSafe(methodId)}`);
        return res.json({ success: true });
      }

      case 'save-user': {
        if (req.method !== 'POST') return res.status(405).end();
        const { id, firstName, lastName, email, role, phone, address, city, postcode, username } = req.body;
        if (!id) return res.status(400).json({ error: 'Falta id de usuario' });

        const billingData = JSON.stringify({
          address_1: address || '',
          city: city || '',
          postcode: postcode || '',
          phone: phone || ''
        });

        // El nombre de usuario (@nick) se guarda si viene (19/12/2026: el panel
        // lo enviaba y no se guardaba). Vacío = se deja como está.
        const nick = typeof username === 'string' ? username.trim().replace(/^@/, '') : '';
        if (nick) {
          const existe = await db.execute(sql`
            SELECT id FROM users WHERE LOWER(username) = LOWER(${nick}) AND id <> ${parseIntSafe(id)} LIMIT 1
          `);
          if (existe.rows.length > 0) return res.status(400).json({ error: 'Ese nombre de usuario ya está en uso' });
        }

        await db.execute(sql`
          UPDATE users
          SET first_name = ${sanitizeString(firstName || '')},
              last_name = ${sanitizeString(lastName || '')},
              email = ${sanitizeString(email || '')},
              role = ${sanitizeString(role || 'customer')},
              billing = ${billingData}
              ${nick ? sql`, username = ${nick}` : sql``}
          WHERE id = ${parseIntSafe(id)}
        `);
        return res.json({ success: true });
      }

      // Correos con clientes (lib/customer-mail.ts): la lista de conversaciones y una de ellas.
      case 'customer-mail-threads':
        return res.json(await listThreads());
      case 'customer-mail-thread':
        return res.json(await openThread(String(req.query.address || '')));

      // Contadores del menú del panel (19/12/2026): antes el panel se bajaba las
      // listas enteras de pedidos, usuarios y carritos cada 5 s solo para poner
      // un número en una insignia. Aquí solo hay COUNTs.
      case 'dashboard-counters': {
        const r = await db.execute(sql`
          SELECT
            (SELECT count(*) FROM orders WHERE status = 'pending')::int AS pending_orders,
            (SELECT count(*) FROM carts WHERE COALESCE(is_deleted, 0) = 0
               AND items IS NOT NULL AND items <> '' AND items <> '[]')::int AS active_carts,
            (SELECT count(*) FROM product_reviews WHERE status <> 'approved')::int AS pending_reviews,
            (SELECT count(*) FROM customer_emails WHERE direction = 'in' AND read_at IS NULL)::int AS unread_mail,
            (SELECT count(*) FROM users)::int AS total_users,
            (SELECT count(*) FROM products)::int AS total_products
        `);
        const row = (r.rows[0] || {}) as any;
        return res.json({
          pendingOrders: Number(row.pending_orders) || 0,
          activeCarts: Number(row.active_carts) || 0,
          pendingReviews: Number(row.pending_reviews) || 0,
          unreadMail: Number(row.unread_mail) || 0,
          totalUsers: Number(row.total_users) || 0,
          totalProducts: Number(row.total_products) || 0,
        });
      }

      default:
        return res.json({ status: 'ok' });
    }
  } catch (err: any) {
    console.error('[ADMIN ERROR]:', err);
    res.status(500).json({ error: err.message, detail: err.detail });
  }
});


// ================================================================
// USER RANK (nativo PostgreSQL)
// ================================================================
// Rangos de fidelidad del cliente (el foro antiguo usaba los mismos).
const RANKS = [
  { level: 1, title: 'Novato', xpRequired: 0, icon: '🏍️' },
  { level: 2, title: 'Aprendiz', xpRequired: 50, icon: '⚡' },
  { level: 3, title: 'Piloto', xpRequired: 150, icon: '🏁' },
  { level: 4, title: 'Experto', xpRequired: 300, icon: '🔥' },
  { level: 5, title: 'Profesional', xpRequired: 500, icon: '💨' },
  { level: 6, title: 'Leyenda', xpRequired: 1000, icon: '👑' }
];
const calcRank = (xp: number) => { for (let i = RANKS.length - 1; i >= 0; i--) { if (xp >= RANKS[i].xpRequired) return RANKS[i]; } return RANKS[0]; };

app.get('/api/user/:id/rank', requireAuth, async (req: any, res) => {
  try {
    const userId = parseInt(req.params.id);
    if (!userId || isNaN(userId)) return res.status(400).json({ error: 'ID inválido' });
    // Solo el propio usuario o un administrador: antes cualquiera recorría los ids y mapeaba la base de clientes.
    if (req.user.user_id !== userId && req.user.role !== 'admin') return res.status(403).json({ error: 'Acceso denegado' });

    const uRes = await db.execute(sql`SELECT rank_xp, rank_level, username FROM users WHERE id = ${userId}`);
    if (uRes.rows.length === 0) return res.status(404).json({ error: 'Usuario no encontrado' });

    const user = uRes.rows[0] as any;
    const xp: number = user.rank_xp || 0;
    const rank = calcRank(xp);
    const nextRank = RANKS.find(r => r.xpRequired > xp);

    return res.json({
      level: rank.level,
      title: rank.title,
      xp,
      next_xp: nextRank ? nextRank.xpRequired : xp,
      discount: Math.min((rank.level - 1) * 2, 10),
      icon: rank.icon
    });
  } catch (err: any) {
    console.error('[RANK ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
// GARAGE
// ================================================================
app.all('/api/garage', requireAuth, async (req: any, res) => {
  try {
    // El garaje es siempre el del usuario autenticado (antes bastaba con
    // conocer su email).
    const userId = req.user.user_id;

    if (req.method === 'GET') {
      const vehicles = await db.select().from(garage).where(eq(garage.userId, userId));
      return res.json(vehicles);
    }
    if (req.method === 'POST') {
      const { brand, model, year } = req.body;
      if (!brand || !model || !year) return res.status(400).json({ error: 'Faltan datos' });
      const [v] = await db.insert(garage).values({ userId, brand, model, year }).returning();
      return res.status(201).json(v);
    }
    if (req.method === 'DELETE') {
      const { vehicleId } = req.body;
      await db.delete(garage).where(and(eq(garage.id, vehicleId), eq(garage.userId, userId)));
      return res.json({ success: true });
    }
    res.status(405).json({ error: 'Método no permitido' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
// PUBLIC VALIDATIONS & dynamic mappings
// ================================================================
app.post('/api/coupons/validate', couponLimiter, async (req: any, res: any) => {
  const { code, subtotal } = req.body || {};
  if (!code) return res.status(400).json({ valid: false, error: 'Falta el código de cupón' });

  try {
    const codeUpper = String(code).trim().toUpperCase();
    const c = (await pool.query(
      `SELECT code, type, value, COALESCE(min_amount, 0) AS min_amount, expires_at, max_uses, times_used
         FROM coupons WHERE UPPER(code) = $1 AND active = 1`, [codeUpper])).rows[0];
    if (!c) return res.json({ valid: false, error: 'Cupón no válido' });

    const expired = c.expires_at && new Date(c.expires_at) <= new Date();
    const used = c.max_uses !== null && c.times_used >= c.max_uses;
    if (expired || used) return res.json({ valid: false, error: 'El cupón ha caducado o ya se ha usado' });

    if (codeUpper === 'BIENVENIDA5') {
      if (!req.user?.user_id) {
        return res.json({
          valid: false,
          requiresAuth: true,
          error: 'El cupón BIENVENIDA5 es exclusivo para usuarios registrados. Inicia sesión o crea tu cuenta gratis para aplicarlo.'
        });
      }
      if (await hasPreviousPaidOrder(req.user.user_id)) {
        return res.json({
          valid: false,
          error: 'El cupón BIENVENIDA5 solo es válido para tu primera compra.'
        });
      }
    }

    // Importe mínimo: subtotal en euros (productos con IVA, antes de descuentos).
    const minEur = (Number(c.min_amount) || 0) / 100;
    if (minEur > 0 && subtotal !== undefined && Number(subtotal) < minEur) {
      return res.json({ valid: false, minAmount: minEur, error: `Este cupón requiere una compra mínima de ${minEur.toFixed(2).replace('.', ',')} €` });
    }
    return res.json({
      valid: true,
      code: c.code,
      type: c.type,
      value: c.value, // céntimos si es fixed, porcentaje si es percent
      minAmount: minEur,
    });
  } catch (err: any) {
    console.error('[COUPON VALIDATE ERROR]:', err.message);
    return res.status(500).json({ valid: false, error: 'No se pudo validar el cupón' });
  }
});

app.post('/api/stock-notify', formsLimiter, async (req: any, res: any) => {
  const { email, productId } = req.body;
  if (!email || !productId) {
    return res.status(400).json({ success: false, error: 'Email y productId son requeridos' });
  }

  try {
    const productRes = await db.execute(sql`
      SELECT id FROM products WHERE id = ${productId}
    `);
    if (productRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Producto no encontrado' });
    }

    await db.execute(sql`
      INSERT INTO stock_notifications (product_id, email)
      VALUES (${productId}, ${email.trim().toLowerCase()})
      ON CONFLICT (product_id, email) DO NOTHING
    `);

    console.log(`[STOCK-NOTIFY] ${email} quiere que le avisen cuando el producto ${productId} vuelva a estar disponible`);
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ================================================================
// ENVÍOS PUBLIC (Cálculo dinámico en el Checkout)
// ================================================================
app.post('/api/shipping-estimate', async (req: any, res: any) => {
  try {
    const { country, zipCode, subtotalEur } = req.body || {};
    // Mismo cálculo que el presupuesto y el pedido (lib/order-pricing.ts).
    const shippingCents = await shippingFor(String(country || 'ES').toUpperCase(), String(zipCode || ''), Number(subtotalEur) || 0);
    return res.json({ shippingCents, shippingCost: shippingCents / 100 });
  } catch (err: any) {
    console.error('[SHIPPING ESTIMATE ERROR]:', err.message);
    return res.status(500).json({ error: 'No se pudo calcular el envío' });
  }
});

// ================================================================
// PEDIDOS & CHECKOUT CUSTOM (PostgreSQL)
// ================================================================
// POST /api/cart/quote — lo que costará el pedido (mismo cálculo que al crearlo).
app.post('/api/cart/quote', async (req: any, res: any) => {
  try {
    const { cart, country, postcode, promoCode, chatProposal } = req.body || {};
    if (!Array.isArray(cart) || cart.length > 100) return res.status(400).json({ error: 'Carrito inválido' });
    const lines = cart
      .map((i: any) => ({ id: parseInt(i?.id), quantity: parseInt(i?.quantity) }))
      .filter((l: any) => Number.isInteger(l.id) && l.id > 0 && Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= 99);
    const overrides = await proposalOverrides(chatProposal, req.user?.user_id ?? null);
    const q = await quoteOrder({
      cart: lines,
      country,
      postcode,
      promoCode,
      overrides,
      userId: req.user?.user_id ?? null,
      userEmail: req.user?.email ?? null,
    });
    // Precio unitario que se cobra por producto (el del catálogo con su descuento,
    // o el del asesor): el carrito lo muestra en cada línea.
    const byProduct = new Map<number, { cents: number; qty: number }>();
    for (const it of q.items) {
      const acc = byProduct.get(it.productId) || { cents: 0, qty: 0 };
      acc.cents += it.price * it.quantity;
      acc.qty += it.quantity;
      byProduct.set(it.productId, acc);
    }
    const unitPrices = Object.fromEntries([...byProduct].map(([id, a]) => [id, Math.round(a.cents / a.qty) / 100]));
    // Destino admitido (28/12/2026): el carrito avisa antes de llegar a pagar. Sin código postal
    // todavía no se avisa de nada (solo se valida cuando hay uno escrito).
    const destino = String(postcode || '').trim() ? validarDestino(country, postcode) : null;
    res.json({
      destino: destino && !destino.ok ? { permitido: false, motivo: destino.motivo, mensaje: destino.mensaje } : { permitido: true },
      unitPrices,
      subtotal: q.subtotalCents / 100,
      discountPercent: q.discountPercent,
      discount: q.discountCents / 100,
      discountCapped: q.discountCapped,
      shipping: q.shippingCents / 100,
      tax: q.taxCents / 100,
      taxRate: q.taxRate,
      taxLabel: q.taxLabel,
      taxNote: q.taxNote,
      total: q.totalCents / 100,
      promo: q.promo,
      nextTier: q.nextTier ? { ...q.nextTier, missing: q.nextTier.missingCents / 100 } : null,
      stockErrors: q.stockErrors,
      belowMinimum: q.totalCents < MIN_ORDER_CENTS,
      minimumMessage: q.totalCents < MIN_ORDER_CENTS ? MIN_ORDER_MESSAGE : null,
    });
  } catch (err: any) {
    console.error('[CART QUOTE ERROR]:', err.message);
    res.status(500).json({ error: 'No se pudo calcular el total' });
  }
});

/** Importe mínimo que acepta Stripe (0,50 €). */
const MIN_ORDER_CENTS = 50;
const MIN_ORDER_MESSAGE = 'El importe mínimo para pagar es de 0,50 €. Añade algún producto más a tu pedido.';

app.post('/api/orders/create', async (req: any, res: any) => {
  try {
    const { cart, paymentMethod, promoCode, sessionToken } = req.body;
    const shippingData = req.body?.shippingData;
    if (!Array.isArray(cart) || cart.length === 0) return res.status(400).json({ error: 'El carrito está vacío' });
    if (cart.length > 100) return res.status(400).json({ error: 'Demasiados productos en el carrito' });
    if (!shippingData) return res.status(400).json({ error: 'Faltan datos de envío' });

    // Los datos de envío se limpian de espacios sueltos antes de guardarlos: al pegar
    // o al teclear se cuela un espacio al final del NIF, de la ciudad o de la calle
    // (el NIF, además, lo rechaza el proveedor de envíos).
    const envio = trimEspacios(shippingData);

    // Solo se envía a España peninsular, Baleares y Portugal continental (28/12/2026).
    const destino = validarDestino(envio.country, envio.postcode);
    if (!destino.ok) {
      return res.status(400).json({ error: destino.mensaje, code: 'destino_no_permitido', motivo: destino.motivo });
    }
    envio.country = destino.pais as string;
    envio.postcode = destino.codigoPostal as string;

    // El pedido se asocia al usuario del JWT; los invitados quedan con user_id NULL.
    // Nunca se acepta userEmail/userId del body (permitía atribuir pedidos a otros).
    const dbUserId: number | null = req.user?.user_id ?? null;
    const userEmail: string | undefined = req.user?.email || envio?.email;

    // Cantidades: enteros entre 1 y 99. Una cantidad negativa restaba su
    // precio del total y permitía pagar un pedido caro por céntimos.
    for (const item of cart) {
      const q = Number(item?.quantity);
      if (!Number.isInteger(q) || q < 1 || q > 99) {
        return res.status(400).json({ error: 'Cantidad inválida en el carrito' });
      }
      if (!Number.isInteger(Number(item?.id)) || Number(item.id) <= 0) {
        return res.status(400).json({ error: 'Producto inválido en el carrito' });
      }
    }

    // Importes calculados en el servidor (lib/order-pricing.ts, el mismo cálculo
    // que /api/cart/quote muestra en el carrito), con el impuesto del destino.
    const quoteInput = {
      cart: cart.map((i: any) => ({ id: parseInt(i.id), quantity: parseInt(i.quantity) })),
      country: envio.country || 'ES',
      postcode: envio.postcode || '',
      promoCode,
      // Descuentos pactados con un asesor del chat (solo para ese cliente).
      overrides: await proposalOverrides(req.body?.chatProposal, dbUserId),
      userId: dbUserId,
      userEmail,
    };
    // Primero se valida sin gastar el cupón; solo si el pedido es válido se canjea.
    const check = await quoteOrder(quoteInput);
    if (check.missing.length) return res.status(400).json({ error: `Producto con ID ${check.missing[0]} no existe` });
    if (check.stockErrors.length > 0) {
      console.warn(`[ORDER CREATE] Stock insuficiente:`, check.stockErrors);
      return res.status(409).json({
        error: 'Stock insuficiente para uno o más productos. Por favor, actualiza tu carrito.',
        stockErrors: check.stockErrors,
      });
    }
    // Stripe no admite cobros de menos de 0,50 €.
    if (check.totalCents < MIN_ORDER_CENTS) {
      return res.status(400).json({ error: MIN_ORDER_MESSAGE, code: 'below_minimum' });
    }
    const quote = await quoteOrder(quoteInput, { redeemCoupon: true });
    const itemsToInsert = quote.items;
    const { subtotalCents, discountCents, shippingCents, totalCents } = quote;
    const subtotalEur = subtotalCents / 100;
    const totalDiscountPercent = quote.discountPercent;

    // Enriquecer los datos de envío con una traza financiera auditada de doble entrada
    const enrichedShippingData = {
      ...envio,
      financials: {
        subtotal: subtotalEur,
        discountPercent: totalDiscountPercent,
        discountAmount: discountCents / 100,
        shippingCost: shippingCents / 100,
        total: totalCents / 100,
        taxRate: quote.taxRate,
        taxLabel: quote.taxLabel,
        tax: quote.taxCents / 100,
        promoCode: promoCode || null,
        timestamp: new Date().toISOString()
      }
    };
    const shippingJson = JSON.stringify(enrichedShippingData);

    // Crear la orden en PostgreSQL con las columnas de contabilidad dedicadas
    const upperPromo = promoCode ? promoCode.trim().toUpperCase() : null;
    if (userEmail && userEmail !== 'undefined' && userEmail.includes('@')) {
      try {
        await db.execute(sql`
          UPDATE cart_abandoned_emails
          SET recovered_at = NOW(),
              purchased_at = NOW(),
              last_activity_at = NOW()
          WHERE user_email = ${userEmail} AND recovered_at IS NULL
        `);
      } catch (e: any) {
        console.error('[MARK RECOVERED ERROR]:', e.message);
      }
    }

    // El carrito que se acaba de convertir en pedido se cierra: si no, el panel
    // lo enseña como «abandonado» y, si el cliente vuelve a la tienda con el
    // carrito guardado en el navegador, se le volvía a avisar de un producto
    // que ya había comprado.
    await cerrarCarritoPorPedido(
      typeof sessionToken === 'string' && sessionToken.length > 0 ? sessionToken : undefined,
      dbUserId,
    );

    // Pedido + líneas en una única transacción: si falla una línea no queda
    // un pedido huérfano sin productos.
    const txClient = await pool.connect();
    let newOrderId: number;
    try {
      await txClient.query('BEGIN');
      const orderInsert = await txClient.query(
        `INSERT INTO orders (user_id, total, status, shipping_data, subtotal, discount_amount, shipping_cost, promo_code,
                             tax_rate, tax_amount, tax_label, tax_note, cart_session_token)
         VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [dbUserId, totalCents, shippingJson, subtotalCents, discountCents, shippingCents, upperPromo,
         quote.taxRate, quote.taxCents, quote.taxLabel, quote.taxNote,
         typeof sessionToken === 'string' && sessionToken.length > 0 ? sessionToken : null]
      );
      newOrderId = orderInsert.rows[0].id;
      for (const item of itemsToInsert) {
        await txClient.query(
          'INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, $2, $3, $4)',
          [newOrderId, item.productId, item.quantity, item.price]
        );
      }
      await txClient.query('COMMIT');
    } catch (txErr) {
      await txClient.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      txClient.release();
    }

    // Pedido preparado por un asesor en el chat: queda a su nombre (comisiones).
    if (typeof req.body?.chatProposal === 'string') {
      await linkChatOrder(req.body.chatProposal, Number(newOrderId), dbUserId);
    }

    res.status(201).json({
      success: true,
      orderId: newOrderId,
      total: totalCents / 100, // en euros
      subtotal: subtotalEur,
      discount: discountCents / 100,
      shipping: shippingCents / 100,
      tax: quote.taxCents / 100,
      taxLabel: quote.taxLabel,
    });
  } catch (err: any) {
    console.error('[ORDER CREATE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders/my-orders', requireAuth, async (req: any, res: any) => {
  try {
    const userId = req.user.user_id;

    // Pedidos sin pagar hechos sin cuenta con su correo (ya confirmado): pasan a la suya y puede pagarlos aquí.
    await import('./lib/guest-orders.js')
      .then((m) => m.reclamarPedidosSinPagar(userId))
      .catch((e) => console.error('[PEDIDOS DE INVITADO]:', e?.message || e));

    const ordersRes = await db.execute(sql`
      SELECT * FROM orders WHERE user_id = ${userId} ORDER BY created_at DESC
    `);
    const orderIds = ordersRes.rows.map((o: any) => o.id);
    const refundReqs = await refundRequestsByOrder(orderIds);
    const messagesByOrder = await orderMessagesByOrder(orderIds);

    const result = [];
    for (const rawOrder of ordersRes.rows) {
      const order = rawOrder as any;
      const messages = messagesByOrder.get(order.id) || [];
      const itemsRes = await db.execute(sql`
        SELECT oi.*, p.name as product_name, p.images as product_images
        FROM order_items oi
        LEFT JOIN products p ON oi.product_id = p.id
        WHERE oi.order_id = ${order.id}
        ORDER BY oi.id
      `);

      let parsedShipping = {};
      try { parsedShipping = order.shipping_data ? JSON.parse(order.shipping_data as string) : {}; } catch { }

      const requests = (refundReqs.get(order.id) || []).map(refundRequestView);
      const refundedCents = Number(order.refunded_amount) || 0;
      const hasPending = requests.some((r) => r.status === 'pending');
      result.push({
        id: order.id,
        total: (order.total as number) / 100, // en euros
        status: order.status,
        paymentId: order.payment_id,
        shippingData: parsedShipping,
        createdAt: order.created_at,
        refunded: refundedCents / 100,
        refundRequests: requests,
        canRequestRefund: REFUNDABLE_STATUSES.includes(order.status) && !hasPending && refundedCents < Number(order.total),
        messages: messages.map(orderMessageView),
        canMessage: canReplyToOrder(messages),
        items: itemsRes.rows.map(rawItem => {
          const item = rawItem as any;
          // images es jsonb: llega ya como array (o como texto en filas antiguas).
          let imgs: any[] = [];
          try { imgs = Array.isArray(item.product_images) ? item.product_images : (item.product_images ? JSON.parse(item.product_images as string) : []); } catch { }
          return {
            id: item.id,
            productId: item.product_id,
            productName: item.product_name || 'Producto eliminado',
            image: imgs[0]?.src || (typeof imgs[0] === 'string' ? imgs[0] : '') || '',
            quantity: item.quantity,
            price: (item.price as number) / 100 // en euros
          };
        })
      });
    }

    res.json(result);
  } catch (err: any) {
    console.error('[MY ORDERS ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// Respuesta del cliente a un mensaje de su pedido, desde «Mis pedidos» de su cuenta.
// Llega al panel (notas del pedido, «Respuesta del cliente»), con aviso push y correo a info@.
app.post('/api/orders/:id/messages', requireAuth, orderMessageLimiter, async (req: any, res: any) => {
  try {
    const orderId = parseInt(String(req.params.id), 10);
    if (!Number.isFinite(orderId)) return res.status(400).json({ error: 'Pedido no válido' });
    const clean = cleanOrderMessage(req.body?.text);
    if ('error' in clean) return res.status(400).json({ error: clean.error });

    const order = (await pool.query('SELECT id, user_id, shipping_data, created_at FROM orders WHERE id = $1 AND user_id = $2', [orderId, req.user.user_id])).rows[0];
    if (!order) return res.status(404).json({ error: 'Pedido no encontrado' });
    const thread = (await orderMessagesByOrder([orderId])).get(orderId) || [];
    if (!canReplyToOrder(thread)) return res.status(409).json({ error: 'Este pedido no tiene mensajes a los que responder.' });

    const c = orderContact(order);
    const ins = await pool.query(
      `INSERT INTO order_notes (order_id, note, is_customer_note, from_customer, created_by)
       VALUES ($1, $2, TRUE, TRUE, $3) RETURNING id, order_id, note, from_customer, created_at`,
      [orderId, clean.text, `Cliente: ${c.firstName || c.email || `usuario ${req.user.user_id}`}`.slice(0, 255)]);

    const num = formatOrderNumber(order.id, order.created_at);
    // «Consulta de» en el asunto: la regla Sieve de info@ lo deja en la carpeta Clientes.
    sendTemplatedEmail('internal', 'info@escapesymas.com', {
      subject: `[PEDIDO] Consulta de ${c.firstName || 'un cliente'} sobre el pedido #${num}`,
      title: 'El cliente ha respondido en su pedido',
      facts: [
        ['Pedido', `#${num} (id ${order.id})`],
        ['Cliente', `${c.firstName}${c.email ? ` <${c.email}>` : ''}`],
        ['Para contestar', 'Panel › Pedidos › este pedido › Notas del Pedido, marcando «Enviar al cliente»'],
      ],
      message: clean.text,
    }, { fromName: 'Mensajes de pedidos' }).catch((e) => console.error('[ORDER MESSAGE EMAIL]', e.message));

    import('./pushService.js').then(({ notifyOrderMessage }) => notifyOrderMessage({
      orderId: order.id, customerName: c.firstName, text: clean.text,
    })).catch(() => {});

    const messages = [...thread, ins.rows[0]];
    return res.json({ success: true, messages: messages.map(orderMessageView), canMessage: true });
  } catch (err: any) {
    console.error('[ORDER MESSAGE ERROR]', err.message);
    return res.status(500).json({ error: 'No hemos podido enviar tu mensaje. Inténtalo de nuevo.' });
  }
});

// Solicitud de reembolso del cliente: pedido completo o algunas líneas, con motivo.
app.post('/api/orders/:id/refund-request', requireAuth, formsLimiter, async (req: any, res: any) => {
  try {
    const orderId = parseInt(String(req.params.id), 10);
    const { scope, items, reasonCode, reason } = req.body || {};
    if (!Number.isFinite(orderId)) return res.status(400).json({ error: 'Pedido no válido' });
    if (scope !== 'full' && scope !== 'partial') return res.status(400).json({ error: 'Indica si es el pedido completo o algunos productos.' });
    if (!REFUND_REASONS[String(reasonCode)]) return res.status(400).json({ error: 'Elige un motivo.' });
    const text = String(reason || '').trim();
    if (text.length < REFUND_REASON_MIN) return res.status(400).json({ error: `Explica el motivo del reembolso (mínimo ${REFUND_REASON_MIN} caracteres).` });
    if (text.length > REFUND_REASON_MAX) return res.status(400).json({ error: 'El motivo es demasiado largo.' });

    const order = (await pool.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [orderId, req.user.user_id])).rows[0];
    if (!order) return res.status(404).json({ error: 'Pedido no encontrado' });
    if (!REFUNDABLE_STATUSES.includes(order.status)) return res.status(409).json({ error: 'Este pedido no admite solicitudes de reembolso.' });
    if (Number(order.refunded_amount) >= Number(order.total)) return res.status(409).json({ error: 'Este pedido ya está reembolsado.' });
    const open = await pool.query(`SELECT 1 FROM refund_requests WHERE order_id = $1 AND status = 'pending' LIMIT 1`, [orderId]);
    if (open.rows.length) return res.status(409).json({ error: 'Ya tienes una solicitud de reembolso pendiente para este pedido.' });

    const lines = (await pool.query(
      `SELECT oi.id, oi.product_id, oi.quantity, oi.price, COALESCE(p.name, 'Producto') AS name
         FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = $1 ORDER BY oi.id`, [orderId])).rows;

    let selected: RefundLine[];
    if (scope === 'full') {
      selected = lines.map((l: any) => ({ itemId: l.id, productId: l.product_id, name: l.name, quantity: Number(l.quantity), priceCents: Number(l.price) }));
    } else {
      const wanted = Array.isArray(items) ? items : [];
      selected = [];
      for (const w of wanted) {
        const line = lines.find((l: any) => l.id === parseInt(w?.itemId));
        const qty = parseInt(w?.quantity);
        if (!line || !Number.isInteger(qty) || qty < 1) continue;
        if (qty > Number(line.quantity)) return res.status(400).json({ error: `No puedes pedir más unidades de las compradas (${line.name}).` });
        selected.push({ itemId: line.id, productId: line.product_id, name: line.name, quantity: qty, priceCents: Number(line.price) });
      }
      if (!selected.length) return res.status(400).json({ error: 'Selecciona al menos un producto.' });
    }

    const amountCents = refundEstimate(order, lines, selected, scope);
    if (amountCents <= 0) return res.status(409).json({ error: 'No queda importe por reembolsar en este pedido.' });

    const ins = await pool.query(
      `INSERT INTO refund_requests (order_id, user_id, scope, items, amount_cents, reason_code, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [orderId, req.user.user_id, scope, JSON.stringify(selected), amountCents, reasonCode, text]);

    const c = orderContact(order);
    const reasonLabel = REFUND_REASONS[String(reasonCode)];
    const num = formatOrderNumber(order.id, order.created_at);
    if (c.email) {
      sendTemplatedEmail('refund-request-received', c.email, {
        orderId: order.id, orderDate: order.created_at, customerName: c.firstName,
        scope, items: selected.map((x) => ({ name: x.name, quantity: x.quantity })), amount: amountCents, reasonLabel, reason: text,
      }, { replyTo: 'garantiasydevoluciones@escapesymas.com' }).catch((e) => console.error('[REFUND REQUEST EMAIL]', e.message));
    }
    sendTemplatedEmail('internal', 'garantiasydevoluciones@escapesymas.com', {
      subject: `[REEMBOLSO] Pedido #${num} · ${(amountCents / 100).toFixed(2)} €`,
      title: 'Nueva solicitud de reembolso',
      facts: [
        ['Pedido', `#${num} (id ${order.id})`],
        ['Cliente', `${c.firstName} <${c.email}>`],
        ['Alcance', scope === 'full' ? 'Pedido completo' : 'Algunos productos'],
        ['Importe estimado', `${(amountCents / 100).toFixed(2)} €`],
        ['Motivo', reasonLabel],
      ],
      table: { head: ['Producto', 'Unidades'], rows: selected.map((x) => [x.name, String(x.quantity)] as [string, string]) },
      message: text,
    }, { replyTo: c.email || undefined, fromName: 'Reembolsos web' }).catch((e) => console.error('[REFUND REQUEST EMAIL]', e.message));

    import('./pushService.js').then(({ notifyRefundRequest }) => notifyRefundRequest({
      orderId: order.id, amount: amountCents, reason: reasonLabel, customerName: c.firstName, scope,
    })).catch(() => {});

    return res.json({ success: true, request: refundRequestView(ins.rows[0]) });
  } catch (err: any) {
    console.error('[REFUND REQUEST ERROR]', err.message);
    return res.status(500).json({ error: 'No hemos podido registrar tu solicitud. Inténtalo de nuevo.' });
  }
});

app.post('/api/orders/finalize', async (req: any, res: any) => {
  try {
    // No exige sesión: los invitados también pagan, y la autoridad es Stripe
    // (el PaymentIntent tiene que estar cobrado, apuntar a este pedido y por
    // el mismo importe). El estado nunca se toma del body.
    const auth = req.user || null;

    const { orderId, paymentId } = req.body;
    if (!orderId) return res.status(400).json({ error: 'Falta orderId' });

    const parsedOrderId = parseIntSafe(orderId);
    if (!parsedOrderId) return res.status(400).json({ error: 'orderId inválido' });

    if (!paymentId || typeof paymentId !== 'string') {
      console.warn(`[SECURITY] /api/orders/finalize rejected: missing paymentId. orderId=${orderId} ip=${req.clientIp || req.ip}`);
      return res.status(400).json({ error: 'Falta paymentId. La finalización de pedidos requiere verificación con Stripe.' });
    }

    // Ownership check before touching Stripe (avoids leaking PI existence).
    const ownerRes = await db.execute(sql`SELECT user_id, total, shipping_data FROM orders WHERE id = ${parsedOrderId}`);
    if (!ownerRes.rows.length) return res.status(404).json({ error: 'Pedido no encontrado' });
    const ownerId = (ownerRes.rows[0] as any).user_id;
    const expectedCents = Number((ownerRes.rows[0] as any).total) || 0;
    if (ownerId && auth && ownerId !== auth.user_id && auth.role !== 'admin') {
      return res.status(403).json({ error: 'No autorizado' });
    }

    // Status is DERIVED from Stripe — never trust the body.
    let paymentStatus = 'failed';
    try {
      const client = getStripeClient(req);
      const paymentIntent = await client.paymentIntents.retrieve(paymentId);
      if (paymentIntent.status === 'succeeded') paymentStatus = 'processing';
      else if (paymentIntent.status === 'processing') paymentStatus = 'pending';
      else {
        console.warn(`[ORDER FINALIZE WARNING]: PaymentIntent ${paymentId} is in status ${paymentIntent.status}. Rejecting order finalization.`);
        return res.status(400).json({ error: 'El pago ha sido rechazado o cancelado. Por favor, inténtalo de nuevo o prueba con otro método de pago.' });
      }
      const piOrderId = (paymentIntent.metadata && (paymentIntent.metadata.order_id || paymentIntent.metadata.orderId)) || null;
      if (!piOrderId || String(piOrderId) !== String(parsedOrderId)) {
        console.warn(`[SECURITY] /api/orders/finalize rejected: paymentIntent ${paymentId} metadata.order_id=${piOrderId} does not match request orderId=${parsedOrderId}`);
        return res.status(400).json({ error: 'El paymentIntent no corresponde a esta orden.' });
      }
      // El importe del PaymentIntent debe coincidir con el total del pedido
      // (mismo criterio que el webhook).
      if (Number(paymentIntent.amount) !== expectedCents) {
        console.warn(`[SECURITY] /api/orders/finalize rejected: PI ${paymentId} amount=${paymentIntent.amount} != order total ${expectedCents}`);
        await db.execute(sql`UPDATE orders SET status = 'payment_amount_mismatch', last_payment_error = ${`PI ${paymentIntent.amount} vs expected ${expectedCents}`} WHERE id = ${parsedOrderId}`);
        return res.status(400).json({ error: 'El importe del pago no coincide con el del pedido.' });
      }
    } catch (stripeErr: any) {
      console.error('[ORDER FINALIZE STRIPE VERIFY ERROR]:', stripeErr);
      return res.status(400).json({ error: 'No se pudo verificar el estado del pago con Stripe.' });
    }

    // Transición idempotente: solo desde pending/payment_failed. Si el webhook
    // de Stripe ya marcó el pedido como pagado, no se vuelve a tocar ni se
    // descuenta stock dos veces.
    const transition = await db.execute(sql`
      UPDATE orders
      SET status = ${paymentStatus}, payment_id = ${paymentId}
      WHERE id = ${parsedOrderId} AND status IN ('pending', 'payment_failed')
      RETURNING id
    `);
    const transitioned = transition.rows.length > 0;

    if (paymentStatus === 'processing' && transitioned) {
      chatOrderPaid(parsedOrderId).catch(() => {});
      const itemsRes = await db.execute(sql`
        SELECT product_id, quantity FROM order_items WHERE order_id = ${parsedOrderId}
      `);

      for (const rawItem of itemsRes.rows) {
        const item = rawItem as any;
        await db.execute(sql`
          UPDATE products
          SET stock = GREATEST(0, stock - ${parseInt(item.quantity as string)})
          WHERE id = ${parseInt(item.product_id as string)}
        `);
      }

      try {
        await createInvoiceForOrder(parsedOrderId);
        console.log(`[AUTO-INVOICE] Invoice auto-generated successfully for Order ${parsedOrderId}`);
      } catch (e: any) {
        console.error(`[AUTO-INVOICE ERROR] Failed to auto-generate invoice for Order ${parsedOrderId}:`, e);
      }

      // Bust product + filter cache: order finalization decrements stock on
      // the purchased products, which would otherwise be served stale by the
      // cached catalog listings and stock-related filter facets.
      await cacheBust('cache:products');
      await cacheBust('cache:filters');
    }

    // Productos del pedido: para el píxel de TikTok (content_id) y la Events API.
    let items: { id: number; name: string; quantity: number; priceCents: number }[] = [];
    if (paymentStatus === 'processing') {
      try {
        const r = await pool.query(
          `SELECT oi.product_id, oi.quantity, oi.price, p.name
             FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
            WHERE oi.order_id = $1`, [parsedOrderId]);
        items = r.rows.map((row: any) => ({
          id: Number(row.product_id),
          name: String(row.name || ''),
          quantity: Number(row.quantity) || 1,
          priceCents: Math.round(Number(row.price) || 0),
        }));
      } catch { /* sin productos se registra igual el importe */ }

      // Compra a TikTok desde el servidor, solo con permiso de marketing.
      const tiktokCtx = parseBrowserContext(req.body?.tiktok);
      if (tiktokCtx.marketing && TIKTOK_EVENTS_ENABLED) {
        const sd = (() => {
          const raw = (ownerRes.rows[0] as any).shipping_data;
          try { return typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch { return {}; }
        })();
        sendTikTokPurchase({
          orderId: parsedOrderId,
          totalCents: expectedCents,
          email: sd.email,
          phone: sd.phone,
          ip: req.clientIp || req.ip,
          userAgent: req.headers['user-agent'],
          items,
        }, tiktokCtx).catch(() => {});
      }
    }

    // Para la encuesta de reseñas de Google en «pedido confirmado». Solo llega aquí quien ha
    // demostrado el pago con su paymentId.
    let survey: { email: string; country: string } | undefined;
    if (paymentStatus === 'processing') {
      try {
        const sd = JSON.parse(String((ownerRes.rows[0] as any).shipping_data || '{}'));
        if (sd.email) survey = { email: String(sd.email).trim(), country: String(sd.country || 'ES').toUpperCase() };
      } catch { /* sin datos de envío no hay encuesta */ }
    }

    // totalCents: para registrar la compra con su importe en las estadísticas (Umami).
    res.json({
      survey,
      success: true,
      orderId: parsedOrderId,
      alreadyProcessed: !transitioned,
      totalCents: expectedCents,
      items: items.map((it) => ({ content_id: String(it.id), content_name: it.name, quantity: it.quantity, price: it.priceCents / 100 })),
    });
  } catch (err: any) {
    console.error('[ORDER FINALIZE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
// ABANDONED CART EMAIL CRON
// ================================================================
import { renderAbandonedCartEmail, type AbandonedCartQuote } from './templates/abandoned-cart.js';

/**
 * Importes del carrito guardado con el mismo cálculo que el pago (precios de hoy,
 * descuento por importe y envío), para que el correo enseñe el precio real. Si
 * falla, el correo sale solo con el total guardado.
 */
async function abandonedCartQuote(snapshot: unknown): Promise<AbandonedCartQuote | null> {
  try {
    const lines = (Array.isArray(snapshot) ? snapshot : [])
      .map((it: any) => ({ id: parseInt(it?.id ?? it?.product_id), quantity: Math.max(1, parseInt(it?.quantity) || 1) }))
      .filter((l) => Number.isInteger(l.id) && l.id > 0);
    if (!lines.length) return null;
    const q = await quoteOrder({ cart: lines, country: 'ES' });
    if (q.items.length === 0) return null;
    const acc = new Map<number, { cents: number; qty: number }>();
    for (const it of q.items) {
      const a = acc.get(it.productId) || { cents: 0, qty: 0 };
      a.cents += it.price * it.quantity; a.qty += it.quantity;
      acc.set(it.productId, a);
    }
    return {
      unitPrices: Object.fromEntries([...acc].map(([id, a]) => [id, Math.round(a.cents / a.qty)])),
      subtotalCents: q.subtotalCents, discountCents: q.discountCents, discountPercent: q.discountPercent,
      discountCapped: q.discountCapped, shippingCents: q.shippingCents, totalCents: q.totalCents,
    };
  } catch (err: any) {
    console.error('[ABANDONED CART] no se pudo calcular el descuento:', err.message);
    return null;
  }
}

async function processAbandonedCartEmails() {
  try {
    const now = Date.now();
    const HOUR = 60 * 60 * 1000;
    // Un único recordatorio, a las 24 h de abandonar el carrito y SIN descuento
    // (19/12/2026): antes eran tres correos (1 h, 24 h y 72 h) y los dos
    // últimos llevaban un cupón de un solo uso con rebaja.
    const after = new Date(now - 24 * HOUR).toISOString();
    const before = new Date(now - 72 * HOUR).toISOString();

    const rows = await db.execute(sql`
      SELECT id, user_email, cart_snapshot, cart_total_cents, emails_sent, recovery_token
      FROM cart_abandoned_emails
      WHERE recovered_at IS NULL
        AND purchased_at IS NULL
        AND emails_sent = 0
        AND last_activity_at < ${after}::timestamptz
        AND last_activity_at >= ${before}::timestamptz
      ORDER BY last_activity_at ASC
      LIMIT 50
    `);

    for (const raw of rows.rows) {
      const row = raw as any;
      const cartTotalCents = Math.round(parseFloat(row.cart_total_cents)) || 0;
      try {
        // Importes reales del carrito (con el tramo por importe). Sin cupón: el
        // correo no anuncia ninguna rebaja aparte.
        const quote = await abandonedCartQuote(row.cart_snapshot);
        const discountCents = quote?.discountCents ?? 0;
        const { subject, html, text } = renderAbandonedCartEmail(
          {
            id: row.id,
            user_email: row.user_email,
            cart_snapshot: row.cart_snapshot,
            cart_total_cents: cartTotalCents,
            discount_cents: discountCents,
            emails_sent: row.emails_sent,
            last_activity_at: new Date(),
            recovery_token: row.recovery_token,
          },
          {
            siteUrl: PUBLIC_SITE_URL,
            quote,
          }
        );
        await sendMail(row.user_email, subject, text, html);
        await db.execute(sql`
          UPDATE cart_abandoned_emails
          SET emails_sent = 1,
              last_emailed_at = NOW(),
              discount_cents = ${discountCents}
          WHERE id = ${row.id}
        `);
        console.log(`[ABANDONED CART] email enviado a ${row.user_email} (cart id ${row.id})`);
      } catch (sendErr: any) {
        console.error(`[ABANDONED CART] Failed to send email to ${row.user_email}:`, sendErr.message);
      }
    }
  } catch (e: any) {
    console.error('[ABANDONED CART CRON ERROR]:', e.message);
  }
}

scheduleJob('carritos-abandonados', () => {
  processAbandonedCartEmails().catch(e => console.error('[ABANDONED CART CRON INTERVAL ERROR]:', e));
}, 10 * 60 * 1000);

if (jobEnabled('carritos-abandonados')) processAbandonedCartEmails().catch(e => console.error('[ABANDONED CART CRON INITIAL ERROR]:', e));

// ================================================================
// RESUMEN DIARIO AL MÓVIL (21:00 hora peninsular)
// ================================================================
// Las fechas sin zona horaria de la base de datos están en UTC.
const MADRID_DAY_NAIVE = (col: string) => `((${col} AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date`;
const MADRID_DAY_TZ = (col: string) => `(${col} AT TIME ZONE 'Europe/Madrid')::date = (NOW() AT TIME ZONE 'Europe/Madrid')::date`;

async function sendDailySummary(force = false) {
  const madrid = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const get = (t: string) => madrid.find((x) => x.type === t)?.value || '';
  const today = `${get('year')}-${get('month')}-${get('day')}`;
  if (!force && parseInt(get('hour')) < 21) return;
  // Una sola vez al día, aunque haya varias réplicas o reinicios.
  const claim = await pool.query(
    `INSERT INTO catalog_meta (key, value) VALUES ('daily_summary_sent', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE catalog_meta.value <> EXCLUDED.value
     RETURNING value`, [today]);
  if (!force && !claim.rows.length) return;

  const q = async (text: string) => (await pool.query(text)).rows[0] || {};
  const paid = await q(`SELECT COUNT(*)::int AS n, COALESCE(SUM(total), 0)::bigint AS s FROM orders
    WHERE status IN ('paid','processing','shipped','delivered','completed','refunded','partially_refunded')
      AND ${MADRID_DAY_NAIVE('COALESCE(paid_at, created_at)')}`);
  const refunds = await q(`SELECT COALESCE(SUM(refunded_cents), 0)::bigint AS s FROM refund_requests
    WHERE status = 'refunded' AND ${MADRID_DAY_TZ('resolved_at')}`);
  const pending = await q(`SELECT COUNT(*)::int AS n FROM refund_requests WHERE status = 'pending'`);
  const abandoned = await q(`SELECT COUNT(*)::int AS n FROM cart_abandoned_emails WHERE recovered_at IS NULL AND ${MADRID_DAY_TZ('last_activity_at')}`);
  const users = await q(`SELECT COUNT(*)::int AS n FROM users WHERE ${MADRID_DAY_NAIVE('created_at')}`);

  const { notifyDailySummary, pruneNotifications } = await import('./pushService.js');
  await notifyDailySummary({
    sales: Number(paid.s) || 0, orders: paid.n || 0, refunds: Number(refunds.s) || 0,
    pendingRefunds: pending.n || 0, abandoned: abandoned.n || 0, newUsers: users.n || 0,
  });
  await pruneNotifications().catch(() => {});
  await (await import('./lib/ai-chat-log.js')).pruneAiChats();
}

scheduleJob('resumen-diario', () => {
  sendDailySummary().catch((e) => console.error('[DAILY SUMMARY ERROR]:', e.message));
}, 5 * 60_000);

// Avisos de piezas nuevas para la moto: una pasada al día a partir de las 10:00
// (además de la que se hace al terminar cada actualización del catálogo de Bihr).
async function dailyMotoAlerts() {
  const madrid = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const get = (t: string) => madrid.find((x) => x.type === t)?.value || '';
  if (parseInt(get('hour')) < 10) return;
  const today = `${get('year')}-${get('month')}-${get('day')}`;
  const claim = await pool.query(
    `INSERT INTO catalog_meta (key, value) VALUES ('moto_alerts_daily', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE catalog_meta.value <> EXCLUDED.value
     RETURNING value`, [today]);
  if (!claim.rows.length) return;
  await (await import('./lib/moto-alerts.js')).runMotoAlerts('diaria');
}

scheduleJob('avisos-moto', () => {
  dailyMotoAlerts().catch((e) => console.error('[MOTO ALERTS ERROR]:', e.message));
}, 10 * 60_000);

// Descatalogados de Bihr sin stock: se ocultan una vez al día a partir de las 7:00 (Bihr actualiza
// el stock dos veces al día) y tras cada sincronización del catálogo (bihrService).
async function dailyDiscontinued() {
  const madrid = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const get = (t: string) => madrid.find((x) => x.type === t)?.value || '';
  if (parseInt(get('hour')) < 7) return;
  const today = `${get('year')}-${get('month')}-${get('day')}`;
  const claim = await pool.query(
    `INSERT INTO catalog_meta (key, value) VALUES ('bihr_discontinued_daily', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE catalog_meta.value <> EXCLUDED.value
     RETURNING value`, [today]);
  if (!claim.rows.length) return;
  await (await import('./lib/bihr-discontinued.js')).syncDiscontinued();
}

scheduleJob('descatalogados', () => {
  dailyDiscontinued().catch((e) => console.error('[BIHR DESCATALOGADOS ERROR]:', e.message));
}, 10 * 60_000);

// ¿Bihr entrega cada producto directamente al cliente? (26/12/2026). Se mira una
// vez al día, a partir de las 7:00, con el catálogo «Products» de la API v3.
async function dailyBihrDirect() {
  const madrid = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const get = (t: string) => madrid.find((x) => x.type === t)?.value || '';
  if (parseInt(get('hour')) < 7) return;
  const today = `${get('year')}-${get('month')}-${get('day')}`;
  const claim = await pool.query(
    `INSERT INTO catalog_meta (key, value) VALUES ('bihr_direct_daily', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE catalog_meta.value <> EXCLUDED.value
     RETURNING value`, [today]);
  if (!claim.rows.length) return;
  const { syncBihrDirectFlag } = await import('./lib/bihr-direct.js');
  const r = await syncBihrDirectFlag();
  if (r.ok) {
    console.log(`[BIHR DIRECT] ${r.leidas} referencias leídas, ${r.actualizadas} actualizadas, ${r.sinEntregaDirecta} sin entrega directa`
      + (r.reactivados ? `, ${r.reactivados} vuelven a estar disponibles` : ''));
    // Aviso solo si vuelven varios: un producto suelto no merece un aviso.
    if (r.reactivados >= 5) {
      try {
        const { notifyBihrReactivados } = await import('./pushService.js');
        await notifyBihrReactivados(r.reactivados, r.nombresReactivados);
      } catch (e: any) {
        console.error('[BIHR DIRECT PUSH ERROR]:', e?.message || e);
      }
    }
  } else {
    console.error('[BIHR DIRECT ERROR]:', r.motivo);
    // Se suelta la marca del día para que lo reintente en la siguiente pasada.
    await pool.query(`UPDATE catalog_meta SET value = '' WHERE key = 'bihr_direct_daily'`).catch(() => {});
  }
}

scheduleJob('bihr-entrega-directa', () => {
  dailyBihrDirect().catch((e) => console.error('[BIHR DIRECT ERROR]:', e.message));
}, 10 * 60_000);

// Vigilancia de Bihr (26/12/2026): avisa al móvil si Bihr cancela una petición o si un
// pedido se queda pagado sin pedir al proveedor. Solo lectura hacia Bihr.
// Recordatorios de las tareas: cada minuto se mira si alguna ya toca (27/12/2026).
// Festivos: si mañana (o hoy) es festivo y hay pedidos pagados sin enviar, se crea
// una tarea en el panel para decidir si hay que avisar a los clientes (27/12/2026).
scheduleJob('festivos', () => {
  import('./lib/festivos.js')
    .then((m) => m.comprobarFestivos())
    .catch((e) => console.error('[FESTIVOS ERROR]:', e?.message || e));
}, 30 * 60_000);

scheduleJob('tareas-recordatorios', () => {
  import('./lib/task-reminders.js')
    .then((m) => m.enviarRecordatorios())
    .catch((e) => console.error('[TAREAS RECORDATORIO ERROR]:', e?.message || e));
}, 60_000);

scheduleJob('bihr-vigilancia', () => {
  import('./lib/bihr-watch.js')
    .then((m) => m.vigilarPeticionesBihr())
    .catch((e) => console.error('[BIHR WATCH ERROR]:', e?.message || e));
}, 10 * 60_000);

// Entregas de DHL y correo para pedir la opinión (apagado hasta activarlo en app_settings).
scheduleJob('resenas-entrega', () => {
  import('./lib/review-request.js')
    .then(async (m) => { await m.revisarEntregas(); await m.enviarOpinionesPendientes(); })
    .catch((e) => console.error('[OPINIONES ERROR]:', e?.message || e));
}, 60 * 60_000);

// Copia de los pedidos confirmados en Bihr (para la pestaña «Pedidos Bihr» del panel): cada 15 min, solo lee.
scheduleJob('bihr-pedidos-sync', () => {
  import('./lib/bihr-orders.js')
    .then((m) => m.sincronizarPedidosBihr())
    .catch((e) => console.error('[BIHR PEDIDOS ERROR]:', e?.message || e));
}, 15 * 60_000);

scheduleJob('bihr-pagados-sin-enviar', () => {
  import('./lib/bihr-watch.js')
    .then((m) => m.avisarPagadosSinEnviar())
    .catch((e) => console.error('[BIHR SIN ENVIAR ERROR]:', e?.message || e));
}, 30 * 60_000);

// Descripciones del proveedor en inglés: se traducen poco a poco (lib/description-translation.ts); después,
// las de las fichas que el fabricante no describe se montan con sus datos (lib/attribute-descriptions.ts).
scheduleJob('traducciones', async () => {
  await import('./lib/description-translation.js')
    .then((m) => m.translatePendingDescriptions(90))
    .catch((e) => console.error('[TRADUCCIÓN DESCRIPCIONES ERROR]:', e.message));
  await import('./lib/attribute-descriptions.js')
    .then((m) => m.generatePendingDescriptions(96))
    .catch((e) => console.error('[DESCRIPCIONES ATRIBUTOS ERROR]:', e.message));
}, 3 * 60_000);

// ================================================================
// FEED DE GOOGLE SHOPPING (lib/google-feed.ts)
// ================================================================
// Merchant Center lo descarga una vez al día. Se sirve comprimido si el cliente lo admite.
const feedLimiter = rateLimit({ keyGenerator: clientKey, windowMs: 60 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });
/** Sirve un feed (español o portugués) ya generado: comprimido si el cliente lo admite. */
async function serveGoogleFeed(file: string, req: any, res: any) {
  const stat = await fs.promises.stat(file).catch(() => null);
  if (!stat) return res.status(503).type('text/plain').send('El feed se está generando; vuelve a intentarlo en unos minutos.');
  res.setHeader('Last-Modified', stat.mtime.toUTCString());
  res.setHeader('Cache-Control', 'public, max-age=3600');
  if (req.path.endsWith('.gz')) {
    res.type('application/gzip');
    return fs.createReadStream(file).pipe(res);
  }
  res.type('application/xml; charset=utf-8');
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    res.setHeader('Content-Encoding', 'gzip');
    return fs.createReadStream(file).pipe(res);
  }
  return fs.createReadStream(file).pipe(zlib.createGunzip()).pipe(res);
}
app.get(['/feeds/google.xml', '/feeds/google.xml.gz'], feedLimiter, async (req: any, res: any) => {
  const { FEED_FILE } = await import('./lib/google-feed.js');
  return serveGoogleFeed(FEED_FILE, req, res);
});
// Feed para Portugal (mismos criterios y g:id; solo productos con nombre traducido).
app.get(['/feeds/google-pt.xml', '/feeds/google-pt.xml.gz'], feedLimiter, async (req: any, res: any) => {
  const { FEED_FILE_PT } = await import('./lib/google-feed.js');
  return serveGoogleFeed(FEED_FILE_PT, req, res);
});

/** Una vez al día, a partir de las 8:00 de Madrid (después de ocultar los descatalogados de las 7:00). */
async function dailyGoogleFeed() {
  const { buildGoogleFeed, FEED_FILE } = await import('./lib/google-feed.js');
  const exists = fs.existsSync(FEED_FILE);
  const madrid = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const get = (t: string) => madrid.find((x) => x.type === t)?.value || '';
  if (exists && parseInt(get('hour')) < 8) return;
  const today = `${get('year')}-${get('month')}-${get('day')}`;
  const claim = await pool.query(
    `INSERT INTO catalog_meta (key, value) VALUES ('google_feed_daily', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE catalog_meta.value <> EXCLUDED.value
     RETURNING value`, [exists ? today : `${today}-inicial`]);
  if (!claim.rows.length) return;
  await buildGoogleFeed();
}

// Traducción masiva al portugués (lib/content-translation-bulk.ts): apagada salvo app_settings.i18n_bulk = 'on'.
scheduleJob('i18n-bulk', () => { runBulkPass().catch((e) => console.error('[i18n-bulk]', e?.message || e)); }, 5 * 60_000);

deferJob('feed-google', () => dailyGoogleFeed().catch((e) => console.error('[GOOGLE FEED ERROR]:', e.message)), 2 * 60_000);
scheduleJob('feed-google', () => {
  dailyGoogleFeed().catch((e) => console.error('[GOOGLE FEED ERROR]:', e.message));
}, 10 * 60_000);

// ================================================================
// PERSISTENT CART ENDPOINTS
// ================================================================

/**
 * ¿El cliente ya pagó los artículos de este carrito?
 *
 * Se mira en los pedidos pagados de los últimos 30 días con el mismo correo
 * (el de la cuenta si tiene sesión, o el que dejó en el carrito).
 */
async function carritoYaComprado(email: string, items: any[]): Promise<boolean> {
  try {
    const ids = idsDeCarrito(items);
    if (ids.length === 0) return false;
    // Cuenta como comprado si el pedido está pagado o si es muy reciente y no
    // ha fallado: entre que se crea el pedido y que Stripe confirma el cobro
    // pasa un rato, y el cliente puede volver a mandar su carrito en ese hueco.
    const res = await db.execute(sql`
      SELECT oi.product_id, SUM(oi.quantity)::int AS quantity
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE oi.product_id IN (${buildInClause(ids)})
        AND o.status NOT IN ('cancelled', 'refunded', 'payment_failed')
        AND (o.paid_at IS NOT NULL OR o.created_at > NOW() - INTERVAL '24 hours')
        AND o.created_at > NOW() - INTERVAL '30 days'
        AND lower(COALESCE(o.shipping_data::jsonb->>'email', '')) = lower(${email})
      GROUP BY oi.product_id
    `);
    return carritoCubierto(items, res.rows as any[]);
  } catch (e: any) {
    console.error('[CART CLOSED CHECK ERROR]:', e.message);
    return false;
  }
}

/**
 * ¿Este token de carrito ya se convirtió en un pedido?
 *
 * Es la comprobación exacta: el pedido guarda el token del carrito del que
 * salió (columna cart_session_token), así que da igual que el cliente no
 * haya dejado su correo en el carrito.
 */
async function carritoYaEsPedido(sessionToken: string | undefined): Promise<boolean> {
  if (!sessionToken) return false;
  try {
    const res = await db.execute(sql`
      SELECT 1 FROM orders
      WHERE cart_session_token = ${sessionToken}
        AND status NOT IN ('cancelled', 'refunded')
      LIMIT 1
    `);
    return res.rows.length > 0;
  } catch (e: any) {
    console.error('[CART SESSION CHECK ERROR]:', e.message);
    return false;
  }
}

/**
 * Cierra el carrito que se acaba de convertir en pedido: deja de existir para
 * el panel (que lo enseña como «abandonado» si no) y no vuelve a salir de ahí.
 */
async function cerrarCarritoPorPedido(sessionToken: string | undefined, userId: number | null) {
  try {
    if (sessionToken) {
      await db.execute(sql`
        UPDATE carts
        SET is_deleted = 1, items = '[]', updated_at = CURRENT_TIMESTAMP
        WHERE session_token = ${sessionToken}
      `);
    }
    if (userId) {
      await db.execute(sql`
        UPDATE users SET cart = '[]' WHERE id = ${userId}
      `);
    }
  } catch (e: any) {
    console.error('[CART CLOSE ERROR]:', e.message);
  }
}

app.post('/api/cart', async (req: any, res: any) => {
  try {
    // La identidad sale SIEMPRE del JWT (cookie eym_jwt o Bearer). Antes se
    // aceptaban userId/userEmail del body y además se hacía un UPDATE sobre
    // users con esos datos, lo que permitía cambiar el email de cualquier
    // cuenta sin autenticarse.
    const { sessionToken, items, guestEmail, promoCode } = req.body;
    if (!sessionToken) return res.status(400).json({ error: 'Falta sessionToken' });
    const itemsStr = JSON.stringify(items || []);
    // Cupón que el cliente tiene aplicado en el carrito. Solo se guarda para
    // poder mostrárselo al asesor en el chat (no da ningún derecho por sí solo:
    // el cobro lo valida siempre el presupuesto del servidor). Si el cliente no
    // manda el campo, el cupón guardado se queda como está.
    const promoCodeGiven = Object.prototype.hasOwnProperty.call(req.body || {}, 'promoCode');
    const promoCodeNorm = typeof promoCode === 'string' ? promoCode.trim().toUpperCase().slice(0, 50) : '';
    const safePromoCode = promoCodeNorm || null;

    const safeUserId: number | null = req.user?.user_id ?? null;
    const userEmail: string | undefined = req.user?.email;
    // Un visitante sin cuenta puede escribir su correo en el carrito para que le
    // avisemos si lo deja apartado. Ese correo NO es identidad: solo se usa para
    // el aviso de carrito abandonado; nunca toca la tabla de usuarios ni da
    // acceso a nada. Si hay sesión iniciada, manda el del JWT.
    const correoAviso: string | undefined =
      userEmail || (typeof guestEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail.trim()) ? guestEmail.trim() : undefined);

    const hasItems = Array.isArray(items) && items.length > 0;
    // 0 = carrito con productos · 1 = carrito vacío (se marca para borrarlo).
    const isDeleted = hasItems ? 0 : 1;

    // Si el cliente ya compró estos artículos, el carrito que manda su navegador
    // es el mismo que ya está pagado: no se vuelve a abrir ni se apunta como
    // «abandonado» (si no, a las 24 h le llegaba un correo de «te dejaste esto»).
    const safeEmail = (correoAviso && correoAviso !== 'undefined' && correoAviso.includes('@')) ? correoAviso : null;
    const safeItems = Array.isArray(items) ? items.filter((it: any) => it && (it.id || it.product_id)) : [];
    // Un carrito ya comprado se reconoce por dos vías: por el correo (si el
    // cliente lo dejó en el carrito) o por el token del carrito, que es
    // exacto: se guarda en el pedido (columna cart_session_token).
    const carritoEsPedido = await carritoYaEsPedido(sessionToken);
    const carritoComprado = carritoEsPedido || (safeEmail && safeItems.length > 0
      ? await carritoYaComprado(safeEmail, safeItems)
      : false);

    const existing = await db.execute(sql`
      SELECT id FROM carts WHERE session_token = ${sessionToken}
    `);

    if (carritoComprado) {
      // El carrito ya está comprado: se deja cerrado (o no se crea).
      if (existing.rows.length > 0) {
        await db.execute(sql`
          UPDATE carts
          SET is_deleted = 1, items = '[]', updated_at = CURRENT_TIMESTAMP
          WHERE id = ${(existing.rows[0] as any).id}
        `);
      }
    } else if (existing.rows.length > 0) {
      await db.execute(sql`
        UPDATE carts
        SET user_id = ${safeUserId}, items = ${itemsStr}, updated_at = CURRENT_TIMESTAMP, is_deleted = ${isDeleted},
            promo_code = CASE
              WHEN ${isDeleted} = 1 THEN NULL
              WHEN ${promoCodeGiven} THEN ${safePromoCode}
              ELSE promo_code END
        WHERE session_token = ${sessionToken}
      `);
    } else if (hasItems) {
      await db.execute(sql`
        INSERT INTO carts (user_id, session_token, items, is_deleted, promo_code)
        VALUES (${safeUserId}, ${sessionToken}, ${itemsStr}, 0, ${promoCodeGiven ? safePromoCode : null})
      `);
    }

    // Sincronizar también en la columna cart de la tabla users si hay un usuario logueado
    if (safeUserId) {
      try {
        await db.execute(sql`
          UPDATE users SET cart = ${itemsStr}::jsonb
          WHERE id = ${safeUserId}
        `);
      } catch (errUserCart) {
        console.error('[USER CART COLUMN SYNC ERROR]:', errUserCart);
      }
    }

    try {
      // Si el cliente ya pagó esos artículos, el carrito que queda en su
      // navegador es el mismo que ya compró: no se apunta como «abandonado»
      // (si no, a las 24 h le llegaba un correo pidiéndole que lo comprara).
      if (carritoComprado) {
        await db.execute(sql`
          UPDATE cart_abandoned_emails
          SET recovered_at = COALESCE(recovered_at, NOW()),
              purchased_at = COALESCE(purchased_at, NOW()),
              last_activity_at = NOW()
          WHERE user_email = ${safeEmail} AND purchased_at IS NULL
        `);
      } else if (safeEmail && safeItems.length > 0) {
        // La tienda manda los precios del carrito en euros (1127.3 = 1.127,30 €). Antes se adivinaba la unidad
        // y los precios de 1.000 € o más, o sin decimales, se tomaban por céntimos (el aviso decía 11,27 €).
        const cartTotalCents = Math.round(safeItems.reduce((acc: number, it: any) => {
          const euros = typeof it.price === 'number' ? it.price : (parseFloat(it.price) || 0);
          const qty = Math.max(1, parseInt(it.quantity) || 1);
          return acc + Math.round(euros * 100) * qty;
        }, 0));

        const existingAbandoned = await db.execute(sql`
          SELECT id, recovered_at FROM cart_abandoned_emails
          WHERE user_email = ${safeEmail} AND recovered_at IS NULL
          LIMIT 1
        `);

        if (cartTotalCents > 0) {
          const snapshot = JSON.stringify(items);
          if (existingAbandoned.rows.length > 0) {
            await db.execute(sql`
              UPDATE cart_abandoned_emails
              SET cart_snapshot = ${snapshot}::jsonb,
                  cart_total_cents = ${cartTotalCents},
                  last_activity_at = NOW(),
                  emails_sent = 0,
                  last_emailed_at = NULL
              WHERE id = ${(existingAbandoned.rows[0] as any).id}
            `);
          } else {
            await db.execute(sql`
              INSERT INTO cart_abandoned_emails (user_email, cart_snapshot, cart_total_cents)
              VALUES (${safeEmail}, ${snapshot}::jsonb, ${cartTotalCents})
            `);
          }
        }
      }
    } catch (abandonedErr: any) {
      console.error('[CART ABANDONED TRACK ERROR]:', abandonedErr.message);
    }

    try {
      const { sendServerSideEvent } = await import('./lib/server-tracking.js');
      const safeItemsForTrack = Array.isArray(items) ? items.filter((it: any) => it && (it.id || it.product_id)) : [];
      const safeEmailForTrack = (userEmail && userEmail !== 'undefined' && userEmail.includes('@')) ? userEmail : undefined;
      if (safeItemsForTrack.length > 0 && safeEmailForTrack) {
        const itemForEvent = safeItemsForTrack[safeItemsForTrack.length - 1] as any;
        const itemCents = typeof itemForEvent.price === 'number' ? itemForEvent.price : (parseInt(itemForEvent.price) || 0);
        const itemQty = parseInt(itemForEvent.quantity) || 1;
        const itemProductId = itemForEvent.id || itemForEvent.product_id;
        const cartTotalCents = safeItemsForTrack.reduce((acc: number, it: any) => {
          const cents = typeof it.price === 'number' ? it.price : (parseInt(it.price) || 0);
          const qty = parseInt(it.quantity) || 1;
          return acc + cents * qty;
        }, 0);
        await sendServerSideEvent({
          eventName: 'add_to_cart',
          eventId: `add_to_cart_${safeEmailForTrack}_${itemProductId}_${Date.now()}`,
          userEmail: safeEmailForTrack,
          userAgent: req.headers['user-agent'] as string,
          clientIp: req.clientIp || req.ip,
          payload: {
            currency: 'EUR',
            value: cartTotalCents / 100,
            content_ids: [String(itemProductId)],
            content_type: 'product',
            content_name: itemForEvent.name || itemForEvent.title || '',
            content_price: itemCents / 100,
            quantity: itemQty,
          },
        });
      }
    } catch (trackErr: any) {
      console.error('[CART ADD SERVER TRACKING ERROR]:', trackErr.message);
    }

    return res.json({ success: true });
  } catch (e: any) {
    console.error('[CART SAVE ERROR]:', e);
    return res.status(500).json({ error: e.message });
  }
});

app.get('/api/cart/recover/:token', async (req: any, res: any) => {
  try {
    const { token } = req.params;
    if (!token || !/^[0-9a-f-]{36}$/i.test(token)) {
      return res.status(400).json({ error: 'Token inválido' });
    }

    const result = await db.execute(sql`
      SELECT id, user_email, cart_snapshot, cart_total_cents, discount_cents, recovered_at, coupon_code
      FROM cart_abandoned_emails
      WHERE recovery_token = ${token}::uuid
    `);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Carrito no encontrado' });
    }

    const row = result.rows[0] as any;
    const wasAlreadyRecovered = row.recovered_at !== null;

    if (wasAlreadyRecovered) {
      await db.execute(sql`
        UPDATE cart_abandoned_emails
        SET recovered_at = NULL,
            emails_sent = 0,
            last_emailed_at = NULL,
            last_activity_at = NOW()
        WHERE id = ${row.id}
      `);
    }

    res.json({
      email: row.user_email,
      cart: row.cart_snapshot,
      total_cents: row.cart_total_cents,
      discount_cents: row.discount_cents,
      coupon_code: row.coupon_code || null,
      already_recovered: wasAlreadyRecovered,
      recovery_token: token,
    });
  } catch (err: any) {
    console.error('[CART RECOVER GET ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/cart/recover/:token', async (req: any, res: any) => {
  try {
    const { token } = req.params;
    if (!token || !/^[0-9a-f-]{36}$/i.test(token)) {
      return res.status(400).json({ error: 'Token inválido' });
    }

    const result = await db.execute(sql`
      UPDATE cart_abandoned_emails
      SET recovered_at = NOW(), last_activity_at = NOW()
      WHERE recovery_token = ${token}::uuid AND recovered_at IS NULL
      RETURNING id, user_email
    `);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Carrito ya recuperado o no encontrado' });
    }

    res.json({ success: true, email: (result.rows[0] as any).user_email });
  } catch (err: any) {
    console.error('[CART RECOVER POST ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/cart', async (req: any, res: any) => {
  try {
    const { sessionToken } = req.query as any;
    // El carrito de un usuario solo se puede leer con su propia sesión.
    const parsedUserId: number | null = req.user?.user_id ?? null;
    if (!sessionToken && !parsedUserId) {
      return res.status(400).json({ error: 'Falta sessionToken' });
    }

    let cartRes;
    if (parsedUserId) {
      cartRes = await db.execute(sql`
        SELECT * FROM carts 
        WHERE user_id = ${parsedUserId} OR session_token = ${sessionToken || ''}
        ORDER BY updated_at DESC LIMIT 1
      `);
    } else {
      cartRes = await db.execute(sql`
        SELECT * FROM carts WHERE session_token = ${sessionToken}
      `);
    }

    if (cartRes.rows.length > 0) {
      const cart = cartRes.rows[0] as any;
      let parsedItems = cart.items;
      if (typeof parsedItems === 'string') {
        try {
          parsedItems = JSON.parse(parsedItems);
        } catch {
          parsedItems = [];
        }
      }
      return res.json({
        id: cart.id,
        userId: cart.user_id,
        sessionToken: cart.session_token,
        items: Array.isArray(parsedItems) ? parsedItems : [],
        promoCode: cart.promo_code || null,
        updatedAt: cart.updated_at
      });
    } else {
      return res.json({ items: [] });
    }
  } catch (e: any) {
    console.error('[CART GET ERROR]:', e);
    return res.status(500).json({ error: e.message });
  }
});

// ================================================================
// COMPLEMENTARY ENDPOINTS (Checkout, Stripe, Contact, Warranty)
// ================================================================

app.post('/api/create-payment-intent', async (req: any, res: any) => {
  const { orderId, amount, currency, customerEmail, eventId } = req.body;
  if (!orderId) return res.status(400).json({ error: 'Falta orderId' });

  // RECONCILE: the amount passed by the client is IGNORED — we always recompute
  // from the persisted order so the caller cannot pay a different total. The
  // body `amount` is kept only as a fallback for guest checkout flows that
  // have not yet created the order row. See audit 2026-08-15, finding #1/#46.
  // El pedido tiene que existir siempre (el frontend lo crea antes de pagar):
  // ya no hay camino que acepte el importe del cliente.
  let serverAmountCents: number;
  try {
    const orderRes = await db.execute(sql`SELECT total, user_id, status, shipping_data FROM orders WHERE id = ${parseIntSafe(orderId)}`);
    if (orderRes.rows.length === 0) return res.status(404).json({ error: 'Pedido no encontrado' });
    const order = orderRes.rows[0] as any;
    // Un pedido pendiente anterior al cambio de destinos (p. ej. a Canarias) ya no se puede pagar.
    try {
      const sd = typeof order.shipping_data === 'string' ? JSON.parse(order.shipping_data || '{}') : (order.shipping_data || {});
      const destino = validarDestino(sd?.country, sd?.postcode);
      if (!destino.ok) return res.status(409).json({ error: destino.mensaje, code: 'destino_no_permitido', motivo: destino.motivo });
    } catch { /* datos de envío ilegibles: no se bloquea por esto */ }
    if (order.user_id && order.user_id !== req.user?.user_id && req.user?.role !== 'admin') {
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    if (!['pending', 'payment_failed'].includes(order.status)) {
      return res.status(409).json({ error: 'Este pedido ya no admite pagos' });
    }
    serverAmountCents = Number(order.total) || 0;
    if (serverAmountCents <= 0) return res.status(400).json({ error: 'Pedido sin importe válido' });
  } catch (e: any) {
    console.error('[CREATE PI ORDER LOOKUP ERROR]:', e);
    return res.status(500).json({ error: 'Error consultando el pedido' });
  }

  try {
    const client = getStripeClient(req);
    const metadata: Record<string, string> = { orderId: String(orderId) };
    if (eventId) {
      metadata.event_id = eventId;
      metadata.customer_email = customerEmail || '';
    }
    const paymentIntent = await client.paymentIntents.create({
      amount: serverAmountCents,
      currency: 'eur',
      metadata,
      receipt_email: customerEmail || undefined,
      payment_method_types: ['card', 'bizum', 'klarna'],
    });

    console.log(`[STRIPE] PaymentIntent created: ${paymentIntent.id} for order ${orderId} (${serverAmountCents / 100} EUR)`);
    import('./pushService.js').then(({ notifyPaymentStart }) => notifyPaymentStart({
      orderId: Number(orderId),
      amountCents: serverAmountCents,
      email: customerEmail || undefined,
    })).catch((e: any) => console.error('[PUSH PAYMENT START ERROR]:', e?.message));
    const pubKey = process.env.STRIPE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
    return res.json({ clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id, publishableKey: pubKey });
  } catch (error: any) {
    console.error('[STRIPE CREATE PAYMENT INTENT ERROR]:', error.message || error);
    console.error('[STRIPE ERROR TYPE]:', error.type);
    console.error('[STRIPE ERROR CODE]:', error.code);
    console.error('[STRIPE ERROR DETAIL]:', error.detail);

    const isExpiredKey = (error.message || '').includes('Expired API Key') || error.code === 'authentication_error';
    const isInvalidKey = (error.message || '').includes('Invalid API Key') || error.code === 'authentication_error';
    const userMessage = isExpiredKey
      ? 'La clave de Stripe ha expirado. El administrador debe renovarla en https://dashboard.stripe.com/apikeys'
      : isInvalidKey
      ? 'La clave de Stripe es inválida. Verifica STRIPE_SECRET_KEY en la configuración del servidor.'
      : 'Error al procesar el pago. Inténtalo de nuevo o contacta con soporte si persiste.';

    return res.status(isExpiredKey || isInvalidKey ? 503 : 500).json({
      error: userMessage,
      detail: error.message,
      code: error.code || 'unknown',
      type: error.type || 'unknown',
      requires_admin_action: isExpiredKey || isInvalidKey,
    });
  }
});

/** Página mínima para los avisos del enlace de pago (sin JS, tema claro). */
function payNoticePage(title: string, message: string): string {
  const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Escapes y Más</title></head>
<body style="margin:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a">
<div style="max-width:480px;margin:64px auto;padding:32px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;text-align:center">
<img src="${PUBLIC_SITE_URL}/email/logo.png" alt="Escapes y Más" width="200" style="max-width:100%">
<h1 style="font-family:'Courier New',monospace;text-transform:uppercase;font-size:20px;margin:28px 0 12px">${esc(title)}</h1>
<p style="color:#475569;line-height:1.6">${esc(message)}</p>
<a href="${PUBLIC_SITE_URL}" style="display:inline-block;margin-top:16px;background:#eab308;color:#0f172a;border:solid #eab308;border-width:12px 24px;border-radius:8px;font-family:'Courier New',monospace;font-weight:700;text-transform:uppercase;text-decoration:none">Ir a la tienda</a>
</div></body></html>`;
}

// Enlace de pago de los pedidos creados desde el admin. Crea en cada visita una
// sesión de Stripe con los importes guardados en el pedido, así el enlace no
// caduca y nadie puede cambiar el precio.
app.get('/api/pay/:orderId', async (req: any, res: any) => {
  const orderId = parseInt(String(req.params.orderId), 10);
  const t = String(req.query.t || '');
  const expected = Number.isFinite(orderId) && orderId > 0 ? payToken(orderId) : '';
  if (!expected || t.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(expected))) {
    return res.status(404).type('html').send(payNoticePage('Enlace no válido', 'Este enlace de pago no es válido. Revisa que lo has copiado completo o escríbenos a info@escapesymas.com.'));
  }
  try {
    const o = await pool.query('SELECT id, total, shipping_cost, status, shipping_data FROM orders WHERE id = $1', [orderId]);
    const order = o.rows[0];
    if (!order) return res.status(404).type('html').send(payNoticePage('Pedido no encontrado', 'No encontramos este pedido. Escríbenos a info@escapesymas.com y lo revisamos.'));
    if (['paid', 'processing', 'shipped', 'delivered', 'completed'].includes(order.status)) {
      return res.type('html').send(payNoticePage('Pedido ya pagado', 'Este pedido ya está pagado. Te avisaremos por correo cuando salga del almacén.'));
    }
    if (!['pending_payment', 'payment_failed', 'pending'].includes(order.status)) {
      return res.status(409).type('html').send(payNoticePage('Pago no disponible', 'Este pedido ya no admite pagos. Escríbenos a info@escapesymas.com si necesitas ayuda.'));
    }

    const lines = (await pool.query(
      `SELECT oi.quantity, oi.price, COALESCE(p.name, 'Producto') AS name
         FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = $1 ORDER BY oi.id`, [orderId])).rows;
    const lineItems: any[] = lines.map((l: any) => ({
      price_data: { currency: 'eur', product_data: { name: String(l.name).slice(0, 250) }, unit_amount: Math.round(Number(l.price) || 0) },
      quantity: Number(l.quantity) || 1,
    }));
    const shipping = Math.round(Number(order.shipping_cost) || 0);
    if (shipping > 0) lineItems.push({ price_data: { currency: 'eur', product_data: { name: 'Gastos de envío' }, unit_amount: shipping }, quantity: 1 });
    const sum = lineItems.reduce((acc, li) => acc + li.price_data.unit_amount * li.quantity, 0);
    if (!lineItems.length || sum <= 0 || sum !== Math.round(Number(order.total) || 0)) {
      console.error(`[PAY LINK] Pedido #${orderId}: líneas ${sum} != total ${order.total}`);
      return res.status(409).type('html').send(payNoticePage('No podemos cobrar este pedido', 'Hay una diferencia en el importe del pedido. Escríbenos a info@escapesymas.com y te enviamos un enlace nuevo.'));
    }

    let email: string | undefined;
    try { email = JSON.parse(order.shipping_data || '{}').email || undefined; } catch {}
    const session = await stripeLive.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card', 'klarna', 'bizum'],
      line_items: lineItems,
      success_url: `${PUBLIC_SITE_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${PUBLIC_SITE_URL}/`,
      client_reference_id: String(orderId),
      metadata: { orderId: String(orderId) },
      payment_intent_data: { metadata: { orderId: String(orderId) } },
      customer_email: email,
      locale: 'es',
    } as any);
    await pool.query('UPDATE orders SET payment_id = $1 WHERE id = $2', [session.id, orderId]);
    return res.redirect(303, session.url);
  } catch (e: any) {
    console.error('[PAY LINK ERROR]', e.message);
    return res.status(502).type('html').send(payNoticePage('Pasarela no disponible', 'No hemos podido abrir la pasarela de pago. Inténtalo de nuevo en unos minutos.'));
  }
});

app.post('/api/contact', formsLimiter, async (req: any, res: any) => {
  const { name, email, subject, message } = req.body;

  console.log("[CONTACT] Received request from:", name, email);

  if (!name || !email || !message) {
    console.log("[CONTACT] Missing required fields");
    return res.status(400).json({ error: "Faltan campos requeridos" });
  }

  const cleanEmail = String(email).trim();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: "Email no válido" });
  }

  // El aviso va primero: si el correo falla, el mensaje queda en el historial del panel.
  import('./pushService.js').then(({ notifyContact }) => notifyContact({
    name: String(name), email: cleanEmail, subject: subject ? String(subject) : undefined, message: String(message),
  })).catch(() => {});

  try {
    const sent = await sendTemplatedEmail('internal', 'info@escapesymas.com', {
      subject: `Consulta de ${String(subject || 'General').slice(0, 120)}`,
      title: 'Nueva consulta desde la web',
      facts: [['Nombre', String(name)], ['Email', cleanEmail], ['Asunto', String(subject || 'General')]],
      message: String(message),
    }, { replyTo: cleanEmail, fromName: 'Escapes y Más Web' });
    if (sent.status !== 'sent') throw new Error(sent.lastError || 'No se pudo enviar');
    console.log("[CONTACT] ✅ Email sent successfully:", sent.messageId);
    return res.status(200).json({ success: true, messageId: sent.messageId });
  } catch (error: any) {
    console.error("[CONTACT] ❌ Email error:", error.message);
    return res.status(500).json({ error: "No hemos podido enviar tu mensaje. Inténtalo de nuevo o escríbenos a info@escapesymas.com." });
  }
});

app.post('/api/warranty', formsLimiter, async (req: any, res: any) => {
  const { invoiceNumber, purchaseDate, installationDate, buyerName, email, phone, products, images } = req.body;

  console.log("[WARRANTY] Received request from:", buyerName, email);

  if (!invoiceNumber || !email || !buyerName) {
    console.log("[WARRANTY] Missing required fields");
    return res.status(400).json({ message: 'Faltan datos obligatorios' });
  }

  const cleanEmail = String(email).trim();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(cleanEmail)) {
    return res.status(400).json({ message: 'Email no válido' });
  }

  try {
    const productList = (Array.isArray(products) ? products : []).map((x: any) => ({
      name: String(x?.name || 'Producto'), issue: String(x?.issue || ''),
    }));
    // Fotos en base64 (data URL) que adjunta el formulario.
    const attachments = (Array.isArray(images) ? images : []).slice(0, 10).map((img: string, index: number) => {
      const [head, content = ''] = String(img).split(',');
      const type = (head.match(/:(.*?);/) || [])[1] || 'image/jpeg';
      const ext = (type.split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, '');
      return { filename: `evidencia_${index + 1}.${ext}`, content: Buffer.from(content, 'base64'), contentType: type };
    });

    import('./pushService.js').then(({ notifyWarranty }) => notifyWarranty({
      buyerName: String(buyerName), invoiceNumber: String(invoiceNumber), products: productList.length,
    })).catch(() => {});

    const team = await sendTemplatedEmail('internal', 'garantiasydevoluciones@escapesymas.com', {
      subject: `[GARANTÍA] ${String(invoiceNumber).slice(0, 60)} - ${String(buyerName).slice(0, 80)}`,
      title: 'Nueva solicitud de garantía',
      facts: [
        ['Factura', String(invoiceNumber)],
        ['Fecha de compra', String(purchaseDate || 'No indicada')],
        ['Fecha de instalación', String(installationDate || 'No indicada')],
        ['Titular', String(buyerName)],
        ['Email', cleanEmail],
        ['Teléfono', String(phone || 'No indicado')],
        ['Fotos adjuntas', String(attachments.length)],
      ],
      table: productList.length ? { head: ['Producto', 'Incidencia'], rows: productList.map((x) => [x.name, x.issue] as [string, string]) } : undefined,
    }, { attachments, replyTo: cleanEmail, fromName: 'Portal Garantías' });
    if (team.status !== 'sent') throw new Error(team.lastError || 'No se pudo enviar');

    // El acuse al cliente no debe tumbar la solicitud si falla.
    sendTemplatedEmail('warranty-received', cleanEmail, {
      customerName: String(buyerName), invoiceNumber: String(invoiceNumber), products: productList,
    }, { replyTo: 'garantiasydevoluciones@escapesymas.com' })
      .catch((e) => console.error('[WARRANTY] Acuse no enviado:', e.message));

    return res.status(200).json({ success: true, message: 'Correo enviado correctamente' });
  } catch (err: any) {
    console.error('[WARRANTY] Error:', err.message);
    return res.status(500).json({ success: false, message: 'No hemos podido enviar tu solicitud. Inténtalo de nuevo o escríbenos a garantiasydevoluciones@escapesymas.com.' });
  }
});

// ================================================================
// WP PROXY — ELIMINADO (WordPress fue desinstalado, endpoint removido)
// ================================================================
// El endpoint /wp-json/* fue eliminado. Todas las peticiones deben usar /api/*

// ================================================================
// UTILIDADES
// ================================================================
const PUBLIC_ATTR_KEYS = new Set([
  'Talla', 'Color',
  'Estilo de casco', 'Tipo de cierre', 'Modelo de casco',
  'Estilo de pintura', 'Acabado de la pintura',
  'Composición', 'Homologación', 'Colección',
  'Tipo de pieza de repuesto'
]);

function parseAttributes(raw: any): { name: string; value: string }[] {
  if (!raw) return [];
  let obj: Record<string, any> = {};
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return []; }
  } else if (typeof raw === 'object') {
    obj = raw;
  } else {
    return [];
  }
  return Object.entries(obj)
    .filter(([key, val]) => PUBLIC_ATTR_KEYS.has(key) && val !== null && val !== undefined && val !== '')
    .map(([key, val]) => ({ name: key, value: String(val) }));
}

function mapProductToFrontend(row: any) {
  const priceEur = (row.price || 0) / 100;
  const salePriceEur = row.promo_price > 0 ? row.promo_price / 100 : row.sale_price ? row.sale_price / 100 : null;
  let images: any[] = [];
  if (row.images) {
    if (typeof row.images === 'string') {
      try { images = JSON.parse(row.images); } catch { images = []; }
    } else {
      images = row.images;
    }
  }
  
  images = (Array.isArray(images) ? images : []).map((img: any, idx: number) => {
    if (typeof img === 'string') {
      img = { src: img, alt: row.name };
    }
    if (img.srcSet && typeof img.srcSet === 'object') {
      img = {
        src: img.src,
        srcMobile: img.srcSet.mobile || img.srcSet['mobile'],
        srcCardDesktop: img.srcSet['card-desktop'] || img.srcSet.cardDesktop,
        srcCardMobile: img.srcSet['card-mobile'] || img.srcSet.cardMobile,
        alt: img.alt || row.name
      };
    }
    // Map URL to SRC for legacy data or API data
    if (img.url && !img.src) {
      img.src = img.url;
    }
    // Auto-fill srcCardMobile/Desktop/Mobile from src si faltan (productos Bihr sin srcSet)
    if (img.src && !img.srcCardMobile) img.srcCardMobile = img.src;
    if (img.src && !img.srcCardDesktop) img.srcCardDesktop = img.src;
    if (img.src && !img.srcMobile) img.srcMobile = img.src;
    // Reescritura a local: si src apunta a una URL remota y existe archivo local para este SKU/variante, sustituir.
    if (img.src && isRemoteImageUrl(img.src)) {
      const local = localImageForSku(row.sku, 'desktop', idx);
      if (local) img.src = cdnUrl(local);
      else if (/^https?:\/\/(api\.|cdn\.)?mybihr\.com\//i.test(img.src)) {
        img.src = `/api/image-proxy?w=800&url=${encodeURIComponent(img.src)}`;
      }
    }
    if (img.srcMobile && isRemoteImageUrl(img.srcMobile)) {
      const local = localImageForSku(row.sku, 'mobile', idx);
      if (local) img.srcMobile = cdnUrl(local);
      else if (/^https?:\/\/(api\.|cdn\.)?mybihr\.com\//i.test(img.srcMobile)) {
        img.srcMobile = `/api/image-proxy?w=600&url=${encodeURIComponent(img.srcMobile)}`;
      }
    }
    if (img.srcCardDesktop && isRemoteImageUrl(img.srcCardDesktop)) {
      const local = localImageForSku(row.sku, 'card-desktop', idx);
      if (local) img.srcCardDesktop = cdnUrl(local);
      else if (/^https?:\/\/(api\.|cdn\.)?mybihr\.com\//i.test(img.srcCardDesktop)) {
        img.srcCardDesktop = `/api/image-proxy?w=400&url=${encodeURIComponent(img.srcCardDesktop)}`;
      }
    }
    if (img.srcCardMobile && isRemoteImageUrl(img.srcCardMobile)) {
      const local = localImageForSku(row.sku, 'card-mobile', idx);
      if (local) img.srcCardMobile = cdnUrl(local);
      else if (/^https?:\/\/(api\.|cdn\.)?mybihr\.com\//i.test(img.srcCardMobile)) {
        img.srcCardMobile = `/api/image-proxy?w=200&url=${encodeURIComponent(img.srcCardMobile)}`;
      }
    }
    return img;
  });
  if (row.sku === '1124335') {
    console.log('[DEBUG] 1124335 raw images:', row.images);
    console.log('[DEBUG] 1124335 mapped images:', JSON.stringify(images));
  }
  let compatibility: any[] = [];
  try {
    if (row.compatibility) {
      compatibility = typeof row.compatibility === 'string' ? JSON.parse(row.compatibility) : row.compatibility;
    }
  } catch { }

  const catInfo = categoryMap[row.category_id] || { name: "General", slug: "general" };

  const productImage = images[0]?.src || '';
  const finalImage = productImage || '';

  // Subcategorías
  const cat2Info = row.category2_id ? categoryMap[row.category2_id] : null;
  const cat3Info = row.category3_id ? categoryMap[row.category3_id] : null;

  return {
    id: row.id, title: row.name, name: row.name,
    slug: row.sku?.toLowerCase().replace(/[^a-z0-9]/g, '-') || `product-${row.id}`,
    price: salePriceEur || priceEur, regularPrice: priceEur, salePrice: salePriceEur,
    sku: row.sku || '', image: finalImage, images: images.length ? images : [{ src: '', alt: row.name }],
    providerId: row.provider_id || 'bihr',
    inStock: (row.stock || 0) > 0, stock: row.stock || 0,
    category: catInfo.name, categorySlug: catInfo.slug, categoryId: row.category_id || 0,
    category2: row.category2 || '', category3: row.category3 || '',
    category2Id: row.category2_id || null, category3Id: row.category3_id || null,
    category2Name: cat2Info?.name || '', category2Slug: cat2Info?.slug || '',
    category3Name: cat3Info?.name || '', category3Slug: cat3Info?.slug || '',
    description: row.description || '',
    shortDescription: row.description ? row.description.substring(0, 150) + '...' : '',
    status: row.status, compatibility, attributes: parseAttributes(row.attributes),
    brand: row.brand || '', barcode: row.barcode || '',
    supplierCode: row.supplier_code || '', oldPartNumber: row.old_part_number || '',
    weight_g: row.weight_g || null, length_mm: row.length_mm || null,
    width_mm: row.width_mm || null, height_mm: row.height_mm || null,
    volume_cm3: row.volume_cm3 || null,
    dropshipping: row.dropshipping || false, ondemand: row.ondemand || false,
    deliveryPlant: row.delivery_plant || '', commodityCode: row.commodity_code || '',
    averageRating: parseFloat(row.avg_rating) || 0,
    ratingCount: parseInt(row.review_count) || 0,
    source: 'postgresql'
  };
}

// ================================================================
// CATEGORÍAS (público)
// ================================================================
app.get('/api/catalog/categories', async (req, res) => {
  try {
    // Redis-backed cache (300s TTL): the category tree barely changes and is read
    // on every catalog page, so a long-ish TTL is safe and removes a Postgres hit
    // from the hot path.
    const redisKey = `cache:categories:${JSON.stringify(req.query)}`;
    const cached = await cacheGet<any[]>(redisKey);
    if (cached) {
      return res.json(cached);
    }

    const result = await pool.query(
      `SELECT id, name, slug, parent_id
       FROM categories
       WHERE status = 'active'
       ORDER BY sort_order, id`
    );

    const categories = result.rows.map((row: any) => {
      if (row.parent_id === null) {
        return { id: row.id, name: row.name, slug: row.slug, parentId: 0, parentName: '', parentSlug: '' };
      }
      const parent = result.rows.find((r: any) => r.id === row.parent_id);
      return {
        id: row.id, name: row.name, slug: row.slug,
        parentId: row.parent_id,
        parentName: parent?.name || '', parentSlug: parent?.slug || ''
      };
    });

    await cacheSet(redisKey, categories, 300);
    res.json(categories);
  } catch (err) {
    console.error('[CATEGORIES API ERROR]:', err);
    res.status(500).json([]);
  }
});

// ================================================================
// DROPSHIPPING STATUS & TRACKING DAEMON
// ================================================================

async function sendShipmentNotificationEmail(orderId: number, email: string, firstName: string, trackingNumber: string, trackingUrl: string) {
  try {
    const created = await pool.query('SELECT created_at FROM orders WHERE id = $1', [orderId]);
    const result = await sendTemplatedEmail('order-shipped', email, {
      orderId,
      orderDate: created.rows[0]?.created_at,
      customerName: firstName || '',
      trackingNumber,
      trackingUrl: trackingUrl || `https://www.google.com/search?q=${encodeURIComponent(`seguimiento ${trackingNumber}`)}`,
    });
    if (result.status === 'sent') console.log(`[SHIPMENT EMAIL]: Sent shipment email to ${email} for order #${orderId}`);
    else console.error(`[SHIPMENT EMAIL ERROR] ${email}: ${result.lastError || result.status}`);
  } catch (error) {
    console.error(`[SHIPMENT EMAIL ERROR] Failed to send email to ${email}:`, error);
  }
}

async function checkPendingDropshippingOrders() {
  try {
    const { getBihrOrderStatus } = await import('./bihrService.js');
    const pendingOrdersRes = await db.execute(sql`
      SELECT id, bihr_ticket_id, tracking_number, shipping_data FROM orders
      WHERE dropshipping_status = 'pending_bihr' AND bihr_ticket_id IS NOT NULL AND bihr_ticket_id <> ''
    `);

    for (const row of pendingOrdersRes.rows) {
      const order = row as any;
      try {
        const statusData = await getBihrOrderStatus(order.bihr_ticket_id);
        const bihrStatus = (statusData.status || statusData.Status || '').toLowerCase();
        
        let dropshippingStatus = 'pending_bihr';
        if (bihrStatus === 'shipped') {
          dropshippingStatus = 'shipped';
        } else if (bihrStatus === 'cancelled' || bihrStatus === 'canceled') {
          dropshippingStatus = 'cancelled';
        }

        const trackingNumber = statusData.trackingNumber || statusData.TrackingNumber || order.tracking_number || null;
        const trackingUrl = statusData.trackingUrl || statusData.TrackingUrl || null;

        await db.execute(sql`
          UPDATE orders
          SET dropshipping_status = ${dropshippingStatus},
              tracking_number = ${trackingNumber},
              tracking_url = ${trackingUrl},
              status = CASE WHEN ${dropshippingStatus} = 'shipped' THEN 'completed' ELSE status END
          WHERE id = ${order.id}
        `);

        // El cron solo revisa pedidos pendientes en Bihr: cualquier cambio es nuevo.
        if (dropshippingStatus !== 'pending_bihr') {
          import('./pushService.js').then(({ notifyDropshippingStatus }) => notifyDropshippingStatus({
            orderId: order.id, status: dropshippingStatus, trackingNumber: trackingNumber || undefined,
          })).catch(() => {});
        }

        // Enviar correo si acaba de pasar a enviado
        if (dropshippingStatus === 'shipped' && trackingNumber && trackingNumber !== order.tracking_number) {
          const shippingData = order.shipping_data ? JSON.parse(order.shipping_data as string) : {};
          const clientEmail = shippingData.email;
          const clientName = shippingData.firstName;
          if (clientEmail) {
            await sendShipmentNotificationEmail(order.id, clientEmail, clientName, trackingNumber, trackingUrl || '');
          }
        }
      } catch (err) {
        console.error(`[DROPSHIPPING CRON]: Error checking order #${order.id}:`, err);
      }
    }
  } catch (error) {
    console.error('[DROPSHIPPING CRON]: Error running periodic dropshipping status update:', error);
  }
}

// Stripe webhook retry queue (cada 5 minutos). Replays events that
// failed during the original /api/webhooks/stripe delivery.
const stripeWebhookRetryHandler = async (ctx: { event: any; receivedAt: Date; attempt: number }) => {
  await handleStripeWebhookEvent(ctx.event);
};

scheduleJob('stripe-reintentos', () => {
  processStripeWebhookRetryQueue(stripeWebhookRetryHandler)
    .catch(e => console.error('[STRIPE WEBHOOK RETRY CRON]:', e));
}, 5 * 60 * 1000);

// Admin endpoint for webhook stats (used by the dashboard to surface
// duplicate events, queue depth, and oldest pending age).
app.get('/api/admin/stripe-webhook-stats', requireAdmin, async (req: any, res: any) => {
  try {
    const stats = await stripeWebhookStats();
    res.json(stats);
  } catch (err: any) {
    console.error('[STRIPE WEBHOOK STATS]:', err);
    res.status(500).json({ error: err.message });
  }
});

// Email retry queue (cada 1 minuto). Replays payloads that failed during
// the live send. Backed by migrations/005_email_queue.sql.
scheduleJob('correo-reintentos', () => {
  processEmailRetryQueue().catch(e => console.error('[EMAIL RETRY CRON]:', e));
}, 60 * 1000);

// Open tracking pixel hit by customer email clients. Returns a 1x1
// transparent GIF so the request resolves immediately with no visible
// artifact on the rendered email.
app.get('/api/email/track-open', async (req: any, res: any) => {
  const messageId = req.query.m;
  if (messageId) {
    recordOpen(String(messageId)).catch(() => {});
  }
  // 1x1 transparent GIF (43 bytes), base64-decoded
  const gif = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.send(gif);
});

// Admin endpoint for email stats.
app.get('/api/admin/email-stats', requireAdmin, async (req: any, res: any) => {
  try {
    const stats = await emailStats();
    res.json(stats);
  } catch (err: any) {
    console.error('[EMAIL STATS]:', err);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
// CHECKOUT SESSION
// ================================================================
app.get('/api/checkout-session', async (req: any, res: any) => {
  const { orderId } = req.query;
  if (!orderId) return res.status(400).json({ error: 'Missing orderId' });

  try {
    const oRes = await db.execute(sql`SELECT payment_id, user_id FROM orders WHERE id = ${parseIntSafe(orderId)}`);
    if (oRes.rows.length === 0) return res.status(404).json({ error: 'Order not found' });
    const owner = (oRes.rows[0] as any).user_id;
    // Solo el dueño del pedido (o un admin) puede obtener el client_secret.
    if (!req.user || (owner !== req.user.user_id && req.user.role !== 'admin')) {
      return res.status(404).json({ error: 'Order not found' });
    }
    
    const paymentId = oRes.rows[0].payment_id;
    if (!paymentId) return res.status(400).json({ error: 'No payment session for this order' });

    const client = getStripeClient(req);
    const session = await client.checkout.sessions.retrieve(paymentId);
    
    return res.json({ clientSecret: session.client_secret });
  } catch(e: any) {
    console.error('[CHECKOUT SESSION ERROR]', e);
    return res.status(500).json({ error: e.message });
  }
});

// ================================================================
// PRODUCT REVIEWS
// ================================================================
// Público y sin sesión: nunca devolver el correo ni otros datos personales de quien opina.
app.get('/api/reviews/:productId', async (req, res) => {
  try {
    const productId = parseInt(req.params.productId);
    const { limit = '10', offset = '0' } = req.query as any;
    
    const reviewsRes = await db.execute(sql`
      SELECT r.id, r.product_id, r.user_id, u.avatar_url as avatar_url,
             CASE WHEN u.username LIKE '%@%' THEN COALESCE(NULLIF(u.first_name, ''), 'Usuario') ELSE COALESCE(u.username, u.first_name, 'Usuario') END as username,
             r.rating, r.title, r.content, r.verified_purchase, r.created_at
      FROM product_reviews r
      LEFT JOIN users u ON r.user_id = u.id
      WHERE r.product_id = ${productId} AND r.status = 'approved'
      ORDER BY r.created_at DESC
      LIMIT ${parseInt(limit)} OFFSET ${parseInt(offset)}
    `);
    
    const countRes = await db.execute(sql`
      SELECT COUNT(*) as total FROM product_reviews 
      WHERE product_id = ${productId} AND status = 'approved'
    `);
    
    const statsRes = await db.execute(sql`
      SELECT 
        AVG(rating)::numeric(2,1) as average,
        COUNT(*) as total,
        COUNT(CASE WHEN rating = 5 THEN 1 END) as five,
        COUNT(CASE WHEN rating = 4 THEN 1 END) as four,
        COUNT(CASE WHEN rating = 3 THEN 1 END) as three,
        COUNT(CASE WHEN rating = 2 THEN 1 END) as two,
        COUNT(CASE WHEN rating = 1 THEN 1 END) as one
      FROM product_reviews 
      WHERE product_id = ${productId} AND status = 'approved'
    `);
    
    const countRow = countRes.rows[0] as { total: string } | undefined;
    
    const stats = statsRes.rows[0] as { average: string; total: string; five: string; four: string; three: string; two: string; one: string } | undefined;
    
    res.json({
      reviews: reviewsRes.rows,
      total: parseInt(countRow?.total || '0'),
      stats: {
        average: parseFloat(stats?.average) || 0,
        total: parseInt(stats?.total || '0'),
        distribution: {
          5: parseInt(stats?.five || '0'),
          4: parseInt(stats?.four || '0'),
          3: parseInt(stats?.three || '0'),
          2: parseInt(stats?.two || '0'),
          1: parseInt(stats?.one || '0')
        }
      }
    });
  } catch (err: any) {
    console.error('[REVIEWS GET ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/reviews', formsLimiter, async (req, res) => {
  try {
    const { product_id, rating } = req.body;
    // Longitudes acotadas (las reseñas quedan pendientes de moderación).
    const title = req.body?.title ? String(req.body.title).slice(0, 150) : null;
    const content = req.body?.content ? String(req.body.content).slice(0, 3000) : null;

    if (!product_id || !rating) {
      return res.status(400).json({ error: 'product_id and rating are required' });
    }

    if (rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Rating must be between 1 and 5' });
    }

    const userId = (req as any).userId || null;
    let verified_purchase = false;

    if (userId) {
      const orderRes = await db.execute(sql`
        SELECT o.id FROM orders o
        JOIN order_items oi ON o.id = oi.order_id
        WHERE o.user_id = ${userId} AND oi.product_id = ${parseInt(product_id)} AND o.status = 'completed'
        LIMIT 1
      `);
      if (orderRes.rows.length > 0) {
        verified_purchase = true;
      }
    }

    const status = verified_purchase ? 'approved' : 'pending';

    const result = await db.execute(sql`
      INSERT INTO product_reviews (product_id, user_id, rating, title, content, verified_purchase, status)
      VALUES (${parseInt(product_id)}, ${userId}, ${parseInt(rating)}, ${title || null}, ${content || null}, ${verified_purchase}, ${status})
      RETURNING *
    `);

    pool.query('SELECT name FROM products WHERE id = $1', [parseInt(product_id)])
      .then(async (r) => {
        const { notifyReview } = await import('./pushService.js');
        await notifyReview({ productName: r.rows[0]?.name || `Producto ${product_id}`, rating: parseInt(rating) || 0, title: title || null });
      }).catch(() => {});

    res.status(201).json(result.rows[0]);
  } catch (err: any) {
    console.error('[REVIEWS POST ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
// CHATBOT IA (MiniMax) — Solo usuarios autenticados
// ================================================================
app.get('/api/chat/health', chatHealthHandler);

app.post('/api/chat/message', chatLimiter, chatHandler);

// ── Traducción bajo demanda del catálogo al portugués (lib/content-translation.ts) ──
// Solo productos publicados. Lo que aún no está traducido se devuelve sin traducir (null o fuera del mapa).
const i18nLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 10 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas peticiones de traducción. Inténtalo de nuevo en unos minutos.' }
});
const I18N_BATCH_WAIT_MS = 3000;

// GET /api/i18n/producto/:sku → { name, description } (null = sin traducir)
// Con `?solo=cache` solo devuelve lo que ya está guardado (lo que dejó la pasada masiva o la traducción bajo demanda):
// nunca llama a la IA.
app.get('/api/i18n/producto/:sku', i18nLimiter, async (req, res) => {
  try {
    const { rows: [p] } = await pool.query(
      `SELECT id, name, description FROM products WHERE sku = $1 AND status = 'published' LIMIT 1`,
      [String(req.params.sku)]
    );
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    if (req.query.solo === 'cache') {
      const hashes = [hashText(p.name), ...(p.description ? [hashText(p.description)] : [])];
      const cached = await readCached(hashes);
      const name = cached.get(hashText(p.name)) ?? null;
      const description = p.description ? (cached.get(hashText(p.description)) ?? null) : null;
      return res.json({ name, description });
    }
    const [name, description] = await Promise.all([
      translateText(p.name),
      p.description ? translateText(p.description, { html: true }) : Promise.resolve(null),
    ]);
    res.json({ name, description });
  } catch (err) {
    console.error('[i18n] producto:', err);
    res.status(500).json({ error: 'No se pudo traducir el producto' });
  }
});

// POST /api/i18n/nombres { ids: number[] } (máx. 48) → { nombres: { [id]: string } }
// Lo que ya está en caché vuelve al momento; lo que falta se traduce y se espera como mucho 3 s.
app.post('/api/i18n/nombres', i18nLimiter, async (req, res) => {
  try {
    const raw = (req.body as any)?.ids;
    if (!Array.isArray(raw) || raw.length > 48) return res.status(400).json({ error: 'Envía de 1 a 48 ids en "ids".' });
    const ids = [...new Set(raw.map(Number).filter((n: number) => Number.isInteger(n) && n > 0))];
    if (!ids.length) return res.json({ nombres: {} });
    const { rows } = await pool.query<{ id: number; name: string }>(
      `SELECT id, name FROM products WHERE id = ANY($1::int[]) AND status = 'published'`,
      [ids]
    );
    const nombres: Record<string, string> = {};
    const jobs = rows.map((r) => translateText(r.name).then((t) => { if (t) nombres[String(r.id)] = t; }).catch(() => {}));
    await Promise.race([Promise.all(jobs), new Promise((resolve) => setTimeout(resolve, I18N_BATCH_WAIT_MS))]);
    res.json({ nombres });
  } catch (err) {
    console.error('[i18n] nombres:', err);
    res.status(500).json({ error: 'No se pudieron traducir los nombres' });
  }
});

// GET /api/i18n/categorias → { categorias: { [nombreEnEspañol]: string } } con lo que hay en caché;
// lo que falta se traduce en segundo plano en lotes.
app.get('/api/i18n/categorias', i18nLimiter, async (_req, res) => {
  try {
    const { rows } = await pool.query<{ name: string }>(
      `SELECT DISTINCT name FROM categories WHERE name IS NOT NULL AND name <> ''`
    );
    const { categorias, missing } = await categoryTranslations(rows.map((r) => r.name));
    if (missing.length) startCategoryTranslation(missing);
    res.json({ categorias });
  } catch (err) {
    console.error('[i18n] categorias:', err);
    res.status(500).json({ error: 'No se pudieron traducir las categorías' });
  }
});

// ================================================================
// ARRANQUE
// ================================================================
// On first boot, extract the bundled catalog-csv.zip into the persistent
// uploads dir if no CSVs are present. This makes the image self-sufficient —
// no manual upload step required after a redeploy.
async function bootstrapCatalogCsv(): Promise<void> {
  const bundledZip = path.join(process.cwd(), 'catalog-csv.zip');
  if (!fs.existsSync(bundledZip)) return;

  // Already have CSVs? Skip.
  const target = CSV_DIR_DEFAULT;
  if (fs.existsSync(target) && fs.readdirSync(target).some((f) => f.endsWith('.csv'))) {
    return;
  }

  console.log(`[BOOTSTRAP] Extracting ${bundledZip} → ${target}`);
  try {
    fs.mkdirSync(target, { recursive: true });
    const { execSync } = await import('node:child_process');
    execSync(`unzip -o -q '${bundledZip}' -d '${target}'`, { stdio: 'inherit' });
    const csvCount = fs.readdirSync(target).filter((f) => f.endsWith('.csv')).length;
    console.log(`[BOOTSTRAP] Extracted ${csvCount} CSV files`);
  } catch (err: any) {
    console.error('[BOOTSTRAP] Failed to extract catalog-csv.zip:', err.message);
  }
}

// Sentry error handler — must be the LAST middleware so it sees errors from
// every route. It captures 5xx into Sentry and then delegates to Express's
// default handler so the client still gets a proper response.
app.use(sentryErrorHandler());

app.listen(PORT, () => {
  // Tareas del chat con asesor: cierre por inactividad y recordatorio de pedidos sin pagar.
  if (jobEnabled('chat')) startChatJobs();
  // Informes de la Vista general por correo (diario, semanal y mensual según Ajustes › Informes).
  if (jobEnabled('informes-correo')) startOverviewEmailJob();
  // Muestreo del uso real de CPU para Ajustes › Sistema (una muestra cada 5 s, media del último minuto).
  cpuMonitor.start();
  console.log(`
╔══════════════════════════════════════════════════════╗
║  🏍️  ESCAPES Y MÁS — Backend API v1.0              ║
║  📡  Puerto: ${PORT}                                    ║
║  🗄️  DB: PostgreSQL (localhost)                      ║
║  🌐  WordPress proxy: ${WP_URL}        ║
╚══════════════════════════════════════════════════════╝
  `);
  // Fire-and-forget; don't block listen() on CSV extraction
  bootstrapCatalogCsv().catch((e) => console.error('[BOOTSTRAP] error:', e));
  // Register the Bihr stock sync cron (no-op when BIHR_STOCK_SYNC_DISABLED=true).
  // Placed after listen() so the boot banner is printed first even if the
  // initial run takes a few seconds.
  if (jobEnabled('stock-proveedores')) {
    startBihrStockCron();
    startAndreaniStockCron();
  }
  // Promociones con fechas (DTO2): se activan y se retiran solas.
  const promoTick = () => applyPromotions()
    .then((r) => { if (r.applied || r.removed) { console.log(`[PROMOS] ${r.applied} aplicadas, ${r.removed} retiradas`); return cacheBust('cache:products'); } })
    .catch((e) => console.error('[PROMOS] Error aplicando promociones:', e.message));
  deferJob('promociones', promoTick, 60_000);
  scheduleJob('promociones', promoTick, 5 * 60_000);
});

export default app;
