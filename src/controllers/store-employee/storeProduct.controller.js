import mongoose from 'mongoose';
import StoreProduct from '../../models/storeProduct.model.js';
import AdminProduct from '../../models/adminProduct.model.js';
import Attribute from '../../models/attribute.model.js';
import ProductType from '../../models/productType.model.js';
import Category from '../../models/category.model.js';
import Subcategory from '../../models/subcategory.model.js';
import Brand from '../../models/brand.model.js';
import Unit from '../../models/unit.model.js';
import { badRequest, conflict, notFound } from '../../utils/api-error.js';
import { successResponse } from '../../utils/api-response.js';
import { generateBarcode, generateBarcodeSvg, generateBarcodePdfBuffer } from '../../utils/barcode.util.js';
import { getPagination } from '../../utils/pagination.js';
import { processUploadedFile } from '../../utils/file-upload.js';
import { parseFlexibleDate } from '../../utils/date.util.js';
import { parseExpiryAlertDays } from '../../utils/expiryAlert.util.js';
import { buildExpiringAndLowStockPipeline } from '../../utils/productStockSort.util.js';
import { getActiveProductPricingMap } from '../../utils/offerHelper.js';
import { logInventoryMovement } from '../../utils/inventoryLogger.util.js';
import ExcelJS from 'exceljs';

/**
 * Computes badge text and code for a store product record
 */
export const computeStockStatus = (product) => {
  if (product.status === 'inactive') {
    return { statusText: 'Inactive', statusCode: 'inactive' };
  }

  const stock = Number(product.stockQuantity) || 0;
  if (stock === 0) {
    return { statusText: 'Sold', statusCode: 'out_of_stock' };
  }

  const now = new Date();
  const alertDays = Number(product.expiryAlert) > 0 ? Number(product.expiryAlert) : 30;
  const alertCutoff = new Date(now.getTime() + alertDays * 24 * 60 * 60 * 1000);
  if (product.expiryDate && new Date(product.expiryDate) <= alertCutoff) {
    return { statusText: 'Near Expiry', statusCode: 'near_expiry' };
  }

  const minAlert = Number(product.alertQuantity || product.minStockAlert) || 0;
  const reorder = Number(product.reorderPoint) || 0;
  const threshold = minAlert > 0 ? minAlert : reorder;

  if (threshold > 0 && stock <= threshold) {
    return { statusText: 'Low Stock', statusCode: 'low_stock' };
  }

  return { statusText: 'Active', statusCode: 'active' };
};

/**
 * Helper to safely convert 24-char hex string to mongoose ObjectId
 */
const toObjectId = (val) => {
  if (!val) return null;
  if (val instanceof mongoose.Types.ObjectId) return val;
  if (typeof val === 'string' && mongoose.Types.ObjectId.isValid(val) && val.length === 24) {
    return new mongoose.Types.ObjectId(val);
  }
  return val;
};

/**
 * Resolves filter parameter:
 * - If valid 24-char ObjectId string, casts to new mongoose.Types.ObjectId
 * - If name string, looks up document in Model and returns its ObjectId
 */
const resolveFilterObjectId = async (Model, val) => {
  if (!val || val === 'all' || (typeof val === 'string' && (val.toLowerCase() === 'all' || val.startsWith('All ')))) {
    return undefined;
  }
  if (val instanceof mongoose.Types.ObjectId) return val;
  if (typeof val === 'string' && mongoose.Types.ObjectId.isValid(val) && val.length === 24) {
    return new mongoose.Types.ObjectId(val);
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const doc = await Model.findOne({ name: new RegExp(`^${val.trim()}$`, 'i'), isDeleted: { $ne: true } }).select('_id');
    if (doc) return doc._id;
  }
  return undefined;
};

/**
 * Helper to build Mongoose filter query with proper ObjectId casting for Aggregation pipelines
 */
const buildStoreProductFilter = async (queryParams, storeId = null) => {
  const { search, productType, category, subcategory, brand, status, stockStatus } = queryParams;

  const filter = { isDeleted: false };

  if (storeId) {
    // Optionally scope by store with proper ObjectId casting
    const sId = toObjectId(storeId);
    filter.$or = [{ storeId: sId }, { storeId: null }];
  }

  const [resPt, resCat, resSubcat, resBrand] = await Promise.all([
    resolveFilterObjectId(ProductType, productType),
    resolveFilterObjectId(Category, category),
    resolveFilterObjectId(Subcategory, subcategory),
    resolveFilterObjectId(Brand, brand),
  ]);

  if (resPt) filter.productType = resPt;
  if (resCat) filter.category = resCat;
  if (resSubcat) filter.subcategory = resSubcat;
  if (resBrand) filter.brand = resBrand;

  if (search && search.trim() !== '') {
    const escapedSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchRegex = new RegExp(escapedSearch, 'i');
    const searchConditions = [
      { productName: searchRegex },
      { barcode: searchRegex },
      { hsnCode: searchRegex },
      { batch: searchRegex },
      { 'batches.batchNumber': searchRegex },
    ];
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, { $or: searchConditions }];
      delete filter.$or;
    } else {
      filter.$or = searchConditions;
    }
  }

  const now = new Date();

  // Helper to safely append $expr conditions without overwriting existing filter properties
  const addExprCondition = (expr) => {
    if (filter.$and) {
      filter.$and.push({ $expr: expr });
    } else if (filter.$expr) {
      filter.$and = [{ $expr: filter.$expr }, { $expr: expr }];
      delete filter.$expr;
    } else {
      filter.$expr = expr;
    }
  };

  const cleanStr = (val) => {
    if (Array.isArray(val)) val = val[val.length - 1];
    if (typeof val === 'string') return val.trim();
    if (val !== null && val !== undefined) return String(val).trim();
    return '';
  };

  const rawStatus = cleanStr(status);
  let resolvedStockStatus = cleanStr(stockStatus);

  // 1. Product Status Filter (Toggle: Active / Inactive)
  if (rawStatus && rawStatus.toLowerCase() !== 'all' && rawStatus !== 'All Status' && rawStatus !== 'All Statuses') {
    const normalizedStatus = rawStatus.toLowerCase();
    if (normalizedStatus === 'active') {
      filter.status = 'active';
    } else if (normalizedStatus === 'inactive') {
      filter.status = 'inactive';
    } else if (!resolvedStockStatus || resolvedStockStatus.toLowerCase() === 'all' || resolvedStockStatus === 'All Stock Status') {
      // Backward compatibility: if a stock status was passed in status
      resolvedStockStatus = rawStatus;
    }
  }

  // 2. Stock Health Status Filter (In Stock, Low Stock, Near Expiry, Out of Stock)
  if (resolvedStockStatus && resolvedStockStatus.toLowerCase() !== 'all' && resolvedStockStatus !== 'All Stock Status' && resolvedStockStatus !== 'All Stock') {
    const normalizedStock = resolvedStockStatus.toLowerCase();
    switch (normalizedStock) {
      case 'in_stock':
      case 'in stock':
      case 'active':
        filter.stockQuantity = { $gt: 0 };
        // Healthy stock: greater than alert threshold AND not near expiry
        addExprCondition({
          $and: [
            {
              $gt: [
                '$stockQuantity',
                {
                  $cond: [
                    { $gt: ['$alertQuantity', 0] },
                    '$alertQuantity',
                    {
                      $cond: [
                        { $gt: ['$minStockAlert', 0] },
                        '$minStockAlert',
                        { $cond: [{ $gt: ['$reorderPoint', 0] }, '$reorderPoint', 0] }
                      ]
                    }
                  ]
                }
              ]
            },
            {
              $or: [
                { $eq: ['$expiryDate', null] },
                {
                  $gt: [
                    '$expiryDate',
                    {
                      $add: [
                        now,
                        {
                          $multiply: [
                            {
                              $cond: [
                                {
                                  $and: [
                                    { $ne: ['$expiryAlert', null] },
                                    { $ne: [{ $type: '$expiryAlert' }, 'missing'] },
                                    { $gt: ['$expiryAlert', 0] },
                                  ],
                                },
                                '$expiryAlert',
                                30,
                              ],
                            },
                            86400000,
                          ],
                        },
                      ],
                    },
                  ],
                },
              ]
            }
          ]
        });
        break;

      case 'low_stock':
      case 'low stock':
        filter.stockQuantity = { $gt: 0 };
        addExprCondition({
          $lte: [
            '$stockQuantity',
            {
              $cond: [
                { $gt: ['$alertQuantity', 0] },
                '$alertQuantity',
                {
                  $cond: [
                    { $gt: ['$minStockAlert', 0] },
                    '$minStockAlert',
                    { $cond: [{ $gt: ['$reorderPoint', 0] }, '$reorderPoint', 0] }
                  ]
                }
              ]
            }
          ]
        });
        break;

      case 'near_expiry':
      case 'near expiry':
        filter.expiryDate = { $ne: null };
        addExprCondition({
          $lte: [
            '$expiryDate',
            {
              $add: [
                now,
                {
                  $multiply: [
                    {
                      $cond: [
                        {
                          $and: [
                            { $ne: ['$expiryAlert', null] },
                            { $ne: [{ $type: '$expiryAlert' }, 'missing'] },
                            { $gt: ['$expiryAlert', 0] },
                          ],
                        },
                        '$expiryAlert',
                        30,
                      ],
                    },
                    86400000,
                  ],
                },
              ],
            },
          ],
        });
        break;

      case 'sold':
      case 'out_of_stock':
      case 'out of stock':
        filter.stockQuantity = 0;
        break;

      default:
        break;
    }
  }

  return filter;
};

/**
 * GET Store Products List
 */
export const getStoreProducts = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      search,
      productType,
      category,
      subcategory,
      brand,
      status = 'all',
      stockStatus = 'all',
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = req.query;

    const storeId = req.storeEmployee?.storeId?._id || req.storeEmployee?.storeId || null;
    const filter = await buildStoreProductFilter(
      { search, productType, category, subcategory, brand, status, stockStatus },
      storeId
    );

    const countRes = await StoreProduct.aggregate([{ $match: filter }, { $count: 'total' }]);
    const total = countRes[0]?.total || 0;
    const pagination = getPagination({ page, limit, total });

    const pipeline = buildExpiringAndLowStockPipeline({
      filter,
      pagination,
      sortBy,
      sortOrder,
    });

    const sortedIds = await StoreProduct.aggregate(pipeline);
    const idList = sortedIds.map((item) => item._id);

    const docs = await StoreProduct.find({ _id: { $in: idList } })
      .populate('productType', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('brand', 'name')
      .populate('unit', 'name shortName');

    const docMap = new Map(docs.map((d) => [d._id.toString(), d]));
    const products = idList.map((id) => docMap.get(id.toString())).filter(Boolean);

    const referer = req.headers?.referer || req.headers?.referrer || '';
    const isBillingPage = Boolean(
      (referer && referer.includes('/billing')) ||
      req.query.source === 'billing' ||
      req.query.forBilling === 'true' ||
      ((Number(req.query.limit) === 30 || Number(req.query.limit) === 100) && req.query.page === undefined)
    );

    const activePricingMap = await getActiveProductPricingMap(storeId);

    const stockItems = products.map((product, index) => {
      const { statusText, statusCode } = computeStockStatus(product);
      const unitShortName = product.unit?.shortName || product.unit?.name || 'pc';
      const brandName = product.brand?.name || '—';
      const promoInfo = activePricingMap.get(String(product._id));
      const hasOffer = Boolean(promoInfo && promoInfo.updatedSellingPrice !== undefined && Number(promoInfo.updatedSellingPrice) > 0);
      const promotionalSellingPrice = hasOffer ? Number(promoInfo.updatedSellingPrice) : null;
      const effectiveOfflineSp = (isBillingPage && hasOffer) ? promotionalSellingPrice : product.offlineSellingPrice;
      const effectiveOnlineSp = (isBillingPage && hasOffer) ? promotionalSellingPrice : product.onlineSellingPrice;
      const offerTag = (hasOffer && promoInfo.offerName) ? `(Offer: ${promoInfo.offerName})` : '';

      const baseBatch = product.batch || (Array.isArray(product.batches) && product.batches.length > 0 ? product.batches[0].batchNumber : '');
      const effectiveBatch = (isBillingPage && hasOffer && offerTag)
        ? (baseBatch ? `${baseBatch} ${offerTag}` : `Default Batch ${offerTag}`)
        : (baseBatch || (Array.isArray(product.batches) && product.batches.length > 0 ? product.batches[0].batchNumber : ''));

      return {
        _id: product._id,
        id: product._id,
        srNo: pagination.skip + index + 1,
        productName: product.productName,
        productImage: product.productImage,
        barcode: product.barcode,
        brand: product.brand,
        brandName,
        productType: product.productType,
        category: product.category,
        categoryId: product.category?._id || product.category || null,
        categoryName: product.category?.name || '',
        subcategory: product.subcategory,
        batchType: product.batchType,
        batch: effectiveBatch,
        batches: Array.isArray(product.batches)
          ? product.batches
              .filter((b) => (Number(b.stockQuantity) || 0) > 0)
              .map((b) => {
                const bObj = b.toObject ? b.toObject() : b;
                const batchMrp = (bObj.mrp !== undefined && bObj.mrp !== null && Number(bObj.mrp) > 0)
                  ? Number(bObj.mrp)
                  : (Number(product.mrp) || 0);
                const batchExpiry = bObj.expiryDate || product.expiryDate || null;
                const batchMfg = bObj.manufactureDate || product.manufactureDate || null;
                return {
                  ...bObj,
                  stockQuantity: Number(bObj.stockQuantity) || 0,
                  batchNumber: (isBillingPage && hasOffer && offerTag)
                    ? `${bObj.batchNumber} ${offerTag}`
                    : bObj.batchNumber,
                  mrp: batchMrp,
                  expiryDate: batchExpiry,
                  manufactureDate: batchMfg,
                  originalSellingPrice: bObj.offlineSellingPrice || product.offlineSellingPrice,
                  offlineSellingPrice: (isBillingPage && hasOffer) ? promotionalSellingPrice : (bObj.offlineSellingPrice || product.offlineSellingPrice),
                  onlineSellingPrice: (isBillingPage && hasOffer) ? promotionalSellingPrice : (bObj.onlineSellingPrice || product.onlineSellingPrice),
                  sellingPrice: (isBillingPage && hasOffer) ? promotionalSellingPrice : (bObj.offlineSellingPrice || product.offlineSellingPrice),
                };
              })
          : [],
        unit: product.unit,
        unitShortName,
        piece: product.piece,
        mrp: product.mrp,
        onlineSellingPrice: effectiveOnlineSp,
        offlineSellingPrice: effectiveOfflineSp,
        sellingPrice: effectiveOfflineSp,
        originalSellingPrice: product.offlineSellingPrice,
        catalogSellingPrice: product.offlineSellingPrice,
        promotionalSellingPrice,
        offerSellingPrice: promotionalSellingPrice,
        updatedSellingPrice: promotionalSellingPrice,
        offerPrice: promotionalSellingPrice,
        specialPrice: promotionalSellingPrice,
        offerSP: promotionalSellingPrice,
        offerName: hasOffer ? promoInfo.offerName : null,
        offerValidFrom: hasOffer ? promoInfo.validFrom : null,
        offerValidTo: hasOffer ? promoInfo.validTo : null,
        hasActiveOffer: hasOffer,
        activeOffer: hasOffer
          ? {
              offerId: promoInfo.offerId,
              id: promoInfo.offerId,
              _id: promoInfo.offerId,
              name: promoInfo.offerName,
              offerName: promoInfo.offerName,
              updatedSellingPrice: promoInfo.updatedSellingPrice,
              offerPrice: promoInfo.updatedSellingPrice,
              promotionalSellingPrice: promoInfo.updatedSellingPrice,
              discountType: promoInfo.discountType,
              discountValue: promoInfo.discountValue,
              validFrom: promoInfo.validFrom,
              validTo: promoInfo.validTo,
            }
          : null,
        purchasePrice: product.purchasePrice,
        stockQuantity: product.stockQuantity,
        stockDisplay: `${product.stockQuantity} ${unitShortName}`,
        minStockAlert: product.minStockAlert,
        alertQuantity: product.alertQuantity,
        manufactureDate: product.manufactureDate,
        expiryDate: product.expiryDate,
        expiryAlert: product.expiryAlert ?? 30,
        attributes: product.attributes || [],
        status: product.status,
        stockStatus: statusText,
        stockStatusCode: statusCode,
        createdAt: product.createdAt,
        updatedAt: product.updatedAt,
      };
    });

    return res.status(200).json(
      successResponse({
        message: 'Store products retrieved successfully',
        data: stockItems,
        products: stockItems,
        pagination,
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * GET Store Product By ID
 */
export const getStoreProductById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const productDoc = await StoreProduct.findOne({ _id: id, isDeleted: false })
      .populate('productType', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('brand', 'name')
      .populate('unit', 'name shortName')
      .populate('attributes.attributeId');

    if (!productDoc) {
      throw notFound('Store product record not found');
    }

    const referer = req.headers?.referer || req.headers?.referrer || '';
    const isBillingPage = Boolean(
      (referer && referer.includes('/billing')) ||
      req.query.source === 'billing' ||
      req.query.forBilling === 'true' ||
      (!referer.includes('/inventory') && !referer.includes('/product-inventory'))
    );

    const product = productDoc.toObject();
    if (Array.isArray(product.batches)) {
      if (isBillingPage) {
        product.batches = product.batches.filter((b) => (Number(b.stockQuantity) || 0) > 0);
      }
    }

    // If product has stock but empty batches array, synthesize primary batch so edit & billing recognize existing stock
    if ((!Array.isArray(product.batches) || product.batches.length === 0) && Number(product.stockQuantity) > 0) {
      const initialBatchCode = product.batch || (product.createdAt ? `B${new Date(product.createdAt).toISOString().slice(2, 10).replace(/-/g, '')}A` : `B${new Date().toISOString().slice(2, 10).replace(/-/g, '')}A`);
      product.batches = [
        {
          batchNumber: initialBatchCode,
          stockQuantity: Number(product.stockQuantity) || 0,
          mrp: product.mrp || 0,
          purchasePrice: product.purchasePrice || 0,
          offlineSellingPrice: product.offlineSellingPrice || 0,
          onlineSellingPrice: product.onlineSellingPrice || 0,
          manufactureDate: product.manufactureDate || null,
          expiryDate: product.expiryDate || null,
          expiryAlert: product.expiryAlert || 30,
        }
      ];
      if (!product.batch) product.batch = initialBatchCode;
    }

    const { statusText, statusCode } = computeStockStatus(product);
    const unitShortName = product.unit?.shortName || product.unit?.name || 'pc';

    const storeId = req.storeEmployee?.storeId?._id || req.storeEmployee?.storeId || null;
    const activePricingMap = await getActiveProductPricingMap(storeId);
    const promoInfo = activePricingMap.get(String(product._id));
    const hasOffer = Boolean(promoInfo && promoInfo.updatedSellingPrice !== undefined && Number(promoInfo.updatedSellingPrice) > 0);
    const promotionalSellingPrice = hasOffer ? Number(promoInfo.updatedSellingPrice) : null;
    product.promotionalSellingPrice = promotionalSellingPrice;
    product.offerSellingPrice = promotionalSellingPrice;
    product.updatedSellingPrice = promotionalSellingPrice;
    product.offerPrice = promotionalSellingPrice;
    product.specialPrice = promotionalSellingPrice;
    product.offerSP = promotionalSellingPrice;
    product.offerName = hasOffer ? promoInfo.offerName : null;
    product.offerValidFrom = hasOffer ? promoInfo.validFrom : null;
    product.offerValidTo = hasOffer ? promoInfo.validTo : null;
    product.hasActiveOffer = hasOffer;
    product.activeOffer = hasOffer
      ? {
          offerId: promoInfo.offerId,
          id: promoInfo.offerId,
          _id: promoInfo.offerId,
          name: promoInfo.offerName,
          offerName: promoInfo.offerName,
          updatedSellingPrice: promoInfo.updatedSellingPrice,
          offerPrice: promoInfo.updatedSellingPrice,
          promotionalSellingPrice: promoInfo.updatedSellingPrice,
          discountType: promoInfo.discountType,
          discountValue: promoInfo.discountValue,
          validFrom: promoInfo.validFrom,
          validTo: promoInfo.validTo,
        }
      : null;

    if (isBillingPage && hasOffer && promotionalSellingPrice > 0) {
      const offerTag = promoInfo.offerName ? `(Offer: ${promoInfo.offerName})` : '';
      if (offerTag) {
        product.batch = product.batch ? `${product.batch} ${offerTag}` : `Default Batch ${offerTag}`;
      }
      product.originalSellingPrice = product.offlineSellingPrice;
      product.catalogSellingPrice = product.offlineSellingPrice;
      product.offlineSellingPrice = promotionalSellingPrice;
      product.sellingPrice = promotionalSellingPrice;
      if (Array.isArray(product.batches)) {
        product.batches = product.batches.map((b) => {
          const bObj = b.toObject ? b.toObject() : b;
          return {
            ...bObj,
            stockQuantity: Number(bObj.stockQuantity) || 0,
            batchNumber: offerTag ? `${bObj.batchNumber} ${offerTag}` : bObj.batchNumber,
            originalSellingPrice: bObj.offlineSellingPrice || product.originalSellingPrice,
            offlineSellingPrice: promotionalSellingPrice,
            sellingPrice: promotionalSellingPrice,
          };
        });
      }
    }

    return res.status(200).json(
      successResponse({
        message: 'Store product details retrieved successfully',
        data: {
          product,
          batches: product.batches || [],
          activeBatchNumber: product.batch || (product.batches && product.batches.length > 0 ? product.batches[0].batchNumber : '—'),
          stockStatus: statusText,
          stockStatusCode: statusCode,
          unitShortName,
        },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * CREATE Store Product / ADD Stock
 * Accepts barcode from frontend or auto-generates if empty.
 * If active product with same barcode already exists in store, increases inventory.
 */
export const createStoreProduct = async (req, res, next) => {
  try {
    let {
      barcode,
      productImage,
      productName,
      productType,
      category,
      subcategory,
      brand,
      batchType,
      batch,
      unit,
      piece,
      stockQuantity,
      alertQuantity,
      minStockAlert,
      mrp,
      offlineSellingPrice,
      onlineSellingPrice,
      purchasePrice,
      manufactureDate,
      expiryDate,
      hsnCode,
      attributes,
      status,
    } = req.body;

    const cleanProductName = String(productName !== undefined && productName !== null ? productName : '').trim();
    if (!cleanProductName) {
      throw badRequest('Product name is required');
    }
    if (!productType) throw badRequest('Product type is required');
    if (!category) throw badRequest('Category is required');
    if (!subcategory) throw badRequest('Subcategory is required');
    if (!brand) throw badRequest('Brand is required');
    if (!unit) throw badRequest('Unit is required');

    const storeId = req.storeEmployee?.storeId?._id || req.storeEmployee?.storeId || null;
    const createdBy = req.storeEmployee?._id || null;
    const incomingQty = Number(stockQuantity) || 0;
    const alertQty = Number(alertQuantity !== undefined ? alertQuantity : minStockAlert) || 0;

    const rawMfg =
      manufactureDate ??
      req.body.manufacturingDate ??
      req.body.mfgDate ??
      req.body.manufacture_date;
    const rawExp =
      expiryDate ??
      req.body.expiringDate ??
      req.body.expDate ??
      req.body.expiry_date;
    const rawExpiryAlert =
      req.body.expiryAlert ??
      req.body.expiryAlertDays ??
      req.body.expiry_alert;

    const parsedExpiryDate = parseFlexibleDate(rawExp);
    const parsedManufactureDate = parseFlexibleDate(rawMfg);
    const parsedExpiryAlert = parseExpiryAlertDays(rawExpiryAlert);

    // Process image
    const imageUrl = await processUploadedFile(req.file, productImage, req);

    // Parse attributes if string
    let parsedAttributes = attributes;
    if (typeof attributes === 'string') {
      try {
        parsedAttributes = JSON.parse(attributes);
      } catch (_e) {
        parsedAttributes = [];
      }
    }

    // Barcode resolution
    let finalBarcode = barcode !== undefined && barcode !== null ? String(barcode).trim() : '';
    const resolvedBatchCode = (batch || req.body?.newBatchCode || '').trim();

    if (finalBarcode !== '') {
      // Check if product with this barcode already exists in this store
      const existingProduct = await StoreProduct.findOne({
        barcode: finalBarcode,
        isDeleted: false,
        ...(storeId ? { storeId } : {}),
      });

      if (existingProduct) {
        // Update/increase inventory for existing product
        if (cleanProductName) existingProduct.productName = cleanProductName;
        if (productType) existingProduct.productType = productType;
        if (category) existingProduct.category = category;
        if (subcategory) existingProduct.subcategory = subcategory;
        if (brand) existingProduct.brand = brand;
        if (unit) existingProduct.unit = unit;
        if (piece !== undefined) existingProduct.piece = (!isNaN(Number(piece)) && Number(piece) >= 0) ? Number(piece) : existingProduct.piece;
        if (alertQty > 0) {
          existingProduct.alertQuantity = alertQty;
          existingProduct.minStockAlert = alertQty;
        }
        if (mrp !== undefined && !isNaN(Number(mrp))) existingProduct.mrp = Number(mrp);
        if (offlineSellingPrice !== undefined && !isNaN(Number(offlineSellingPrice))) existingProduct.offlineSellingPrice = Number(offlineSellingPrice);
        if (onlineSellingPrice !== undefined && !isNaN(Number(onlineSellingPrice))) existingProduct.onlineSellingPrice = Number(onlineSellingPrice);
        if (purchasePrice !== undefined && !isNaN(Number(purchasePrice))) existingProduct.purchasePrice = Number(purchasePrice);
        if (manufactureDate !== undefined) existingProduct.manufactureDate = parsedManufactureDate;
        if (expiryDate !== undefined) existingProduct.expiryDate = parsedExpiryDate;
        if (rawExpiryAlert !== undefined) existingProduct.expiryAlert = parsedExpiryAlert;
        if (hsnCode) existingProduct.hsnCode = String(hsnCode).trim();
        if (imageUrl) existingProduct.productImage = imageUrl;
        if (Array.isArray(parsedAttributes) && parsedAttributes.length > 0) {
          existingProduct.attributes = parsedAttributes;
        }
        existingProduct.status = 'active';

        // Manage product's own independent batches
        if (!Array.isArray(existingProduct.batches)) {
          existingProduct.batches = [];
        }

        const prevTotalStock = Number(existingProduct.stockQuantity) || 0;
        const isNewBatch = (batchType || '').trim().toLowerCase() === 'new batch';

        if (resolvedBatchCode) {
          const batchIndex = existingProduct.batches.findIndex(
            (b) => b.batchNumber && b.batchNumber.toLowerCase() === resolvedBatchCode.toLowerCase()
          );

          if (batchIndex >= 0 && !isNewBatch) {
            // Update existing batch stock directly to the target stock value entered by user
            existingProduct.batches[batchIndex].stockQuantity = incomingQty;
            if (mrp !== undefined && !isNaN(Number(mrp))) existingProduct.batches[batchIndex].mrp = Number(mrp);
            if (offlineSellingPrice !== undefined && !isNaN(Number(offlineSellingPrice))) existingProduct.batches[batchIndex].offlineSellingPrice = Number(offlineSellingPrice);
            if (onlineSellingPrice !== undefined && !isNaN(Number(onlineSellingPrice))) existingProduct.batches[batchIndex].onlineSellingPrice = Number(onlineSellingPrice);
            if (manufactureDate !== undefined) existingProduct.batches[batchIndex].manufactureDate = parsedManufactureDate;
            if (expiryDate !== undefined) existingProduct.batches[batchIndex].expiryDate = parsedExpiryDate;
            if (rawExpiryAlert !== undefined) existingProduct.batches[batchIndex].expiryAlert = parsedExpiryAlert;
          } else if (batchIndex >= 0 && isNewBatch) {
            // If same batch number exists and user marked new batch, add quantity
            existingProduct.batches[batchIndex].stockQuantity =
              (Number(existingProduct.batches[batchIndex].stockQuantity) || 0) + incomingQty;
          } else {
            // Add new batch with given stock
            existingProduct.batches.push({
              batchNumber: resolvedBatchCode,
              stockQuantity: incomingQty,
              mrp: !isNaN(Number(mrp)) ? Number(mrp) : 0,
              offlineSellingPrice: !isNaN(Number(offlineSellingPrice)) ? Number(offlineSellingPrice) : 0,
              onlineSellingPrice: !isNaN(Number(onlineSellingPrice)) ? Number(onlineSellingPrice) : 0,
              manufactureDate: parsedManufactureDate,
              expiryDate: parsedExpiryDate,
              expiryAlert: parsedExpiryAlert,
            });
          }
          existingProduct.batch = resolvedBatchCode;
          existingProduct.batchType = batchType ? String(batchType).trim() : 'Old Batch';

          // Recalculate total product stock quantity as sum of all batches
          existingProduct.stockQuantity = existingProduct.batches.reduce(
            (sum, b) => sum + (Number(b.stockQuantity) || 0),
            0
          );
        } else {
          existingProduct.stockQuantity = incomingQty;
        }

        await existingProduct.save();

        const newTotalStock = Number(existingProduct.stockQuantity) || 0;
        const stockDiff = newTotalStock - prevTotalStock;
        if (stockDiff !== 0) {
          const activeBatchObj = resolvedBatchCode
            ? existingProduct.batches.find((b) => b.batchNumber && b.batchNumber.toLowerCase() === resolvedBatchCode.toLowerCase())
            : null;
          await logInventoryMovement({
            store: storeId,
            product: existingProduct._id,
            productName: existingProduct.productName,
            barcode: existingProduct.barcode,
            batchNumber: resolvedBatchCode || existingProduct.batch || '',
            type: stockDiff > 0 ? 'ADD' : 'MINUS',
            reason: stockDiff > 0 ? (isNewBatch ? 'New Batch Added' : 'Stock Added') : 'Stock Reduced',
            quantity: Math.abs(stockDiff),
            previousStock: prevTotalStock,
            newStock: newTotalStock,
            mrp: activeBatchObj?.mrp ?? existingProduct.mrp ?? 0,
            offlineSellingPrice: activeBatchObj?.offlineSellingPrice ?? existingProduct.offlineSellingPrice ?? 0,
            onlineSellingPrice: activeBatchObj?.onlineSellingPrice ?? existingProduct.onlineSellingPrice ?? 0,
            performedBy: req.storeEmployee?.name || req.storeEmployee?.email || 'Store Employee',
            performedByRole: 'STORE_EMPLOYEE',
          });
        }

        const populatedExisting = await StoreProduct.findById(existingProduct._id)
          .populate('productType', 'name')
          .populate('category', 'name')
          .populate('subcategory', 'name')
          .populate('brand', 'name')
          .populate('unit', 'name shortName');

        const { statusText, statusCode } = computeStockStatus(populatedExisting);

        return res.status(200).json(
          successResponse({
            message: `Product stock inventory updated successfully. New total stock: ${populatedExisting.stockQuantity}`,
            data: {
              product: populatedExisting,
              stockStatus: statusText,
              stockStatusCode: statusCode,
              isUpdatedStock: true,
            },
          })
        );
      }
    } else {
      // Auto-generate barcode if not provided
      let isUnique = false;
      let attempts = 0;
      while (!isUnique && attempts < 10) {
        finalBarcode = generateBarcode();
        const existing = await StoreProduct.findOne({ barcode: finalBarcode, isDeleted: false });
        if (!existing) {
          isUnique = true;
        }
        attempts++;
      }
      if (!isUnique) {
        throw badRequest('Failed to generate unique barcode. Please try again.');
      }
    }

    const defaultInitialBatch = resolvedBatchCode || `B${new Date().toISOString().slice(2, 10).replace(/-/g, '')}A`;
    const initialBatches = [
      {
        batchNumber: defaultInitialBatch,
        stockQuantity: incomingQty,
        mrp: !isNaN(Number(mrp)) ? Number(mrp) : 0,
        offlineSellingPrice: !isNaN(Number(offlineSellingPrice)) ? Number(offlineSellingPrice) : 0,
        onlineSellingPrice: !isNaN(Number(onlineSellingPrice)) ? Number(onlineSellingPrice) : 0,
        manufactureDate: parsedManufactureDate,
        expiryDate: parsedExpiryDate,
        expiryAlert: parsedExpiryAlert,
      },
    ];

    const newProduct = await StoreProduct.create({
      barcode: finalBarcode,
      productImage: imageUrl,
      productName: cleanProductName,
      productType,
      category,
      subcategory,
      brand,
      batchType: batchType ? String(batchType).trim() : 'New Batch',
      batch: defaultInitialBatch,
      batches: initialBatches,
      unit,
      piece: (!isNaN(Number(piece)) && Number(piece) >= 0) ? Number(piece) : 1,
      stockQuantity: incomingQty,
      alertQuantity: alertQty,
      minStockAlert: alertQty,
      mrp: !isNaN(Number(mrp)) ? Number(mrp) : 0,
      offlineSellingPrice: !isNaN(Number(offlineSellingPrice)) ? Number(offlineSellingPrice) : 0,
      onlineSellingPrice: !isNaN(Number(onlineSellingPrice)) ? Number(onlineSellingPrice) : 0,
      purchasePrice: !isNaN(Number(purchasePrice)) ? Number(purchasePrice) : 0,
      manufactureDate: parsedManufactureDate,
      expiryDate: parsedExpiryDate,
      expiryAlert: parsedExpiryAlert,
      hsnCode: hsnCode !== undefined && hsnCode !== null ? String(hsnCode).trim() : null,
      attributes: Array.isArray(parsedAttributes) ? parsedAttributes : [],
      status: status || 'active',
      storeId,
      createdBy,
    });

    if (incomingQty > 0) {
      await logInventoryMovement({
        store: storeId,
        product: newProduct._id,
        productName: newProduct.productName,
        barcode: newProduct.barcode,
        batchNumber: defaultInitialBatch,
        type: 'ADD',
        reason: 'New Product Added',
        quantity: incomingQty,
        previousStock: 0,
        newStock: incomingQty,
        mrp: newProduct.mrp || 0,
        offlineSellingPrice: newProduct.offlineSellingPrice || 0,
        onlineSellingPrice: newProduct.onlineSellingPrice || 0,
        performedBy: req.storeEmployee?.name || req.storeEmployee?.email || 'Store Employee',
        performedByRole: 'STORE_EMPLOYEE',
      });
    }

    const populated = await StoreProduct.findById(newProduct._id)
      .populate('productType', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('brand', 'name')
      .populate('unit', 'name shortName');

    const { statusText, statusCode } = computeStockStatus(populated);

    return res.status(201).json(
      successResponse({
        message: 'Store product created successfully',
        data: {
          product: populated,
          stockStatus: statusText,
          stockStatusCode: statusCode,
          isUpdatedStock: false,
        },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * UPDATE Store Product
 */
export const updateStoreProduct = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { productImage, attributes, ...updateData } = req.body;

    const existingProduct = await StoreProduct.findOne({ _id: id, isDeleted: false });
    if (!existingProduct) {
      throw notFound('Store product not found');
    }

    if (updateData.productName !== undefined && updateData.productName !== null) {
      updateData.productName = String(updateData.productName).trim();
    }
    if (updateData.barcode !== undefined && updateData.barcode !== null) {
      updateData.barcode = String(updateData.barcode).trim();
      if (updateData.barcode !== '' && updateData.barcode !== existingProduct.barcode) {
        const duplicate = await StoreProduct.findOne({
          barcode: updateData.barcode,
          isDeleted: false,
          _id: { $ne: id },
        });
        if (duplicate) {
          throw conflict('An active product with this barcode already exists');
        }
      }
    }
    if (updateData.batch !== undefined && updateData.batch !== null) {
      updateData.batch = String(updateData.batch).trim();
    }
    if (updateData.hsnCode !== undefined && updateData.hsnCode !== null) {
      updateData.hsnCode = String(updateData.hsnCode).trim();
    }

    const newImageUrl = await processUploadedFile(req.file, productImage, req);
    if (newImageUrl) {
      updateData.productImage = newImageUrl;
    }

    if (attributes !== undefined) {
      let parsedAttributes = attributes;
      if (typeof attributes === 'string') {
        try {
          parsedAttributes = JSON.parse(attributes);
        } catch (_e) {
          parsedAttributes = [];
        }
      }
      updateData.attributes = Array.isArray(parsedAttributes) ? parsedAttributes : [];
    }

    if (updateData.alertQuantity !== undefined) {
      updateData.minStockAlert = updateData.alertQuantity;
    }
    if (updateData.mrp !== undefined && !isNaN(Number(updateData.mrp))) {
      updateData.mrp = Number(updateData.mrp);
    }
    if (updateData.offlineSellingPrice !== undefined && !isNaN(Number(updateData.offlineSellingPrice))) {
      updateData.offlineSellingPrice = Number(updateData.offlineSellingPrice);
    }
    if (updateData.onlineSellingPrice !== undefined && !isNaN(Number(updateData.onlineSellingPrice))) {
      updateData.onlineSellingPrice = Number(updateData.onlineSellingPrice);
    }
    if (updateData.purchasePrice !== undefined && !isNaN(Number(updateData.purchasePrice))) {
      updateData.purchasePrice = Number(updateData.purchasePrice);
    }
    const rawExp =
      updateData.expiryDate ??
      updateData.expiringDate ??
      updateData.expDate ??
      updateData.expiry_date;
    const rawMfg =
      updateData.manufactureDate ??
      updateData.manufacturingDate ??
      updateData.mfgDate ??
      updateData.manufacture_date;
    const rawAlert =
      updateData.expiryAlert ??
      updateData.expiryAlertDays ??
      updateData.expiry_alert ??
      req.body.expiryAlert ??
      req.body.expiryAlertDays ??
      req.body.expiry_alert;

    if (rawExp !== undefined) {
      updateData.expiryDate = parseFlexibleDate(rawExp);
    }
    if (rawMfg !== undefined) {
      updateData.manufactureDate = parseFlexibleDate(rawMfg);
    }
    if (rawAlert !== undefined) {
      updateData.expiryAlert = parseExpiryAlertDays(rawAlert);
    }

    const prevTotalStock = Number(existingProduct.stockQuantity) || 0;
    // Safeguard stockQuantity & piece from accidental form overwrite:
    const isExplicitStockProvided = req.body.stockQuantity !== undefined && req.body.stockQuantity !== null && req.body.stockQuantity !== '';
    let targetStockQuantity = existingProduct.stockQuantity;
    if (isExplicitStockProvided) {
      const parsedStock = Number(req.body.stockQuantity);
      if (!isNaN(parsedStock) && parsedStock >= 0) {
        targetStockQuantity = parsedStock;
      }
    }

    const isNewBatch = String(updateData.batchType || req.body.batchType || '').trim().toLowerCase() === 'new batch';
    const activeBatchName = String(updateData.batch || req.body.batch || existingProduct.batch || '').trim();

    if (!Array.isArray(existingProduct.batches)) {
      existingProduct.batches = [];
    }

    // Safeguard: If product already has stock in inventory but empty batches array, synthesize initial batch
    if (existingProduct.batches.length === 0 && Number(existingProduct.stockQuantity) > 0) {
      const initialBatchCode = existingProduct.batch || (existingProduct.createdAt ? `B${new Date(existingProduct.createdAt).toISOString().slice(2, 10).replace(/-/g, '')}A` : `B${new Date().toISOString().slice(2, 10).replace(/-/g, '')}A`);
      existingProduct.batches.push({
        batchNumber: initialBatchCode,
        stockQuantity: Number(existingProduct.stockQuantity) || 0,
        mrp: existingProduct.mrp || 0,
        purchasePrice: existingProduct.purchasePrice || 0,
        offlineSellingPrice: existingProduct.offlineSellingPrice || 0,
        onlineSellingPrice: existingProduct.onlineSellingPrice || 0,
        manufactureDate: existingProduct.manufactureDate,
        expiryDate: existingProduct.expiryDate,
        expiryAlert: existingProduct.expiryAlert,
      });
      existingProduct.batch = initialBatchCode;
    }

    if (isNewBatch) {
      // Find if this new batch code already exists in product's batches
      let existingBatch = existingProduct.batches.find(
        (b) => b.batchNumber && b.batchNumber.toLowerCase() === activeBatchName.toLowerCase()
      );

      if (existingBatch) {
        // If same batch code exists, add the incoming stock quantity to it
        existingBatch.stockQuantity = (Number(existingBatch.stockQuantity) || 0) + (isExplicitStockProvided ? targetStockQuantity : 0);
        if (updateData.mrp !== undefined && !isNaN(Number(updateData.mrp))) existingBatch.mrp = Number(updateData.mrp);
        if (updateData.purchasePrice !== undefined && !isNaN(Number(updateData.purchasePrice))) existingBatch.purchasePrice = Number(updateData.purchasePrice);
        if (updateData.offlineSellingPrice !== undefined && !isNaN(Number(updateData.offlineSellingPrice))) existingBatch.offlineSellingPrice = Number(updateData.offlineSellingPrice);
        if (updateData.onlineSellingPrice !== undefined && !isNaN(Number(updateData.onlineSellingPrice))) existingBatch.onlineSellingPrice = Number(updateData.onlineSellingPrice);
        if (updateData.manufactureDate !== undefined) existingBatch.manufactureDate = updateData.manufactureDate;
        if (updateData.expiryDate !== undefined) existingBatch.expiryDate = updateData.expiryDate;
        if (updateData.expiryAlert !== undefined) existingBatch.expiryAlert = updateData.expiryAlert;
      } else {
        // Push brand-new batch object
        existingProduct.batches.push({
          batchNumber: activeBatchName || `B${new Date().toISOString().slice(2, 10).replace(/-/g, '')}A`,
          stockQuantity: isExplicitStockProvided ? targetStockQuantity : 0,
          mrp: updateData.mrp !== undefined && !isNaN(Number(updateData.mrp)) ? Number(updateData.mrp) : (existingProduct.mrp || 0),
          purchasePrice: updateData.purchasePrice !== undefined && !isNaN(Number(updateData.purchasePrice)) ? Number(updateData.purchasePrice) : (existingProduct.purchasePrice || 0),
          offlineSellingPrice: updateData.offlineSellingPrice !== undefined && !isNaN(Number(updateData.offlineSellingPrice)) ? Number(updateData.offlineSellingPrice) : (existingProduct.offlineSellingPrice || 0),
          onlineSellingPrice: updateData.onlineSellingPrice !== undefined && !isNaN(Number(updateData.onlineSellingPrice)) ? Number(updateData.onlineSellingPrice) : (existingProduct.onlineSellingPrice || 0),
          manufactureDate: updateData.manufactureDate !== undefined ? updateData.manufactureDate : existingProduct.manufactureDate,
          expiryDate: updateData.expiryDate !== undefined ? updateData.expiryDate : existingProduct.expiryDate,
          expiryAlert: updateData.expiryAlert !== undefined ? updateData.expiryAlert : existingProduct.expiryAlert,
        });
      }

      updateData.batch = activeBatchName || (existingProduct.batches.length > 0 ? existingProduct.batches[existingProduct.batches.length - 1].batchNumber : '');
      updateData.batchType = 'Old Batch'; // Saved product now possesses this batch
      updateData.batches = existingProduct.batches;
      updateData.stockQuantity = existingProduct.batches.reduce(
        (sum, b) => sum + (Number(b.stockQuantity) || 0),
        0
      );
    } else {
      // Old Batch update
      let batchToUpdate = existingProduct.batches.find(
        (b) => b.batchNumber && b.batchNumber.toLowerCase() === activeBatchName.toLowerCase()
      );
      if (!batchToUpdate && existingProduct.batches.length === 1) {
        batchToUpdate = existingProduct.batches[0];
      }

      if (batchToUpdate) {
        if (updateData.mrp !== undefined && !isNaN(Number(updateData.mrp))) {
          batchToUpdate.mrp = Number(updateData.mrp);
        }
        if (updateData.purchasePrice !== undefined && !isNaN(Number(updateData.purchasePrice))) {
          batchToUpdate.purchasePrice = Number(updateData.purchasePrice);
        }
        if (updateData.offlineSellingPrice !== undefined && !isNaN(Number(updateData.offlineSellingPrice))) {
          batchToUpdate.offlineSellingPrice = Number(updateData.offlineSellingPrice);
        }
        if (updateData.onlineSellingPrice !== undefined && !isNaN(Number(updateData.onlineSellingPrice))) {
          batchToUpdate.onlineSellingPrice = Number(updateData.onlineSellingPrice);
        }
        if (updateData.manufactureDate !== undefined) {
          batchToUpdate.manufactureDate = updateData.manufactureDate;
        }
        if (updateData.expiryDate !== undefined) {
          batchToUpdate.expiryDate = updateData.expiryDate;
        }
        if (updateData.expiryAlert !== undefined) {
          batchToUpdate.expiryAlert = updateData.expiryAlert;
        }
        // If stockQuantity was explicitly provided, set the targeted old batch stock directly
        if (isExplicitStockProvided) {
          batchToUpdate.stockQuantity = targetStockQuantity;
        }
      } else if (activeBatchName) {
        // Product previously had no matching batch, initialize first batch
        existingProduct.batches.push({
          batchNumber: activeBatchName,
          stockQuantity: isExplicitStockProvided ? targetStockQuantity : 0,
          mrp: updateData.mrp !== undefined && !isNaN(Number(updateData.mrp)) ? Number(updateData.mrp) : (existingProduct.mrp || 0),
          purchasePrice: updateData.purchasePrice !== undefined && !isNaN(Number(updateData.purchasePrice)) ? Number(updateData.purchasePrice) : (existingProduct.purchasePrice || 0),
          offlineSellingPrice: updateData.offlineSellingPrice !== undefined && !isNaN(Number(updateData.offlineSellingPrice)) ? Number(updateData.offlineSellingPrice) : (existingProduct.offlineSellingPrice || 0),
          onlineSellingPrice: updateData.onlineSellingPrice !== undefined && !isNaN(Number(updateData.onlineSellingPrice)) ? Number(updateData.onlineSellingPrice) : (existingProduct.onlineSellingPrice || 0),
          manufactureDate: updateData.manufactureDate !== undefined ? updateData.manufactureDate : existingProduct.manufactureDate,
          expiryDate: updateData.expiryDate !== undefined ? updateData.expiryDate : existingProduct.expiryDate,
          expiryAlert: updateData.expiryAlert !== undefined ? updateData.expiryAlert : existingProduct.expiryAlert,
        });
      }

      updateData.batches = existingProduct.batches;
      updateData.stockQuantity = existingProduct.batches.length > 0
        ? existingProduct.batches.reduce((sum, b) => sum + (Number(b.stockQuantity) || 0), 0)
        : (isExplicitStockProvided ? targetStockQuantity : existingProduct.stockQuantity);
    }

    // Piece safeguard: preserve existing piece or valid non-negative number, never coerce 0 to 1
    if (updateData.piece !== undefined && updateData.piece !== null) {
      const parsedPiece = Number(updateData.piece);
      updateData.piece = !isNaN(parsedPiece) && parsedPiece >= 0 ? parsedPiece : existingProduct.piece;
    }

    const updatedProduct = await StoreProduct.findByIdAndUpdate(
      id,
      { $set: updateData },
      { new: true, runValidators: true }
    )
      .populate('productType', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('brand', 'name')
      .populate('unit', 'name shortName');

    const newTotalStock = Number(updatedProduct?.stockQuantity) || 0;
    const stockDiff = newTotalStock - prevTotalStock;
    if (stockDiff !== 0) {
      const loggedBatch = updatedProduct.batch || activeBatchName || '';
      const matchedBatch = Array.isArray(updatedProduct.batches)
        ? updatedProduct.batches.find((b) => b.batchNumber && b.batchNumber.toLowerCase() === loggedBatch.toLowerCase())
        : null;
      await logInventoryMovement({
        store: updatedProduct.storeId || existingProduct.storeId || req.storeEmployee?.storeId,
        product: updatedProduct._id,
        productName: updatedProduct.productName,
        barcode: updatedProduct.barcode,
        batchNumber: loggedBatch,
        type: stockDiff > 0 ? 'ADD' : 'MINUS',
        reason: stockDiff > 0 ? (isNewBatch ? 'New Batch Added' : 'Stock Added (Edit)') : 'Stock Reduced (Edit)',
        quantity: Math.abs(stockDiff),
        previousStock: prevTotalStock,
        newStock: newTotalStock,
        mrp: matchedBatch?.mrp ?? updatedProduct.mrp ?? 0,
        offlineSellingPrice: matchedBatch?.offlineSellingPrice ?? updatedProduct.offlineSellingPrice ?? 0,
        onlineSellingPrice: matchedBatch?.onlineSellingPrice ?? updatedProduct.onlineSellingPrice ?? 0,
        performedBy: req.storeEmployee?.name || req.storeEmployee?.email || 'Store Employee',
        performedByRole: 'STORE_EMPLOYEE',
      });
    }

    const { statusText, statusCode } = computeStockStatus(updatedProduct);

    return res.status(200).json(
      successResponse({
        message: 'Store product updated successfully',
        data: {
          product: updatedProduct,
          stockStatus: statusText,
          stockStatusCode: statusCode,
        },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * TOGGLE Product Status (Active / Inactive)
 */
export const toggleStoreProductStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const product = await StoreProduct.findOne({ _id: id, isDeleted: false });
    if (!product) {
      throw notFound('Store product not found');
    }

    product.status = status || (product.status === 'active' ? 'inactive' : 'active');
    await product.save();

    const { statusText, statusCode } = computeStockStatus(product);

    return res.status(200).json(
      successResponse({
        message: `Store product status updated to ${product.status}`,
        data: {
          _id: product._id,
          status: product.status,
          stockStatus: statusText,
          stockStatusCode: statusCode,
        },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * SOFT DELETE Store Product
 */
export const deleteStoreProduct = async (req, res, next) => {
  try {
    const { id } = req.params;

    const product = await StoreProduct.findOne({ _id: id, isDeleted: false });
    if (!product) {
      throw notFound('Store product not found');
    }

    product.isDeleted = true;
    await product.save();

    return res.status(200).json(
      successResponse({
        message: 'Store product deleted successfully',
        data: { id: product._id },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * GET Dynamic Attributes according to Subcategory, Category & ProductType
 */
export const getStoreProductAttributes = async (req, res, next) => {
  try {
    const { subcategory, category, productType } = req.query;

    const filter = {
      isDeleted: false,
      status: 'active',
    };

    const conditions = [];

    if (subcategory) {
      conditions.push({ subcategories: subcategory });
    }
    if (category) {
      conditions.push({ categories: category });
    }
    if (productType) {
      conditions.push({ productTypes: productType });
    }

    // Also include global attributes (attributes that don't restrict to any subcat/cat/type)
    conditions.push({
      subcategories: { $size: 0 },
      categories: { $size: 0 },
      productTypes: { $size: 0 },
    });

    if (conditions.length > 0) {
      filter.$or = conditions;
    }

    const attributes = await Attribute.find(filter)
      .populate('productTypes', 'name')
      .populate('categories', 'name')
      .populate('subcategories', 'name')
      .sort({ createdAt: 1 });

    return res.status(200).json(
      successResponse({
        message: 'Attributes fetched successfully for selected criteria',
        data: {
          attributes,
        },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * GET Dropdown Options (Product Types, Categories, Subcategories, Brands, Units, Batches)
 */
export const getStoreProductDropdownOptions = async (req, res, next) => {
  try {
    const { productType, category, productId, barcode } = req.query;

    // Active Product Types
    const productTypes = await ProductType.find({ status: 'active' })
      .select('name _id status')
      .sort({ name: 1 });
    const activePtIds = productTypes.map((pt) => pt._id);

    // Active Categories (filtered by active productType if given)
    const catFilter = { status: 'active', productType: { $in: activePtIds } };
    if (productType) {
      const isPtActive = activePtIds.some((ptId) => ptId.toString() === productType.toString());
      if (isPtActive) catFilter.productType = productType;
      else catFilter.productType = null;
    }
    const categories = await Category.find(catFilter)
      .select('name _id productType status')
      .sort({ name: 1 });
    const activeCatIds = categories.map((c) => c._id);

    // Active Subcategories (filtered by active category/productType if given)
    const subcatFilter = { status: 'active', category: { $in: activeCatIds }, productType: { $in: activePtIds } };
    if (category) {
      const isCatActive = activeCatIds.some((cId) => cId.toString() === category.toString());
      if (isCatActive) subcatFilter.category = category;
      else subcatFilter.category = null;
    } else if (productType) {
      const isPtActive = activePtIds.some((ptId) => ptId.toString() === productType.toString());
      if (isPtActive) subcatFilter.productType = productType;
      else subcatFilter.productType = null;
    }
    const subcategories = await Subcategory.find(subcatFilter)
      .select('name _id category productType status')
      .sort({ name: 1 });

    // Active Brands
    const brands = await Brand.find({ status: 'active' })
      .select('name _id status')
      .sort({ name: 1 });

    // Active Units
    const units = await Unit.find({ status: 'active' })
      .select('name shortName _id status')
      .sort({ name: 1 });

    // Product-specific batches (loaded only for the specified product)
    let productBatches = [];
    if (productId || barcode) {
      const targetProd = await StoreProduct.findOne({
        ...(productId ? { _id: productId } : { barcode: String(barcode).trim() }),
        isDeleted: false,
      });

      if (targetProd) {
        if (Array.isArray(targetProd.batches) && targetProd.batches.length > 0) {
          productBatches = targetProd.batches.map((b) => ({
            label: `${b.batchNumber} (Stock: ${b.stockQuantity || 0})`,
            value: b.batchNumber,
            batchNumber: b.batchNumber,
            stockQuantity: b.stockQuantity,
            mrp: b.mrp,
            offlineSellingPrice: b.offlineSellingPrice,
            onlineSellingPrice: b.onlineSellingPrice,
            manufactureDate: b.manufactureDate,
            expiryDate: b.expiryDate,
          }));
        } else if (targetProd.batch) {
          productBatches = [
            {
              label: `${targetProd.batch} (Stock: ${targetProd.stockQuantity || 0})`,
              value: targetProd.batch,
              batchNumber: targetProd.batch,
              stockQuantity: targetProd.stockQuantity,
            },
          ];
        }
      }
    }

    return res.status(200).json(
      successResponse({
        message: 'Dropdown options fetched successfully',
        data: {
          productTypes: productTypes.map((pt) => ({ label: pt.name, value: pt._id, _id: pt._id, id: pt._id, name: pt.name, status: pt.status })),
          categories: categories.map((c) => ({ label: c.name, value: c._id, _id: c._id, id: c._id, name: c.name, productType: c.productType, status: c.status })),
          subcategories: subcategories.map((s) => ({ label: s.name, value: s._id, _id: s._id, id: s._id, name: s.name, category: s.category, productType: s.productType, status: s.status })),
          brands: brands.map((b) => ({ label: b.name, value: b._id, _id: b._id, id: b._id, name: b.name, status: b.status })),
          units: units.map((u) => ({ label: `${u.name} (${u.shortName || u.name})`, value: u._id, _id: u._id, id: u._id, name: u.name, shortName: u.shortName, status: u.status })),
          batches: productBatches,
        },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * EXPORT Store Products (Excel / CSV / JSON)
 */
export const exportStoreProducts = async (req, res, next) => {
  try {
    const { search, productType, category, subcategory, brand, status = 'all', stockStatus = 'all', format = 'excel' } = req.query;
    const storeId = req.storeEmployee?.storeId?._id || req.storeEmployee?.storeId || null;

    const filter = await buildStoreProductFilter(
      { search, productType, category, subcategory, brand, status, stockStatus },
      storeId
    );

    const products = await StoreProduct.find(filter)
      .populate('productType', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('brand', 'name')
      .populate('unit', 'name shortName')
      .sort({ productName: 1 });

    const exportRows = products.map((p, index) => {
      const { statusText } = computeStockStatus(p);
      const unitStr = p.unit?.shortName || p.unit?.name || 'pc';

      return {
        srNo: index + 1,
        productName: p.productName,
        barcode: p.barcode,
        brand: p.brand?.name || '—',
        category: p.category?.name || '—',
        subcategory: p.subcategory?.name || '—',
        mrp: p.mrp || 0,
        onlinePrice: p.onlineSellingPrice || 0,
        offlinePrice: p.offlineSellingPrice || 0,
        stockQuantity: p.stockQuantity,
        stockDisplay: `${p.stockQuantity} ${unitStr}`,
        status: statusText,
      };
    });

    if (format === 'json') {
      return res.status(200).json(
        successResponse({
          message: 'Export data generated successfully',
          data: { exportRows, totalCount: exportRows.length },
        })
      );
    }

    if (format === 'csv') {
      let csvContent = 'Sr.No.,Product Name,Barcode,Brand,Category,MRP,Online Price,Offline Price,Stock,Status\n';
      exportRows.forEach((r) => {
        csvContent += `"${r.srNo}","${r.productName.replace(/"/g, '""')}","${r.barcode}","${r.brand}","${r.category}",${r.mrp},${r.onlinePrice},${r.offlinePrice},"${r.stockDisplay}","${r.status}"\n`;
      });

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="store_product_inventory.csv"');
      return res.status(200).send(csvContent);
    }

    // Excel
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Product Inventory');

    worksheet.columns = [
      { header: 'Sr.No.', key: 'srNo', width: 8 },
      { header: 'Product Name', key: 'productName', width: 30 },
      { header: 'Barcode', key: 'barcode', width: 18 },
      { header: 'Brand', key: 'brand', width: 20 },
      { header: 'Category', key: 'category', width: 20 },
      { header: 'MRP (₹)', key: 'mrp', width: 12 },
      { header: 'Online Price (₹)', key: 'onlinePrice', width: 16 },
      { header: 'Offline Price (₹)', key: 'offlinePrice', width: 16 },
      { header: 'Stock', key: 'stockDisplay', width: 14 },
      { header: 'Status', key: 'status', width: 15 },
    ];

    const headerRow = worksheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFF' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'E65100' },
    };
    headerRow.alignment = { vertical: 'middle', horizontal: 'center' };

    exportRows.forEach((row) => {
      worksheet.addRow(row);
    });

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', 'attachment; filename="store_product_inventory.xlsx"');

    await workbook.xlsx.write(res);
    return res.end();
  } catch (error) {
    next(error);
  }
};

/**
 * LOOKUP Product by Barcode for Store Employee
 */
export const lookupStoreProductBarcode = async (req, res, next) => {
  try {
    const { barcode } = req.params;
    if (!barcode) {
      throw badRequest('Barcode is required');
    }

    const cleanBarcode = String(barcode).trim();
    const storeId = req.storeEmployee?.storeId?._id || req.storeEmployee?.storeId || null;

    // First check StoreProduct in current store
    let product = await StoreProduct.findOne({
      barcode: cleanBarcode,
      isDeleted: false,
      ...(storeId ? { $or: [{ storeId }, { storeId: null }] } : {}),
    })
      .populate('productType', 'name')
      .populate('category', 'name')
      .populate('subcategory', 'name')
      .populate('brand', 'name')
      .populate('unit', 'name shortName');

    // If not found in store, fallback to AdminProduct catalogue
    if (!product) {
      product = await AdminProduct.findOne({
        barcode: cleanBarcode,
        isDeleted: false,
      })
        .populate('productType', 'name')
        .populate('category', 'name')
        .populate('subcategory', 'name')
        .populate('brand', 'name')
        .populate('unit', 'name shortName');
    }

    if (!product) {
      return res.status(200).json(
        successResponse({
          message: `No active product found with barcode ${cleanBarcode}`,
          data: {
            exists: false,
            barcode: cleanBarcode,
          },
        })
      );
    }

    const activePricingMap = await getActiveProductPricingMap(storeId);
    const promoInfo = activePricingMap.get(String(product._id));
    const hasOffer = Boolean(promoInfo && promoInfo.updatedSellingPrice !== undefined && Number(promoInfo.updatedSellingPrice) > 0);
    let productData = product.toObject ? product.toObject() : product;
    const promotionalSellingPrice = hasOffer ? Number(promoInfo.updatedSellingPrice) : null;
    productData.promotionalSellingPrice = promotionalSellingPrice;
    productData.offerSellingPrice = promotionalSellingPrice;
    productData.updatedSellingPrice = promotionalSellingPrice;
    productData.offerPrice = promotionalSellingPrice;
    productData.specialPrice = promotionalSellingPrice;
    productData.offerSP = promotionalSellingPrice;
    productData.offerName = hasOffer ? promoInfo.offerName : null;
    productData.offerValidFrom = hasOffer ? promoInfo.validFrom : null;
    productData.offerValidTo = hasOffer ? promoInfo.validTo : null;
    productData.hasActiveOffer = hasOffer;
    productData.activeOffer = hasOffer
      ? {
          offerId: promoInfo.offerId,
          id: promoInfo.offerId,
          _id: promoInfo.offerId,
          name: promoInfo.offerName,
          offerName: promoInfo.offerName,
          updatedSellingPrice: promoInfo.updatedSellingPrice,
          offerPrice: promoInfo.updatedSellingPrice,
          promotionalSellingPrice: promoInfo.updatedSellingPrice,
          discountType: promoInfo.discountType,
          discountValue: promoInfo.discountValue,
          validFrom: promoInfo.validFrom,
          validTo: promoInfo.validTo,
        }
      : null;

    if (hasOffer && promotionalSellingPrice > 0) {
      const offerTag = promoInfo.offerName ? `(Offer: ${promoInfo.offerName})` : '';
      if (offerTag) {
        productData.batch = productData.batch ? `${productData.batch} ${offerTag}` : `Default Batch ${offerTag}`;
      }
      productData.originalSellingPrice = productData.offlineSellingPrice;
      productData.catalogSellingPrice = productData.offlineSellingPrice;
      productData.offlineSellingPrice = promotionalSellingPrice;
      productData.sellingPrice = promotionalSellingPrice;
      if (Array.isArray(productData.batches)) {
        productData.batches = productData.batches.map((b) => {
          const bObj = b.toObject ? b.toObject() : b;
          return {
            ...bObj,
            stockQuantity: Number(bObj.stockQuantity) || 0,
            batchNumber: offerTag ? `${bObj.batchNumber} ${offerTag}` : bObj.batchNumber,
            originalSellingPrice: bObj.offlineSellingPrice || productData.originalSellingPrice,
            offlineSellingPrice: promotionalSellingPrice,
            sellingPrice: promotionalSellingPrice,
          };
        });
      }
    }

    return res.status(200).json(
      successResponse({
        message: 'Product retrieved successfully by barcode',
        data: {
          exists: true,
          product: productData,
        },
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * PRINT Store Product Barcode Labels
 */
export const printStoreProductBarcode = async (req, res, next) => {
  try {
    const { id } = req.params;
    const quantity = req.body?.quantity || req.query?.quantity || 1;

    const product = await StoreProduct.findOne({ _id: id, isDeleted: false })
      .populate('brand', 'name')
      .populate('unit', 'name shortName');

    if (!product) {
      throw notFound('Store product not found');
    }

    const printableQty = Math.max(1, parseInt(quantity, 10) || 1);
    const size = req.body?.size || req.query?.size || '50x25';

    const isPdfRequest = req.query.format === 'pdf' || req.headers.accept?.includes('application/pdf') || req.method === 'GET';

    if (isPdfRequest) {
      const pdfBuffer = await generateBarcodePdfBuffer(product, printableQty, { size });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `inline; filename="barcode_${product.barcode}_qty${printableQty}_${size}.pdf"`
      );
      return res.status(200).send(pdfBuffer);
    }

    const barcodeSvg = generateBarcodeSvg(product.barcode);

    return res.status(200).json(
      successResponse({
        message: `Barcode print payload generated for ${printableQty} copies`,
        data: {
          product: {
            _id: product._id,
            productName: product.productName,
            barcode: product.barcode,
            barcodeSvg,
            brandName: product.brand?.name || '',
            mrp: product.mrp,
            onlineSellingPrice: product.onlineSellingPrice,
            offlineSellingPrice: product.offlineSellingPrice,
          },
          printQuantity: printableQty,
          labels: Array(printableQty).fill({
            productName: product.productName,
            barcode: product.barcode,
            price: product.offlineSellingPrice || product.onlineSellingPrice || product.mrp,
          }),
        },
      })
    );
  } catch (error) {
    next(error);
  }
};
