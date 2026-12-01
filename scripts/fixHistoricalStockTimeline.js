import mongoose from 'mongoose';
import dotenv from 'dotenv';
import StoreProduct from '../src/models/storeProduct.model.js';
import StoreInventoryLog from '../src/models/storeInventoryLog.model.js';

dotenv.config();

async function run() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log('Connected to MongoDB:', mongoose.connection.name);

  const products = await StoreProduct.find({}).select('_id stockQuantity').lean();
  const stockMap = new Map(products.map((p) => [String(p._id), Number(p.stockQuantity) || 0]));

  // Fetch all logs sorted newest-first per product
  const logs = await StoreInventoryLog.find({})
    .select('_id product type quantity previousStock newStock reason createdAt')
    .sort({ product: 1, createdAt: -1, _id: -1 })
    .lean();

  console.log(`Loaded ${logs.length} logs across ${products.length} products.`);

  const bulkOps = [];
  let currentProdId = null;
  let runningAfter = 0;

  for (const log of logs) {
    const pid = String(log.product);
    if (pid !== currentProdId) {
      currentProdId = pid;
      runningAfter = stockMap.get(pid) ?? 0;
    }

    const qty = Math.abs(Number(log.quantity) || 0);
    const isZeroZero = (Number(log.previousStock) || 0) === 0 && (Number(log.newStock) || 0) === 0;

    if (!isZeroZero) {
      // Live log already has real previousStock -> newStock
      runningAfter = Number(log.previousStock) || 0;
      continue;
    }

    // Backfilled historical row with 0 -> 0: compute from runningAfter
    const newStock = Math.max(0, runningAfter);
    const prevStock =
      log.type === 'MINUS'
        ? newStock + qty
        : Math.max(0, newStock - qty);

    runningAfter = prevStock;

    bulkOps.push({
      updateOne: {
        filter: { _id: log._id },
        update: { $set: { previousStock: prevStock, newStock } },
      },
    });
  }

  console.log(`Prepared ${bulkOps.length} timeline updates.`);

  const CHUNK_SIZE = 2000;
  let modified = 0;
  for (let i = 0; i < bulkOps.length; i += CHUNK_SIZE) {
    const res = await StoreInventoryLog.collection.bulkWrite(bulkOps.slice(i, i + CHUNK_SIZE), {
      ordered: false,
    });
    modified += res.modifiedCount || 0;
  }

  console.log(`Timeline fix complete! Updated ${modified} historical log entries.`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('Timeline fix failed:', err);
  process.exit(1);
});
