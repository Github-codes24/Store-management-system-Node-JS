import mongoose from 'mongoose';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import Store from '../../models/store.model.js';
import StoreInventoryLog from '../../models/storeInventoryLog.model.js';
import { successResponse } from '../../utils/api-response.js';
import { notFound, badRequest } from '../../utils/api-error.js';
import { getPagination } from '../../utils/pagination.js';

/**
 * Parse single day (date=YYYY-MM-DD) or range (startDate, endDate) in IST (+05:30).
 */
const buildDateRange = ({ date, startDate, endDate }) => {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;

  const parseToIstDayBounds = (str) => {
    if (!str) return null;
    const s = String(str).trim();
    let y, m, d;
    const ymd = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (ymd) {
      y = Number(ymd[1]);
      m = Number(ymd[2]) - 1;
      d = Number(ymd[3]);
    } else if (dmy) {
      d = Number(dmy[1]);
      m = Number(dmy[2]) - 1;
      y = Number(dmy[3]);
    } else {
      const parsed = new Date(s);
      if (isNaN(parsed.getTime())) return null;
      return { start: parsed, end: parsed };
    }
    const startUtc = new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - istOffsetMs);
    const endUtc = new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - istOffsetMs);
    return { start: startUtc, end: endUtc };
  };

  if (date && String(date).trim() !== '') {
    const bounds = parseToIstDayBounds(date);
    if (bounds) return { $gte: bounds.start, $lte: bounds.end };
  }

  const range = {};
  if (startDate && String(startDate).trim() !== '') {
    const b = parseToIstDayBounds(startDate);
    if (b) range.$gte = b.start;
  }
  if (endDate && String(endDate).trim() !== '') {
    const b = parseToIstDayBounds(endDate);
    if (b) range.$lte = b.end;
  }
  return Object.keys(range).length > 0 ? range : null;
};

/**
 * Build shared MongoDB match filter for StoreInventoryLog queries.
 */
const buildLogMatchFilter = (storeId, query) => {
  const { type, date, startDate, endDate, search } = query;
  const filter = {
    store: new mongoose.Types.ObjectId(String(storeId).trim()),
  };

  if (type && ['ADD', 'MINUS', 'RETURN'].includes(String(type).toUpperCase())) {
    filter.type = String(type).toUpperCase();
  }

  const dateRange = buildDateRange({ date, startDate, endDate });
  if (dateRange) {
    filter.createdAt = dateRange;
  }

  if (search && String(search).trim() !== '') {
    const regex = new RegExp(String(search).trim(), 'i');
    filter.$or = [
      { productName: regex },
      { barcode: regex },
      { batchNumber: regex },
      { referenceId: regex },
      { reason: regex },
      { performedBy: regex },
    ];
  }

  return filter;
};

const formatIstDateTime = (dt) => {
  if (!dt) return '—';
  return new Date(dt).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
};

/**
 * GET /api/admin/stores/:id/inventory-logs
 */
export const getStoreInventoryLogs = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return next(badRequest('Invalid store ID'));
    }

    const store = await Store.findOne({ _id: id, isDeleted: { $ne: true } })
      .select('name storeCode location')
      .lean();
    if (!store) {
      return next(notFound('Store not found'));
    }

    const { page = 1, limit = 20, view = 'logs' } = req.query;
    const matchFilter = buildLogMatchFilter(id, req.query);
    const paging = getPagination({ page, limit, total: 0 });

    const [statsAgg, totalLogs, logsRaw, summaryAgg] = await Promise.all([
      StoreInventoryLog.aggregate([
        { $match: matchFilter },
        {
          $group: {
            _id: '$type',
            totalQty: { $sum: '$quantity' },
            totalMrpValue: { $sum: { $multiply: ['$quantity', '$mrp'] } },
            totalSellingValue: { $sum: { $multiply: ['$quantity', '$offlineSellingPrice'] } },
            count: { $sum: 1 },
          },
        },
      ]),
      view === 'summary' ? Promise.resolve(0) : StoreInventoryLog.countDocuments(matchFilter),
      view === 'summary'
        ? Promise.resolve([])
        : StoreInventoryLog.find(matchFilter)
            .sort({ createdAt: -1 })
            .skip(paging.skip)
            .limit(paging.limit)
            .lean(),
      view === 'summary'
        ? StoreInventoryLog.aggregate([
            { $match: matchFilter },
            {
              $addFields: {
                istDate: {
                  $dateToString: {
                    format: '%Y-%m-%d',
                    date: '$createdAt',
                    timezone: 'Asia/Kolkata',
                  },
                },
              },
            },
            {
              $group: {
                _id: { date: '$istDate', product: '$product' },
                productName: { $first: '$productName' },
                barcode: { $first: '$barcode' },
                mrp: { $last: '$mrp' },
                offlineSellingPrice: { $last: '$offlineSellingPrice' },
                onlineSellingPrice: { $last: '$onlineSellingPrice' },
                addedQty: {
                  $sum: { $cond: [{ $eq: ['$type', 'ADD'] }, '$quantity', 0] },
                },
                minusQty: {
                  $sum: { $cond: [{ $eq: ['$type', 'MINUS'] }, '$quantity', 0] },
                },
                returnedQty: {
                  $sum: { $cond: [{ $eq: ['$type', 'RETURN'] }, '$quantity', 0] },
                },
                transactions: { $sum: 1 },
                lastUpdatedAt: { $max: '$createdAt' },
              },
            },
            {
              $facet: {
                metadata: [{ $count: 'total' }],
                data: [
                  { $sort: { '_id.date': -1, lastUpdatedAt: -1 } },
                  { $skip: paging.skip },
                  { $limit: paging.limit },
                ],
              },
            },
          ])
        : Promise.resolve([]),
    ]);

    let totalAddedQty = 0;
    let totalAddedValue = 0;
    let totalMinusQty = 0;
    let totalMinusValue = 0;
    let totalReturnedQty = 0;
    let totalReturnedValue = 0;
    let totalTransactions = 0;

    for (const s of statsAgg) {
      totalTransactions += s.count || 0;
      if (s._id === 'ADD') {
        totalAddedQty = s.totalQty || 0;
        totalAddedValue = Math.round((s.totalSellingValue || 0) * 100) / 100;
      } else if (s._id === 'MINUS') {
        totalMinusQty = s.totalQty || 0;
        totalMinusValue = Math.round((s.totalSellingValue || 0) * 100) / 100;
      } else if (s._id === 'RETURN') {
        totalReturnedQty = s.totalQty || 0;
        totalReturnedValue = Math.round((s.totalSellingValue || 0) * 100) / 100;
      }
    }

    const summaryTotal = summaryAgg[0]?.metadata?.[0]?.total || 0;
    const summaryRows = summaryAgg[0]?.data || [];
    const totalForPagination = view === 'summary' ? summaryTotal : totalLogs;
    const pagination = getPagination({ page, limit, total: totalForPagination });

    const pagedSummary =
      view === 'summary'
        ? summaryRows.map((row) => ({
            date: row._id.date,
            productId: row._id.product,
            productName: row.productName,
            barcode: row.barcode,
            mrp: row.mrp || 0,
            offlineSellingPrice: row.offlineSellingPrice || 0,
            onlineSellingPrice: row.onlineSellingPrice || 0,
            addedQty: row.addedQty || 0,
            minusQty: row.minusQty || 0,
            returnedQty: row.returnedQty || 0,
            netChange: (row.addedQty || 0) + (row.returnedQty || 0) - (row.minusQty || 0),
            transactions: row.transactions || 0,
            lastUpdatedAt: row.lastUpdatedAt,
          }))
        : [];

    return res.status(200).json(
      successResponse({
        message: 'Store inventory logs retrieved successfully',
        data: {
          store,
          summary: {
            totalAddedQty,
            totalAddedValue,
            totalMinusQty,
            totalMinusValue,
            totalReturnedQty,
            totalReturnedValue,
            netQty: totalAddedQty + totalReturnedQty - totalMinusQty,
            totalTransactions,
          },
          logs: logsRaw,
          dailySummary: pagedSummary,
        },
        pagination,
      })
    );
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /api/admin/stores/:id/inventory-logs/export?format=excel|csv|pdf&scope=all|page|range
 */
export const exportStoreInventoryLogs = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      format = 'excel',
      view = 'logs',
      scope = 'all',
      page = 1,
      limit = 20,
      fromSr = 1,
      toSr = 10,
    } = req.query;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return next(badRequest('Invalid store ID'));
    }

    const store = await Store.findOne({ _id: id, isDeleted: { $ne: true } })
      .select('name storeCode location')
      .lean();
    if (!store) {
      return next(notFound('Store not found'));
    }

    const matchFilter = buildLogMatchFilter(id, req.query);
    let skipCount = 0;
    let limitCount = 10000;

    if (String(scope).toLowerCase() === 'page') {
      const pNum = Math.max(1, parseInt(page, 10) || 1);
      const lNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));
      skipCount = (pNum - 1) * lNum;
      limitCount = lNum;
    } else if (String(scope).toLowerCase() === 'range') {
      const startSr = Math.max(1, parseInt(fromSr, 10) || 1);
      const endSr = Math.max(startSr, parseInt(toSr, 10) || startSr);
      skipCount = startSr - 1;
      limitCount = Math.min(10000, endSr - startSr + 1);
    }

    const logs = await StoreInventoryLog.find(matchFilter)
      .sort({ createdAt: -1 })
      .skip(skipCount)
      .limit(limitCount)
      .lean();

    const safeStoreName = (store.name || 'store').replace(/[^a-zA-Z0-9_-]/g, '_');
    const dateStamp = new Date().toISOString().slice(0, 10);

    if (String(format).toLowerCase() === 'csv') {
      const escapeCsv = (val) => {
        const s = String(val ?? '');
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const headers = [
        'Sr. No.',
        'Date & Time',
        'Product Name',
        'Barcode',
        'Batch Number',
        'Type',
        'Quantity',
        'Previous Stock',
        'New Stock',
        'MRP',
        'Offline Selling Price',
        'Reason / Reference',
        'Done By',
      ];
      const csvLines = [headers.map(escapeCsv).join(',')];
      logs.forEach((item, idx) => {
        const isMinus = item.type === 'MINUS';
        const isReturn = item.type === 'RETURN';
        csvLines.push(
          [
            skipCount + idx + 1,
            formatIstDateTime(item.createdAt),
            item.productName || '—',
            item.barcode || '—',
            item.batchNumber || '—',
            isReturn ? 'RETURN (+)' : isMinus ? 'SOLD (-)' : 'ADD (+)',
            isMinus ? `-${item.quantity}` : `+${item.quantity}`,
            item.previousStock ?? 0,
            item.newStock ?? 0,
            Number(item.mrp || 0).toFixed(2),
            Number(item.offlineSellingPrice || 0).toFixed(2),
            item.referenceId ? `${item.reason} (${item.referenceId})` : (item.reason || '—'),
            item.performedBy || 'System',
          ]
            .map(escapeCsv)
            .join(',')
        );
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeStoreName}_inventory_logs_${dateStamp}.csv"`
      );
      return res.status(200).send('\uFEFF' + csvLines.join('\r\n'));
    }

    if (String(format).toLowerCase() === 'pdf') {
      const doc = new PDFDocument({ margin: 28, size: 'A4', layout: 'landscape' });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeStoreName}_inventory_logs_${dateStamp}.pdf"`
      );
      doc.pipe(res);

      doc.fontSize(15).font('Helvetica-Bold').text(`${store.name} (${store.storeCode || ''}) - Inventory Movement Report`);
      doc.fontSize(9).font('Helvetica').fillColor('#555555').text(
        `Generated: ${formatIstDateTime(new Date())}  |  Total Entries: ${logs.length}`
      );
      doc.moveDown(0.8);

      const cols = [
        { label: 'Date & Time', x: 28, w: 98 },
        { label: 'Product Name', x: 128, w: 135 },
        { label: 'Barcode', x: 265, w: 78 },
        { label: 'Batch', x: 345, w: 62 },
        { label: 'Type', x: 409, w: 45 },
        { label: 'Qty', x: 456, w: 38 },
        { label: 'Stock', x: 496, w: 58 },
        { label: 'MRP', x: 556, w: 46 },
        { label: 'Selling', x: 604, w: 50 },
        { label: 'Reason / Ref', x: 656, w: 158 },
      ];

      const drawHeader = (yPos) => {
        doc.rect(28, yPos, 786, 20).fill('#ea580c');
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8);
        for (const c of cols) {
          doc.text(c.label, c.x + 3, yPos + 6, { width: c.w - 4, ellipsis: true });
        }
        return yPos + 22;
      };

      let y = drawHeader(doc.y);

      logs.forEach((item, idx) => {
        if (y > 540) {
          doc.addPage({ margin: 28, size: 'A4', layout: 'landscape' });
          y = drawHeader(28);
        }

        if (idx % 2 === 1) {
          doc.rect(28, y - 2, 786, 18).fill('#f9fafb');
        }

        const isMinus = item.type === 'MINUS';
        const isReturn = item.type === 'RETURN';
        const rowValues = [
          formatIstDateTime(item.createdAt),
          item.productName || '—',
          item.barcode || '—',
          item.batchNumber || '—',
          isReturn ? 'RETURN (+)' : isMinus ? 'SOLD (-)' : '+ ADD',
          `${isMinus ? '-' : '+'}${item.quantity}`,
          `${item.previousStock} -> ${item.newStock}`,
          `Rs.${Number(item.mrp || 0).toFixed(2)}`,
          `Rs.${Number(item.offlineSellingPrice || 0).toFixed(2)}`,
          item.referenceId ? `${item.reason} (${item.referenceId})` : (item.reason || '—'),
        ];

        doc.font('Helvetica').fontSize(7.5);
        cols.forEach((c, ci) => {
          if (ci === 4 || ci === 5) {
            doc.fillColor(isReturn ? '#2563eb' : isMinus ? '#dc2626' : '#15803d').font('Helvetica-Bold');
          } else {
            doc.fillColor('#111827').font('Helvetica');
          }
          doc.text(String(rowValues[ci]), c.x + 3, y + 2, { width: c.w - 4, height: 14, ellipsis: true });
        });

        y += 18;
      });

      doc.end();
      return;
    }

    // Default: Excel (.xlsx)
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(view === 'summary' ? 'Daily Summary' : 'Inventory Logs');

    sheet.mergeCells('A1:L1');
    const titleCell = sheet.getCell('A1');
    titleCell.value = `${store.name} (${store.storeCode || ''}) - Store Inventory Movement Report`;
    titleCell.font = { bold: true, size: 13 };

    sheet.mergeCells('A2:L2');
    const subCell = sheet.getCell('A2');
    subCell.value = `Generated On: ${formatIstDateTime(new Date())} | Total Records: ${logs.length}`;
    subCell.font = { size: 10, color: { argb: 'FF555555' } };

    sheet.addRow([]);

    const headerRow = sheet.addRow([
      'Date & Time',
      'Product Name',
      'Barcode',
      'Batch Number',
      'Type',
      'Quantity',
      'Previous Stock',
      'New Stock',
      'MRP (₹)',
      'Offline Selling Price (₹)',
      'Reason / Reference',
      'Done By',
    ]);

    headerRow.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEA580C' } };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
    });

    for (const item of logs) {
      const isMinus = item.type === 'MINUS';
      const isReturn = item.type === 'RETURN';
      const row = sheet.addRow([
        formatIstDateTime(item.createdAt),
        item.productName || '—',
        item.barcode || '—',
        item.batchNumber || '—',
        isReturn ? 'RETURN (+)' : isMinus ? 'SOLD (-)' : 'ADD (+)',
        isMinus ? `-${item.quantity}` : `+${item.quantity}`,
        item.previousStock ?? 0,
        item.newStock ?? 0,
        Number(item.mrp || 0),
        Number(item.offlineSellingPrice || 0),
        item.referenceId ? `${item.reason} (${item.referenceId})` : (item.reason || '—'),
        item.performedBy || 'System',
      ]);

      const typeCell = row.getCell(5);
      const qtyCell = row.getCell(6);
      const colorArgb = isReturn ? 'FF2563EB' : isMinus ? 'FFDC2626' : 'FF15803D';
      typeCell.font = { bold: true, color: { argb: colorArgb } };
      qtyCell.font = { bold: true, color: { argb: colorArgb } };
    }

    sheet.columns = [
      { width: 22 },
      { width: 30 },
      { width: 18 },
      { width: 14 },
      { width: 12 },
      { width: 12 },
      { width: 15 },
      { width: 13 },
      { width: 12 },
      { width: 22 },
      { width: 28 },
      { width: 18 },
    ];

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeStoreName}_inventory_logs_${dateStamp}.xlsx"`
    );

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return next(error);
  }
};
