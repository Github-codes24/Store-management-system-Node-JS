import StoreInventoryLog from '../models/storeInventoryLog.model.js';

const normalizeType = (t) => {
  const upper = String(t || '').toUpperCase();
  if (upper === 'MINUS') return 'MINUS';
  if (upper === 'RETURN') return 'RETURN';
  return 'ADD';
};

/**
 * Safely record a single store inventory movement (ADD / MINUS / RETURN).
 * Never throws so core billing/inventory flows are never interrupted.
 */
export const logInventoryMovement = async (entry) => {
  try {
    if (!entry || !entry.store || !entry.product) return null;
    const qty = Math.abs(Number(entry.quantity) || 0);
    if (qty <= 0) return null;
    const normalizedType = normalizeType(entry.type);

    return await StoreInventoryLog.create({
      store: entry.store,
      product: entry.product,
      productName: entry.productName || 'Unknown Product',
      barcode: entry.barcode || '',
      batchNumber: entry.batchNumber || '',
      type: normalizedType,
      reason: entry.reason || (normalizedType === 'MINUS' ? 'Stock Deducted' : normalizedType === 'RETURN' ? 'Bill Return' : 'Stock Added'),
      referenceId: entry.referenceId || '',
      quantity: qty,
      previousStock: Number(entry.previousStock) || 0,
      newStock: Number(entry.newStock) || 0,
      mrp: Number(entry.mrp) || 0,
      offlineSellingPrice: Number(entry.offlineSellingPrice) || 0,
      onlineSellingPrice: Number(entry.onlineSellingPrice) || 0,
      performedBy: entry.performedBy || 'System',
      performedByRole: entry.performedByRole || 'SYSTEM',
    });
  } catch (err) {
    console.error('[InventoryLogger] Failed to log movement:', err.message);
    return null;
  }
};

/**
 * Safely record multiple store inventory movements in bulk (e.g. multi-item bill).
 */
export const logInventoryMovementsBulk = async (entries = []) => {
  try {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const valid = entries
      .filter((e) => e && e.store && e.product && Math.abs(Number(e.quantity) || 0) > 0)
      .map((e) => {
        const normalizedType = normalizeType(e.type);
        return {
          store: e.store,
          product: e.product,
          productName: e.productName || 'Unknown Product',
          barcode: e.barcode || '',
          batchNumber: e.batchNumber || '',
          type: normalizedType,
          reason: e.reason || (normalizedType === 'MINUS' ? 'Stock Deducted' : normalizedType === 'RETURN' ? 'Bill Return' : 'Stock Added'),
        referenceId: e.referenceId || '',
        quantity: Math.abs(Number(e.quantity) || 0),
        previousStock: Number(e.previousStock) || 0,
        newStock: Number(e.newStock) || 0,
        mrp: Number(e.mrp) || 0,
        offlineSellingPrice: Number(e.offlineSellingPrice) || 0,
        onlineSellingPrice: Number(e.onlineSellingPrice) || 0,
          performedBy: e.performedBy || 'System',
          performedByRole: e.performedByRole || 'SYSTEM',
        };
      });

    if (valid.length === 0) return [];
    return await StoreInventoryLog.insertMany(valid, { ordered: false });
  } catch (err) {
    console.error('[InventoryLogger] Failed bulk log:', err.message);
    return [];
  }
};
