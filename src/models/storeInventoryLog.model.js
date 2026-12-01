import mongoose from 'mongoose';

const storeInventoryLogSchema = new mongoose.Schema(
  {
    store: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Store',
      required: true,
      index: true,
    },
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StoreProduct',
      required: true,
      index: true,
    },
    productName: {
      type: String,
      required: true,
      trim: true,
    },
    barcode: {
      type: String,
      trim: true,
      default: '',
    },
    batchNumber: {
      type: String,
      trim: true,
      default: '',
    },
    type: {
      type: String,
      enum: ['ADD', 'MINUS', 'RETURN'],
      required: true,
      index: true,
    },
    reason: {
      type: String,
      trim: true,
      default: 'Stock Updated',
    },
    referenceId: {
      type: String,
      trim: true,
      default: '',
    },
    quantity: {
      type: Number,
      required: true,
      min: 0,
    },
    previousStock: {
      type: Number,
      default: 0,
    },
    newStock: {
      type: Number,
      default: 0,
    },
    mrp: {
      type: Number,
      default: 0,
    },
    offlineSellingPrice: {
      type: Number,
      default: 0,
    },
    onlineSellingPrice: {
      type: Number,
      default: 0,
    },
    performedBy: {
      type: String,
      trim: true,
      default: 'System',
    },
    performedByRole: {
      type: String,
      enum: ['STORE_EMPLOYEE', 'ADMIN', 'CUSTOMER', 'SYSTEM'],
      default: 'SYSTEM',
    },
  },
  {
    timestamps: true,
  }
);

storeInventoryLogSchema.index({ store: 1, createdAt: -1 });
storeInventoryLogSchema.index({ store: 1, type: 1, createdAt: -1 });
storeInventoryLogSchema.index({ store: 1, product: 1, createdAt: -1 });

const StoreInventoryLog = mongoose.model('StoreInventoryLog', storeInventoryLogSchema);

export default StoreInventoryLog;
