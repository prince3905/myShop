const mongoose = require("mongoose");
const Sale = require("../models/CustomerSale");
const logger = require("../utils/logger");
const Product = require("../models/Product");
const ProductModel = require("../models/ProductModel");
const ProductVariation = require("../models/ProductVariation");
const Stock = require("../models/Stock");
const StockTransaction = require("../models/StockTransaction");
const SaleReturn = require("../models/SaleReturn");
const SaleLedger = require("../models/SaleLedger");
const Customer = require("../models/Customer");
const { applyStockTransaction } = require("../utils/stock.service");
const { createSaleLedgerEntry } = require("../utils/saleLedger.service");
const { logEntityAudit } = require("../utils/entityAudit.service");
const {
  getCustomerDuplicateMessage,
  normalizeCustomerPhone,
  syncCustomerAccountSnapshot,
  syncCustomerAccountSnapshotDebounced,
} = require("../utils/customerAccount.service");
const { generateInvoiceNo } = require("../utils/invoice.service");

const isSuperAdminGlobal = (req) =>
  req.user?.role === "SUPER_ADMIN" && !req.shopId;

// ... (existing code) ...

// Helper to get start and end of a specific date (default Today)
const getDateRange = (dateStr) => {
  const date = dateStr ? new Date(dateStr) : new Date();
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const end = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
  return { start, end };
};

exports.getZReport = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const { date } = req.query; // Optional date param
    const { start, end } = getDateRange(date);
    const query = { shop: req.shopId, createdAt: { $gte: start, $lte: end } };

    // Fetch Sales
    const sales = await Sale.find(query).select("paymentMethod paymentBreakdown totalAmount dueAmount paidAmount walletUsedAmount");
    
    // Fetch Returns
    const returns = await SaleReturn.find({ shop: req.shopId, createdAt: { $gte: start, $lte: end } }).select("refundAmount creditAmount totalAmount");

    let totalSales = 0;
    let totalCash = 0;
    let totalCard = 0;
    let totalDigital = 0;
    let totalWallet = 0;
    let totalDue = 0;
    let totalRefund = 0;
    let transactionCount = 0;

    sales.forEach((sale) => {
      totalSales += Number(sale.totalAmount || 0);
      totalDue += Number(sale.dueAmount || 0);
      transactionCount++;

      // Calculate payment methods from breakdown or fallback to paymentMethod
      if (sale.paymentBreakdown && sale.paymentBreakdown.length > 0) {
        sale.paymentBreakdown.forEach((p) => {
          const amt = Number(p.amount || 0);
          const method = p.method?.toUpperCase();
          if (method === "CASH") totalCash += amt;
          else if (method === "CARD") totalCard += amt;
          else if (["UPI", "BANK", "ONLINE"].includes(method)) totalDigital += amt;
          else if (method === "CREDIT" || method === "STORE_CREDIT") totalWallet += amt; // Wallet/Credit
        });
      } else {
        // Fallback logic if no breakdown exists (older sales)
        const method = sale.paymentMethod?.toUpperCase();
        const amt = Number(sale.paidAmount || 0);
        if (method === "CASH") totalCash += amt;
        else if (method === "CARD") totalCard += amt;
        else if (["UPI", "BANK", "ONLINE"].includes(method)) totalDigital += amt;
      }
      
      // Add wallet used amount to totalWallet
      totalWallet += Number(sale.walletUsedAmount || 0);
    });

    // Summarize Returns
    returns.forEach((ret) => {
      totalRefund += Number(ret.totalAmount || 0);
    });

    const netCash = totalCash; // Cash in hand before deducting refunds (usually refunds are separate or cash out)
    const systemTotal = totalSales;
    
    // What should be in the drawer: Opening Balance (if tracked) + Cash Sales - Cash Refunds
    // Since we don't track Opening Balance yet, we just show Expected Cash from Sales.
    const expectedCashInDrawer = netCash; 

    return res.status(200).json({
      success: true,
      data: {
        date: start,
        transactionCount,
        salesSummary: {
          grossSales: totalSales,
          netSales: totalSales - totalRefund,
          totalReturns: totalRefund,
          totalDue: totalDue, // Outstanding credit sales
        },
        paymentBreakdown: {
          cash: totalCash,
          card: totalCard,
          digital: totalDigital, // UPI/Bank/Online
          wallet: totalWallet,
        },
        expectedCashInDrawer: expectedCashInDrawer,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error generating Z-Report",
      error: "Internal server error",
    });
  }
};
const ALLOWED_REFUND_METHODS = new Set(["CASH", "BANK", "ONLINE", "UPI", "CARD", "STORE_CREDIT"]);
const ALLOWED_PAYMENT_METHODS = new Set(["CASH", "BANK", "ONLINE", "UPI", "CARD", "CHEQUE"]);
const ALLOWED_SALE_PAYMENT_METHODS = new Set(["CASH", "UPI", "CARD", "BANK", "ONLINE", "CREDIT", "SPLIT"]);

const normalizeCollectionSplitPayments = (rows = []) => {
  const byMethod = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const method = `${row?.method || ""}`.trim().toUpperCase();
    const amount = roundAmount(Math.max(0, Number(row?.amount || 0)));
    if (!ALLOWED_PAYMENT_METHODS.has(method) || amount <= 0) {
      return;
    }
    byMethod.set(method, roundAmount((byMethod.get(method) || 0) + amount));
  });
  return Array.from(byMethod.entries()).map(([method, amount]) => ({ method, amount }));
};

const mergeSalePaymentBreakdown = ({ existingBreakdown = [], existingMethod = "CASH", existingPaid = 0, newRows = [] }) => {
  const totalsByMethod = new Map();
  const baseRows = Array.isArray(existingBreakdown) && existingBreakdown.length > 0
    ? existingBreakdown
    : (Number(existingPaid || 0) > 0 && ALLOWED_PAYMENT_METHODS.has(`${existingMethod || ""}`.trim().toUpperCase())
        ? [{ method: `${existingMethod}`.trim().toUpperCase(), amount: Number(existingPaid || 0) }]
        : []);

  baseRows.forEach((row) => {
    const method = `${row?.method || ""}`.trim().toUpperCase();
    const amount = roundAmount(Math.max(0, Number(row?.amount || 0)));
    if (!method || amount <= 0) return;
    totalsByMethod.set(method, roundAmount((totalsByMethod.get(method) || 0) + amount));
  });

  newRows.forEach((row) => {
    const method = `${row?.method || ""}`.trim().toUpperCase();
    const amount = roundAmount(Math.max(0, Number(row?.amount || 0)));
    if (!method || amount <= 0) return;
    totalsByMethod.set(method, roundAmount((totalsByMethod.get(method) || 0) + amount));
  });

  return Array.from(totalsByMethod.entries()).map(([method, amount]) => ({ method, amount }));
};
const canViewSensitiveFinancials = (req) =>
  ["SUPER_ADMIN", "ADMIN"].includes(`${req.user?.role || ""}`);

const roundAmount = (value) => Number(Number(value || 0).toFixed(2));

const getSaleNetPayableAmount = (sale = {}) =>
  Math.max(
    0,
    roundAmount(Number(sale?.totalAmount || 0) - Number(sale?.returnedAmount || 0)),
  );

const getSaleCollectibleDue = (sale = {}) =>
  Math.max(
    0,
    roundAmount(
      getSaleNetPayableAmount(sale) -
        Number(sale?.paidAmount || 0) -
        Number(sale?.walletUsedAmount || 0),
    ),
  );

const saleCollectibleDueExpr = () => ({
  $max: [
    0,
    {
      $subtract: [
        {
          $subtract: [
            {
              $subtract: [
                { $ifNull: ["$totalAmount", 0] },
                { $ifNull: ["$returnedAmount", 0] },
              ],
            },
            { $ifNull: ["$paidAmount", 0] },
          ],
        },
        { $ifNull: ["$walletUsedAmount", 0] },
      ],
    },
  ],
});

const getNetSaleItemQuantity = (item = {}) =>
  Math.max(0, Number(item?.quantity || 0) - Number(item?.returnedQuantity || 0));

const normalizeSalePaymentMethod = (value = "CASH") => {
  const normalized = `${value || "CASH"}`.trim().toUpperCase();
  return ALLOWED_SALE_PAYMENT_METHODS.has(normalized) ? normalized : null;
};

const normalizeSplitPayments = (rows = []) =>
  (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      method: normalizeSalePaymentMethod(row?.method),
      amount: roundAmount(Math.max(0, Number(row?.amount || 0))),
    }))
    .filter((row) => row.method && row.amount > 0);

const sumSaleReturnedByVariation = async ({ shopId, saleId }) => {
  const rows = await SaleReturn.aggregate([
    { $match: { shop: shopId, sale: saleId, status: "APPROVED" } },
    { $unwind: "$items" },
    { $group: { _id: "$items.variationId", qty: { $sum: "$items.quantity" } } },
  ]);

  const result = new Map();
  rows.forEach((r) => {
    result.set(`${r._id}`, Number(r.qty || 0));
  });
  return result;
};

const getSaleReturnTotals = async ({ shopId, saleId }) => {
  const rows = await SaleReturn.aggregate([
    { $match: { shop: shopId, sale: saleId, status: "APPROVED" } },
    {
      $group: {
        _id: null,
        qty: { $sum: "$totalQuantity" },
        amount: { $sum: "$totalAmount" },
        refund: { $sum: "$refundAmount" },
        dueAdjusted: { $sum: "$dueAdjustedAmount" },
        credit: { $sum: "$creditAmount" },
      },
    },
  ]);

  return {
    qty: Number(rows[0]?.qty || 0),
    amount: Number(rows[0]?.amount || 0),
    refund: Number(rows[0]?.refund || 0),
    dueAdjusted: Number(rows[0]?.dueAdjusted || 0),
    credit: Number(rows[0]?.credit || 0),
  };
};

const buildVariationSnapshot = (variation, rawItem = {}, userRole = "STAFF") => {
  const qty = Math.max(0, Number(rawItem?.quantity || 0));
  
  // PRICE VALIDATION: Prevent unauthorized price overrides
  // Only SUPER_ADMIN and ADMIN can set custom prices
  const catalogPrice = Number(variation?.sellingPrice ?? 0);
  const requestedPrice = Number(rawItem?.sellingPrice ?? rawItem?.price ?? catalogPrice);
  
  // Maximum discount allowed for non-privileged roles (10% by default)
  const MAX_DISCOUNT_PERCENT = 10;
  const minAllowedPrice = catalogPrice * (1 - MAX_DISCOUNT_PERCENT / 100);
  
  // STAFF and MANAGER cannot override price below catalog with >10% discount
  const isPrivilegedRole = ["SUPER_ADMIN", "ADMIN"].includes(userRole);
  const sellingPrice = isPrivilegedRole
    ? requestedPrice  // Privileged roles can set any price
    : Math.max(requestedPrice, minAllowedPrice);  // Enforce minimum price
  
  const costPrice = Number(variation?.costPrice || 0);
  const lineTotal = Number((qty * sellingPrice).toFixed(2));
  const categoryName =
    variation?.product?.category?.name ||
    rawItem?.categoryName ||
    rawItem?.category?.name ||
    "";
  const brandName =
    variation?.product?.brand?.name ||
    rawItem?.brandName ||
    rawItem?.brand?.name ||
    "";

  return {
    item: variation.product?._id || variation.product,
    variationId: variation._id,
    variationSku: variation.sku,
    itemName: variation.product?.name || rawItem?.itemName || "Item",
    model: variation.model?.name || rawItem?.model || "",
    size: variation.attributes?.size || rawItem?.size || "",
    color: variation.attributes?.color || rawItem?.color || "",
    categoryName,
    brandName,
    quantity: qty,
    purchasePrice: costPrice,
    sellingPrice,
    catalogPrice,
    priceOverride: sellingPrice !== catalogPrice ? {
      requested: requestedPrice,
      applied: sellingPrice,
      reason: isPrivilegedRole ? "privileged_role" : "max_discount_enforced",
    } : null,
    discount: 0,
    discountType: "FLAT",
    total: lineTotal,
    _variationRef: variation,
  };
};

const getSellableStock = (stock = {}) =>
  Math.max(
    0,
    Number(stock?.quantity || 0) - Number(stock?.reservedQuantity || 0) - Number(stock?.damagedQuantity || 0),
  );

const resolveVariation = async (shopId, rawItem = {}) => {
  const variationId = `${rawItem?.variationId || ""}`.trim();
  const variationSku = `${rawItem?.variationSku || rawItem?.variations || ""}`.trim();

  if (variationId && mongoose.Types.ObjectId.isValid(variationId)) {
    const byId = await ProductVariation.findOne({ _id: variationId, shop: shopId })
      .populate({
        path: "product",
        select: "name brand category",
        populate: [
          { path: "brand", select: "name" },
          { path: "category", select: "name" },
        ],
      })
      .populate("model", "name");
    if (byId) return byId;
  }

  if (variationSku) {
    const bySku = await ProductVariation.findOne({ shop: shopId, sku: variationSku })
      .populate({
        path: "product",
        select: "name brand category",
        populate: [
          { path: "brand", select: "name" },
          { path: "category", select: "name" },
        ],
      })
      .populate("model", "name");
    if (bySku) return bySku;
  }

  const itemName = `${rawItem?.itemName || ""}`.trim();
  const modelName = `${rawItem?.model || ""}`.trim();
  const size = `${rawItem?.size || ""}`.trim();

  if (!itemName) return null;

  const products = await Product.find({
    shop: shopId,
    name: { $regex: new RegExp(`^${itemName}$`, "i") },
  }).select("_id name brand category");
  if (!products.length) return null;

  let modelIds = [];
  if (modelName) {
    const models = await ProductModel.find({
      shop: shopId,
      product: { $in: products.map((p) => p._id) },
      name: { $regex: new RegExp(`^${modelName}$`, "i") },
    }).select("_id");
    modelIds = models.map((m) => m._id);
    if (!modelIds.length) return null;
  }

  const variationQuery = {
    shop: shopId,
    product: { $in: products.map((p) => p._id) },
  };
  if (modelIds.length) variationQuery.model = { $in: modelIds };
  if (size) variationQuery["attributes.size"] = { $regex: new RegExp(`^${size}$`, "i") };

  return ProductVariation.findOne(variationQuery)
    .populate({
      path: "product",
      select: "name brand category",
      populate: [
        { path: "brand", select: "name" },
        { path: "category", select: "name" },
      ],
    })
    .populate("model", "name");
};

exports.createSale = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const {
      customer,
      customerName = "Walk-in",
      customerPhone = "",
      customerAddress = "",
      items = [],
      paymentMethod = "CASH",
      billDiscount = 0,
      paidAmount = 0,
      walletUsedAmount = 0,
      splitPayments = null,
      saleDate = null,
    } = req.body || {};

    // Back-date sale validation - only ADMIN/SUPER_ADMIN can create back-dated sales
    const userRole = req.user?.role || "";
    const isPrivilegedUser = ["SUPER_ADMIN", "ADMIN"].includes(userRole);
    let saleDateObj = null;
    
    if (saleDate && typeof saleDate === "string") {
      saleDateObj = new Date(saleDate);
      if (isNaN(saleDateObj.getTime())) {
        return res.status(400).json({ success: false, message: "Invalid saleDate format" });
      }
      
      // Only allow back-date within last 30 days for privileged users
      if (!isPrivilegedUser) {
        return res.status(403).json({ success: false, message: "Only ADMIN can create back-dated sales" });
      }
      
      const now = new Date();
      const daysDiff = (now - saleDateObj) / (1000 * 60 * 60 * 24);
      if (daysDiff > 30) {
        return res.status(400).json({ success: false, message: "Cannot create sales older than 30 days" });
      }
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "items[] is required" });
    }

    // Find or create customer
    let customerDoc = null;
    const normalizedCustomerName = `${customerName || ""}`.trim();
    const normalizedPhone = normalizeCustomerPhone(customerPhone);
    
    if (customer && mongoose.Types.ObjectId.isValid(`${customer}`)) {
      customerDoc = await Customer.findOne({
        _id: customer,
        shop: req.shopId,
        isDeleted: { $ne: true },
      });
      if (!customerDoc) {
        return res.status(404).json({
          success: false,
          message: "Selected customer not found for this shop",
        });
      }
    } else if (normalizedCustomerName && normalizedCustomerName !== "Walk-in" && normalizedPhone && normalizedPhone.length === 10) {
      customerDoc = await Customer.findOne({ 
        shop: req.shopId, 
        phone: normalizedPhone,
      });

      if (!customerDoc) {
        customerDoc = await Customer.findOne({ 
          shop: req.shopId, 
          name: { $regex: new RegExp(`^${normalizedCustomerName}$`, 'i') }
        });
      }

      if (!customerDoc) {
        const normalizedAddress = `${customerAddress || ""}`.trim();
        try {
          customerDoc = await Customer.create({
            shop: req.shopId,
            name: normalizedCustomerName,
            phone: normalizedPhone,
            address: normalizedAddress || "",
            createdBy: req.user?._id
          });
        } catch (err) {
          if (err.code === 11000) {
            customerDoc = await Customer.findOne({ 
              shop: req.shopId, 
              phone: normalizedPhone,
            });
          } else {
            const duplicateMessage = getCustomerDuplicateMessage(err);
            if (duplicateMessage) {
              return res.status(err.statusCode || 409).json({
                success: false,
                message: duplicateMessage,
              });
            }
          }
        }
      }
    } else if (normalizedCustomerName && normalizedCustomerName !== "Walk-in") {
      customerDoc = await Customer.findOne({
        shop: req.shopId,
        name: { $regex: new RegExp(`^${normalizedCustomerName}$`, 'i') }
      });
    }

    const normalizedItems = [];
    const fastLookupItems = items.filter((raw) => raw?.variationId || raw?.variationSku || raw?.variations);
    const variationIds = fastLookupItems
      .map((raw) => `${raw?.variationId || ""}`.trim())
      .filter((value) => value && mongoose.Types.ObjectId.isValid(value));
    const variationSkus = fastLookupItems
      .map((raw) => `${raw?.variationSku || raw?.variations || ""}`.trim())
      .filter(Boolean);

    const [variationRows, stockRows] = await Promise.all([
      variationIds.length || variationSkus.length
        ? ProductVariation.find({
            shop: req.shopId,
            $or: [
              ...(variationIds.length ? [{ _id: { $in: variationIds } }] : []),
              ...(variationSkus.length ? [{ sku: { $in: variationSkus } }] : []),
            ],
          })
            .populate({
              path: "product",
              select: "name brand category",
              populate: [
                { path: "brand", select: "name" },
                { path: "category", select: "name" },
              ],
            })
            .populate("model", "name")
        : [],
      variationIds.length
        ? Stock.find({ shop: req.shopId, variation: { $in: variationIds } }).lean()
        : [],
    ]);
    const variationById = new Map(variationRows.map((row) => [`${row._id}`, row]));
    const variationBySku = new Map(variationRows.map((row) => [`${row.sku}`, row]));
    const stockByVariation = new Map(stockRows.map((row) => [`${row.variation}`, row]));

    for (const raw of items) {
      const qty = Math.max(0, Number(raw?.quantity || 0));
      if (qty <= 0) {
        return res.status(400).json({ success: false, message: "Item quantity must be greater than 0" });
      }

      const requestedVariationId = `${raw?.variationId || ""}`.trim();
      const requestedVariationSku = `${raw?.variationSku || raw?.variations || ""}`.trim();
      let variation =
        (requestedVariationId && variationById.get(requestedVariationId)) ||
        (requestedVariationSku && variationBySku.get(requestedVariationSku)) ||
        null;
      if (!variation) {
        variation = await resolveVariation(req.shopId, raw);
      }
      if (!variation) {
        return res.status(400).json({
          success: false,
          message: `Variation not found for item ${raw?.itemName || raw?.variationSku || "unknown"}`,
        });
      }

      const stock =
        stockByVariation.get(`${variation._id}`) ||
        (await Stock.findOne({ shop: req.shopId, variation: variation._id }).lean());
      const available = getSellableStock(stock);
      if (available < qty) {
        return res.status(400).json({
          success: false,
          message: `Insufficient stock for SKU ${variation.sku}. Available: ${available}, Requested: ${qty}`,
        });
      }

      // Pass user role to enforce price validation
      normalizedItems.push(buildVariationSnapshot(variation, raw, req.user?.role || "STAFF"));
    }

    const totalQuantity = normalizedItems.reduce((acc, it) => acc + Number(it.quantity || 0), 0);
    const subTotal = normalizedItems.reduce((acc, it) => acc + Number(it.total || 0), 0);
    const safeBillDiscount = Math.max(0, Number(billDiscount || 0));
    const totalAmount = Math.max(0, Number((subTotal - safeBillDiscount).toFixed(2)));
    const normalizedPaymentMethod = normalizeSalePaymentMethod(paymentMethod);
    if (!normalizedPaymentMethod) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment method",
      });
    }

    const normalizedSplitPayments = normalizeSplitPayments(splitPayments);
    const hasSplitPayments = normalizedSplitPayments.length > 0;
    const computedSplitPaidAmount = roundAmount(
      normalizedSplitPayments.reduce((sum, row) => sum + Number(row.amount || 0), 0),
    );
    const safePaidAmount = hasSplitPayments
      ? computedSplitPaidAmount
      : Math.max(0, roundAmount(Number(paidAmount || 0)));
    const safeWalletUsedAmount = Math.max(0, Number(walletUsedAmount || 0));
    if (safePaidAmount > totalAmount) {
      return res.status(400).json({
        success: false,
        message: "Paid amount cannot be greater than net bill amount",
      });
    }
    if (safeWalletUsedAmount > 0 && !customerDoc?._id) {
      return res.status(400).json({
        success: false,
        message: "Wallet can only be used for a saved customer",
      });
    }
    if (safeWalletUsedAmount > Number(customerDoc?.walletBalance || 0)) {
      return res.status(400).json({
        success: false,
        message: `Wallet amount cannot exceed available balance ${Number(customerDoc?.walletBalance || 0).toFixed(2)}`,
      });
    }
    if (safePaidAmount + safeWalletUsedAmount > totalAmount) {
      return res.status(400).json({
        success: false,
        message: "Paid amount plus wallet amount cannot be greater than net bill amount",
      });
    }

    const resolvedPaymentMethod = hasSplitPayments
      ? (new Set(normalizedSplitPayments.map((row) => row.method)).size === 1
          ? normalizedSplitPayments[0].method
          : "SPLIT")
      : normalizedPaymentMethod;

    // MONGODB TRANSACTION: Ensure atomicity of Sale + Ledger + Stock operations
    // If any step fails, entire transaction is rolled back - no orphaned records
    const mongooseSession = await mongoose.startSession();
    mongooseSession.startTransaction();

    try {
      const saleDocItems = normalizedItems.map((it) => {
        const output = { ...it };
        delete output._variationRef;
        return output;
      });

      const invoiceNo = await generateInvoiceNo({ type: "SALE" });
      const saleCreateData = {
        shop: req.shopId,
        customer: customerDoc?._id || req.body?.customer || undefined,
        customerName,
        invoiceNo,
        items: saleDocItems,
        totalQuantity,
        subTotal,
        billDiscount: safeBillDiscount,
        totalAmount,
        paymentMethod: resolvedPaymentMethod,
        paymentBreakdown: hasSplitPayments ? normalizedSplitPayments : [],
        paidAmount: safePaidAmount,
        walletUsedAmount: safeWalletUsedAmount,
        dueAmount: getSaleCollectibleDue({
          totalAmount,
          paidAmount: safePaidAmount,
          walletUsedAmount: safeWalletUsedAmount,
          returnedAmount: 0,
        }),
        orderSource: "POS",
        status: "COMPLETED",
      };
      
      // Add back-dated sale date if provided and user is privileged
      if (saleDateObj && isPrivilegedUser) {
        saleCreateData.createdAt = saleDateObj;
      }
      
      const sale = await Sale.create([saleCreateData], { session: mongooseSession });

      const saleDoc = sale[0];

      await createSaleLedgerEntry({
        shop: req.shopId,
        sale: saleDoc._id,
        customer: saleDoc.customer,
        customerName: saleDoc.customerName,
        type: "sale",
        amount: Number(saleDoc.totalAmount || 0),
        referenceId: saleDoc._id,
        note: `Sale ${saleDoc.invoiceNo || saleDoc._id}`,
        createdBy: req.user?._id,
        createdAt: saleDateObj || undefined,
        session: mongooseSession,
      });

      if (safePaidAmount > 0) {
        const paymentRows = hasSplitPayments
          ? normalizedSplitPayments
          : [{ method: normalizedPaymentMethod, amount: safePaidAmount }];

        for (const paymentRow of paymentRows) {
          await createSaleLedgerEntry({
            shop: req.shopId,
            sale: saleDoc._id,
            customer: saleDoc.customer,
            customerName: saleDoc.customerName,
            type: "payment",
            amount: Number(paymentRow.amount || 0),
            paymentMethod: paymentRow.method,
            referenceId: saleDoc._id,
            note: `Sale payment (${paymentRow.method}) ${saleDoc.invoiceNo || saleDoc._id}`,
            createdBy: req.user?._id,
            session: mongooseSession,
          });
        }
      }

      if (safeWalletUsedAmount > 0) {
        await createSaleLedgerEntry({
          shop: req.shopId,
          sale: saleDoc._id,
          customer: saleDoc.customer,
          customerName: saleDoc.customerName,
          type: "wallet_use",
          amount: safeWalletUsedAmount,
          paymentMethod: "STORE_CREDIT",
          referenceId: saleDoc._id,
          note: `Wallet used ${saleDoc.invoiceNo || saleDoc._id}`,
          createdBy: req.user?._id,
          session: mongooseSession,
        });
      }

      // Update customer wallet balance atomically within transaction
      if (safeWalletUsedAmount > 0 && saleDoc.customer) {
        await Customer.findByIdAndUpdate(
          saleDoc.customer,
          { $inc: { walletBalance: -safeWalletUsedAmount } },
          { session: mongooseSession }
        );
      }

      // Stock deductions - all atomic within transaction
      await Promise.all(
        normalizedItems.map((it) => {
          const variation = it._variationRef;
          return applyStockTransaction({
            shop: req.shopId,
            product: variation.product?._id || variation.product,
            model: variation.model?._id || variation.model,
            variation: variation._id,
            sku: variation.sku,
            type: "OUT",
            quantity: Number(it.quantity || 0),
            referenceType: "SALE",
            referenceId: saleDoc._id,
            note: `POS sale ${saleDoc.invoiceNo || saleDoc._id}`,
            createdBy: req.user?._id,
            session: mongooseSession,
          });
        }),
      );

      // Commit transaction - all operations succeeded
      await mongooseSession.commitTransaction();
      mongooseSession.endSession();

      // Debounced customer snapshot sync AFTER transaction (batches multiple calls per customer)
      if (saleDoc.customer) {
        syncCustomerAccountSnapshotDebounced({
          shopId: req.shopId,
          customerId: saleDoc.customer,
        });
      }

      return res.status(201).json({
        success: true,
        message: "Sale created successfully",
        sale: saleDoc,
      });
    } catch (transactionError) {
      // Rollback transaction - all changes undone
      await mongooseSession.abortTransaction();
      mongooseSession.endSession();
      throw transactionError;
    }
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.invoiceNo) {
      return res.status(409).json({
        success: false,
        message: "Invoice number conflict, please retry sale",
      });
    }
    const logger = require("../utils/logger");
    logger.error("Error creating sale", { message: error.message });
    return res.status(500).json({
      success: false,
      message: "Error creating sale. Please try again.",
    });
  }
};

exports.getSales = async (req, res) => {
  try {
    const {
      page = 1,
      perPage = 10,
      invoiceNo,
      itemName,
      customerName,
      startDate,
      endDate,
      returnStatus,
      paymentMethod,
      dueOnly,
    } = req.query;
    const safePage = Math.max(1, Number(page || 1));
    const safeLimit = Math.min(100, Math.max(1, Number(perPage || 10)));
    const skip = (safePage - 1) * safeLimit;

    const query = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };

    if (customerName && customerName !== "null") {
      query.customerName = { $regex: customerName, $options: "i" };
    }
    if (invoiceNo && invoiceNo !== "null") {
      query.invoiceNo = { $regex: invoiceNo, $options: "i" };
    }

    if (itemName && itemName !== "null") {
      query["items.itemName"] = { $regex: itemName, $options: "i" };
    }
    if (paymentMethod && paymentMethod !== "null") {
      const normalizedFilterPaymentMethod = `${paymentMethod}`.trim().toUpperCase();
      query.$or = [
        { paymentMethod: normalizedFilterPaymentMethod },
        { "paymentBreakdown.method": normalizedFilterPaymentMethod },
      ];
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate && startDate !== "null") query.createdAt.$gte = new Date(startDate);
      if (endDate && endDate !== "null") {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }

    const exprConditions = [];
    const normalizedReturnStatus = `${returnStatus || ""}`.trim().toUpperCase();
    if (normalizedReturnStatus === "NONE") {
      query.returnedQuantity = { $lte: 0 };
    } else if (normalizedReturnStatus === "FULL") {
      exprConditions.push({ $gt: ["$totalQuantity", 0] });
      exprConditions.push({ $gte: ["$returnedQuantity", "$totalQuantity"] });
    } else if (normalizedReturnStatus === "PARTIAL") {
      exprConditions.push({ $gt: ["$returnedQuantity", 0] });
      exprConditions.push({ $lt: ["$returnedQuantity", "$totalQuantity"] });
    }

    const dueOnlyFlag = `${dueOnly || ""}`.trim().toLowerCase();
    if (dueOnlyFlag === "true" || dueOnlyFlag === "1" || dueOnlyFlag === "yes") {
      exprConditions.push({ $gt: [saleCollectibleDueExpr(), 0] });
    }

    if (exprConditions.length === 1) {
      query.$expr = exprConditions[0];
    } else if (exprConditions.length > 1) {
      query.$expr = { $and: exprConditions };
    }

    const [rows, totalItems] = await Promise.all([
      Sale.find(query)
        .populate("customer", "phone") // Populate customer to get phone number
        .sort({ createdAt: -1 }).skip(skip).limit(safeLimit),
      Sale.countDocuments(query),
    ]);

    const allowFinancials = canViewSensitiveFinancials(req);
    const itemResults = rows.map((s) => {
      const totalCostAmount = Number(
        (s.items || []).reduce(
          (acc, it) => acc + getNetSaleItemQuantity(it) * Number(it?.purchasePrice || 0),
          0,
        ),
      );
      const totalSaleAmount = Number(
        (Number(s.totalAmount || 0) - Number(s.returnedAmount || 0)).toFixed(2),
      );
      const grossProfit = Number((totalSaleAmount - totalCostAmount).toFixed(2));
      const grossMarginPercent = totalSaleAmount > 0
        ? Number(((grossProfit / totalSaleAmount) * 100).toFixed(2))
        : 0;

      return {
        _id: s._id,
        invoiceNo: s.invoiceNo || null,
        customerName: s.customerName || "Walk-in",
        customerPhone: s.customerPhone || (s.customer ? s.customer.phone : null), // Added Phone
        totalPurchasePrice: Number(s.totalAmount || 0),
        totalSaleAmount,
        ...(allowFinancials
          ? {
              totalCostAmount,
              grossProfit,
              grossMarginPercent,
            }
          : {}),
        billDiscount: Number(s.billDiscount || 0),
        paidAmount: Number(s.paidAmount || 0),
        walletUsedAmount: Number(s.walletUsedAmount || 0),
        dueAmount: getSaleCollectibleDue(s),
        paymentBreakdown: Array.isArray(s.paymentBreakdown)
          ? s.paymentBreakdown.map((row) => ({
              method: row?.method || "CASH",
              amount: Number(row?.amount || 0),
            }))
          : [],
        totalQuantity: Number(s.totalQuantity || 0),
        returnedQuantity: Number(s.returnedQuantity || 0),
        returnedAmount: Number(s.returnedAmount || 0),
        refundedAmount: Number(s.refundedAmount || 0),
        dueAdjustedAmount: Number(s.dueAdjustedAmount || 0),
        creditedAmount: Number(s.creditedAmount || 0),
        purchaseDate: s.createdAt,
        paymentMethod: s.paymentMethod,
        status: s.status,
        items: (s.items || []).map((it) => ({
          item: it.item,
          variationId: it.variationId,
          variationSku: it.variationSku,
          itemName: it.itemName || "-",
          brand: { name: it.brandName || "-" },
          category: { name: it.categoryName || "-" },
          model: it.model || "-",
          size: it.size || "-",
          quantity: Number(it.quantity || 0),
          returnedQuantity: Number(it.returnedQuantity || 0),
          sellingPrice: Number(it.sellingPrice || 0),
          lineSale: Number((Number(it.quantity || 0) * Number(it.sellingPrice || 0)).toFixed(2)),
          ...(allowFinancials
            ? {
              costPrice: Number(it.purchasePrice || 0),
              lineCost: Number((Number(it.quantity || 0) * Number(it.purchasePrice || 0)).toFixed(2)),
              }
            : {}),
        })),
      };
    });

    return res.status(200).json({
      success: true,
      itemResults,
      totalItems,
      page: safePage,
      perPage: safeLimit,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching sales",
      error: "Internal server error",
    });
  }
};

exports.getCustomerSuggestions = async (req, res) => {
  try {
    const term = `${req.query?.term || ""}`.trim();
    const query = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };

    if (term) {
      query.customerName = { $regex: term, $options: "i" };
    }

    const rows = await Sale.find(query).select("customerName").limit(200).lean();
    const set = new Set();
    rows.forEach((r) => {
      const name = `${r?.customerName || ""}`.trim();
      if (!name) return;
      set.add(name);
    });

    return res.status(200).json(Array.from(set).slice(0, 20));
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching customer suggestions",
      error: "Internal server error",
    });
  }
};

exports.getSaleById = async (req, res) => {
  try {
    const { id } = req.params;
    const hasObjectId = mongoose.Types.ObjectId.isValid(id);
    const query = isSuperAdminGlobal(req)
      ? hasObjectId
        ? { $or: [{ _id: id }, { invoiceNo: id }] }
        : { invoiceNo: id }
      : hasObjectId
        ? { shop: req.shopId, $or: [{ _id: id }, { invoiceNo: id }] }
        : { shop: req.shopId, invoiceNo: id };
    const sale = await Sale.findOne(query).populate("customer", "phone");
    if (!sale) {
      return res.status(404).json({ success: false, message: "Sale not found" });
    }

    const responseSale = {
      _id: sale._id,
      invoiceNo: sale.invoiceNo || null,
      customerName: sale.customerName || "Walk-in",
      customerPhone: sale.customerPhone || (sale.customer ? sale.customer.phone : null),
      totalPurchasePrice: Number(sale.totalAmount || 0),
      subTotal: Number(sale.subTotal || 0),
      billDiscount: Number(sale.billDiscount || 0),
      paidAmount: Number(sale.paidAmount || 0),
      walletUsedAmount: Number(sale.walletUsedAmount || 0),
      dueAmount: getSaleCollectibleDue(sale),
      paymentMethod: sale.paymentMethod,
      paymentBreakdown: sale.paymentBreakdown || [],
      totalQuantity: Number(sale.totalQuantity || 0),
      returnedQuantity: Number(sale.returnedQuantity || 0),
      returnedAmount: Number(sale.returnedAmount || 0),
      refundedAmount: Number(sale.refundedAmount || 0),
      dueAdjustedAmount: Number(sale.dueAdjustedAmount || 0),
      creditedAmount: Number(sale.creditedAmount || 0),
      purchaseDate: sale.createdAt,
      status: sale.status,
      orderSource: sale.orderSource,
      createdAt: sale.createdAt,
      updatedAt: sale.updatedAt,
      items: sale.items || [],
    };
    return res.status(200).json({ success: true, data: responseSale });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching sale",
      error: "Internal server error",
    });
  }
};

exports.getSaleAuditLogs = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid sale id" });
    }

    const EntityAuditLog = require("../models/EntityAuditLog");

    const auditLogs = await EntityAuditLog.find({
      entityType: "SALE",
      entityId: id,
    })
      .sort({ createdAt: -1 })
      .populate("actor", "name pFname pLname email")
      .lean();

    return res.status(200).json({ success: true, auditLogs });
  } catch (error) {
    logger.error("Error fetching sale audit logs:", error);
    return res.status(500).json({
      success: false,
      message: "Error fetching audit logs",
      error: "Internal server error",
    });
  }
};

exports.getAllSaleAuditLogs = async (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const EntityAuditLog = require("../models/EntityAuditLog");

    const query = isSuperAdminGlobal(req)
      ? { entityType: "SALE" }
      : { entityType: "SALE", shop: req.shopId };

    const auditLogs = await EntityAuditLog.find(query)
      .sort({ createdAt: -1 })
      .limit(Number(limit))
      .skip((Number(page) - 1) * Number(limit))
      .populate("actor", "name pFname pLname email")
      .lean();

    const total = await EntityAuditLog.countDocuments(query);

    return res.status(200).json({ success: true, auditLogs, total, page: Number(page), limit: Number(limit) });
  } catch (error) {
    logger.error("Error fetching all sale audit logs:", error);
    return res.status(500).json({
      success: false,
      message: "Error fetching audit logs",
      error: "Internal server error",
    });
  }
};

exports.getSaleLedger = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid sale id" });
    }

    const query = isSuperAdminGlobal(req)
      ? { sale: id }
      : { shop: req.shopId, sale: id };

    const rows = await SaleLedger.find(query).sort({ createdAt: 1 });
    return res.status(200).json({ success: true, data: rows });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching sale ledger",
      error: "Internal server error",
    });
  }
};

exports.collectSalePayment = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid sale id" });
    }

    const sale = await Sale.findOne({ _id: id, shop: req.shopId });
    if (!sale) {
      return res.status(404).json({ success: false, message: "Sale not found for selected shop" });
    }

    const currentDue = getSaleCollectibleDue(sale);
    if (currentDue <= 0) {
      return res.status(409).json({ success: false, message: "No outstanding due for this sale" });
    }

    const rawSplitRows = Array.isArray(req.body?.splitPayments) ? req.body.splitPayments : [];
    const hasSplitRequest = rawSplitRows.length > 0;
    let paymentRows = [];

    if (hasSplitRequest) {
      for (const row of rawSplitRows) {
        const amt = roundAmount(Math.max(0, Number(row?.amount || 0)));
        if (amt > 0 && !ALLOWED_PAYMENT_METHODS.has(`${row?.method || ""}`.trim().toUpperCase())) {
          return res.status(400).json({ success: false, message: `Invalid split payment method: ${row?.method || ""}` });
        }
      }
      paymentRows = normalizeCollectionSplitPayments(rawSplitRows);
      if (paymentRows.length === 0) {
        return res.status(400).json({ success: false, message: "Enter valid split payment amount greater than 0" });
      }
    } else {
      const singleMethod = `${req.body?.paymentMethod || "CASH"}`.trim().toUpperCase();
      if (!ALLOWED_PAYMENT_METHODS.has(singleMethod)) {
        return res.status(400).json({ success: false, message: "Invalid payment method" });
      }
      const singleAmount = roundAmount(Math.max(0, Number(req.body?.amount || 0)));
      if (singleAmount <= 0) {
        return res.status(400).json({ success: false, message: "Payment amount must be greater than 0" });
      }
      paymentRows = [{ method: singleMethod, amount: singleAmount }];
    }

    const amount = roundAmount(paymentRows.reduce((sum, row) => sum + Number(row.amount || 0), 0));
    if (amount <= 0) {
      return res.status(400).json({ success: false, message: "Payment amount must be greater than 0" });
    }
    if (amount > currentDue + 0.01) {
      return res.status(400).json({
        success: false,
        message: `Payment amount (${amount.toFixed(2)}) cannot exceed due ${currentDue.toFixed(2)}`,
      });
    }
    const collectedTotal = Math.min(amount, currentDue);

    // Recent duplicate guard (if request submitted without idempotency key within 60 seconds)
    const idempotencyWindow = new Date(Date.now() - 60 * 1000);
    for (const row of paymentRows) {
      const recentPayment = await SaleLedger.findOne({
        shop: req.shopId,
        sale: sale._id,
        type: "payment",
        amount: row.amount,
        paymentMethod: row.method,
        createdAt: { $gte: idempotencyWindow },
      });
      if (recentPayment) {
        return res.status(409).json({
          success: false,
          message: `Duplicate payment detected. ${row.method} ₹${row.amount.toFixed(2)} abhi thodi der pehle record ho chuka hai.`,
        });
      }
    }

    const nextPaidAmount = roundAmount(Number(sale.paidAmount || 0) + collectedTotal);
    const nextDueAmount = getSaleCollectibleDue({
      totalAmount: sale.totalAmount,
      returnedAmount: sale.returnedAmount,
      paidAmount: nextPaidAmount,
      walletUsedAmount: sale.walletUsedAmount,
    });

    const mergedBreakdown = mergeSalePaymentBreakdown({
      existingBreakdown: sale.paymentBreakdown || [],
      existingMethod: sale.paymentMethod || "CASH",
      existingPaid: sale.paidAmount || 0,
      newRows: paymentRows,
    });

    const resolvedPaymentMethod =
      mergedBreakdown.length > 1
        ? "SPLIT"
        : (mergedBreakdown[0]?.method || paymentRows[0]?.method || sale.paymentMethod || "CASH");

    const customNote = `${req.body?.note || ""}`.trim();
    const mongooseSession = await mongoose.startSession();
    mongooseSession.startTransaction();

    let updatedSale = null;
    try {
      updatedSale = await Sale.findOneAndUpdate(
        { _id: sale._id, shop: req.shopId },
        {
          $set: {
            paidAmount: nextPaidAmount,
            dueAmount: nextDueAmount,
            paymentMethod: resolvedPaymentMethod,
            paymentBreakdown: mergedBreakdown,
          },
        },
        { new: true, session: mongooseSession },
      );

      for (const row of paymentRows) {
        await createSaleLedgerEntry({
          shop: req.shopId,
          sale: sale._id,
          customer: sale.customer,
          customerName: sale.customerName,
          type: "payment",
          amount: row.amount,
          paymentMethod: row.method,
          referenceId: sale._id,
          note:
            customNote ||
            `Due collected (${row.method}) ${sale.invoiceNo || sale._id}`,
          createdBy: req.user?._id,
          session: mongooseSession,
        });
      }

      await mongooseSession.commitTransaction();
    } catch (txError) {
      await mongooseSession.abortTransaction();
      throw txError;
    } finally {
      await mongooseSession.endSession();
    }

    if (sale.customer) {
      await syncCustomerAccountSnapshot({
        shopId: req.shopId,
        customerId: sale.customer,
      });
    }

    return res.status(200).json({
      success: true,
      message:
        paymentRows.length > 1
          ? `Split payment (₹${collectedTotal.toFixed(2)}) collected successfully`
          : "Payment collected successfully",
      data: updatedSale,
    });
  } catch (error) {
    logger.error("Error collecting sale payment", { message: error.message, stack: error.stack });
    return res.status(500).json({
      success: false,
      message: "Error collecting payment. Please try again.",
    });
  }
};

exports.listSaleReturns = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid sale id" });
    }

    const query = isSuperAdminGlobal(req)
      ? { sale: id }
      : { shop: req.shopId, sale: id };

    const rows = await SaleReturn.find(query)
      .sort({ createdAt: -1 })
      .populate("createdBy", "email role");

    const totalReturnedQty = rows.reduce((acc, r) => acc + Number(r.totalQuantity || 0), 0);
    const totalReturnedAmount = Number(
      rows.reduce((acc, r) => acc + Number(r.totalAmount || 0), 0).toFixed(2),
    );
    const totalRefundedAmount = Number(
      rows.reduce((acc, r) => acc + Number(r.refundAmount || 0), 0).toFixed(2),
    );
    const totalCreditAmount = Number(
      rows.reduce((acc, r) => acc + Number(r.creditAmount || 0), 0).toFixed(2),
    );
    const totalDueAdjustedAmount = Number(
      rows.reduce((acc, r) => acc + Number(r.dueAdjustedAmount || 0), 0).toFixed(2),
    );

    return res.status(200).json({
      success: true,
      data: rows,
      summary: {
        count: rows.length,
        totalReturnedQty,
        totalReturnedAmount,
        totalRefundedAmount,
        totalCreditAmount,
        totalDueAdjustedAmount,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching sale returns",
      error: "Internal server error",
    });
  }
};

exports.listAllSaleReturns = async (req, res) => {
  try {
    const { page = 1, limit = 20, search = "", dateFrom, dateTo, refundMethod } = req.query;
    const safePage = Math.max(1, Number(page || 1));
    const safeLimit = Math.min(100, Math.max(1, Number(limit || 20)));
    const skip = (safePage - 1) * safeLimit;

    const query = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };
    if (search) {
      const saleRows = await Sale.find({
        ...(isSuperAdminGlobal(req) ? {} : { shop: req.shopId }),
        invoiceNo: { $regex: search, $options: "i" },
      })
        .select("_id")
        .limit(200)
        .lean();
      const saleIds = saleRows.map((s) => s._id);

      query.$or = [{ customerName: { $regex: search, $options: "i" } }, { note: { $regex: search, $options: "i" } }];
      if (saleIds.length) {
        query.$or.push({ sale: { $in: saleIds } });
      }
    }
    if (refundMethod && refundMethod !== "null") {
      query.refundMethod = `${refundMethod}`.trim().toUpperCase();
    }
    if (dateFrom || dateTo) {
      query.createdAt = {};
      if (dateFrom) {
        const from = new Date(dateFrom);
        if (!Number.isNaN(from.getTime())) query.createdAt.$gte = from;
      }
      if (dateTo) {
        const to = new Date(dateTo);
        if (!Number.isNaN(to.getTime())) {
          to.setHours(23, 59, 59, 999);
          query.createdAt.$lte = to;
        }
      }
    }

    const [rows, totalItems] = await Promise.all([
      SaleReturn.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .populate("sale", "_id invoiceNo")
        .populate("createdBy", "email role"),
      SaleReturn.countDocuments(query),
    ]);

    const totalReturnedQty = rows.reduce((acc, r) => acc + Number(r.totalQuantity || 0), 0);
    const totalReturnedAmount = Number(rows.reduce((acc, r) => acc + Number(r.totalAmount || 0), 0).toFixed(2));
    const totalRefundedAmount = Number(rows.reduce((acc, r) => acc + Number(r.refundAmount || 0), 0).toFixed(2));
    const totalCreditAmount = Number(rows.reduce((acc, r) => acc + Number(r.creditAmount || 0), 0).toFixed(2));
    const totalDueAdjustedAmount = Number(
      rows.reduce((acc, r) => acc + Number(r.dueAdjustedAmount || 0), 0).toFixed(2),
    );

    return res.status(200).json({
      success: true,
      data: rows,
      totalItems,
      page: safePage,
      limit: safeLimit,
      summary: {
        totalReturnedQty,
        totalReturnedAmount,
        totalRefundedAmount,
        totalCreditAmount,
        totalDueAdjustedAmount,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching all sale returns",
      error: "Internal server error",
    });
  }
};

exports.getSalesReportOverview = async (req, res) => {
  try {
    const { dateFrom, dateTo, paymentMethod, returnStatus } = req.query;
    const saleQuery = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };
    const returnQuery = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };

    if (paymentMethod && paymentMethod !== "null") {
      const normalizedFilterPaymentMethod = `${paymentMethod}`.trim().toUpperCase();
      saleQuery.$or = [
        { paymentMethod: normalizedFilterPaymentMethod },
        { "paymentBreakdown.method": normalizedFilterPaymentMethod },
      ];
    }

    if (dateFrom || dateTo) {
      saleQuery.createdAt = {};
      returnQuery.createdAt = {};
      if (dateFrom) {
        const from = new Date(dateFrom);
        if (!Number.isNaN(from.getTime())) {
          saleQuery.createdAt.$gte = from;
          returnQuery.createdAt.$gte = from;
        }
      }
      if (dateTo) {
        const to = new Date(dateTo);
        if (!Number.isNaN(to.getTime())) {
          to.setHours(23, 59, 59, 999);
          saleQuery.createdAt.$lte = to;
          returnQuery.createdAt.$lte = to;
        }
      }
    }

    const exprConditions = [];
    const normalizedReturnStatus = `${returnStatus || ""}`.trim().toUpperCase();
    if (normalizedReturnStatus === "NONE") {
      saleQuery.returnedQuantity = { $lte: 0 };
    } else if (normalizedReturnStatus === "FULL") {
      exprConditions.push({ $gt: ["$totalQuantity", 0] });
      exprConditions.push({ $gte: ["$returnedQuantity", "$totalQuantity"] });
    } else if (normalizedReturnStatus === "PARTIAL") {
      exprConditions.push({ $gt: ["$returnedQuantity", 0] });
      exprConditions.push({ $lt: ["$returnedQuantity", "$totalQuantity"] });
    }
    if (exprConditions.length === 1) saleQuery.$expr = exprConditions[0];
    if (exprConditions.length > 1) saleQuery.$expr = { $and: exprConditions };

    const trendStart = dateFrom ? new Date(dateFrom) : new Date();
    if (!dateFrom) {
      trendStart.setHours(0, 0, 0, 0);
      trendStart.setDate(trendStart.getDate() - 6);
    }

    const [salesAgg, returnAgg, itemProfitAgg, customerProfitAgg, categoryProfitAgg, dailyProfitAgg] = await Promise.all([
      Sale.aggregate([
        { $match: saleQuery },
        {
          $addFields: {
            totalReturnedCostAmount: {
              $sum: {
                $map: {
                  input: { $ifNull: ["$items", []] },
                  as: "item",
                  in: {
                    $multiply: [
                      {
                        $max: [
                          {
                            $subtract: [
                              { $toDouble: { $ifNull: ["$$item.quantity", 0] } },
                              { $toDouble: { $ifNull: ["$$item.returnedQuantity", 0] } },
                            ],
                          },
                          0,
                        ],
                      },
                      { $toDouble: { $ifNull: ["$$item.purchasePrice", 0] } },
                    ],
                  },
                },
              },
            },
            totalCostAmount: {
              $sum: {
                $map: {
                  input: { $ifNull: ["$items", []] },
                  as: "item",
                  in: {
                    $multiply: [
                      { $toDouble: { $ifNull: ["$$item.quantity", 0] } },
                      { $toDouble: { $ifNull: ["$$item.purchasePrice", 0] } },
                    ],
                  },
                },
              },
            },
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            totalAmount: {
              $sum: {
                $subtract: [
                  { $ifNull: ["$totalAmount", 0] },
                  { $ifNull: ["$returnedAmount", 0] },
                ],
              },
            },
            totalCostAmount: { $sum: "$totalReturnedCostAmount" },
            totalPaid: { $sum: "$paidAmount" },
            totalDue: { $sum: saleCollectibleDueExpr() },
            totalReturnedQty: { $sum: "$returnedQuantity" },
            totalReturnedAmount: { $sum: "$returnedAmount" },
            totalRefundedAmount: { $sum: "$refundedAmount" },
          },
        },
      ]),
      SaleReturn.aggregate([
        { $match: returnQuery },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            totalAmount: { $sum: "$totalAmount" },
            totalRefund: { $sum: "$refundAmount" },
            totalCredit: { $sum: "$creditAmount" },
            totalDueAdjusted: { $sum: "$dueAdjustedAmount" },
            totalQty: { $sum: "$totalQuantity" },
          },
        },
      ]),
      canViewSensitiveFinancials(req)
        ? Sale.aggregate([
            { $match: saleQuery },
            { $unwind: "$items" },
            {
              $addFields: {
                itemGrossSale: {
                  $multiply: [
                    { $toDouble: { $ifNull: ["$items.quantity", 0] } },
                    { $toDouble: { $ifNull: ["$items.sellingPrice", 0] } },
                  ],
                },
                itemCost: {
                  $multiply: [
                    { $toDouble: { $ifNull: ["$items.quantity", 0] } },
                    { $toDouble: { $ifNull: ["$items.purchasePrice", 0] } },
                  ],
                },
              },
            },
            {
              $group: {
                _id: { invoiceNo: "$invoiceNo" },
                billDiscount: { $first: { $toDouble: { $ifNull: ["$billDiscount", 0] } } },
                totalBillSale: { $sum: "$itemGrossSale" },
                itemsData: {
                  $push: {
                    itemName: "$items.itemName",
                    model: "$items.model",
                    quantity: { $toDouble: { $ifNull: ["$items.quantity", 0] } },
                    itemGrossSale: "$itemGrossSale",
                    itemCost: "$itemCost",
                  },
                },
              },
            },
            { $unwind: "$itemsData" },
            {
              $addFields: {
                allocatedDiscount: {
                  $multiply: [
                    "$billDiscount",
                    {
                      $cond: [
                        { $gt: ["$totalBillSale", 0] },
                        { $divide: ["$itemsData.itemGrossSale", "$totalBillSale"] },
                        0,
                      ],
                    },
                  ],
                },
              },
            },
            {
              $group: {
                _id: { itemName: "$itemsData.itemName", model: "$itemsData.model" },
                soldQty: { $sum: "$itemsData.quantity" },
                saleAmount: { $sum: "$itemsData.itemGrossSale" },
                costAmount: { $sum: "$itemsData.itemCost" },
                discountAllocated: { $sum: "$allocatedDiscount" },
              },
            },
            {
              $addFields: {
                netSaleAmount: { $subtract: ["$saleAmount", "$discountAllocated"] },
                grossProfit: { $subtract: [{ $subtract: ["$saleAmount", "$discountAllocated"] }, "$costAmount"] },
              },
            },
            { $sort: { grossProfit: -1, soldQty: -1 } },
            { $limit: 10 },
          ])
        : Promise.resolve([]),
      canViewSensitiveFinancials(req)
        ? Sale.aggregate([
            { $match: saleQuery },
            {
              $addFields: {
                totalNetAmount: {
                  $subtract: [
                    { $ifNull: ["$totalAmount", 0] },
                    { $ifNull: ["$returnedAmount", 0] },
                  ],
                },
                totalCostAmount: {
                  $sum: {
                    $map: {
                      input: { $ifNull: ["$items", []] },
                      as: "item",
                      in: {
                        $multiply: [
                          {
                            $max: [
                              {
                                $subtract: [
                                  { $toDouble: { $ifNull: ["$$item.quantity", 0] } },
                                  { $toDouble: { $ifNull: ["$$item.returnedQuantity", 0] } },
                                ],
                              },
                              0,
                            ],
                          },
                          { $toDouble: { $ifNull: ["$$item.purchasePrice", 0] } },
                        ],
                      },
                    },
                  },
                },
              },
            },
            {
              $group: {
                _id: { customerName: "$customerName" },
                billCount: { $sum: 1 },
                saleAmount: { $sum: "$totalNetAmount" },
                costAmount: { $sum: "$totalCostAmount" },
              },
            },
            {
              $addFields: {
                grossProfit: { $subtract: ["$saleAmount", "$costAmount"] },
              },
            },
            { $sort: { grossProfit: -1, saleAmount: -1 } },
            { $limit: 10 },
          ])
        : Promise.resolve([]),
      canViewSensitiveFinancials(req)
        ? Sale.aggregate([
            { $match: saleQuery },
            { $unwind: "$items" },
            {
              $group: {
                _id: { categoryName: "$items.categoryName" },
                soldQty: {
                  $sum: {
                    $max: [
                      {
                        $subtract: [
                          { $toDouble: { $ifNull: ["$items.quantity", 0] } },
                          { $toDouble: { $ifNull: ["$items.returnedQuantity", 0] } },
                        ],
                      },
                      0,
                    ],
                  },
                },
                saleAmount: {
                  $sum: {
                    $multiply: [
                      {
                        $max: [
                          {
                            $subtract: [
                              { $toDouble: { $ifNull: ["$items.quantity", 0] } },
                              { $toDouble: { $ifNull: ["$items.returnedQuantity", 0] } },
                            ],
                          },
                          0,
                        ],
                      },
                      { $toDouble: { $ifNull: ["$items.sellingPrice", 0] } },
                    ],
                  },
                },
                costAmount: {
                  $sum: {
                    $multiply: [
                      {
                        $max: [
                          {
                            $subtract: [
                              { $toDouble: { $ifNull: ["$items.quantity", 0] } },
                              { $toDouble: { $ifNull: ["$items.returnedQuantity", 0] } },
                            ],
                          },
                          0,
                        ],
                      },
                      { $toDouble: { $ifNull: ["$items.purchasePrice", 0] } },
                    ],
                  },
                },
              },
            },
            {
              $addFields: {
                grossProfit: { $subtract: ["$saleAmount", "$costAmount"] },
              },
            },
            { $sort: { grossProfit: -1, soldQty: -1 } },
            { $limit: 10 },
          ])
        : Promise.resolve([]),
      canViewSensitiveFinancials(req)
        ? Sale.aggregate([
            {
              $match: {
                ...saleQuery,
                createdAt: { $gte: trendStart, ...(saleQuery.createdAt || {}) },
              },
            },
            {
              $addFields: {
                totalNetAmount: {
                  $subtract: [
                    { $ifNull: ["$totalAmount", 0] },
                    { $ifNull: ["$returnedAmount", 0] },
                  ],
                },
                totalCostAmount: {
                  $sum: {
                    $map: {
                      input: { $ifNull: ["$items", []] },
                      as: "item",
                      in: {
                        $multiply: [
                          {
                            $max: [
                              {
                                $subtract: [
                                  { $toDouble: { $ifNull: ["$$item.quantity", 0] } },
                                  { $toDouble: { $ifNull: ["$$item.returnedQuantity", 0] } },
                                ],
                              },
                              0,
                            ],
                          },
                          { $toDouble: { $ifNull: ["$$item.purchasePrice", 0] } },
                        ],
                      },
                    },
                  },
                },
              },
            },
            {
              $group: {
                _id: {
                  y: { $year: "$createdAt" },
                  m: { $month: "$createdAt" },
                  d: { $dayOfMonth: "$createdAt" },
                },
                saleAmount: { $sum: "$totalNetAmount" },
                costAmount: { $sum: "$totalCostAmount" },
              },
            },
            { $sort: { "_id.y": 1, "_id.m": 1, "_id.d": 1 } },
          ])
        : Promise.resolve([]),
    ]);

    const profitTrend = canViewSensitiveFinancials(req)
      ? (() => {
          const start = new Date(trendStart);
          start.setHours(0, 0, 0, 0);
          const endBase = dateTo ? new Date(dateTo) : new Date();
          endBase.setHours(0, 0, 0, 0);
          const labels = [];
          const keys = [];
          for (
            let dt = new Date(start);
            dt.getTime() <= endBase.getTime();
            dt.setDate(dt.getDate() + 1)
          ) {
            labels.push(dt.toLocaleDateString("en-IN", { day: "2-digit", month: "short" }));
            keys.push(`${dt.getFullYear()}-${dt.getMonth() + 1}-${dt.getDate()}`);
          }

          const map = new Map(
            dailyProfitAgg.map((row) => [
              `${row._id.y}-${row._id.m}-${row._id.d}`,
              {
                saleAmount: Number(row.saleAmount || 0),
                costAmount: Number(row.costAmount || 0),
                grossProfit: Number((Number(row.saleAmount || 0) - Number(row.costAmount || 0)).toFixed(2)),
              },
            ]),
          );

          return {
            labels,
            sales: keys.map((key) => Number(map.get(key)?.saleAmount || 0)),
            cost: keys.map((key) => Number(map.get(key)?.costAmount || 0)),
            profit: keys.map((key) => Number(map.get(key)?.grossProfit || 0)),
          };
        })()
      : { labels: [], sales: [], cost: [], profit: [] };

    return res.status(200).json({
      success: true,
      data: {
        sales: {
          count: Number(salesAgg[0]?.count || 0),
          totalAmount: Number(salesAgg[0]?.totalAmount || 0),
          totalCostAmount: canViewSensitiveFinancials(req)
            ? Number(salesAgg[0]?.totalCostAmount || 0)
            : 0,
          grossProfit: canViewSensitiveFinancials(req)
            ? Number(
                (Number(salesAgg[0]?.totalAmount || 0) - Number(salesAgg[0]?.totalCostAmount || 0)).toFixed(2),
              )
            : 0,
          grossMarginPercent:
            canViewSensitiveFinancials(req) && Number(salesAgg[0]?.totalAmount || 0) > 0
              ? Number(
                  (
                    ((Number(salesAgg[0]?.totalAmount || 0) - Number(salesAgg[0]?.totalCostAmount || 0)) /
                      Number(salesAgg[0]?.totalAmount || 0)) *
                    100
                  ).toFixed(2),
                )
              : 0,
          totalPaid: Number(salesAgg[0]?.totalPaid || 0),
          totalDue: Number(salesAgg[0]?.totalDue || 0),
          totalReturnedQty: Number(salesAgg[0]?.totalReturnedQty || 0),
          totalReturnedAmount: Number(salesAgg[0]?.totalReturnedAmount || 0),
          totalRefundedAmount: Number(salesAgg[0]?.totalRefundedAmount || 0),
        },
        returns: {
          count: Number(returnAgg[0]?.count || 0),
          totalAmount: Number(returnAgg[0]?.totalAmount || 0),
          totalRefund: Number(returnAgg[0]?.totalRefund || 0),
          totalCredit: Number(returnAgg[0]?.totalCredit || 0),
          totalDueAdjusted: Number(returnAgg[0]?.totalDueAdjusted || 0),
          totalQty: Number(returnAgg[0]?.totalQty || 0),
        },
        profitByItem: canViewSensitiveFinancials(req)
          ? itemProfitAgg.map((row) => ({
              itemName: row._id?.itemName || "Unnamed Product",
              modelName: row._id?.model || "",
              soldQty: Number(row.soldQty || 0),
              saleAmount: Number(row.saleAmount || 0),
              costAmount: Number(row.costAmount || 0),
              grossProfit: Number(row.grossProfit || 0),
              grossMarginPercent:
                Number(row.saleAmount || 0) > 0
                  ? Number(((Number(row.grossProfit || 0) / Number(row.saleAmount || 0)) * 100).toFixed(2))
                  : 0,
            }))
          : [],
        profitByCustomer: canViewSensitiveFinancials(req)
          ? customerProfitAgg.map((row) => ({
              customerName: row._id?.customerName || "Walk-in",
              billCount: Number(row.billCount || 0),
              saleAmount: Number(row.saleAmount || 0),
              costAmount: Number(row.costAmount || 0),
              grossProfit: Number(row.grossProfit || 0),
              grossMarginPercent:
                Number(row.saleAmount || 0) > 0
                  ? Number(((Number(row.grossProfit || 0) / Number(row.saleAmount || 0)) * 100).toFixed(2))
                  : 0,
            }))
          : [],
        profitByCategory: canViewSensitiveFinancials(req)
          ? categoryProfitAgg.map((row) => ({
              categoryName: row._id?.categoryName || "Uncategorized",
              soldQty: Number(row.soldQty || 0),
              saleAmount: Number(row.saleAmount || 0),
              costAmount: Number(row.costAmount || 0),
              grossProfit: Number(row.grossProfit || 0),
              grossMarginPercent:
                Number(row.saleAmount || 0) > 0
                  ? Number(((Number(row.grossProfit || 0) / Number(row.saleAmount || 0)) * 100).toFixed(2))
                  : 0,
            }))
          : [],
        profitTrend,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error loading sales report overview",
      error: "Internal server error",
    });
  }
};

exports.getPaymentCollectionSummary = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const { startDate, endDate } = req.query;

    const query = { shop: req.shopId };
    if (startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999); // Include full end day

      query.createdAt = {
        $gte: start,
        $lte: end,
      };
    }

    // Fetch only necessary fields to keep memory usage low
    const sales = await Sale.find(query)
      .select("paymentMethod paymentBreakdown paidAmount")
      .lean();

    let totalCash = 0;
    let totalOnline = 0;

    sales.forEach((sale) => {
      let saleCash = 0;
      let saleOnline = 0;

      if (sale.paymentBreakdown && sale.paymentBreakdown.length > 0) {
        sale.paymentBreakdown.forEach((p) => {
          const method = p.method?.toUpperCase();
          const amount = p.amount || 0;

          if (["CASH", "CREDIT"].includes(method)) {
            saleCash += amount;
          } else {
            saleOnline += amount;
          }
        });
      } else {
        // Fallback for older sales without split payment breakdown
        const method = sale.paymentMethod?.toUpperCase();
        const amount = sale.paidAmount || 0;

        if (["CASH", "CREDIT"].includes(method)) {
          saleCash += amount;
        } else {
          saleOnline += amount;
        }
      }

      totalCash += saleCash;
      totalOnline += saleOnline;
    });

    return res.status(200).json({
      success: true,
      data: {
        totalCash,
        totalOnline,
        totalCollected: totalCash + totalOnline,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error calculating payment summary",
      error: "Internal server error",
    });
  }
};

exports.createSaleReturn = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid sale id" });
    }

    const sale = await Sale.findOne({ _id: id, shop: req.shopId });
    if (!sale) {
      return res.status(404).json({ success: false, message: "Sale not found for selected shop" });
    }

    const payloadItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!payloadItems.length) {
      return res.status(400).json({ success: false, message: "Return items are required" });
    }

    const returnedMap = await sumSaleReturnedByVariation({
      shopId: req.shopId,
      saleId: sale._id,
    });

    const hasRemaining = (sale.items || []).some((it) => {
      const variationKey = `${it?.variationId || ""}`;
      if (!variationKey) return false;
      const soldQty = Number(it?.quantity || 0);
      const alreadyReturned = Number(returnedMap.get(variationKey) || 0);
      return soldQty - alreadyReturned > 0;
    });
    if (!hasRemaining) {
      return res.status(409).json({
        success: false,
        message: "All quantities for this sale are already returned",
      });
    }

    const saleItemMap = new Map();
    (sale.items || []).forEach((it) => {
      if (it?.variationId) {
        saleItemMap.set(`${it.variationId}`, it);
      }
      if (it?.variationSku) {
        saleItemMap.set(`sku:${it.variationSku}`, it);
      }
    });

    const returnItems = [];
    for (const raw of payloadItems) {
      const variationId = `${raw?.variationId || ""}`.trim();
      const variationSku = `${raw?.variationSku || ""}`.trim();
      const qty = Math.max(0, Number(raw?.quantity || 0));
      if (qty <= 0) {
        return res.status(400).json({
          success: false,
          message: "Each return item must have quantity greater than 0",
        });
      }

      const saleItem =
        (variationId && saleItemMap.get(variationId)) ||
        (variationSku && saleItemMap.get(`sku:${variationSku}`));
      if (!saleItem) {
        return res.status(400).json({
          success: false,
          message: "Invalid sale item/variation for this invoice",
        });
      }

      const variationKey = `${saleItem.variationId || ""}`;
      if (!variationKey) {
        return res.status(400).json({
          success: false,
          message: `Sale item ${saleItem.itemName || ""} does not have variation mapping`,
        });
      }

      const soldQty = Number(saleItem.quantity || 0);
      const alreadyReturned = Number(returnedMap.get(variationKey) || 0);
      const remainingQty = Math.max(0, soldQty - alreadyReturned);
      if (qty > remainingQty) {
        return res.status(400).json({
          success: false,
          message: `Return qty exceeds remaining for SKU ${saleItem.variationSku || "-"}. Sold: ${soldQty}, Already Returned: ${alreadyReturned}, Remaining: ${remainingQty}`,
        });
      }

      const sellingPrice = Number(saleItem.sellingPrice || 0);
      const reason = raw?.reason || "OTHER";
      returnItems.push({
        item: saleItem.item,
        variationId: saleItem.variationId,
        variationSku: saleItem.variationSku,
        itemName: saleItem.itemName || "",
        model: saleItem.model || "",
        size: saleItem.size || "",
        color: saleItem.color || "",
        quantity: qty,
        damagedReceivedQuantity: reason === "DAMAGED" ? qty : 0,
        sellingPrice,
        totalAmount: Number((qty * sellingPrice).toFixed(2)),
        reason,
        note: raw?.note || "",
      });
    }

    const totalQuantity = returnItems.reduce((acc, it) => acc + Number(it.quantity || 0), 0);
    const totalAmount = Number(
      returnItems.reduce((acc, it) => acc + Number(it.totalAmount || 0), 0).toFixed(2),
    );

    const currentDue = getSaleCollectibleDue(sale);
    const dueAdjustedAmount = Math.min(currentDue, totalAmount);
    const refundableMax = Math.max(0, Number((totalAmount - dueAdjustedAmount).toFixed(2)));

    const refundMethod = `${req.body?.refundMethod || "CASH"}`.trim().toUpperCase();
    if (!ALLOWED_REFUND_METHODS.has(refundMethod)) {
      return res.status(400).json({ success: false, message: "Invalid refund method" });
    }
    const refundAmount = Math.max(0, Number(req.body?.refundAmount ?? refundableMax));
    if (refundAmount > refundableMax) {
      return res.status(400).json({
        success: false,
        message: `Refund amount cannot exceed ${refundableMax.toFixed(2)} after due adjustment`,
      });
    }
    const creditAmount = Math.max(0, Number((refundableMax - refundAmount).toFixed(2)));

    const variationIds = [...new Set(returnItems.map((it) => `${it.variationId}`))];
    const variations = await ProductVariation.find({
      _id: { $in: variationIds },
      shop: req.shopId,
    }).select("_id product model sku");
    const variationMap = new Map(variations.map((v) => [`${v._id}`, v]));
    if (variationMap.size !== variationIds.length) {
      return res.status(400).json({
        success: false,
        message: "One or more return variations are invalid for selected shop",
      });
    }

    const saleReturn = await SaleReturn.create({
      shop: req.shopId,
      sale: sale._id,
      customerName: sale.customerName || "Walk-in",
      items: returnItems,
      totalQuantity,
      totalAmount,
      refundMethod,
      refundAmount,
      dueAdjustedAmount,
      creditAmount,
      note: req.body?.note || "",
      status: "APPROVED",
      createdBy: req.user?._id,
    });

    for (const item of returnItems) {
      const variation = variationMap.get(`${item.variationId}`);
      const { stock } = await applyStockTransaction({
        shop: req.shopId,
        product: variation.product,
        model: variation.model,
        variation: variation._id,
        sku: variation.sku || item.variationSku,
        type: "IN",
        quantity: Number(item.quantity || 0),
        referenceType: "RETURN",
        referenceId: saleReturn._id,
        note: `Sales return ${sale._id}`,
        createdBy: req.user?._id,
      });

      if (Number(item.damagedReceivedQuantity || 0) > 0) {
        const previousQuantity = Number(stock?.quantity || 0);
        stock.damagedQuantity = Number(stock.damagedQuantity || 0) + Number(item.damagedReceivedQuantity || 0);
        await stock.save();

        await StockTransaction.create({
          shop: req.shopId,
          product: variation.product,
          model: variation.model,
          variation: variation._id,
          sku: variation.sku || item.variationSku,
          type: "DAMAGED",
          quantity: Number(item.damagedReceivedQuantity || 0),
          deltaQuantity: 0,
          previousQuantity,
          newQuantity: previousQuantity,
          referenceType: "RETURN",
          referenceId: saleReturn._id,
          note: `Customer return received damaged ${sale._id}`,
          damageSource: "CUSTOMER_RETURN_DAMAGE",
          createdBy: req.user?._id,
        });
      }
    }

    const mergedReturnedMap = await sumSaleReturnedByVariation({
      shopId: req.shopId,
      saleId: sale._id,
    });
    const returnTotals = await getSaleReturnTotals({
      shopId: req.shopId,
      saleId: sale._id,
    });
    const remainingByVariation = new Map();
    mergedReturnedMap.forEach((qty, key) => {
      remainingByVariation.set(key, Number(qty || 0));
    });

    sale.items = (sale.items || []).map((it) => {
      const variationKey = `${it?.variationId || ""}`;
      const soldQty = Number(it?.quantity || 0);
      const currentRemaining = variationKey
        ? Number(remainingByVariation.get(variationKey) || 0)
        : 0;
      const returnedQty = Math.min(soldQty, Math.max(0, currentRemaining));
      if (variationKey) {
        remainingByVariation.set(variationKey, Math.max(0, currentRemaining - returnedQty));
      }
      return {
        ...it.toObject(),
        returnedQuantity: returnedQty,
      };
    });
    sale.returnedQuantity = Math.min(Number(sale.totalQuantity || 0), Number(returnTotals.qty || 0));
    sale.returnedAmount = Number(returnTotals.amount || 0);
    sale.refundedAmount = Number(returnTotals.refund || 0);
    sale.dueAdjustedAmount = Number(returnTotals.dueAdjusted || 0);
    sale.creditedAmount = Number(returnTotals.credit || 0);
    sale.dueAmount = getSaleCollectibleDue(sale);
    const fullyReturned = Number(sale.returnedQuantity || 0) >= Number(sale.totalQuantity || 0);
    sale.status = fullyReturned ? "RETURNED" : "COMPLETED";
    await sale.save();

    if (dueAdjustedAmount > 0) {
      await createSaleLedgerEntry({
        shop: req.shopId,
        sale: sale._id,
        customer: sale.customer,
        customerName: sale.customerName,
        type: "return_due_adjustment",
        amount: dueAdjustedAmount,
        referenceId: saleReturn._id,
        note: `Sales return due adjust ${saleReturn._id}`,
        createdBy: req.user?._id,
      });
    }
    if (refundAmount > 0) {
      await createSaleLedgerEntry({
        shop: req.shopId,
        sale: sale._id,
        customer: sale.customer,
        customerName: sale.customerName,
        type: "return_refund",
        amount: refundAmount,
        paymentMethod: refundMethod,
        referenceId: saleReturn._id,
        note: `Sales return refund (${refundMethod}) ${saleReturn._id}`,
        createdBy: req.user?._id,
      });
    }
    if (creditAmount > 0) {
      await createSaleLedgerEntry({
        shop: req.shopId,
        sale: sale._id,
        customer: sale.customer,
        customerName: sale.customerName,
        type: "return_credit",
        amount: creditAmount,
        paymentMethod: "STORE_CREDIT",
        referenceId: saleReturn._id,
        note: `Sales return credit note ${saleReturn._id}`,
        createdBy: req.user?._id,
      });
    }

    // Debounced customer snapshot sync (batches multiple return calls per customer)
    if (sale.customer) {
      syncCustomerAccountSnapshotDebounced({
        shopId: req.shopId,
        customerId: sale.customer,
      });
    }

    return res.status(201).json({
      success: true,
      message: "Sale return created",
      data: saleReturn,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error creating sale return",
      error: "Internal server error",
    });
  }
};

exports.updateSale = async (req, res) => {
  try {
    logger.info("Update sale request:", { 
      id: req.params.id, 
      itemTotal: req.body?.itemTotal,
      billDiscount: req.body?.billDiscount,
      paidAmount: req.body?.paidAmount,
      netAmount: (req.body?.itemTotal || 0) - (req.body?.billDiscount || 0),
      calculatedDue: Math.max(0, ((req.body?.itemTotal || 0) - (req.body?.billDiscount || 0)) - (req.body?.paidAmount || 0) - (req.body?.walletUsedAmount || 0))
    });
    
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const { id } = req.params;
    const {
      customer,
      customerName = "Walk-in",
      customerPhone = "",
      customerAddress = "",
      items = [],
      paymentMethod = "CASH",
      billDiscount = 0,
      paidAmount = 0,
      walletUsedAmount = 0,
      splitPayments = null,
      createdAt,
    } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid sale ID" });
    }

    const existingSale = await Sale.findOne({ _id: id, shop: req.shopId });
    if (!existingSale) {
      return res.status(404).json({ success: false, message: "Sale not found" });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "items[] is required" });
    }

    // Automatically reconcile stock when sale items are modified / removed / added
    const oldItemsMap = new Map();
    (existingSale.items || []).forEach((it) => {
      const vId = `${it.variationId || it._id || ""}`;
      oldItemsMap.set(vId, (oldItemsMap.get(vId) || 0) + Number(it.quantity || 0));
    });

    const newItemsMap = new Map();
    (items || []).forEach((it) => {
      const vId = `${it.variationId || it._id || ""}`;
      newItemsMap.set(vId, (newItemsMap.get(vId) || 0) + Number(it.quantity || 0));
    });

    const allVarIds = new Set([...oldItemsMap.keys(), ...newItemsMap.keys()]);
    for (const vId of allVarIds) {
      if (!mongoose.Types.ObjectId.isValid(vId)) continue;
      const oldQty = oldItemsMap.get(vId) || 0;
      const newQty = newItemsMap.get(vId) || 0;
      const diff = newQty - oldQty;
      if (diff === 0) continue;

      const variation = await ProductVariation.findById(vId);
      if (!variation) continue;

      if (diff > 0) {
        // More items sold in edit -> Deduct stock
        await applyStockTransaction({
          shop: req.shopId,
          product: variation.product,
          model: variation.model,
          variation: variation._id,
          sku: variation.sku,
          type: "OUT",
          quantity: diff,
          referenceType: "SALE",
          referenceId: existingSale._id,
          note: `Sale edited (items increased): ${existingSale.invoiceNo}`,
          createdBy: req.user?._id,
        });
      } else {
        // Items removed or quantity reduced in edit -> Restore stock
        await applyStockTransaction({
          shop: req.shopId,
          product: variation.product,
          model: variation.model,
          variation: variation._id,
          sku: variation.sku,
          type: "IN",
          quantity: Math.abs(diff),
          referenceType: "SALE",
          referenceId: existingSale._id,
          note: `Sale edited (items removed/reduced, stock restored): ${existingSale.invoiceNo}`,
          createdBy: req.user?._id,
        });
      }
    }

    // Normalize items so required `item` (Product ObjectId) and `total` are always stored safely
    const variationIdsForEdit = [...new Set(
      (items || [])
        .map((it) => `${it?.variationId || ""}`.trim())
        .filter((vid) => mongoose.Types.ObjectId.isValid(vid)),
    )];
    const variationDocsForEdit = variationIdsForEdit.length
      ? await ProductVariation.find({ _id: { $in: variationIdsForEdit } }).select("_id product sku sellingPrice costPrice").lean()
      : [];
    const variationEditMap = new Map(variationDocsForEdit.map((v) => [`${v._id}`, v]));

    const normalizedEditItems = (items || []).map((it) => {
      const qty = Math.max(1, Number(it?.quantity || 1));
      const unitSelling = roundAmount(Math.max(0, Number(it?.sellingPrice ?? it?.purchasePrice ?? 0)));
      const unitPurchase = roundAmount(Math.max(0, Number(it?.purchasePrice ?? unitSelling)));
      const varDoc = it?.variationId ? variationEditMap.get(`${it.variationId}`) : null;
      const existingMatchingItem = (existingSale.items || []).find(
        (ex) => it?.variationId && `${ex.variationId || ""}` === `${it.variationId}`,
      );
      const resolvedItemId = it?.item || it?.productId || varDoc?.product || existingMatchingItem?.item || undefined;

      return {
        ...it,
        ...(resolvedItemId ? { item: resolvedItemId } : {}),
        variationId: it?.variationId || existingMatchingItem?.variationId || undefined,
        variationSku: it?.variationSku || it?.variations || varDoc?.sku || existingMatchingItem?.variationSku || "",
        quantity: qty,
        purchasePrice: unitPurchase,
        sellingPrice: unitSelling,
        discount: Math.max(0, Number(it?.discount || 0)),
        discountType: it?.discountType || "FLAT",
        total: roundAmount(qty * unitSelling),
        returnedQuantity: Number(it?.returnedQuantity ?? existingMatchingItem?.returnedQuantity ?? 0),
      };
    });

    // Calculate totals - use sellingPrice for actual amount customer paid
    const itemTotal = roundAmount(
      normalizedEditItems.reduce((sum, it) => sum + Number(it.total || 0), 0),
    );
    const safeBillDiscount = Math.max(0, roundAmount(Number(billDiscount || 0)));
    const netAmount = Math.max(0, roundAmount(itemTotal - safeBillDiscount));
    const returnedAmount = Number(existingSale.returnedAmount || 0);
    const netPayable = Math.max(0, roundAmount(netAmount - returnedAmount));

    const normalizedEditSplitPayments = normalizeSplitPayments(splitPayments);
    const hasEditSplitPayments = normalizedEditSplitPayments.length > 0;
    const effectivePaidAmount = hasEditSplitPayments
      ? roundAmount(normalizedEditSplitPayments.reduce((sum, row) => sum + Number(row.amount || 0), 0))
      : Math.max(0, roundAmount(Number(paidAmount || 0)));
    const safeEditWallet = Math.max(0, roundAmount(Number(walletUsedAmount || 0)));
    const dueAmount = Math.max(0, roundAmount(netPayable - effectivePaidAmount - safeEditWallet));

    // Determine customer
    let customerDoc = null;
    const normalizedPhone = normalizeCustomerPhone(customerPhone);
    
    if (customer && mongoose.Types.ObjectId.isValid(`${customer}`)) {
      customerDoc = await Customer.findOne({ _id: customer, shop: req.shopId });
    } else if (normalizedPhone && normalizedPhone.length === 10) {
      customerDoc = await Customer.findOne({ shop: req.shopId, phone: normalizedPhone });
    }

    const customerNameTrimmed = `${customerName || ""}`.trim() || "Walk-in";
    const paymentMethodFinal = hasEditSplitPayments
      ? (new Set(normalizedEditSplitPayments.map((r) => r.method)).size === 1
          ? normalizedEditSplitPayments[0].method
          : "SPLIT")
      : (`${paymentMethod || "CASH"}`.trim().toUpperCase());

    // === UPDATE SALE RECORD ===
    const updateData = {
      customer: customerDoc?._id || null,
      customerName: customerNameTrimmed,
      items: normalizedEditItems,
      totalQuantity: normalizedEditItems.reduce((sum, it) => sum + Number(it.quantity || 0), 0),
      subTotal: itemTotal,
      billDiscount: safeBillDiscount,
      totalAmount: netAmount,
      paidAmount: effectivePaidAmount,
      walletUsedAmount: safeEditWallet,
      dueAmount,
      paymentMethod: paymentMethodFinal,
      paymentBreakdown: hasEditSplitPayments
        ? normalizedEditSplitPayments
        : (effectivePaidAmount > 0 && ALLOWED_PAYMENT_METHODS.has(paymentMethodFinal)
            ? [{ method: paymentMethodFinal, amount: effectivePaidAmount }]
            : []),
    };

    if (createdAt) {
      updateData.createdAt = new Date(createdAt);
    }

    const updatedSale = await Sale.findByIdAndUpdate(id, updateData, { new: true });

    // === UPDATE LEDGER ===
    await SaleLedger.deleteMany({ referenceId: existingSale._id, shop: req.shopId });
    await SaleLedger.deleteMany({ sale: existingSale._id, shop: req.shopId });

    try {
      await createSaleLedgerEntry({
        shop: req.shopId,
        sale: existingSale._id,
        customer: customerDoc?._id || null,
        customerName: customerNameTrimmed,
        amount: netAmount,
        paymentMethod: paymentMethodFinal === "SPLIT" ? undefined : paymentMethodFinal,
        type: "sale",
        referenceId: existingSale._id,
        note: `Sale edited: ${existingSale.invoiceNo}`,
        createdBy: req.user?._id,
      });

      if (effectivePaidAmount > 0) {
        const paymentRowsForLedger = hasEditSplitPayments
          ? normalizedEditSplitPayments
          : [{ method: ALLOWED_PAYMENT_METHODS.has(paymentMethodFinal) ? paymentMethodFinal : "CASH", amount: effectivePaidAmount }];

        for (const pRow of paymentRowsForLedger) {
          await createSaleLedgerEntry({
            shop: req.shopId,
            sale: existingSale._id,
            customer: customerDoc?._id || null,
            customerName: customerNameTrimmed,
            amount: pRow.amount,
            paymentMethod: pRow.method,
            type: "payment",
            referenceId: existingSale._id,
            note: `Payment on edited sale (${pRow.method}): ${existingSale.invoiceNo}`,
            createdBy: req.user?._id,
          });
        }
      }
    } catch (ledgerErr) {
      logger.error("Ledger update error (non-blocking):", ledgerErr);
    }

    // === UPDATE CUSTOMER ACCOUNT ===
    if (customerDoc) {
      await syncCustomerAccountSnapshot({ shopId: req.shopId, customerId: customerDoc._id });
    }

    // NOTE: Edit does NOT touch stock - only delete should restore stock

    logger.info("Sale updated:", updatedSale.invoiceNo);

    // === AUDIT LOG ===
    await logEntityAudit({
      shop: req.shopId,
      entityType: "SALE",
      entityId: updatedSale._id,
      action: "UPDATE",
      actor: req.user?._id,
      meta: {
        invoiceNo: updatedSale.invoiceNo,
        customerName: customerNameTrimmed,
        previousAmount: existingSale.totalAmount,
        newAmount: updatedSale.totalAmount,
        itemsCount: items?.length || 0,
        updatedAt: new Date().toISOString(),
      },
    });

    return res.status(200).json({
      success: true,
      message: "Sale updated successfully",
      data: updatedSale,
    });
  } catch (error) {
    logger.error("Error updating sale:", error);
    return res.status(500).json({
      success: false,
      message: "Error updating sale",
      error: "Internal server error",
    });
  }
};

exports.deleteSale = async (req, res) => {
  try {
    logger.info("Delete sale request:", { id: req.params.id, shopId: req.shopId, user: req.user?._id });
    
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid sale ID" });
    }

    const existingSale = await Sale.findOne({ _id: id, shop: req.shopId });
    if (!existingSale) {
      logger.warn("Sale not found for delete:", { id, shopId: req.shopId });
      return res.status(404).json({ success: false, message: "Sale not found" });
    }

    logger.info("Deleting sale:", { invoiceNo: existingSale.invoiceNo, items: existingSale.items?.length });

    // === RESTORE STOCK (reverse the OUT transactions) ===
    const variationIds = existingSale.items?.map((it) => it.variationId).filter(Boolean);
    const variations = await ProductVariation.find({ _id: { $in: variationIds } });
    const variationMap = new Map(variations.map((v) => [v._id.toString(), v]));

    for (const item of existingSale.items || []) {
      const variation = variationMap.get(`${item.variationId}`);
      if (variation) {
        await applyStockTransaction({
          shop: req.shopId,
          product: variation.product,
          model: variation.model,
          variation: variation._id,
          sku: variation.sku || item.variationSku,
          type: "IN",
          quantity: Number(item.quantity || 0),
          referenceType: "SALE",
          referenceId: existingSale._id,
          note: `Sale deleted - stock restored: ${existingSale.invoiceNo}`,
          createdBy: req.user?._id,
        });
      }
    }

    // === DELETE SALE LEDGER ENTRIES ===
    await SaleLedger.deleteMany({ referenceId: existingSale._id, shop: req.shopId });
    await SaleLedger.deleteMany({ sale: existingSale._id, shop: req.shopId });

    // === UPDATE CUSTOMER ACCOUNT ===
    if (existingSale.customer) {
      syncCustomerAccountSnapshot({ shopId: req.shopId, customerId: existingSale.customer });
    }

    // === AUDIT LOG ===
    await logEntityAudit({
      shop: req.shopId,
      entityType: "SALE",
      entityId: existingSale._id,
      action: "DELETE",
      actor: req.user?._id,
      meta: {
        invoiceNo: existingSale.invoiceNo,
        customerName: existingSale.customerName,
        totalAmount: existingSale.totalAmount,
        itemsCount: existingSale.items?.length || 0,
        deletedAt: new Date().toISOString(),
      },
    });

    // === DELETE SALE ===
    await Sale.findByIdAndDelete(id);

    logger.info("Sale deleted:", existingSale.invoiceNo);

    return res.status(200).json({
      success: true,
      message: "Sale deleted successfully",
    });
  } catch (error) {
    logger.error("Error deleting sale:", error);
    return res.status(500).json({
      success: false,
      message: "Error deleting sale",
      error: "Internal server error",
    });
  }
};
