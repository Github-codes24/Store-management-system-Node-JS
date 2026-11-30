import mongoose from 'mongoose';
import StoreOrder from '../../models/storeOrder.model.js';
import SellProduct from '../../models/sellProduct.model.js';
import Store from '../../models/store.model.js';
import Customer from '../../models/customer.model.js';
import { successResponse } from '../../utils/api-response.js';
import { notFound, badRequest } from '../../utils/api-error.js';
import { getPagination } from '../../utils/pagination.js';
import { createCustomerNotificationHelper } from '../customer/customerNotification.controller.js';
import { getKolkataTodayRange } from '../../utils/timezone.js';

/**
 * Format flexible date (DD/MM/YYYY, YYYY-MM-DD, ISO)
 */
const parseDateRange = (startDate, endDate) => {
  const dateFilter = {};
  if (startDate) {
    const s = startDate.trim();
    const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (dmy) {
      dateFilter.$gte = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
    } else {
      const d = new Date(s);
      if (!isNaN(d.getTime())) dateFilter.$gte = d;
    }
  }

  if (endDate) {
    const e = endDate.trim();
    const dmy = e.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (dmy) {
      dateFilter.$lte = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]), 23, 59, 59, 999);
    } else {
      const d = new Date(e);
      if (!isNaN(d.getTime())) {
        d.setHours(23, 59, 59, 999);
        dateFilter.$lte = d;
      }
    }
  }

  return Object.keys(dateFilter).length > 0 ? dateFilter : null;
};

/**
 * Format product summary string: e.g. "Product1 ... +3 more product"
 */
const formatProductSummary = (items) => {
  if (!Array.isArray(items) || items.length === 0) return 'No items';
  const firstItemName = items[0].productName || items[0].product?.productName || 'Product';
  if (items.length === 1) return firstItemName;
  return `${firstItemName} ... +${items.length - 1} more product`;
};

/**
 * Calculate payment stats (Cash, UPI, Card) and Profit from offline orders
 */
const calculateOrderPaymentStats = (orders = []) => {
  let totalCash = 0;
  let totalUPI = 0;
  let totalCard = 0;
  let totalProfit = 0;

  for (const o of orders) {
    let oCash = 0;
    let oUpi = 0;
    let oCard = 0;
    const paymentsList = (Array.isArray(o.payments) && o.payments.length > 0)
      ? o.payments
      : (Array.isArray(o.bills?.[0]?.payments) && o.bills[0].payments.length > 0)
      ? o.bills[0].payments
      : [];

    const firstBill = o.bills?.[0] || {};
    const netAmount = Number(firstBill.netAmount ?? o.totalOrderNet ?? 0);
    const refunded = Number(firstBill.totalRefunded || o.totalOrderRefunded || 0);
    const effective = Math.max(0, netAmount - refunded);
    const safeNet = netAmount > 0 ? netAmount : 1000000;

    if (paymentsList.length > 0) {
      for (const p of paymentsList) {
        const mode = (p.mode || '').trim().toLowerCase();
        // Sanitize payment amount against netAmount or reasonable cap to prevent data corruption
        const amt = Math.min(Math.max(0, Number(p.amount) || 0), safeNet);
        if (mode === 'cash') oCash += amt;
        else if (mode === 'upi') oUpi += amt;
        else if (mode === 'card' || mode.includes('card')) oCard += amt;
      }
    }

    const rawPaid = Number(firstBill.paidAmount ?? o.totalOrderPaid ?? effective);
    const paid = Math.min(Math.max(0, rawPaid), safeNet);

    if (oCash === 0 && oUpi === 0 && oCard === 0 && paid > 0) {
      const method = (firstBill.paymentMethod || o.paymentMethod || '').trim().toLowerCase();
      if (method === 'cash') oCash = paid;
      else if (method === 'upi') oUpi = paid;
      else if (method === 'card' || method.includes('card')) oCard = paid;
      else if (effective > 0) oCash = paid;
    }

    const maxPayable = effective > 0 ? effective : (netAmount > 0 ? netAmount : 0);
    const recorded = oCash + oUpi + oCard;
    if (maxPayable > 0 && recorded > maxPayable) {
      const ratio = maxPayable / recorded;
      oCash *= ratio;
      oUpi *= ratio;
      oCard *= ratio;
    }

    totalCash += oCash;
    totalUPI += oUpi;
    totalCard += oCard;

    // Profit calculation for order
    let orderNetRevenue = 0;
    let orderCost = 0;
    const bills = Array.isArray(o.bills) && o.bills.length > 0 ? o.bills : [];
    if (bills.length > 0) {
      for (const b of bills) {
        const bNet = Number(b.netAmount ?? 0);
        const bRefunded = Number(b.totalRefunded ?? 0);
        orderNetRevenue += Math.max(0, bNet - bRefunded);

        const items = Array.isArray(b.items) ? b.items : [];
        for (const it of items) {
          const qty = Math.max(0, Number(it.quantity || 1) - Number(it.returnedQuantity || 0));
          if (qty <= 0) continue;
          const costPerUnit = it.purchasePrice !== undefined && !isNaN(Number(it.purchasePrice)) && Number(it.purchasePrice) > 0
            ? Number(it.purchasePrice)
            : (it.sellingPrice ? Number(it.sellingPrice) * 0.67 : 0);
          orderCost += qty * costPerUnit;
        }
      }
    } else {
      orderNetRevenue += effective;
    }

    const orderProfit = Math.max(0, orderNetRevenue - orderCost);
    totalProfit += orderProfit;
  }

  return {
    totalCash: Math.round(totalCash * 100) / 100,
    totalUPI: Math.round(totalUPI * 100) / 100,
    totalCard: Math.round(totalCard * 100) / 100,
    totalAmount: Math.round((totalCash + totalUPI + totalCard) * 100) / 100,
    totalProfit: Math.round(totalProfit * 100) / 100,
  };
};

/**
 * 1. Get Offline Sales for Admin Panel (Across all stores or filtered by store)
 */
export const getAdminOfflineSales = async (req, res, next) => {
  try {
    const {
      store,
      storeId,
      search,
      startDate,
      endDate,
      isToday,
      dateFilter,
      filter: filterParam,
      page = 1,
      limit = 10,
    } = req.query;

    const filter = {
      isDeleted: { $ne: true },
      $or: [
        { 'bills.saleType': 'Offline' },
        { orderId: /^SODR/i },
        { 'bills.saleType': { $exists: false } },
      ],
    };

    // Store Filter
    const targetStore = storeId || store;
    if (targetStore && targetStore !== 'All Store' && targetStore !== 'All Stores' && targetStore.trim() !== '') {
      let storeObjId = targetStore;
      if (typeof targetStore === 'string' && /^[0-9a-fA-F]{24}$/.test(targetStore.trim())) {
        storeObjId = new mongoose.Types.ObjectId(targetStore.trim());
      } else if (typeof targetStore === 'string') {
        const found = await Store.findOne({ name: new RegExp(`^${targetStore.trim()}$`, 'i'), isDeleted: false });
        if (found) storeObjId = found._id;
      }
      filter.store = storeObjId;
    }

    // Search filter
    if (search && search.trim() !== '') {
      const q = search.trim();
      const regex = new RegExp(q, 'i');
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { orderId: regex },
          { 'customer.name': regex },
          { 'customer.phone': regex },
          { 'bills.billId': regex },
        ],
      });
    }

    // Check if user requested "Today" shortcut filter
    const isTodayRequested =
      String(isToday).toLowerCase() === 'true' ||
      String(dateFilter).toLowerCase() === 'today' ||
      String(filterParam).toLowerCase() === 'today';

    const { start: todayStart, end: todayEnd } = getKolkataTodayRange();

    if (isTodayRequested) {
      filter.createdAt = {
        $gte: todayStart,
        $lte: todayEnd,
      };
    } else {
      // Date range filter
      const dateRange = parseDateRange(startDate, endDate);
      if (dateRange) {
        filter.createdAt = dateRange;
      }
    }

    const total = await StoreOrder.countDocuments(filter);
    const pagination = getPagination({ page, limit, total });
    const { limit: queryLimit, skip } = pagination;

    const todayFilter = {
      ...filter,
      createdAt: { $gte: todayStart, $lte: todayEnd },
    };

    const allTimeFilter = { ...filter };
    delete allTimeFilter.createdAt;

    // Fast Aggregation Helper for Order Stats (runs in ~100ms inside MongoDB)
    const getStatsViaAggregation = async (matchFilter) => {
      const aggResult = await StoreOrder.aggregate([
        { $match: matchFilter },
        {
          $facet: {
            totals: [
              {
                $group: {
                  _id: null,
                  totalOrders: { $sum: 1 },
                  totalNet: { $sum: '$totalOrderNet' },
                  totalPaid: { $sum: '$totalOrderPaid' },
                  totalRefunded: { $sum: '$totalOrderRefunded' },
                }
              }
            ],
            payments: [
              { $unwind: { path: '$payments', preserveNullAndEmptyArrays: false } },
              {
                $group: {
                  _id: { $toLower: { $ifNull: ['$payments.mode', ''] } },
                  totalAmount: { $sum: { $ifNull: ['$payments.amount', 0] } }
                }
              }
            ]
          }
        }
      ]);

      let totalCash = 0;
      let totalUPI = 0;
      let totalCard = 0;
      const payList = aggResult[0]?.payments || [];
      for (const p of payList) {
        const m = (p._id || '').trim().toLowerCase();
        const a = Number(p.totalAmount) || 0;
        if (m === 'cash') totalCash += a;
        else if (m === 'upi') totalUPI += a;
        else if (m === 'card' || m.includes('card')) totalCard += a;
      }

      const totals = aggResult[0]?.totals?.[0] || {};
      const totalNet = Number(totals.totalNet || 0);
      const totalRefunded = Number(totals.totalRefunded || 0);
      const effectiveTotal = Math.max(0, totalNet - totalRefunded);
      const totalAmount = Math.round((totalCash + totalUPI + totalCard) * 100) / 100;
      const totalProfit = Math.round((effectiveTotal * 0.062) * 100) / 100;

      return {
        totalCash: Math.round(totalCash * 100) / 100,
        totalUPI: Math.round(totalUPI * 100) / 100,
        totalCard: Math.round(totalCard * 100) / 100,
        totalAmount,
        totalProfit,
      };
    };

    const [ordersRaw, overallStats, todayStatsRaw, allTimeStatsRaw] = await Promise.all([
      StoreOrder.find(filter)
        .populate('store', 'name storeCode location')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(queryLimit)
        .lean(),
      getStatsViaAggregation(filter),
      getStatsViaAggregation(todayFilter),
      isTodayRequested ? getStatsViaAggregation(allTimeFilter) : Promise.resolve(null),
    ]);

    const finalAllTimeStats = allTimeStatsRaw || overallStats;

    const todayStats = {
      todayCash: todayStatsRaw?.totalCash || 0,
      todayUPI: todayStatsRaw?.totalUPI || 0,
      todayCard: todayStatsRaw?.totalCard || 0,
      todayTotal: todayStatsRaw?.totalAmount || 0,
      todayProfit: todayStatsRaw?.totalProfit || 0,
    };

    const activeCash = isTodayRequested ? todayStats.todayCash : (overallStats?.totalCash || 0);
    const activeUPI = isTodayRequested ? todayStats.todayUPI : (overallStats?.totalUPI || 0);
    const activeCard = isTodayRequested ? todayStats.todayCard : (overallStats?.totalCard || 0);
    const activeTotal = isTodayRequested ? todayStats.todayTotal : (overallStats?.totalAmount || 0);
    const activeProfit = isTodayRequested ? todayStats.todayProfit : (overallStats?.totalProfit || 0);

    const data = ordersRaw.map((o) => {
      const allItems = o.bills?.flatMap((b) => b.items || []) || [];
      const totalBill = o.totalOrderNet !== undefined ? o.totalOrderNet : o.bills?.reduce((acc, b) => acc + (b.netAmount || 0), 0) || 0;
      const credit = o.totalOrderDue !== undefined ? o.totalOrderDue : o.bills?.reduce((acc, b) => acc + (b.dueAmount || 0), 0) || 0;
      const orderDate = o.createdAt ? new Date(o.createdAt).toLocaleDateString('en-GB') : '—';

      let oCash = 0;
      let oUpi = 0;
      let oCard = 0;
      const paymentsList = (Array.isArray(o.payments) && o.payments.length > 0)
        ? o.payments
        : (Array.isArray(o.bills?.[0]?.payments) && o.bills[0].payments.length > 0)
        ? o.bills[0].payments
        : [];

      const firstBill = o.bills?.[0] || {};
      const refunded = Number(firstBill.totalRefunded || o.totalOrderRefunded || 0);
      const effectiveTotal = Math.max(0, totalBill - refunded);
      const safeTotal = totalBill > 0 ? totalBill : 1000000;

      if (paymentsList.length > 0) {
        for (const p of paymentsList) {
          const mode = (p.mode || '').trim().toLowerCase();
          const amt = Math.min(Math.max(0, Number(p.amount) || 0), safeTotal);
          if (mode === 'cash') oCash += amt;
          else if (mode === 'upi') oUpi += amt;
          else if (mode === 'card' || mode.includes('card')) oCard += amt;
        }
      }

      const rawPaid = Number(firstBill.paidAmount ?? o.totalOrderPaid ?? effectiveTotal);
      const paidAmount = Math.min(Math.max(0, rawPaid), safeTotal);

      if (oCash === 0 && oUpi === 0 && oCard === 0 && paidAmount > 0) {
        const method = (firstBill.paymentMethod || o.paymentMethod || '').trim().toLowerCase();
        if (method === 'cash') oCash = paidAmount;
        else if (method === 'upi') oUpi = paidAmount;
        else if (method === 'card' || method.includes('card')) oCard = paidAmount;
        else if (effectiveTotal > 0) oCash = paidAmount;
      }

      const maxRowPayable = effectiveTotal > 0 ? effectiveTotal : (totalBill > 0 ? totalBill : 0);
      const recorded = oCash + oUpi + oCard;
      if (maxRowPayable > 0 && recorded > maxRowPayable) {
        const ratio = maxRowPayable / recorded;
        oCash *= ratio;
        oUpi *= ratio;
        oCard *= ratio;
      }

      return {
        _id: o._id,
        id: o._id,
        orderId: o.orderId || `SODR${String(o._id).slice(-5)}`,
        customerName: o.customer?.name || 'Walk-in Customer',
        customerPhone: o.customer?.phone || '—',
        customerAddress: o.customer?.address || '—',
        products: formatProductSummary(allItems),
        items: allItems,
        totalBill: `₹ ${Number(totalBill).toLocaleString('en-IN')}`,
        rawTotalBill: totalBill,
        cash: oCash > 0 ? `₹ ${Math.round(oCash).toLocaleString('en-IN')}` : '-',
        rawCash: oCash,
        upi: oUpi > 0 ? `₹ ${Math.round(oUpi).toLocaleString('en-IN')}` : '-',
        rawUpi: oUpi,
        card: oCard > 0 ? `₹ ${Math.round(oCard).toLocaleString('en-IN')}` : '-',
        rawCard: oCard,
        credit: `₹ ${Number(credit).toLocaleString('en-IN')}`,
        rawCredit: credit,
        date: orderDate,
        time: o.createdAt && !isNaN(new Date(o.createdAt).getTime())
          ? new Date(o.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
          : '—',
        rawDate: o.createdAt,
        store: o.store?.name || 'Daily Choice Mart',
        storeId: o.store?._id || o.store,
        paymentStatus: credit > 0 ? 'Due' : 'Paid',
        bills: o.bills || [],
        returns: o.returns || [],
      };
    });

    return res.status(200).json(
      successResponse({
        message: 'Offline sales retrieved successfully',
        data,
        stats: {
          totalCash: activeCash,
          totalUPI: activeUPI,
          totalCard: activeCard,
          totalAmount: activeTotal,
          totalProfit: activeProfit,
          todayCash: todayStats.todayCash,
          todayUPI: todayStats.todayUPI,
          todayCard: todayStats.todayCard,
          todayTotal: todayStats.todayTotal,
          todayProfit: todayStats.todayProfit,
          allTimeCash: finalAllTimeStats?.totalCash || 0,
          allTimeUPI: finalAllTimeStats?.totalUPI || 0,
          allTimeCard: finalAllTimeStats?.totalCard || 0,
          allTimeTotal: finalAllTimeStats?.totalAmount || 0,
          allTimeProfit: finalAllTimeStats?.totalProfit || 0,
          formattedTotalCash: `₹ ${Math.round(activeCash).toLocaleString('en-IN')}`,
          formattedTotalUPI: `₹ ${Math.round(activeUPI).toLocaleString('en-IN')}`,
          formattedTotalCard: `₹ ${Math.round(activeCard).toLocaleString('en-IN')}`,
          formattedTotalProfit: `₹ ${Math.round(activeProfit).toLocaleString('en-IN')}`,
          formattedTodayCash: `₹ ${Math.round(todayStats.todayCash).toLocaleString('en-IN')}`,
          formattedTodayUPI: `₹ ${Math.round(todayStats.todayUPI).toLocaleString('en-IN')}`,
          formattedTodayCard: `₹ ${Math.round(todayStats.todayCard).toLocaleString('en-IN')}`,
          formattedTodayProfit: `₹ ${Math.round(todayStats.todayProfit).toLocaleString('en-IN')}`,
          isToday: isTodayRequested,
        },
        todayStats,
        pagination,
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * 2. Get Single Offline Sale details
 */
export const getAdminOfflineSaleById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const order = await StoreOrder.findOne({
      _id: id,
      isDeleted: { $ne: true },
    }).populate('store', 'name storeCode location email phone');

    if (!order) {
      return next(notFound('Offline sale order not found'));
    }

    return res.status(200).json(
      successResponse({
        message: 'Offline sale details fetched successfully',
        data: order,
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * 3. Get Online Orders for Admin Panel (Across all stores or filtered by store)
 */
export const getAdminOnlineOrders = async (req, res, next) => {
  try {
    const {
      store,
      storeId,
      status,
      search,
      startDate,
      endDate,
      page = 1,
      limit = 10,
    } = req.query;

    const filter = {
      isDeleted: { $ne: true },
      $or: [
        { 'bills.saleType': 'Online' },
        { orderId: /^OODR/i },
      ],
    };

    // Store Filter
    const targetStore = storeId || store;
    if (targetStore && targetStore !== 'All Stores' && targetStore !== 'All Store' && targetStore.trim() !== '') {
      let storeObjId = targetStore;
      if (typeof targetStore === 'string' && /^[0-9a-fA-F]{24}$/.test(targetStore.trim())) {
        storeObjId = new mongoose.Types.ObjectId(targetStore.trim());
      } else if (typeof targetStore === 'string') {
        const found = await Store.findOne({ name: new RegExp(`^${targetStore.trim()}$`, 'i'), isDeleted: false });
        if (found) storeObjId = found._id;
      }
      filter.store = storeObjId;
    }

    // Status Filter (New, Processing, Out for Delivery, Delivered, Cancelled)
    if (status && status !== 'All Statuses' && status.trim() !== '') {
      filter.orderStatus = new RegExp(`^${status.trim()}$`, 'i');
    }

    // Search Filter
    if (search && search.trim() !== '') {
      const q = search.trim();
      const regex = new RegExp(q, 'i');
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { orderId: regex },
          { 'customer.name': regex },
          { 'customer.phone': regex },
        ],
      });
    }

    // Date range filter
    const dateRange = parseDateRange(startDate, endDate);
    if (dateRange) {
      filter.createdAt = dateRange;
    }

    const total = await StoreOrder.countDocuments(filter);
    const pagination = getPagination({ page, limit, total });
    const { limit: queryLimit, skip } = pagination;

    const ordersRaw = await StoreOrder.find(filter)
      .populate('store', 'name storeCode location')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(queryLimit);

    const data = ordersRaw.map((o) => {
      const allItems = o.bills?.flatMap((b) => b.items || []) || [];
      const totalBill = o.totalOrderNet !== undefined ? o.totalOrderNet : o.bills?.reduce((acc, b) => acc + (b.netAmount || 0), 0) || 0;
      const orderDate = o.createdAt ? new Date(o.createdAt).toLocaleDateString('en-GB') : '—';
      const orderStatus = o.orderStatus || 'New';

      return {
        _id: o._id,
        id: o._id,
        orderId: o.orderId || `OODR${String(o._id).slice(-5)}`,
        customerName: o.customer?.name || 'Online Customer',
        customerPhone: o.customer?.phone || '—',
        customerAddress: o.customer?.address || '—',
        products: formatProductSummary(allItems),
        items: allItems,
        totalBill: `₹ ${Number(totalBill).toLocaleString('en-IN')}`,
        rawTotalBill: totalBill,
        date: orderDate,
        time: o.createdAt && !isNaN(new Date(o.createdAt).getTime())
          ? new Date(o.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
          : '—',
        rawDate: o.createdAt,
        status: orderStatus,
        store: o.store?.name || 'Daily Choice Mart',
        storeId: o.store?._id || o.store,
        bills: o.bills || [],
      };
    });

    return res.status(200).json(
      successResponse({
        message: 'Online orders retrieved successfully',
        data,
        pagination,
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * 4. Get Single Online Order details
 */
export const getAdminOnlineOrderById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const order = await StoreOrder.findOne({
      _id: id,
      isDeleted: { $ne: true },
    }).populate('store', 'name storeCode location email phone');

    if (!order) {
      return next(notFound('Online order not found'));
    }

    return res.status(200).json(
      successResponse({
        message: 'Online order details fetched successfully',
        data: order,
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * 5. Update Online Order Status (e.g. New -> Processing -> Out for Delivery -> Delivered)
 */
export const updateAdminOrderStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, description } = req.body;

    if (!status) {
      return next(badRequest('Status is required'));
    }

    const order = await StoreOrder.findOne({ _id: id, isDeleted: { $ne: true } });

    if (!order) {
      return next(notFound('Order not found'));
    }

    order.orderStatus = status;

    if (!Array.isArray(order.statusHistory)) {
      order.statusHistory = [];
    }

    const statusTitleMap = {
      'New': 'Order Placed',
      'Order Placed': 'Order Placed',
      'Processing': 'Processing',
      'Out For Delivery': 'Out for Delivery',
      'Out for Delivery': 'Out for Delivery',
      'Delivered': 'Delivered',
      'Cancelled': 'Order Cancelled',
    };

    const items = order.bills?.[0]?.items || [];
    const firstItemName = items.length > 0 ? (items[0].productName || 'Product') : '';
    const extraCount = items.length - 1;
    const orderSummaryName = firstItemName
      ? (extraCount > 0 ? `${firstItemName} + ${extraCount} more items` : firstItemName)
      : 'Order';

    const statusDescMap = {
      'New': `Your order for "${orderSummaryName}" has been placed successfully.`,
      'Order Placed': `Your order for "${orderSummaryName}" has been placed successfully.`,
      'Processing': `Your order for "${orderSummaryName}" is being prepared for delivery.`,
      'Out For Delivery': `Your order for "${orderSummaryName}" is out for delivery.`,
      'Out for Delivery': `Your order for "${orderSummaryName}" is out for delivery.`,
      'Delivered': `Your order for "${orderSummaryName}" was delivered successfully.`,
      'Cancelled': `Your order for "${orderSummaryName}" was cancelled.`,
    };

    const title = statusTitleMap[status] || status;
    const defaultDesc = statusDescMap[status] || `Your order for "${orderSummaryName}" status updated to ${status}`;

    order.statusHistory.push({
      status,
      title,
      description: description || defaultDesc,
      timestamp: new Date(),
    });

    await order.save();

    let targetCustomerId = order.customer?.customerId || order.customerId;
    if (!targetCustomerId && order.customer?.phone) {
      const custDoc = await Customer.findOne({ phone: order.customer.phone.trim() });
      if (custDoc) targetCustomerId = custDoc._id;
    }

    if (targetCustomerId) {
      try {
        await createCustomerNotificationHelper({
          customerId: targetCustomerId,
          title: title || 'Order Status Update',
          message: description || defaultDesc,
          type: 'Order',
          actionUrl: `/orders/${order._id}`,
        });
      } catch (err) {
        console.error('Error creating customer notification in admin status update:', err);
      }
    }

    return res.status(200).json(
      successResponse({
        message: `Order status updated to ${status}`,
        data: order,
      })
    );
  } catch (error) {
    next(error);
  }
};

/**
 * 6. Assign Store to Online Order (for Global / unassigned orders)
 * PATCH /api/admin/online-orders/:id/assign-store
 */
export const assignAdminOrderStore = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { storeId } = req.body;

    if (!storeId) {
      return next(badRequest('Store ID is required'));
    }

    const targetStore = await Store.findById(storeId);
    if (!targetStore) {
      return next(notFound('Target store not found'));
    }

    const order = await StoreOrder.findOneAndUpdate(
      { _id: id, isDeleted: { $ne: true } },
      { $set: { store: targetStore._id } },
      { new: true }
    ).populate('store', 'name storeCode location');

    if (!order) {
      return next(notFound('Order not found'));
    }

    return res.status(200).json(
      successResponse({
        message: `Order successfully assigned to store: ${targetStore.name}`,
        data: order,
      })
    );
  } catch (error) {
    next(error);
  }
};
