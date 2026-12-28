import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { db, pool } from '../db.js';
import { sql } from 'drizzle-orm';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { processImage, detectImageType, ImageRejected, IMAGE_MIME } from '../lib/image-sandbox.js';
import { cacheSet, cacheGet } from '../lib/cache.js';
import { sanitizeLike, sanitizeString } from '../utils.js';
import { refreshLiveBihrStock } from '../lib/bihr-live-stock.js';
import { refreshLiveStock, liveStockView } from '../lib/live-stock.js';
import { getCatalogData, compatibleSkus } from '../lib/moto-catalog.js';
import {
  resolveBrandSlug,
  resolveModelSlug,
  getMotoSeoDirectory,
  buildRootCategoryMap,
  classifyMotoProducts,
  isEscapeProduct,
  isPrimaryEscape,
} from '../lib/moto-seo.js';
import {
  getManufacturerBrandsDirectory,
  resolveManufacturerBrandSlug,
  resolveLegacyProductRedirect,
  getCompatibleMotosForBrand,
  formatManufacturerBrandDisplay,
  slugifyManufacturerBrand,
  isExcludedSupplierBrand,
} from '../lib/brand-seo.js';
import { tyreOptions } from '../lib/tyres.js';
import { submitIndexNowUrls } from '../lib/indexnow.js';
import { requireAdminRole } from '../lib/agent-auth.js';
import { feedPrices } from '../lib/google-feed.js';
import { listFamilies, facets, familyTitle, compareOptionValues, familyVariants, normalizeText, type CatalogParams, type SortKey, type InterpretedInfo } from '../lib/catalog-query.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const catalogRouter = Router();

// Columnas necesarias para pintar una tarjeta de producto en listados. Evita
// enviar descripción HTML, atributos y compatibilidades (cientos de KB por
// producto en algunos casos: la sección de compatibles llegaba a 17 MB).
const PRODUCT_CARD_COLUMNS = `id, sku, name, price, sale_price, promo_price, promo_id, stock, images, category_id, status, brand, dropshipping, ondemand, family_code, variant_options, restock_date::text AS restock_date, bihr_direct_ok`;

/** Agrupa filas de tarjeta por modelo: una tarjeta por familia con resumen de variantes. */
function groupCardsByFamily(rows: any[]): any[] {
  const groups = new Map<string, any[]>();
  for (const r of rows) {
    const key = r.family_code || r.sku;
    (groups.get(key) || groups.set(key, []).get(key)!).push(r);
  }
  const out: any[] = [];
  for (const [code, list] of groups) {
    const eff = (r: any) => (r.promo_price > 0 ? r.promo_price : r.sale_price > 0 && r.sale_price < r.price ? r.sale_price : r.price);
    const rep = [...list].sort((a, b) => Number(b.stock > 0) - Number(a.stock > 0) || eff(a) - eff(b))[0];
    const mapped: any = mapProductToFrontend(rep);
    if (list.length > 1) {
      const options: Record<string, string[]> = {};
      for (const r of list) {
        for (const [k, v] of Object.entries((r.variant_options || {}) as Record<string, string>)) {
          (options[k] ||= []).includes(v) || options[k].push(v);
        }
      }
      for (const k of Object.keys(options)) options[k] = options[k].map((value) => ({ value })).sort(compareOptionValues).map((x) => x.value);
      const names = list.map((r) => r.name).sort();
      const freq = new Map<string, number>();
      for (const n of names) freq.set(n, (freq.get(n) || 0) + 1);
      const mostCommon = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      mapped.name = mapped.title = familyTitle(names[0], names[names.length - 1], rep.name, mostCommon);
      mapped.family = {
        code, variantCount: list.length,
        priceMin: Math.min(...list.map(eff)) / 100, priceMax: Math.max(...list.map(eff)) / 100,
        inStock: list.some((r) => r.stock > 0 && r.bihr_direct_ok !== false), options,
      };
    }
    mapped.variantOptions = rep.variant_options || null;
    out.push(cardView(mapped));
  }
  return out;
}

/**
 * Tarjeta de listado: solo las 4 primeras fotos y en tamaño de tarjeta (400 px vía
 * proxy o la versión optimizada local). Antes cada tarjeta llevaba todas sus fotos
 * con 4-5 URL largas cada una (el 79 % del peso de la respuesta) y el original de
 * 800 px de Bihr como imagen de tarjeta.
 */
function cardView(product: any): any {
  const local = (u?: string) => (u && u.startsWith('/uploads/') ? u : undefined);
  product.images = (product.images || []).slice(0, 4).map((img: any) => {
    const card = img.srcMobile || img.src;
    return {
      src: card,
      ...(local(img.srcCardDesktop) ? { srcCardDesktop: img.srcCardDesktop } : {}),
      ...(local(img.srcCardMobile) ? { srcCardMobile: img.srcCardMobile } : {}),
    };
  });
  return product;
}

const OPTIMIZED_DIR = path.join(process.cwd(), 'uploads', 'optimized');

const ALLOWED_IMAGE_WIDTHS = new Set([200, 400, 800]);

const PLACEHOLDER_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wgARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQBAQAAAAAAAAAAAAAAAAAAAAD/2gAWAOH/2gAIAQAEAAAAFP/EABQBAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8A/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA//9k=',
  'base64',
);

function servePlaceholder(res: any, reason: string): void {
  res.set('Content-Type', 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=300');
  res.set('X-Image-Cache', `PLACEHOLDER:${reason}`);
  res.end(PLACEHOLDER_JPEG);
}

function sanitizeSkuForFilename(sku: string): string {
  if (!sku) return '';
  return sku.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function buildInClause(arr: any[]) {
  return sql.join(arr.map(v => sql`${v}`), sql`, `);
}

function isRemoteImageUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) && !url.includes('/uploads/') && !url.includes('/api/image-proxy');
}

function cdnUrl(relativePath: string): string {
  if (!relativePath) return '';
  if (/^https?:\/\//i.test(relativePath)) return relativePath;
  return relativePath.startsWith('/') ? relativePath : `/${relativePath}`;
}

function localImageForSku(sku: string, variant: 'desktop' | 'mobile' | 'card', idx: number): string | null {
  const safeSku = sanitizeSkuForFilename(sku);
  if (!safeSku) return null;
  const width = variant === 'mobile' ? 400 : 800;
  const fileName = `${safeSku}-${width}.webp`;
  const fullPath = path.join(OPTIMIZED_DIR, fileName);
  if (fs.existsSync(fullPath)) {
    return `/uploads/optimized/${fileName}`;
  }
  return null;
}

// Atributos que se pueden mostrar al cliente (con su etiqueta en español).
// Todo lo demás que trae el proveedor (precio de compra, stock del almacén,
// códigos internos, URLs de su API…) NO sale de la API pública.
const PUBLIC_ATTRIBUTES: Record<string, string> = {
  Talla: 'Talla',
  Color: 'Color',
  'Modelo de casco': 'Modelo',
  'Estilo de casco': 'Tipo de casco',
  Homologación: 'Homologación',
  Composición: 'Material',
  Material: 'Material',
  'Tipo de cierre': 'Cierre',
  'Estilo de pintura': 'Decoración',
  'Acabado de la pintura': 'Acabado',
  Acabado: 'Acabado',
  'Color de la lente': 'Color de la lente',
  'Interior desmontable': 'Interior desmontable',
  'Tipo de pieza de repuesto': 'Tipo de recambio',
  Posición: 'Posición',
  'Tipo de escape': 'Tipo de escape',
  Colección: 'Colección',
  Uso: 'Uso',
  Gama: 'Gama',
  // Neumáticos, cámaras y mousses
  Medida: 'Medida',
  'Categoría de neumático': 'Tipo de neumático',
  'Estructura de neumático': 'Estructura',
  'Índice de carga del neumático (IC)': 'Índice de carga',
  'Índice de velocidad (CV)': 'Índice de velocidad',
  'Sin cámara o tipo de cámara': 'Montaje',
};

function rawAttributes(raw: any): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return {}; } }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/** Atributos visibles para el cliente: { 'Material': 'Fibra de vidrio', … } */
export function publicAttributes(raw: any, variantOptions?: Record<string, string> | null): Record<string, string> {
  const attrs = rawAttributes(raw);
  const out: Record<string, string> = {};
  for (const [key, label] of Object.entries(PUBLIC_ATTRIBUTES)) {
    const v = (variantOptions && variantOptions[key]) ?? attrs[key];
    const text = Array.isArray(v) ? v.join(', ') : v;
    if (text !== undefined && text !== null && String(text).trim() && !out[label]) out[label] = String(text).trim();
  }
  for (const [k, v] of Object.entries(variantOptions || {})) {
    if (!out[k] && v) out[k] = String(v);
  }
  return out;
}

/**
 * Descripción a mostrar: la más completa entre la columna (a veces cortada a
 * 2000 caracteres a mitad de etiqueta) y la HtmlDescription del proveedor.
 */
function bestDescription(row: any): string {
  const attrs = rawAttributes(row.attributes);
  const candidates = [row.description, attrs.HtmlDescription, attrs.Description]
    .filter((d) => typeof d === 'string' && d.trim()) as string[];
  const best = candidates.sort((a, b) => b.length - a.length)[0] || '';
  return best.replace(/<[^>]*$/, '').trim(); // etiqueta cortada al final
}

/** Fecha de reaprovisionamiento como AAAA-MM-DD (llega como texto o, con SELECT *, como Date de pg). */
function restockDateOf(v: any): string | null {
  if (!v) return null;
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v));
  return m ? m[1] : null;
}

export function mapProductToFrontend(row: any) {
  const priceEur = (row.price || 0) / 100;
  // Lo que paga el cliente: precio de promoción, si no DTO1 (sale_price); price es el PVP.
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
    if (img.url && !img.src) {
      img.src = img.url;
    }
    if (img.src && !img.srcCardMobile) img.srcCardMobile = img.src;
    if (img.src && !img.srcCardDesktop) img.srcCardDesktop = img.src;
    if (img.src && !img.srcMobile) img.srcMobile = img.src;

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
        img.srcMobile = `/api/image-proxy?w=400&url=${encodeURIComponent(img.srcMobile)}`;
      }
    }
    return img;
  }).filter((img: any) => img && typeof img.src === 'string' && img.src.trim() !== '');

  const slug = row.slug || row.sku || String(row.id);

  return {
    id: row.id,
    sku: row.sku,
    slug,
    name: row.name,
    title: row.name,
    description: bestDescription(row),
    price: priceEur,
    regularPrice: priceEur,
    sale_price: salePriceEur,
    salePrice: salePriceEur,
    // price = PVP; sale_price = DTO1; promo_price = promoción activa.
    onPromotion: row.promo_price > 0,
    // Precio habitual (DTO1) mientras dura una promoción: la referencia de la rebaja.
    usualPrice: row.promo_price > 0 && row.sale_price > 0 ? row.sale_price / 100 : null,
    stock: typeof row.stock === 'string' ? parseInt(row.stock, 10) : (row.stock || 0),
    inStock: (typeof row.stock === 'string' ? parseInt(row.stock, 10) : (row.stock || 0)) > 0,
    // Sin stock pero con fecha prevista de Bihr: «en reaprovisionamiento».
    restockDate: restockDateOf(row.restock_date),
    restocking: (typeof row.stock === 'string' ? parseInt(row.stock, 10) : (row.stock || 0)) <= 0 && !!restockDateOf(row.restock_date),
    brand: row.brand || '',
    category_id: row.category_id,
    categoryId: row.category_id,
    images,
    image: images[0]?.src || '',
    compatibility: row.compatibility || [],
    attributes: publicAttributes(row.attributes, row.variant_options),
    barcode: row.barcode || '',
    mpn: row.supplier_code || '',
    weight_g: row.weight_g || null,
    category: row.category_name || '',
    categorySlug: row.category_slug || '',
    parentCategory: row.parent_category_name || '',
    parentCategorySlug: row.parent_category_slug || '',
    status: row.status || 'published',
    avg_rating: row.avg_rating ? parseFloat(row.avg_rating) : 0,
    averageRating: row.avg_rating ? parseFloat(row.avg_rating) : 0,
    review_count: row.review_count ? parseInt(row.review_count, 10) : 0,
    ratingCount: row.review_count ? parseInt(row.review_count, 10) : 0,
    dropshipping: !!row.dropshipping,
    ondemand: !!row.ondemand
  };
}

function parseTitleYears(title: string): [number, number] | null {
  let match = title.match(/\b(20\d{2})[-–](20\d{2})\b/);
  if (match) return [parseInt(match[1], 10), parseInt(match[2], 10)];

  match = title.match(/\b(19\d{2}|20\d{2})[-–]\b/) || title.match(/\((\d{2})[-–]\)/);
  if (match) {
    let y = parseInt(match[1], 10);
    if (y < 100) y = 2000 + y;
    return [y, 2030];
  }

  match = title.match(/\b(\d{2})[-–](\d{2})\b/);
  if (match) {
    let y1 = parseInt(match[1], 10);
    let y2 = parseInt(match[2], 10);
    if (y1 < 100) y1 = (y1 > 70 ? 1900 : 2000) + y1;
    if (y2 < 100) y2 = (y2 > 70 ? 1900 : 2000) + y2;
    return [y1, y2];
  }

  return null;
}


// GET /api/vehicles
catalogRouter.get('/vehicles', async (req, res) => {
  const { action, brand, model, year } = req.query as any;
  try {
    const redisKey = `cache:vehicles:v7:${action || ''}:${brand || ''}:${model || ''}:${year || ''}`;
    const cached = await cacheGet<any>(redisKey);
    if (cached) return res.json(cached);

    const catalog = getCatalogData();
    const hierarchy = catalog?.hierarchy || {};

    let responseData: any = [];
    if (action === 'brands') {
      responseData = Object.keys(hierarchy).sort();
    } else if (action === 'models') {
      responseData = Object.keys(hierarchy[brand] || {}).sort();
    } else if (action === 'years') {
      responseData = Object.keys(hierarchy[brand]?.[model] || {}).sort((a: any, b: any) => b - a);
    } else if (action === 'compatible-skus') {
      responseData = await compatibleSkus(brand, model, year);
    } else if (action === 'compatible-products') {
      const prodRedisKey = `compat:prod:v10:${(brand||'').toLowerCase()}:${(model||'').toLowerCase()}:${year||''}`;
      const cachedProducts = await cacheGet<any[]>(prodRedisKey);
      if (cachedProducts) {
        return res.json(cachedProducts);
      }

      const skusList = (await compatibleSkus(brand, model, year)).slice(0, 3000);
      if (skusList.length === 0) {
        await cacheSet(prodRedisKey, [], 600);
        return res.json([]);
      }

      const productsRes = await pool.query(
        `SELECT ${PRODUCT_CARD_COLUMNS} FROM products WHERE status = 'published' AND price > 0 AND sku = ANY($1) ORDER BY price ASC`,
        [skusList]
      );
      const products = groupCardsByFamily(productsRes.rows);
      await cacheSet(prodRedisKey, products, 600);
      return res.json(products);
    } else {
      responseData = Object.keys(hierarchy).sort();
    }

    await cacheSet(redisKey, responseData, 3600);
    res.json(responseData);
  } catch (err: any) {
    console.error('[VEHICLES ROUTE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// Productos que se le piden a Google en el sitemap: publicados, con precio, con stock y con foto propia.
// Los agotados siguen existiendo y se indexan si Google los encuentra enlazados, pero no se le piden: el 7/11/2026
// eran 38.000 de 107.000 y diluían el rastreo de un dominio nuevo. Los escapes van en su propio sitemap (prioridad).
const SITEMAP_BASE = `p.status = 'published' AND p.price > 0 AND p.stock > 0 AND p.bihr_direct_ok IS NOT FALSE
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.images) = 'array' THEN p.images ELSE '[]'::jsonb END) e
               WHERE COALESCE(CASE WHEN jsonb_typeof(e) = 'string' THEN e #>> '{}' ELSE e->>'src' END, '') LIKE '/uploads/%')`;
const SITEMAP_IS_ESCAPE = `(c.slug = 'escapes' OR p.name ~* '\\m(escape|escapes|silenciador|silencioso)\\M')`;
// Con `?lang=pt` solo entran los productos cuyo nombre (y descripción, si tiene) ya está traducido al portugués
// (content_translations, por el sha256 del original). Sin `lang` la condición no existe.
const SITEMAP_TRANSLATED = (lang: string): string => lang !== 'pt' ? '' : `AND EXISTS (SELECT 1 FROM content_translations t
    WHERE t.lang = 'pt' AND t.hash = encode(sha256(convert_to(p.name, 'UTF8')), 'hex'))
  AND (p.description IS NULL OR p.description = '' OR EXISTS (SELECT 1 FROM content_translations t
    WHERE t.lang = 'pt' AND t.hash = encode(sha256(convert_to(p.description, 'UTF8')), 'hex')))`;
const sitemapLang = (q: unknown): string => (q === 'pt' ? 'pt' : '');

// GET /api/catalog/sitemap-skus?segment=escapes|resto — por defecto, primero los escapes y luego el resto.
catalogRouter.get('/catalog/sitemap-skus', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(10000, Math.max(1, parseInt(req.query.limit as string) || 5000));
    const offset = (page - 1) * limit;
    const segment = req.query.segment === 'escapes' || req.query.segment === 'resto' ? req.query.segment : 'todos';
    const filter = (segment === 'escapes' ? `AND ${SITEMAP_IS_ESCAPE}` : segment === 'resto' ? `AND NOT ${SITEMAP_IS_ESCAPE}` : '')
      + ' ' + SITEMAP_TRANSLATED(sitemapLang(req.query.lang));

    const result = await pool.query(
      `SELECT p.sku, p.updated_at
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
        WHERE ${SITEMAP_BASE} ${filter}
        ORDER BY ${SITEMAP_IS_ESCAPE} DESC, p.id ASC
        LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(result.rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/sitemap-count — cuántos productos entran en el sitemap, en total y por segmento.
catalogRouter.get('/catalog/sitemap-count', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT count(*)::int AS total, (count(*) FILTER (WHERE esc))::int AS escapes
         FROM (SELECT ${SITEMAP_IS_ESCAPE} AS esc
                 FROM products p LEFT JOIN categories c ON c.id = p.category_id
                WHERE ${SITEMAP_BASE} ${SITEMAP_TRANSLATED(sitemapLang(req.query.lang))}) t`,
    );
    const { total, escapes } = r.rows[0];
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ total, escapes, resto: total - escapes });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/related-links/:sku — enlaces internos de la ficha: los siguientes de su categoría y de su marca.
// Van en el HTML del servidor para que Google llegue de una ficha a otras (antes cada ficha era un callejón sin salida).
// Recorren los productos por id dando la vuelta al final: así cada ficha recibe enlaces de otras y no queda huérfana.
catalogRouter.get('/catalog/related-links/:sku', async (req, res) => {
  try {
    const sku = String(req.params.sku || '').slice(0, 80);
    const base = await pool.query(
      `SELECT id, brand, family_code, category3_id, category2_id, category_id FROM products WHERE sku = $1 AND status = 'published'`,
      [sku],
    );
    const me = base.rows[0];
    if (!me) return res.json([]);

    // Nivel de categoría más fino de esta ficha; la columna sale de una lista fija y así usa el índice de esa columna.
    const catCol = me.category3_id ? 'category3_id' : me.category2_id ? 'category2_id' : 'category_id';
    const cat = me[catCol];
    const cols = `p.sku, p.name, p.brand, p.family_code, p.price, p.sale_price, p.promo_price, p.images`;
    // $1 = id de esta ficha, $2 = su familia (las variantes de color/medida no cuentan como «otro producto»).
    const where = `p.status = 'published' AND p.price > 0 AND p.stock > 0 AND p.bihr_direct_ok IS NOT FALSE AND p.id <> $1
                   AND (p.family_code IS NULL OR $2::text IS NULL OR p.family_code <> $2::text)
                   AND CASE WHEN jsonb_typeof(p.images) = 'array' THEN jsonb_array_length(p.images) ELSE 0 END > 0`;
    // Los N siguientes por id dando la vuelta, una sola ficha por familia: primero los de id mayor y, si faltan, los de menor.
    const ring = async (cond: string, params: unknown[], n: number) => {
      const fetchN = n * 4;
      const after = await pool.query(`SELECT ${cols} FROM products p WHERE ${where} AND ${cond} AND p.id > $1 ORDER BY p.id LIMIT ${fetchN}`, [me.id, me.family_code, ...params]);
      const before = await pool.query(`SELECT ${cols} FROM products p WHERE ${where} AND ${cond} AND p.id < $1 ORDER BY p.id LIMIT ${fetchN}`, [me.id, me.family_code, ...params]);
      const families = new Set<string>();
      return [...after.rows, ...before.rows].filter((r) => {
        const key = r.family_code || `sku:${r.sku}`;
        if (families.has(key)) return false;
        families.add(key);
        return true;
      }).slice(0, n);
    };

    const sameCategory = cat ? await ring(`p.${catCol} = $3`, [cat], 6) : [];
    const sameBrand = me.brand && !/bihr/i.test(me.brand)
      ? await ring(`p.brand = $3 AND p.${catCol} IS DISTINCT FROM $4::int`, [me.brand, cat ?? null], 3)
      : [];

    const seen = new Set<string>();
    const items = [...sameCategory, ...sameBrand].filter((r) => (seen.has(r.sku) ? false : (seen.add(r.sku), true))).map((r) => {
      const first = (Array.isArray(r.images) ? r.images : []).map((i: any) => (typeof i === 'string' ? i : i?.src || i?.url || '')).find((s: string) => s.startsWith('/uploads/'));
      const { price, salePrice } = feedPrices(r.price, r.sale_price, r.promo_price);
      return { sku: r.sku, name: r.name, brand: r.brand && !/bihr/i.test(r.brand) ? r.brand : null, price: (salePrice ?? price) / 100, image: first || null };
    });
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(items);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

let rootCatMapCache: { expiresAt: number; map: Map<number, { id: number; name: string; slug: string }> } | null = null;
async function getCachedRootCategoryMap() {
  if (rootCatMapCache && rootCatMapCache.expiresAt > Date.now()) return rootCatMapCache.map;
  const r = await pool.query<{ id: number; name: string; slug: string; parent_id: number | null }>(
    `SELECT id, name, slug, parent_id FROM categories WHERE slug NOT LIKE 'old-%'`
  );
  const map = buildRootCategoryMap(r.rows);
  rootCatMapCache = { expiresAt: Date.now() + 15 * 60_000, map };
  return map;
}

// GET /api/catalog/sitemap-motos — solo marcas y modelos con productos compatibles publicados.
catalogRouter.get('/catalog/sitemap-motos', async (_req, res) => {
  try {
    const dir = await getMotoSeoDirectory(pool);
    const activeBrands = dir.brands
      .filter((b) => b.activeModelCount > 0)
      .map((b) => ({ slug: b.slug, escapeModelCount: b.escapeModelCount }));

    const activeModels: { brandSlug: string; modelSlug: string; escapeCount: number }[] = [];
    for (const b of activeBrands) {
      const list = dir.modelsByBrandSlug[b.slug] || [];
      for (const m of list) {
        // Solo las fichas que la página sabe resolver: el directorio sale de más fuentes que el índice de modelos
        // de /api/catalog/motos/:marca/:modelo, y lo que da 404 no se le puede pedir a Google en el sitemap.
        const resolved = m.hasProducts ? resolveModelSlug(b.slug, m.slug) : null;
        if (resolved && !resolved.needsRedirect) {
          activeModels.push({ brandSlug: b.slug, modelSlug: m.slug, escapeCount: m.escapeCount });
        }
      }
    }

    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ brands: activeBrands, models: activeModels });
  } catch (err: any) {
    console.error('[SITEMAP MOTOS ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/motos — portada de escapes y recambios por marca/modelo de moto.
catalogRouter.get('/catalog/motos', async (_req, res) => {
  try {
    const dir = await getMotoSeoDirectory(pool);
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({
      totalActiveBrands: dir.totalActiveBrands,
      totalActiveModels: dir.totalActiveModels,
      totalEscapeModels: dir.totalEscapeModels,
      totalEscapeProducts: dir.totalEscapeProducts,
      brands: dir.brands.filter((b) => b.activeModelCount > 0),
      featuredModels: dir.featuredModels,
      topEscapeBrands: dir.topEscapeBrands,
    });
  } catch (err: any) {
    console.error('[MOTOS DIRECTORY ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/motos/:brandSlug — página de marca de moto con todos sus modelos y escapes destacados.
catalogRouter.get('/catalog/motos/:brandSlug', async (req, res) => {
  try {
    const resolved = resolveBrandSlug(req.params.brandSlug);
    if (!resolved) return res.status(404).json({ missing: true });
    if (resolved.needsRedirect) return res.json({ redirectTo: resolved.canonicalPath });

    const dir = await getMotoSeoDirectory(pool);
    const brandEntry = dir.brands.find((b) => b.slug === resolved.node.slug);
    const models = dir.modelsByBrandSlug[resolved.node.slug] || [];

    const escCacheKey = `cache:moto-seo:brand-esc:v2:${resolved.node.slug}`;
    let featuredEscapes = await cacheGet<any[]>(escCacheKey);
    if (!featuredEscapes) {
      const escRows = await pool.query(
        `SELECT ${PRODUCT_CARD_COLUMNS}
           FROM products
          WHERE status = 'published' AND price > 0 AND stock > 0 AND bihr_direct_ok IS NOT FALSE
            AND (category_id IN (1007, 1000048, 1030) OR name ~* '\\m(escape|escapes|silencioso|silenciosos|silenciador|silenciadores|colector|colectores)\\M')
            AND name !~* 'colector(es)?\\s+de\\s+admisi'
            AND compatibility @> $1::jsonb
          ORDER BY (category_id = 1007) DESC, price DESC
          LIMIT 24`,
        [JSON.stringify([{ brand: resolved.node.brand.toUpperCase() }])]
      );
      const grouped = groupCardsByFamily(escRows.rows);
      const primary = grouped.filter((p) => isPrimaryEscape(p));
      const rest = grouped.filter((p) => !isPrimaryEscape(p));
      featuredEscapes = [...primary, ...rest].slice(0, 8);
      await cacheSet(escCacheKey, featuredEscapes, 1800);
    }

    res.set('Cache-Control', 'public, max-age=1800');
    res.json({
      brand: brandEntry || {
        brand: resolved.node.brand,
        name: resolved.node.name,
        slug: resolved.node.slug,
        yearFrom: resolved.node.yearFrom,
        yearTo: resolved.node.yearTo,
        modelCount: models.length,
        activeModelCount: models.filter((m) => m.hasProducts).length,
        escapeModelCount: models.filter((m) => m.escapeCount > 0).length,
        escapeProductCount: 0,
        isPopular: false,
      },
      models,
      featuredEscapes,
    });
  } catch (err: any) {
    console.error('[MOTO BRAND ROUTE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/motos/:brandSlug/:modelSlug — landing page SEO de un modelo de moto.
catalogRouter.get('/catalog/motos/:brandSlug/:modelSlug', async (req, res) => {
  try {
    const resolved = resolveModelSlug(req.params.brandSlug, req.params.modelSlug);
    if (!resolved) return res.status(404).json({ missing: true });

    const rawYear = String(req.query.year || '').trim();
    const validYear = /^\d{4}$/.test(rawYear) && resolved.modelNode.years.includes(rawYear) ? rawYear : '';

    if (resolved.needsRedirect) {
      const target = validYear ? `${resolved.canonicalPath}?year=${encodeURIComponent(validYear)}` : resolved.canonicalPath;
      return res.json({ redirectTo: target });
    }

    const cacheKey = `cache:moto-seo:model:v2:${resolved.brandNode.slug}:${resolved.modelNode.slug}:${validYear}`;
    const cached = await cacheGet<any>(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=600');
      return res.json(cached);
    }

    const skusList = (await compatibleSkus(resolved.brandNode.brand, resolved.modelNode.model, validYear || undefined)).slice(0, 3000);
    let cards: any[] = [];
    if (skusList.length > 0) {
      const productsRes = await pool.query(
        `SELECT ${PRODUCT_CARD_COLUMNS} FROM products WHERE status = 'published' AND price > 0 AND sku = ANY($1) ORDER BY price ASC`,
        [skusList]
      );
      cards = groupCardsByFamily(productsRes.rows);
    }

    const rootMap = await getCachedRootCategoryMap();
    const classified = classifyMotoProducts(cards, rootMap);

    let relatedModels: { model: string; slug: string; yearFrom: number | null; yearTo: number | null; escapeCount: number }[] = [];
    try {
      const dir = await getMotoSeoDirectory(pool);
      const siblings = dir.modelsByBrandSlug[resolved.brandNode.slug] || [];
      relatedModels = siblings
        .filter((m) => m.slug !== resolved.modelNode.slug && m.hasProducts)
        .slice(0, 8)
        .map((m) => ({
          model: m.model,
          slug: m.slug,
          yearFrom: m.yearFrom,
          yearTo: m.yearTo,
          escapeCount: m.escapeCount,
        }));
    } catch {
      // Sin modelos relacionados si la BD está ocupada.
    }

    // Agrupa las marcas de fabricante con escapes o recambios para este modelo de moto
    const brandCounts = new Map<string, { brand: string; productCount: number; escapeCount: number }>();
    for (const card of cards) {
      const b = String(card.brand || '').trim();
      if (!b || isExcludedSupplierBrand(b)) continue;
      const cur = brandCounts.get(b) || { brand: b, productCount: 0, escapeCount: 0 };
      cur.productCount++;
      if (isEscapeProduct(card)) cur.escapeCount++;
      brandCounts.set(b, cur);
    }

    let compatibleBrands: {
      name: string;
      slug: string;
      productCount: number;
      escapeCount: number;
      isEscapeSpecialist: boolean;
      href: string;
    }[] = [];

    try {
      const dir = await getManufacturerBrandsDirectory(pool);
      const dirBySlug = new Map(dir.brands.map((b) => [b.slug, b]));

      compatibleBrands = [...brandCounts.values()]
        .map((bc) => {
          const slug = slugifyManufacturerBrand(bc.brand);
          const entry = dirBySlug.get(slug);
          return {
            name: entry?.name || formatManufacturerBrandDisplay(bc.brand),
            slug,
            productCount: bc.productCount,
            escapeCount: bc.escapeCount,
            isEscapeSpecialist: entry?.isEscapeSpecialist || bc.escapeCount > 0,
            href: `/marcas/${slug}`,
          };
        })
        .sort((a, b) => b.escapeCount - a.escapeCount || b.productCount - a.productCount)
        .slice(0, 12);
    } catch {
      // Sin marcas si hay error en el directorio
    }

    const payload = {
      bike: {
        brand: resolved.brandNode.brand,
        brandName: resolved.brandNode.name,
        brandSlug: resolved.brandNode.slug,
        model: resolved.modelNode.model,
        modelSlug: resolved.modelNode.slug,
        years: resolved.modelNode.years,
        yearFrom: resolved.modelNode.yearFrom,
        yearTo: resolved.modelNode.yearTo,
        selectedYear: validYear || null,
      },
      primaryEscapes: classified.primaryEscapes,
      escapeAccessories: classified.escapeAccessories,
      escapes: classified.escapes,
      categories: classified.categories,
      products: classified.allProducts,
      totalProducts: classified.allProducts.length,
      totalEscapes: classified.escapes.length,
      totalPrimaryEscapes: classified.primaryEscapes.length,
      relatedModels,
      compatibleBrands,
    };

    await cacheSet(cacheKey, payload, 600);
    res.set('Cache-Control', 'public, max-age=600');
    res.json(payload);
  } catch (err: any) {
    console.error('[MOTO MODEL ROUTE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/sitemap-marcas — todas las marcas activas de fabricantes (sin BIHR).
catalogRouter.get('/catalog/sitemap-marcas', async (_req, res) => {
  try {
    const dir = await getManufacturerBrandsDirectory(pool);
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({
      brands: dir.brands
        .filter((b) => b.productCount > 0)
        .map((b) => ({
          slug: b.slug,
          productCount: b.productCount,
          inStockCount: b.inStockCount,
          escapeCount: b.escapeCount,
          isEscapeSpecialist: b.isEscapeSpecialist,
        })),
    });
  } catch (err: any) {
    console.error('[SITEMAP MARCAS ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/marcas — directorio público de fabricantes de escapes, recambios y equipamiento.
catalogRouter.get('/catalog/marcas', async (_req, res) => {
  try {
    const dir = await getManufacturerBrandsDirectory(pool);
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(dir);
  } catch (err: any) {
    console.error('[MARCAS DIRECTORY ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/marcas/:brandSlug — landing SEO de un fabricante con productos paginados por familia.
catalogRouter.get('/catalog/marcas/:brandSlug', async (req, res) => {
  try {
    const resolved = await resolveManufacturerBrandSlug(pool, req.params.brandSlug);
    if (!resolved) return res.status(404).json({ missing: true });

    const pageNum = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    if (resolved.needsRedirect) {
      const target = pageNum > 1 ? `${resolved.canonicalPath}?page=${pageNum}` : resolved.canonicalPath;
      return res.json({ redirectTo: target });
    }

    const perPage = Math.min(Math.max(1, parseInt(String(req.query.per_page || '24'), 10) || 24), 48);
    const catRaw = parseInt(String(req.query.category_id || ''), 10);
    const categoryId = Number.isFinite(catRaw) && catRaw > 0 ? catRaw : null;
    const inStock = req.query.in_stock === '1' || req.query.in_stock === 'true';
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim().slice(0, 120) : undefined;
    const sortParam = String(req.query.sort || 'relevance');
    const sort: SortKey = (['relevance', 'price_asc', 'price_desc', 'name_asc', 'newest'] as SortKey[]).includes(sortParam as SortKey)
      ? (sortParam as SortKey)
      : 'relevance';

    const cacheKey = cacheKeyFor(`cache:brand-seo:detail:v1:${resolved.entry.slug}`, {
      pageNum,
      perPage,
      categoryId,
      inStock,
      q: q || '',
      sort,
    });
    const cached = await cacheGet<any>(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=300');
      return res.json(cached);
    }

    const { rows, total, refs } = await listFamilies(
      {
        brands: [resolved.entry.brand],
        categoryId,
        inStock,
        search: q,
      },
      sort,
      pageNum,
      perPage,
    );

    const repIds = rows.map((r) => r.rep_id);
    const repRes = repIds.length
      ? await pool.query(`SELECT ${PRODUCT_CARD_COLUMNS} FROM products WHERE id = ANY($1)`, [repIds])
      : { rows: [] as any[] };
    const byId = new Map(repRes.rows.map((r: any) => [r.id, r]));

    const products = rows
      .map((f) => {
        const row: any = byId.get(f.rep_id);
        if (!row) return null;
        const mapped: any = mapProductToFrontend(row);
        const options: Record<string, string[]> = {};
        for (const [k, vals] of Object.entries(f.opts || {})) {
          options[k] = [...(vals as string[])]
            .map((value) => ({ value }))
            .sort(compareOptionValues)
            .map((x) => x.value);
        }
        const title = f.n > 1 ? familyTitle(f.nmin, f.nmax, row.name, f.nmode) : row.name;
        mapped.title = title;
        mapped.name = title;
        mapped.variantOptions = row.variant_options || null;
        mapped.family = {
          code: f.family_code,
          variantCount: f.n,
          priceMin: Number(f.pmin) / 100,
          priceMax: Number(f.pmax) / 100,
          inStock: f.any_stock,
          options,
        };
        return cardView(mapped);
      })
      .filter(Boolean);

    const dir = await getManufacturerBrandsDirectory(pool);
    const poolCandidates = resolved.entry.isEscapeSpecialist ? dir.escapeBrands : dir.featuredBrands;
    const relatedBrands = poolCandidates
      .filter((b) => b.slug !== resolved.entry.slug)
      .slice(0, 10)
      .map((b) => ({
        name: b.name,
        slug: b.slug,
        modelCount: b.modelCount,
        escapeCount: b.escapeCount,
        isEscapeSpecialist: b.isEscapeSpecialist,
      }));

    const compatibleMotos = await getCompatibleMotosForBrand(pool, resolved.entry.brand, 12);

    const payload = {
      brand: resolved.entry,
      products,
      total,
      refs,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
      page: pageNum,
      perPage,
      relatedBrands,
      compatibleMotos,
    };

    await cacheSet(cacheKey, payload, 300);
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(payload);
  } catch (err: any) {
    console.error('[MARCA DETAIL ROUTE ERROR]:', err);
    return res.status(500).json({ error: 'Error al cargar la marca' });
  }
});

// GET /api/search/suggestions
catalogRouter.get('/search/suggestions', async (req, res) => {
  try {
    const q = String(req.query.q || '').slice(0, 120).trim();
    if (q.length < 2) return res.json({ suggestions: [], products: [] });
    const limit = Math.min(Math.max(parseInt(String(req.query.limit), 10) || 6, 1), 10);

    const cacheKey = `cache:suggest:v4:${normalizeText(q)}:${limit}`;
    const cached = await cacheGet<any>(cacheKey);
    if (cached) return res.json(cached);

    // Mismo motor que el catálogo: sinónimos, plurales, erratas y un resultado por modelo.
    const { rows } = await listFamilies({ search: q }, 'relevance', 1, limit);
    const reps = rows.length
      ? (await pool.query(`SELECT ${PRODUCT_CARD_COLUMNS} FROM products WHERE id = ANY($1)`, [rows.map((r) => r.rep_id)])).rows
      : [];
    const byId = new Map(reps.map((r: any) => [r.id, r]));
    const products = rows.map((f) => {
      const row: any = byId.get(f.rep_id);
      if (!row) return null;
      const m: any = mapProductToFrontend(row);
      if (f.n > 1) m.name = m.title = familyTitle(f.nmin, f.nmax, row.name, f.nmode);
      return cardView(m);
    }).filter(Boolean);

    // Marcas que coinciden con lo escrito, como sugerencia rápida.
    const brands = await pool.query(
      `SELECT DISTINCT brand FROM products WHERE status = 'published' AND brand ILIKE $1 ORDER BY brand LIMIT 3`,
      [`${q.replace(/[\\%_]/g, '')}%`]
    );
    const result = { suggestions: brands.rows.map((r: any) => r.brand), products };
    await cacheSet(cacheKey, result, 300);
    res.json(result);
  } catch (err: any) {
    console.error('[SEARCH SUGGESTIONS ERROR]:', err);
    res.status(500).json({ error: 'Error en las sugerencias' });
  }
});

// Parámetros comunes de listado y facetas.
function parseCatalogParams(query: any): CatalogParams {
  const int = (v: any) => {
    const n = parseInt(String(v ?? ''), 10);
    return Number.isFinite(n) ? n : null;
  };
  let attrs: Record<string, string[]> = {};
  const rawAttrs = typeof query.attrs === 'string' ? query.attrs : '';
  if (rawAttrs && rawAttrs.length <= 1000) {
    try {
      const parsed = JSON.parse(rawAttrs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed).slice(0, 8)) {
          const list = (Array.isArray(v) ? v : [v]).map((x) => String(x)).filter(Boolean).slice(0, 20);
          if (list.length) attrs[String(k).slice(0, 60)] = list;
        }
      }
    } catch { attrs = {}; }
  }
  const brands = String(query.brand || query.brands || '').split(',').map((b) => b.trim()).filter(Boolean).slice(0, 30);
  const minEur = int(query.min_price);
  const maxEur = int(query.max_price);
  return {
    search: query.search ? String(query.search).slice(0, 120) : (query.q ? String(query.q).slice(0, 120) : undefined),
    categoryId: int(query.category_id),
    categorySlug: !query.category_id && query.category_slug ? String(query.category_slug).slice(0, 120) : undefined,
    brands,
    minPriceCents: minEur != null ? minEur * 100 : null,
    maxPriceCents: maxEur != null ? maxEur * 100 : null,
    inStock: query.in_stock === 'true' || query.in_stock === '1',
    attrs,
    // 'universal=true' lo envía el frontend desde siempre pero nunca se aplicó:
    // /universales muestra todo el catálogo. Solo se filtra con universal=only.
    universal: query.universal === 'only',
  };
}

function cacheKeyFor(prefix: string, query: any): string {
  const s = JSON.stringify(Object.keys(query).sort().map((k) => [k, query[k]]));
  return `${prefix}:${crypto.createHash('sha256').update(s).digest('hex')}`;
}

/**
 * Pone en las tarjetas el stock de Bihr de este momento (lib/bihr-live-stock.ts): sin esto se enseñaba el de la última
 * copia (hasta un día) y se vendía lo que Bihr ya no tenía. Una familia con varias variantes sigue «en stock» si alguna lo está.
 */
async function withLiveStock<T extends { products: any[] }>(data: T): Promise<T> {
  const live = await refreshLiveBihrStock(data.products.map((p) => p.id));
  return {
    ...data,
    products: data.products.map((p) => {
      const lv = live.get(p.id);
      // Bihr no entrega este producto al cliente final: agotado siempre (26/12/2026),
      // aunque el refresco en vivo no haya contestado.
      if (p.bihr_direct_ok === false || lv?.sinEntregaDirecta) {
        const sinStock = { ...p, stock: 0, inStock: false, restockDate: null, restocking: false, sinEntregaDirecta: true };
        if (p.family) sinStock.family = { ...p.family, inStock: false };
        return sinStock;
      }
      if (!lv) return p;
      const { stock, restockDate } = lv;
      const single = !p.family || p.family.variantCount <= 1;
      return {
        ...p,
        stock,
        inStock: stock > 0,
        restockDate,
        restocking: stock <= 0 && !!restockDate,
        ...(p.family ? { family: { ...p.family, inStock: single ? stock > 0 : (p.family.inStock || stock > 0) } } : {}),
      };
    }),
  };
}

// GET /api/catalog/products
// Lista MODELOS (una tarjeta por modelo con sus variantes) salvo group=0.
catalogRouter.get('/catalog/products', async (req, res) => {
  try {
    const query = req.query as any;
    const pageNum = Math.max(1, parseInt(query.page, 10) || 1);
    const perPage = Math.min(Math.max(1, parseInt(query.per_page, 10) || 20), 48);
    const sortParam = String(query.sort || '');
    const sort: SortKey = (['relevance', 'price_asc', 'price_desc', 'name_asc', 'newest'] as SortKey[])
      .includes(sortParam as SortKey) ? (sortParam as SortKey) : (query.search || query.q ? 'relevance' : 'relevance');

    const redisKey = cacheKeyFor('cache:products:v7', query);
    type Payload = { products: any[]; total: number; refs?: number; totalPages: number; fuzzy: boolean; corrected?: string | null; interpreted?: InterpretedInfo | null };
    const cached = await cacheGet<Payload>(redisKey);
    const send = (data: Payload) => {
      res.setHeader('Access-Control-Expose-Headers', 'X-WP-Total, X-WP-TotalPages, X-Total-Refs, X-Search-Fuzzy, X-Search-Corrected, X-Search-Vehicle, X-Search-Relaxed, X-Search-Category');
      res.setHeader('X-Total-Refs', String(data.refs ?? data.total));
      if (data.corrected) res.setHeader('X-Search-Corrected', encodeURIComponent(data.corrected));
      // Lo que se ha entendido de una búsqueda sin resultados: la moto («WOTTAN») y/o la categoría; con X-Search-Relaxed la pieza
      // pedida no existe para esa moto y se enseña lo compatible con ella.
      if (data.interpreted?.vehicle) res.setHeader('X-Search-Vehicle', encodeURIComponent(data.interpreted.vehicle));
      if (data.interpreted?.relaxed) res.setHeader('X-Search-Relaxed', '1');
      if (data.interpreted?.categories?.length) res.setHeader('X-Search-Category', encodeURIComponent(data.interpreted.categories[0]));
      res.setHeader('X-WP-Total', String(data.total));
      res.setHeader('X-WP-TotalPages', String(data.totalPages));
      res.setHeader('X-Search-Fuzzy', data.fuzzy ? '1' : '0');
      return res.json(data.products);
    };
    if (cached) return send(await withLiveStock(cached));

    const params = parseCatalogParams(query);
    const { rows, total, refs, fuzzy, corrected, interpreted } = await listFamilies(params, sort, pageNum, perPage);

    const repIds = rows.map((r) => r.rep_id);
    const repRes = repIds.length
      ? await pool.query(`SELECT ${PRODUCT_CARD_COLUMNS} FROM products WHERE id = ANY($1)`, [repIds])
      : { rows: [] as any[] };
    const byId = new Map(repRes.rows.map((r: any) => [r.id, r]));

    const products = rows.map((f) => {
      const row: any = byId.get(f.rep_id);
      if (!row) return null;
      const mapped: any = mapProductToFrontend(row);
      const options: Record<string, string[]> = {};
      for (const [k, vals] of Object.entries(f.opts || {})) {
        options[k] = [...(vals as string[])].map((value) => ({ value })).sort(compareOptionValues).map((x) => x.value);
      }
      const title = f.n > 1 ? familyTitle(f.nmin, f.nmax, row.name, f.nmode) : row.name;
      mapped.title = title;
      mapped.name = title;
      mapped.variantOptions = row.variant_options || null;
      mapped.family = {
        code: f.family_code,
        variantCount: f.n,
        priceMin: Number(f.pmin) / 100,
        priceMax: Number(f.pmax) / 100,
        inStock: f.any_stock,
        options,
      };
      return cardView(mapped);
    }).filter(Boolean);

    const data = { products, total, refs, totalPages: Math.max(1, Math.ceil(total / perPage)), fuzzy, corrected, interpreted };
    await cacheSet(redisKey, data, 60);
    return send(await withLiveStock(data));
  } catch (err: any) {
    console.error('[CATALOG PRODUCTS ROUTE ERROR]:', err);
    return res.status(500).json({ error: 'Error al cargar el catálogo' });
  }
});

// GET /api/catalog/filters
// Mismos parámetros que /catalog/products; recuentos por modelo.
// GET /api/catalog/tyres/options — buscador de neumáticos por medida y tipo.
catalogRouter.get('/catalog/tyres/options', async (req, res) => {
  try {
    const str = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 20) : '') || undefined;
    const categoryId = parseInt(String(req.query.category_id || ''), 10);
    const posicion = str(req.query.posicion);
    res.set('Cache-Control', 'public, max-age=300');
    res.json(await tyreOptions({
      categoryId: Number.isFinite(categoryId) && categoryId > 0 ? categoryId : null,
      ancho: str(req.query.ancho),
      perfil: str(req.query.perfil),
      llanta: str(req.query.llanta),
      posicion: posicion === 'Delantero' || posicion === 'Trasero' ? posicion : undefined,
    }));
  } catch (err: any) {
    console.error('[TYRE OPTIONS ERROR]:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar las medidas' });
  }
});

catalogRouter.get('/catalog/filters', async (req, res) => {
  try {
    const query = req.query as any;
    const redisKey = cacheKeyFor('cache:filters:v2', query);
    const cached = await cacheGet<any>(redisKey);
    if (cached) return res.json(cached);

    const f = await facets(parseCatalogParams(query));
    const attributes: Record<string, string[]> = {};
    const attributeCounts: Record<string, { value: string; count: number }[]> = {};
    for (const [k, list] of Object.entries(f.attributes)) {
      if (list.length < 2 && !(parseCatalogParams(query).attrs || {})[k]) continue; // un solo valor no filtra nada
      attributes[k] = list.map((x) => x.value);
      attributeCounts[k] = list;
    }
    const result = {
      brands: f.brands.map((b) => b.value),
      brand_counts: f.brands,
      price_min: Math.floor(f.priceMinCents / 100),
      price_max: Math.ceil(f.priceMaxCents / 100) || 1000,
      attributes,
      attribute_counts: attributeCounts,
      fuzzy: f.fuzzy,
    };
    await cacheSet(redisKey, result, 300);
    res.json(result);
  } catch (err: any) {
    console.error('[FILTERS ERROR]:', err);
    res.status(500).json({ error: 'Error al cargar los filtros' });
  }
});

// GET /api/catalog/product/:id
catalogRouter.get('/catalog/product/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'ID inválido' });

    const result = await db.execute(sql`
      SELECT p.*,
             COALESCE(rs.avg_rating, 0) AS avg_rating,
             COALESCE(rs.review_count, 0) AS review_count,
             c.name AS category_name, c.slug AS category_slug,
             pc.name AS parent_category_name, pc.slug AS parent_category_slug
      FROM products p
      LEFT JOIN product_rating_stats rs ON rs.product_id = p.id
      LEFT JOIN categories c ON c.id = COALESCE(p.category3_id, p.category2_id, p.category_id)
      LEFT JOIN categories pc ON pc.id = c.parent_id
      WHERE p.id = ${id} AND p.status = 'published'
    `);
    if (result.rows.length === 0) return res.status(404).json({ error: 'No encontrado' });
    res.json(mapProductToFrontend(result.rows[0]));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/products/:id/image
catalogRouter.get('/products/:id(\\d+)/image', async (req: any, res: any) => {
  try {
    const productId = parseInt(req.params.id, 10);
    if (!Number.isFinite(productId) || productId <= 0) {
      return servePlaceholder(res, 'bad-id');
    }

    const wRaw = parseInt(String(req.query.w || '800'), 10);
    const w: 200 | 400 | 800 = (ALLOWED_IMAGE_WIDTHS.has(wRaw) ? wRaw : 800) as 200 | 400 | 800;

    const nRaw = parseInt(String(req.query.n || '1'), 10);
    const n = Math.max(1, Math.min(6, Number.isFinite(nRaw) ? nRaw : 1));

    const skuRes = await db.execute(sql`SELECT sku, images FROM products WHERE id = ${productId} LIMIT 1`);
    if (skuRes.rows.length === 0) return servePlaceholder(res, 'no-product');
    const sku = (skuRes.rows[0] as any).sku;
    const safeSku = sanitizeSkuForFilename(sku);
    if (safeSku) {
      const localPath = path.join(OPTIMIZED_DIR, `${safeSku}-${w}.webp`);
      if (fs.existsSync(localPath)) {
        res.set('Content-Type', 'image/webp');
        res.set('Cache-Control', 'public, max-age=86400');
        res.set('X-Image-Cache', 'HIT');
        return fs.createReadStream(localPath).pipe(res);
      }
    }

    const imgs: any[] = (() => {
      let parsed: any[] = [];
      try {
        parsed = typeof (skuRes.rows[0] as any).images === 'string'
          ? JSON.parse((skuRes.rows[0] as any).images)
          : ((skuRes.rows[0] as any).images || []);
      } catch {}
      return Array.isArray(parsed) ? parsed : [];
    })();

    const picked = imgs[n - 1];
    const remoteUrl: string | undefined = picked && (typeof picked === 'string' ? picked : picked.src || picked.url);
    if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) {
      return servePlaceholder(res, 'no-remote-url');
    }

    let upstream: Response;
    try {
      upstream = await fetch(remoteUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; EscapesYMas/1.0; +https://escapesymas.com)',
          'Accept': 'image/jpeg,image/png,image/webp,image/*',
        },
      });
    } catch (err: any) {
      console.warn(`[product-image] upstream fetch failed for product ${productId} url=${remoteUrl}: ${err?.message || err}`);
      return servePlaceholder(res, 'fetch-error');
    }
    if (!upstream.ok) {
      console.warn(`[product-image] upstream ${upstream.status} for product ${productId}`);
      return servePlaceholder(res, `upstream-${upstream.status}`);
    }

    const ab = await upstream.arrayBuffer();
    if (ab.byteLength > 15 * 1024 * 1024) {
      console.warn(`[product-image] upstream too large (${ab.byteLength}B) for product ${productId}`);
      return servePlaceholder(res, 'upstream-too-large');
    }
    const original = Buffer.from(ab);
    // Lo que no sea una imagen de verdad (HTML de error, otro formato…) no se reenvía.
    const originalType = detectImageType(original);
    if (!originalType || originalType === 'heif') return servePlaceholder(res, 'not-image');

    // Se abre en el procesador aislado (lib/image-sandbox.ts), nunca en este proceso.
    let optimized: Buffer;
    try {
      ({ data: optimized } = await processImage(original, {
        width: w, fit: 'inside', quality: 80, formats: ['jpeg', 'png', 'webp', 'gif'],
      }));
    } catch (err: any) {
      if (err instanceof ImageRejected) {
        console.error(`[product-image] imagen no válida para el producto ${productId}`);
        return servePlaceholder(res, 'invalid-image');
      }
      // Procesador caído: la original tal cual (la decodifica el navegador), sin guardarla.
      console.error(`[product-image] procesador no disponible para el producto ${productId}: ${err.message}`);
      res.set('Content-Type', IMAGE_MIME[originalType]);
      res.set('Cache-Control', 'public, max-age=300');
      res.set('X-Image-Cache', 'ORIGINAL');
      return res.end(original);
    }

    if (safeSku) {
      const localPath = path.join(OPTIMIZED_DIR, `${safeSku}-${w}.webp`);
      fs.promises.writeFile(localPath, optimized).catch(() => {});
    }

    res.set('Content-Type', 'image/webp');
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Image-Cache', 'MISS');
    return res.end(optimized);
  } catch (err: any) {
    console.error('[product-image] unexpected error:', err?.message || err);
    return servePlaceholder(res, 'internal-error');
  }
});

// GET /api/catalog/frequently-bought-together/:productId
const fbCache = new Map<string, { data: any[]; expiresAt: number }>();
const FB_TTL_MS = 5 * 60 * 1000;

catalogRouter.get('/catalog/frequently-bought-together/:productId', async (req, res) => {
  try {
    const productId = parseInt(req.params.productId, 10);
    if (isNaN(productId)) return res.json([]);

    const cached = fbCache.get(String(productId));
    if (cached && cached.expiresAt > Date.now()) {
      res.setHeader('X-Cache', 'HIT');
      return res.json(cached.data);
    }

    const result = await db.execute(sql`
      WITH related AS (
        SELECT oi2.product_id AS related_id, COUNT(*) AS co_count
        FROM order_items oi1
        JOIN order_items oi2 ON oi1.order_id = oi2.order_id
        WHERE oi1.product_id = ${productId} AND oi2.product_id != ${productId}
        GROUP BY oi2.product_id
        ORDER BY co_count DESC
        LIMIT 6
      )
      SELECT p.id, p.sku, p.name, p.brand, p.price, p.sale_price, p.promo_price, p.stock, p.images,
             r.co_count
      FROM related r
      JOIN products p ON p.id = r.related_id
      WHERE p.status = 'published' AND p.stock > 0 AND p.bihr_direct_ok IS NOT FALSE
      ORDER BY r.co_count DESC
      LIMIT 6
    `);

    const items = (result.rows as any[]).map((row) => {
      let imgs: any[] = [];
      try {
        imgs = typeof row.images === 'string' ? JSON.parse(row.images) : (row.images || []);
      } catch {}
      let firstImage: string = imgs[0]?.src || imgs[0]?.url || '';
      if (firstImage && /^https?:\/\/(api\.|cdn\.)?mybihr\.com\//i.test(firstImage)) {
        firstImage = `/api/image-proxy?w=400&url=${encodeURIComponent(firstImage)}`;
      }
      return {
        id: row.id,
        sku: row.sku,
        name: row.name,
        brand: row.brand,
        price: row.price,
        sale_price: row.promo_price > 0 ? row.promo_price : row.sale_price,
        stock: row.stock,
        image: firstImage,
        co_count: row.co_count,
      };
    });

    fbCache.set(String(productId), { data: items, expiresAt: Date.now() + FB_TTL_MS });
    res.json(items);
  } catch (err: any) {
    console.error('[FREQ BOUGHT ERROR]:', err);
    res.json([]);
  }
});

// GET /api/catalog/product-by-slug/:slug
catalogRouter.get('/catalog/product-by-slug/:slug', async (req, res) => {
  try {
    const slugStr = String(req.params.slug || '');
    const skuStr = slugStr.replace(/-/g, '');
    const rawId = parseInt(slugStr, 10);
    const validId = (!isNaN(rawId) && rawId >= 1 && rawId <= 2147483647 && String(rawId) === slugStr) ? rawId : null;

    const result = await db.execute(sql`
      SELECT p.*,
             COALESCE(rs.avg_rating, 0) AS avg_rating,
             COALESCE(rs.review_count, 0) AS review_count,
             c.name AS category_name, c.slug AS category_slug,
             pc.name AS parent_category_name, pc.slug AS parent_category_slug
      FROM products p
      LEFT JOIN product_rating_stats rs ON rs.product_id = p.id
      LEFT JOIN categories c ON c.id = COALESCE(p.category3_id, p.category2_id, p.category_id)
      LEFT JOIN categories pc ON pc.id = c.parent_id
      WHERE (p.sku = ${slugStr} OR p.sku = ${skuStr} ${validId !== null ? sql`OR p.id = ${validId}` : sql``})
        AND p.status IN ('published', 'duplicate')
      -- La referencia manda sobre el id: '9587' es la ref. de un guante y a la vez
      -- el id interno de un kit de cadena; ambos publicados.
      ORDER BY (p.sku = ${slugStr}) DESC, (p.sku = ${skuStr}) DESC, (p.status = 'published') DESC
      LIMIT 1
    `);
    if (result.rows.length === 0) {
      if (slugStr.includes('-')) {
        const parts = slugStr.split('-').filter(Boolean);
        const rawCandidates = [
          parts[0],
          parts[0]?.toUpperCase(),
          parts.length >= 3 ? `${parts[0]}-${parts[1]}` : '',
          parts.length >= 3 ? `${parts[0]}-${parts[1]}`.toUpperCase() : '',
        ].filter((c) => c && c.length >= 3);
        const candidates = [...new Set(rawCandidates)];
        if (candidates.length > 0) {
          const prefixRes = await pool.query(
            `SELECT sku, status, duplicate_of
               FROM products
              WHERE sku = ANY($1)
                AND status IN ('published', 'duplicate')
              ORDER BY length(sku) DESC, (status = 'published') DESC
              LIMIT 1`,
            [candidates],
          );
          if (prefixRes.rows.length > 0) {
            const pRow = prefixRes.rows[0];
            if (pRow.status === 'duplicate' && pRow.duplicate_of) {
              const canon = await pool.query(`SELECT sku FROM products WHERE id = $1 AND status = 'published'`, [pRow.duplicate_of]);
              if (canon.rows.length) return res.json({ redirectTo: canon.rows[0].sku });
            } else if (pRow.status === 'published') {
              return res.json({ redirectTo: pRow.sku });
            }
          }
        }

        const legacyPath = resolveLegacyProductRedirect(slugStr);
        if (legacyPath) {
          return res.json({ redirectToPath: legacyPath });
        }
      }
      return res.status(404).json({ error: 'No encontrado' });
    }
    const row: any = result.rows[0];

    // Ficha duplicada (importación antigua): indicar la canónica para redirigir (301).
    if (row.status === 'duplicate' && row.duplicate_of) {
      const canon = await pool.query(`SELECT sku FROM products WHERE id = $1 AND status = 'published'`, [row.duplicate_of]);
      if (canon.rows.length) return res.json({ redirectTo: canon.rows[0].sku });
      return res.status(404).json({ error: 'No encontrado' });
    }

    const product: any = mapProductToFrontend(row);
    product.variantOptions = row.variant_options || null;
    // Ruta completa de categorías (raíz → hoja) para el breadcrumb.
    const leafId = row.category3_id || row.category2_id || row.category_id;
    if (leafId) {
      const path = await pool.query(`
        WITH RECURSIVE up AS (
          SELECT id, name, slug, parent_id, 0 AS depth FROM categories WHERE id = $1
          UNION ALL SELECT c.id, c.name, c.slug, c.parent_id, up.depth + 1
          FROM categories c JOIN up ON c.id = up.parent_id WHERE up.depth < 6
        ) SELECT name, slug FROM up ORDER BY depth DESC`, [leafId]);
      // Productos aún en el árbol antiguo (p. ej. la 1 "Cascos" por defecto):
      // mejor solo "Catálogo" que una categoría engañosa.
      product.categoryPath = path.rows.some((c: any) => String(c.slug || '').startsWith('old-')) ? [] : path.rows;
    } else {
      product.categoryPath = [];
    }
    product.family = null;
    if (row.family_code) {
      const variants = await familyVariants(row.family_code);
      if (variants.length > 1) {
        const mappedVariants = variants.map((v: any) => {
          const m: any = mapProductToFrontend(v);
          return {
            id: m.id, sku: m.sku, slug: m.slug, name: m.name,
            price: m.price, salePrice: m.salePrice, stock: m.stock, inStock: m.inStock,
            image: m.image, options: v.variant_options || {},
          };
        });
        const axes: Record<string, string[]> = {};
        for (const v of mappedVariants) {
          for (const [k, val] of Object.entries(v.options as Record<string, string>)) {
            (axes[k] ||= []).includes(val) || axes[k].push(val);
          }
        }
        for (const k of Object.keys(axes)) {
          axes[k] = axes[k].map((value) => ({ value })).sort(compareOptionValues).map((x) => x.value);
          if (axes[k].length < 2) delete axes[k];
        }
        // Variante sin foto: usar la de una hermana (mismo color si es posible).
        if (!product.image) {
          const color = row.variant_options?.Color;
          const withImage = variants.filter((v: any) => v.id !== row.id && mapProductToFrontend(v).image);
          const donor = withImage.find((v: any) => v.variant_options?.Color === color) || withImage[0];
          if (donor) {
            const d: any = mapProductToFrontend(donor);
            product.images = d.images;
            product.image = d.image;
          }
        }
        const names = variants.map((v: any) => v.name).sort();
        const freq = new Map<string, number>();
        for (const n of names) freq.set(n, (freq.get(n) || 0) + 1);
        const mostCommon = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        product.family = {
          code: row.family_code,
          title: familyTitle(names[0], names[names.length - 1], row.name, mostCommon),
          axes,
          variants: mappedVariants,
        };
      }
    }
    res.json(product);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/catalog/product/:id/refresh-stock
// Llama a la API de Bihr: tope propio por IP (el catálogo no pasa por el límite global).
const refreshStockLimiter = rateLimit({
  keyGenerator: (req: any) => ipKeyGenerator(req.clientIp || req.ip || 'unknown'),
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas consultas de stock. Inténtalo en un minuto.' },
});

catalogRouter.post('/catalog/product/:id/refresh-stock', refreshStockLimiter, async (req, res) => {
  try {
    const productId = parseInt(req.params.id, 10);
    if (isNaN(productId)) return res.status(400).json({ error: 'ID de producto inválido' });

    const result = await db.execute(sql`
      SELECT id, sku, supplier_code, stock, dropshipping, ondemand, updated_at, restock_date::text AS restock_date,
             bihr_direct_ok
      FROM products 
      WHERE id = ${productId} AND status = 'published'
      LIMIT 1
    `);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Producto no encontrado' });

    const product = result.rows[0] as any;
    const currentStock = typeof product.stock === 'string' ? parseInt(product.stock, 10) : (product.stock || 0);
    if (product.bihr_direct_ok === false) {
      // Bihr no entrega este producto al cliente final: siempre agotado.
      return res.json({ stock: 0, inStock: false, restockDate: null, restocking: false, sinEntregaDirecta: true });
    }

    // Stock en vivo del proveedor (Bihr por su referencia, Andreani por la suya; lib/live-stock.ts). Si no contesta, se devuelve
    // el guardado. Los de Andreani ya no dependen de los marcadores dropshipping/ondemand.
    const live = (await refreshLiveStock([product.id], { ttlSec: 120 })).get(product.id);
    const stock = live ? live.stock : currentStock;
    const restockDate = live ? live.restockDate : restockDateOf(product.restock_date);
    // Si Bihr no lo entrega al cliente final, agotado aunque tenga stock (26/12/2026).
    const sinEntregaDirecta = product.bihr_direct_ok === false || live?.sinEntregaDirecta === true;
    return res.json({
      stock: sinEntregaDirecta ? 0 : stock,
      inStock: stock > 0 && !sinEntregaDirecta,
      restockDate,
      restocking: stock <= 0 && !!restockDate,
      sinEntregaDirecta,
    });
  } catch (err: any) {
    console.error('[LIVE STOCK REFRESH ERROR]:', err);
    // En caso de error de la API (ej: 429), devolvemos el stock cacheado para no romper la UI
    try {
      const fallback = await db.execute(sql`SELECT stock FROM products WHERE id = ${parseInt(req.params.id, 10)}`);
      if (fallback.rows.length > 0) {
        const fRow = fallback.rows[0] as any;
        const fStock = typeof fRow?.stock === 'string' ? parseInt(fRow.stock, 10) : (Number(fRow?.stock) || 0);
        return res.json({ stock: fStock, inStock: fStock > 0 });
      }
    } catch {}
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/product-by-sku/:sku/variants
catalogRouter.get('/catalog/product-by-sku/:sku/variants', async (req, res) => {
  try {
    const sku = req.params.sku;
    const productRes = await db.execute(sql`SELECT * FROM products WHERE sku = ${sku}`);
    if (productRes.rows.length === 0) return res.json([]);
    
    const product = productRes.rows[0];
    let parentSku = '';
    
    if (product.attributes) {
      let attrs: any = {};
      try {
        attrs = typeof product.attributes === 'string' ? JSON.parse(product.attributes) : product.attributes;
      } catch (e) {}
      parentSku = attrs.parent_sku || '';
    }
    
    if (parentSku) {
      const variantsRes = await db.execute(sql`
        SELECT * FROM products 
        WHERE attributes->>'parent_sku' = ${parentSku} 
          AND status = 'published'
        ORDER BY price ASC
      `);
      return res.json(variantsRes.rows.map(mapProductToFrontend));
    }
    
    const baseName = (product as any).name?.split(',')[0].trim() || '';
    if (baseName.length > 8) {
      const variantsRes = await db.execute(sql`
        SELECT * FROM products 
        WHERE name LIKE ${baseName + '%'} 
          AND status = 'published'
        ORDER BY price ASC
        LIMIT 100
      `);
      return res.json(variantsRes.rows.map(mapProductToFrontend));
    }
    
    return res.json([mapProductToFrontend(product)]);
  } catch (err: any) {
    console.error('[VARIANTS ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/catalog/product-compatibility/:id
catalogRouter.get('/catalog/product-compatibility/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.json([]);
    
    const productRes = await db.execute(sql`SELECT compatibility FROM products WHERE id = ${id}`);
    if (productRes.rows.length === 0) return res.json([]);
    
    const row = productRes.rows[0];
    let compatibility: any[] = [];
    try {
      if (row.compatibility) {
        compatibility = typeof row.compatibility === 'string' ? JSON.parse(row.compatibility) : row.compatibility;
      }
    } catch (e) {}
    
    return res.json(compatibility);
  } catch (err: any) {
    console.error('[COMPATIBILITY ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/catalog/live-stock  { ids: number[] }
// Stock en vivo de las tarjetas que el cliente tiene a la vista (búsqueda, filtro por moto, marcas...): la tienda lo pide
// por lotes al ver cada tarjeta, para que nadie entre a una ficha pensando que hay algo que ya no hay. Llama a las APIs de
// Bihr y de Andreani (con su caché y sus topes), así que lleva su propio límite por IP.
const liveStockLimiter = rateLimit({
  keyGenerator: (req: any) => ipKeyGenerator(req.clientIp || req.ip || 'unknown'),
  windowMs: 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas consultas de stock. Inténtalo en un minuto.' },
});

catalogRouter.post('/catalog/live-stock', liveStockLimiter, async (req, res) => {
  try {
    const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = [...new Set<number>(raw.map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n) && n > 0))].slice(0, 48);
    res.setHeader('Cache-Control', 'no-store');
    if (!ids.length) return res.json({ live: {} });
    // No bloquea ninguna página: puede esperar su turno de Bihr (1 llamada por segundo para todos) en vez de quedarse sin dato.
    const live = await refreshLiveStock(ids, { ttlSec: 600, waitGateMs: 1800 });
    const out: Record<string, ReturnType<typeof liveStockView>> = {};
    for (const [id, lv] of live) out[String(id)] = liveStockView(lv);
    return res.json({ live: out });
  } catch (err: any) {
    console.error('[LIVE STOCK ROUTE ERROR]:', err);
    // El stock guardado vale: la tarjeta se queda como está.
    return res.json({ live: {} });
  }
});

// GET /api/catalog/stock-check
catalogRouter.get('/catalog/stock-check', async (req, res) => {
  try {
    const { ids } = req.query as any;
    if (!ids) return res.status(400).json({ error: 'Falta ids' });
    const idsList = ids.split(',').map((id: string) => parseInt(id, 10)).filter((id: number) => !isNaN(id) && id > 0);
    if (idsList.length === 0) return res.json({ checks: [] });

    // Stock de Bihr y de Andreani de este momento: el carrito no puede dar por bueno lo que el proveedor ya no tiene. Se
    // guarda en la base de datos al consultarlo, así que la lectura de abajo ya lo trae.
    await refreshLiveStock(idsList, { ttlSec: 120 });

    const result = await db.execute(sql`
      SELECT id, sku, name, stock
      FROM products
      WHERE id IN (${buildInClause(idsList)})
    `);

    const checks = (result.rows as any[]).map((row) => ({
      id: row.id,
      sku: row.sku,
      name: row.name,
      stock: typeof row.stock === 'string' ? parseInt(row.stock, 10) : (row.stock || 0),
      available: (typeof row.stock === 'string' ? parseInt(row.stock, 10) : (row.stock || 0)) > 0,
    }));

    return res.json({ checks });
  } catch (err: any) {
    console.error('[STOCK CHECK ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET & POST /api/catalog/products-by-skus
catalogRouter.all('/catalog/products-by-skus', async (req, res) => {
  try {
    const rawSkus = req.method === 'POST' ? (req.body?.skus || req.query?.skus) : req.query?.skus;
    const rawIds = req.method === 'POST' ? (req.body?.ids || req.query?.ids) : req.query?.ids;
    const category_id = req.method === 'POST' ? (req.body?.category_id || req.query?.category_id) : req.query?.category_id;

    const conditions = sql`WHERE status = 'published'`;

    if (rawIds) {
      const idsList = (Array.isArray(rawIds) ? rawIds : String(rawIds).split(','))
        .map((id: any) => parseInt(String(id), 10))
        .filter((id: number) => !isNaN(id));
      if (idsList.length === 0) return res.json([]);
      conditions.append(sql` AND id IN (${buildInClause(idsList)})`);
    } else if (rawSkus) {
      const skusList = (Array.isArray(rawSkus) ? rawSkus : String(rawSkus).split(','))
        .map((s: any) => sanitizeString(String(s).trim()))
        .filter(Boolean);
      if (skusList.length === 0) return res.json([]);
      conditions.append(sql` AND sku IN (${buildInClause(skusList)})`);
    } else {
      return res.json([]);
    }

    if (category_id) {
      const catId = parseInt(category_id, 10);
      if (!isNaN(catId)) {
        const parentId = Math.floor(catId / 100);
        conditions.append(sql`
          AND (
            category_id = ${catId}
            OR category_id IN (
              SELECT id FROM categories
              WHERE parent_id = ${catId}
                 OR parent_id IN (SELECT id FROM categories WHERE parent_id = ${catId})
            )
            OR category_id = ${parentId}
          )`);
      }
    }

    const productsRes = await db.execute(sql`
      SELECT * FROM products
      ${conditions}
      ORDER BY price ASC
    `);
    const products = productsRes.rows.map(mapProductToFrontend);
    return res.json(products);
  } catch (err: any) {
    console.error('[PRODUCTS BY SKUS ERROR]:', err);
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/catalog/indexnow
// Notifica instantáneamente a Bing, Yandex y motores IndexNow sobre URLs nuevas/actualizadas.
const indexNowLimiter = rateLimit({
  keyGenerator: (req: any) => ipKeyGenerator(req.clientIp || req.ip || 'unknown'),
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas peticiones a IndexNow. Inténtalo más tarde.' },
});

catalogRouter.post('/catalog/indexnow', indexNowLimiter, async (req, res) => {
  // Solo administradores: abierto, cualquiera podía mandar miles de URLs falsas de la tienda a Bing y Yandex.
  if (!(await requireAdminRole(req, res))) return;
  try {
    const rawUrls = req.body?.urls || req.body?.urlList || req.body?.url;
    if (!rawUrls) {
      return res.status(400).json({ error: 'Debes proporcionar al menos una URL en el campo "urls".' });
    }

    const urlsList = Array.isArray(rawUrls) ? rawUrls : [rawUrls];
    const result = await submitIndexNowUrls(urlsList);

    if (!result.ok) {
      return res.status(result.statusCode && result.statusCode >= 400 && result.statusCode < 500 ? result.statusCode : 502).json({
        success: false,
        error: result.error,
        submittedCount: 0,
      });
    }

    return res.json({
      success: true,
      submittedCount: result.submittedCount,
      statusCode: result.statusCode || 200,
    });
  } catch (err: any) {
    console.error('[INDEXNOW ROUTE ERROR]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

