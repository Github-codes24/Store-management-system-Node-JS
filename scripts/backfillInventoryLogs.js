import mongoose from 'mongoose';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import StoreOrder from '../src/models/storeOrder.model.js';
import StoreProduct from '../src/models/storeProduct.model.js';
import StoreInventoryLog from '../src/models/storeInventoryLog.model.js';

dotenv.config();

const BACKUP_FILE =
  'C:/Users/ideal/.gemini/antigravity/brain/9bfaa0ec-3eec-471b-bfd1-8e295991d462/scratch/storeinventorylogs_backup.json';

async function run() {
  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI not found in .env');
  }

  await mongoose.connect(process.env.MONGO_URI);
  console.log('Connected to MongoDB:', mongoose.connection.name);

  // 1. Backup existing storeinventorylogs BEFORE doing anything
  const existingLogs = await StoreInventoryLog.find({}).lean();
  fs.mkdirSync(path.dirname(BACKUP_FILE), { recursive: true });
  fs.writeFileSync(BACKUP_FILE, JSON.stringify(existingLogs, null, 2), 'utf8');
  console.log(`Backup saved (${existingLogs.length} existing records) -> ${BACKUP_FILE}`);

  // Build deduplication sets & live movement tallies per product
  const existingOrderKeys = new Set();
  const existingOpeningProductIds = new Set();
  const liveAddByProduct = new Map();
  const liveMinusByProduct = new Map();
  const liveReturnByProduct = new Map();

  for (const l of existingLogs) {
    const pid = String(l.product);
    if (l.referenceId) {
      existingOrderKeys.add(`${l.type}|${l.referenceId}|${pid}`);
    }
    if (l.reason === 'Opening Stock (Previously Added)') {
      existingOpeningProductIds.add(pid);
    }
    if (l.type === 'ADD' && l.reason !== 'Opening Stock (Previously Added)') {
      liveAddByProduct.set(pid, (liveAddByProduct.get(pid) || 0) + (Number(l.quantity) || 0));
    } else if (l.type === 'MINUS') {
      liveMinusByProduct.set(pid, (liveMinusByProduct.get(pid) || 0) + (Number(l.quantity) || 0));
    } else if (l.type === 'RETURN') {
      liveReturnByProduct.set(pid, (liveReturnByProduct.get(pid) || 0) + (Number(l.quantity) || 0));
    }
  }

  // Load all non-deleted StoreProducts to resolve storeId/barcode/mrp when missing on order items
  const products = await StoreProduct.find({ isDeleted: { $ne: true } }).lean();
  const productMap = new Map();
  const productByNameMap = new Map();
  for (const p of products) {
    productMap.set(String(p._id), p);
    if (p.productName) {
      productByNameMap.set(`${String(p.storeId)}|${p.productName.trim().toLowerCase()}`, p);
    }
  }

  // 2. Collect historical MINUS & RETURN logs from StoreOrders
  const orders = await StoreOrder.find({ isDeleted: { $ne: true } })
    .select('orderId store bills returns createdAt updatedAt')
    .lean();

  console.log(`Loaded ${products.length} products and ${orders.length} orders.`);

  const historicalBilledByProduct = new Map();
  const historicalReturnedByProduct = new Map();
  const docsToInsert = [];

  for (const ord of orders) {
    const storeObjId = ord.store;
    if (!storeObjId) continue;

    // Bills -> MINUS
    if (Array.isArray(ord.bills)) {
      for (const bill of ord.bills) {
        if (!Array.isArray(bill.items)) continue;
        const saleType = (bill.saleType || '').toLowerCase();
        const billReason = saleType === 'online' ? 'Online Order (Historical)' : 'Offline Bill (Historical)';
        const billDate = bill.createdAt || ord.createdAt || new Date();

        for (const item of bill.items) {
          const qty = Math.abs(Number(item.quantity) || 0);
          if (qty <= 0) continue;

          let prod = item.product ? productMap.get(String(item.product)) : null;
          if (!prod && item.productName) {
            prod = productByNameMap.get(`${String(storeObjId)}|${item.productName.trim().toLowerCase()}`);
          }
          const prodId = prod ? prod._id : item.product;
          if (!prodId) continue;

          const pidStr = String(prodId);
          historicalBilledByProduct.set(pidStr, (historicalBilledByProduct.get(pidStr) || 0) + qty);

          const key = `MINUS|${ord.orderId}|${pidStr}`;
          if (existingOrderKeys.has(key)) continue;
          existingOrderKeys.add(key);

          docsToInsert.push({
            store: storeObjId,
            product: prodId,
            productName: item.productName || prod?.productName || 'Unknown Product',
            barcode: item.barcode || prod?.barcode || '',
            batchNumber: item.batch || prod?.batch || '',
            type: 'MINUS',
            reason: billReason,
            referenceId: ord.orderId || '',
            quantity: qty,
            previousStock: 0,
            newStock: 0,
            mrp: Number(item.mrp ?? prod?.mrp ?? 0),
            offlineSellingPrice: Number(item.sellingPrice ?? prod?.offlineSellingPrice ?? 0),
            onlineSellingPrice: Number(prod?.onlineSellingPrice ?? item.sellingPrice ?? 0),
            performedBy: bill.cashier || 'Store Staff',
            performedByRole: 'STORE_EMPLOYEE',
            createdAt: new Date(billDate),
            updatedAt: new Date(billDate),
          });
        }
      }
    }

    // Returns -> RETURN
    if (Array.isArray(ord.returns)) {
      for (const ret of ord.returns) {
        if (!Array.isArray(ret.items)) continue;
        const retDate = ret.createdAt || ord.updatedAt || ord.createdAt || new Date();

        for (const rItem of ret.items) {
          const qty = Math.abs(Number(rItem.quantity) || 0);
          if (qty <= 0) continue;

          let prod = rItem.product ? productMap.get(String(rItem.product)) : null;
          if (!prod && rItem.productName) {
            prod = productByNameMap.get(`${String(storeObjId)}|${rItem.productName.trim().toLowerCase()}`);
          }
          const prodId = prod ? prod._id : rItem.product;
          if (!prodId) continue;

          const pidStr = String(prodId);
          historicalReturnedByProduct.set(pidStr, (historicalReturnedByProduct.get(pidStr) || 0) + qty);

          const key = `RETURN|${ord.orderId}|${pidStr}`;
          if (existingOrderKeys.has(key)) continue;
          existingOrderKeys.add(key);

          docsToInsert.push({
            store: storeObjId,
            product: prodId,
            productName: rItem.productName || prod?.productName || 'Unknown Product',
            barcode: rItem.barcode || prod?.barcode || '',
            batchNumber: rItem.batch || prod?.batch || '',
            type: 'RETURN',
            reason: `Bill Return (${rItem.reason || 'Historical'})`,
            referenceId: ord.orderId || '',
            quantity: qty,
            previousStock: 0,
            newStock: 0,
            mrp: Number(prod?.mrp ?? 0),
            offlineSellingPrice: Number(rItem.sellingPrice ?? prod?.offlineSellingPrice ?? 0),
            onlineSellingPrice: Number(prod?.onlineSellingPrice ?? 0),
            performedBy: ret.processedBy || 'Store Staff',
            performedByRole: 'STORE_EMPLOYEE',
            createdAt: new Date(retDate),
            updatedAt: new Date(retDate),
          });
        }
      }
    }
  }

  // 3. Collect Opening Stock (Previously Added) for each StoreProduct
  for (const prod of products) {
    const pidStr = String(prod._id);
    if (existingOpeningProductIds.has(pidStr) || !prod.storeId) continue;

    const currentStock = Number(prod.stockQuantity) || 0;
    const totalBilled = historicalBilledByProduct.get(pidStr) || 0;
    const totalReturned = historicalReturnedByProduct.get(pidStr) || 0;
    const liveAdded = liveAddByProduct.get(pidStr) || 0;

    // Opening = current + billed - returned - liveAddedToday
    const openingQty = Math.max(0, currentStock + totalBilled - totalReturned - liveAdded);
    if (openingQty <= 0) continue;

    const prodDate = prod.createdAt ? new Date(prod.createdAt) : new Date();
    const firstBatch =
      prod.batch ||
      (Array.isArray(prod.batches) && prod.batches.length > 0 ? prod.batches[0].batchNumber : '') ||
      '';

    docsToInsert.push({
      store: prod.storeId,
      product: prod._id,
      productName: prod.productName || 'Unknown Product',
      barcode: prod.barcode || '',
      batchNumber: firstBatch,
      type: 'ADD',
      reason: 'Opening Stock (Previously Added)',
      referenceId: '',
      quantity: openingQty,
      previousStock: 0,
      newStock: openingQty,
      mrp: Number(prod.mrp || 0),
      offlineSellingPrice: Number(prod.offlineSellingPrice || 0),
      onlineSellingPrice: Number(prod.onlineSellingPrice || 0),
      performedBy: 'System (Backfill)',
      performedByRole: 'SYSTEM',
      createdAt: prodDate,
      updatedAt: prodDate,
    });
  }

  console.log(`Prepared ${docsToInsert.length} historical log records to insert.`);

  // Insert in chunks of 2000 using raw collection to preserve original createdAt timestamps
  const CHUNK_SIZE = 2000;
  let insertedTotal = 0;
  for (let i = 0; i < docsToInsert.length; i += CHUNK_SIZE) {
    const chunk = docsToInsert.slice(i, i + CHUNK_SIZE);
    const res = await StoreInventoryLog.collection.insertMany(chunk, { ordered: false });
    insertedTotal += res.insertedCount || chunk.length;
  }

  const finalCount = await StoreInventoryLog.countDocuments({});
  console.log(`Backfill complete! Inserted: ${insertedTotal}. Total storeinventorylogs now: ${finalCount}`);

  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
