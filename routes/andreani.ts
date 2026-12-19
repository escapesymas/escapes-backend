import { Router } from 'express';
import { requireAdminRole, requireAgent } from '../lib/agent-auth.js';
import {
  saveAndreaniSession,
  getLiveAndreaniStock,
} from '../lib/andreani-service.js';

export const andreaniRouter = Router();


/**
 * POST /api/admin/andreani/session
 * Actualiza la cookie de sesión y fecha de expiración desde el panel de control.
 */
andreaniRouter.post('/admin/andreani/session', requireAdminRole, async (req: any, res: any) => {
  try {
    const { cookie, expiresAt, userAgent } = req.body;
    if (!cookie || typeof cookie !== 'string') {
      return res.status(400).json({ error: 'La cookie es obligatoria' });
    }

    // Si no se indica fecha, por defecto sumamos 10 días desde ahora
    const calculatedExpiresAt =
      expiresAt && !isNaN(new Date(expiresAt).getTime())
        ? new Date(expiresAt).toISOString()
        : new Date(Date.now() + 10 * 86400 * 1000).toISOString();

    const saved = await saveAndreaniSession({
      cookie,
      expiresAt: calculatedExpiresAt,
      userAgent,
      lastRemindedAt: null, // Resetear avisos anteriores para el nuevo ciclo
      lastCheckStatus: 'updated_manually',
      lastCheckedAt: new Date().toISOString(),
    });

    return res.json({
      success: true,
      message: 'Sesión de Andreani MHS actualizada correctamente.',
      expiresAt: saved.expiresAt,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Error al guardar sesión' });
  }
});

/**
 * GET /api/andreani/stock/:ref
 * Consulta el stock real de un producto por su referencia de fabricante o SKU.
 */
andreaniRouter.get('/andreani/stock/:ref', async (req: any, res: any) => {
  try {
    const ref = String(req.params.ref || '').trim();
    if (!ref) {
      return res.status(400).json({ error: 'Referencia requerida' });
    }

    const stock = await getLiveAndreaniStock(ref);
    if (!stock) {
      return res.status(404).json({
        found: false,
        reference: ref,
        message: 'No se encontró el producto o el servicio de stock no respondió',
      });
    }

    return res.json({
      found: true,
      reference: stock.reference,
      name: stock.name,
      stock: stock.quantity,
      inStock: stock.inStock,
      allowOosp: stock.allowOosp,
      priceNet: stock.priceTaxExc,
      pricePvp: stock.priceAmount,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Error al consultar stock' });
  }
});

