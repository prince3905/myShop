const mongoose = require("mongoose");
const logger = require("../utils/logger");
const Shop = require("../models/Shop");
const Stock = require("../models/Stock");
const ProductVariation = require("../models/ProductVariation");
const Product = require("../models/Product");
const ProductModel = require("../models/ProductModel");
const StockTransaction = require("../models/StockTransaction");
const StockReconciliation = require("../models/StockReconciliation");
const StaffDailyWork = require("../models/StaffDailyWork");
const FactoryProduct = require("../models/FactoryProduct");
const { applyStockTransaction } = require("../utils/stock.service");

const isSuperAdminGlobal = (req) =>
  req.user?.role === "SUPER_ADMIN" && !req.shopId;

const canViewSensitivePricing = (req) =>
  ["SUPER_ADMIN", "ADMIN"].includes(`${req.user?.role || ""}`);

const sanitizeStockRow = (row, req) => {
  if (!row || canViewSensitivePricing(req)) {
    return row;
  }

  const plainRow = row.toObject?.() || { ...row };
  delete plainRow.lastPurchasePrice;
  return plainRow;
};

const getMonthKey = (value) => {
  if (!value) {
    const now = new Date();
    return `${now.getFullYear()}-${`${now.getMonth() + 1}`.padStart(2, "0")}`;
  }
  const v = `${value}`.trim();
  if (/^\d{4}-\d{2}$/.test(v)) return v;
  const parsed = new Date(v);
  if (Number.isNaN(parsed.getTime())) return null;
  return `${parsed.getFullYear()}-${`${parsed.getMonth() + 1}`.padStart(2, "0")}`;
};

const buildSummary = (lines = []) => {
  const totalLines = lines.length;
  const matchedLines = lines.filter((l) => Number(l?.varianceQty || 0) === 0).length;
  const mismatchLines = totalLines - matchedLines;
  const totalSystemQty = lines.reduce((acc, l) => acc + Number(l?.systemQty || 0), 0);
  const totalCountedQty = lines.reduce((acc, l) => acc + Number(l?.countedQty || 0), 0);
  const totalVarianceQty = lines.reduce((acc, l) => acc + Number(l?.varianceQty || 0), 0);
  return {
    totalLines,
    matchedLines,
    mismatchLines,
    totalSystemQty,
    totalCountedQty,
    totalVarianceQty,
  };
};

exports.getLowStockAlerts = async (req, res) => {
  try {
    const query = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };
    query.$expr = { $and: [{ $lte: ["$quantity", "$reorderLevel"] }, { $gt: ["$reorderLevel", 0] }] };

    const items = await Stock.find(query)
      .limit(50)
      .sort({ quantity: 1 })
      .populate("product", "name")
      .populate("variation", "sku attributes")
      .lean();

    return res.status(200).json({
      success: true,
      data: items,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching low stock alerts",
      error: "Internal server error",
    });
  }
};

exports.getLowStockAlerts = async (req, res) => {
  try {
    const query = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };
    // Check where current quantity is less than or equal to reorder level
    // And reorder level is actually set (> 0)
    query.$expr = { $and: [{ $lte: ["$quantity", "$reorderLevel"] }, { $gt: ["$reorderLevel", 0] }] };

    const items = await Stock.find(query)
      .limit(50)
      .sort({ quantity: 1 }) // Show lowest stock first
      .populate("product", "name")
      .populate("model", "name")
      .populate("variation", "sku")
      .lean();

    return res.status(200).json({
      success: true,
      count: items.length,
      data: items,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching low stock alerts",
      error: "Internal server error",
    });
  }
};

exports.getStockReport = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      search = "",
      lowStock = "false",
      outOfStock = "false",
      damagedOnly = "false",
      reservedOnly = "false",
      variation,
      sortBy = "updatedAt",
      order = "desc",
    } = req.query;

    const safePage = Math.max(1, Number(page || 1));
    const safeLimit = Math.min(100, Math.max(1, Number(limit || 20)));
    const skip = (safePage - 1) * safeLimit;
    const sortDir = order === "asc" ? 1 : -1;

    const query = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };
    if (variation && mongoose.Types.ObjectId.isValid(`${variation}`)) {
      query.variation = variation;
    }
    if (search) {
      const term = `${search}`.trim();
      const fullEscaped = term.replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&");
      const fullRegex = new RegExp(fullEscaped, "i");
      const tokens = term
        .split(/\s+/)
        .filter(Boolean)
        .map((tok) => {
          const cleanTok = tok.replace(/^["'\u201c\u201d\u2018\u2019]+|["'\u201c\u201d\u2018\u2019]+$/g, "");
          const escaped = (cleanTok || tok).replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&");
          return new RegExp(escaped, "i");
        });

      const [productMatches, modelMatches, varMatches] = await Promise.all([
        Product.find({
          $or: [
            { name: fullRegex },
            ...(tokens.length > 1 ? [{ $and: tokens.map((t) => ({ name: t })) }] : tokens.map((t) => ({ name: t }))),
          ],
        }).select("_id").lean(),
        ProductModel.find({
          $or: [
            { name: fullRegex },
            ...(tokens.length > 1 ? [{ $and: tokens.map((t) => ({ name: t })) }] : tokens.map((t) => ({ name: t }))),
          ],
        }).select("_id").lean(),
        ProductVariation.find({
          $or: [
            { sku: fullRegex },
            { barcode: fullRegex },
            { "attributes.size": fullRegex },
            { "attributes.color": fullRegex },
            ...tokens.map((t) => ({ sku: t })),
            ...tokens.map((t) => ({ "attributes.size": t })),
          ],
        }).select("_id").lean(),
      ]);

      const productIds = productMatches.map((p) => p._id);
      const modelIds = modelMatches.map((m) => m._id);
      const variationIds = varMatches.map((v) => v._id);

      query.$or = [{ sku: fullRegex }, ...tokens.map((t) => ({ sku: t }))];
      if (productIds.length) query.$or.push({ product: { $in: productIds } });
      if (modelIds.length) query.$or.push({ model: { $in: modelIds } });
      if (variationIds.length) query.$or.push({ variation: { $in: variationIds } });
    }

    if (String(lowStock) === "true") {
      query.$expr = { $lte: ["$quantity", "$reorderLevel"] };
    }
    if (String(outOfStock) === "true") {
      query.quantity = { $lte: 0 };
    }
    if (String(damagedOnly) === "true") {
      query.damagedQuantity = { $gt: 0 };
    }
    if (String(reservedOnly) === "true") {
      query.reservedQuantity = { $gt: 0 };
    }

    const [rows, total] = await Promise.all([
      Stock.find(query)
        .sort({ [sortBy]: sortDir })
        .skip(skip)
        .limit(safeLimit)
        .populate("shop", "name shopCode")
        .populate("product", "name")
        .populate("model", "name")
        .populate("variation", "sku attributes costPrice")
        .lean(),
      Stock.countDocuments(query),
    ]);

    // Fetch pending/unpushed factory outputs for variations in the shop
    let pendingFactoryMap = {};
    try {
      const matchStage = {
        stockPushStatus: { $ne: "PUSHED" },
        verificationStatus: { $ne: "REJECTED" },
        unitsCompleted: { $gt: 0 },
      };
      if (!isSuperAdminGlobal(req) && req.shopId) {
        matchStage.shop = new mongoose.Types.ObjectId(req.shopId);
      }
      const pendingWorks = await StaffDailyWork.aggregate([
        { $match: matchStage },
        {
          $lookup: {
            from: "factoryproducts",
            localField: "factoryProduct",
            foreignField: "_id",
            as: "fp",
          },
        },
        { $unwind: "$fp" },
        {
          $group: {
            _id: "$fp.shopVariation",
            pendingQty: {
              $sum: {
                $subtract: ["$unitsCompleted", { $ifNull: ["$pushedQty", 0] }],
              },
            },
          },
        },
      ]);
      (pendingWorks || []).forEach((item) => {
        if (item._id) {
          pendingFactoryMap[String(item._id)] = Math.max(0, Number(item.pendingQty || 0));
        }
      });
    } catch (pendingErr) {
      logger.error("Error computing pending factory pieces in getStockReport:", pendingErr);
    }

    const rowsWithAvailable = rows.map((row) => {
      const qty = Number(row?.quantity || 0);
      const reserved = Number(row?.reservedQuantity || 0);
      const damaged = Number(row?.damagedQuantity || 0);
      const stockCost = Number(row?.lastPurchasePrice || 0);
      const variationCost = Number(row?.variation?.costPrice || 0);
      const effectiveCost = stockCost > 0 ? stockCost : variationCost;
      const varId = String(row?.variation?._id || row?.variation || "");
      return {
        ...row,
        availableQuantity: Math.max(0, qty - reserved - damaged),
        pendingFactoryQty: pendingFactoryMap[varId] || 0,
        lastPurchasePrice: effectiveCost,
        effectiveCostPrice: effectiveCost,
      };
    });

    // Default sorting: In-stock (> 0) items first, then Alphabetical (A-Z) by Product Name / SKU
    rowsWithAvailable.sort((a, b) => {
      const qtyA = Number(a.quantity || a.availableQuantity || 0);
      const qtyB = Number(b.quantity || b.availableQuantity || 0);
      const hasA = qtyA > 0 ? 1 : 0;
      const hasB = qtyB > 0 ? 1 : 0;
      if (hasA !== hasB) return hasB - hasA; // >0 comes first
      const nameA = `${a.product?.name || a.sku || ""}`.trim().toLowerCase();
      const nameB = `${b.product?.name || b.sku || ""}`.trim().toLowerCase();
      const cmp = nameA.localeCompare(nameB);
      if (cmp !== 0) return cmp;
      return `${a.sku || ""}`.localeCompare(`${b.sku || ""}`);
    });

    const aggregateMatch = { ...query };
    if (
      aggregateMatch.shop &&
      typeof aggregateMatch.shop === "string" &&
      mongoose.Types.ObjectId.isValid(aggregateMatch.shop)
    ) {
      aggregateMatch.shop = new mongoose.Types.ObjectId(aggregateMatch.shop);
    }

    const summaryRows = await Stock.aggregate([
      { $match: aggregateMatch },
      {
        $group: {
          _id: null,
          totalQuantity: { $sum: "$quantity" },
          totalReserved: { $sum: "$reservedQuantity" },
          totalDamaged: { $sum: "$damagedQuantity" },
          lowStockCount: {
            $sum: {
              $cond: [{ $lte: ["$quantity", "$reorderLevel"] }, 1, 0],
            },
          },
          outOfStockCount: {
            $sum: {
              $cond: [{ $lte: ["$quantity", 0] }, 1, 0],
            },
          },
          damagedCount: {
            $sum: {
              $cond: [{ $gt: ["$damagedQuantity", 0] }, 1, 0],
            },
          },
          reservedCount: {
            $sum: {
              $cond: [{ $gt: ["$reservedQuantity", 0] }, 1, 0],
            },
          },
        },
      },
    ]);
    const summary = summaryRows[0] || {};
    summary.totalCostValue = rowsWithAvailable.reduce((acc, row) => {
      return acc + (Number(row.quantity || 0) * Number(row.lastPurchasePrice || 0));
    }, 0);

    return res.status(200).json({
      success: true,
      page: safePage,
      limit: safeLimit,
      total,
      stockReport: rowsWithAvailable.map((row) => sanitizeStockRow(row, req)),
      summary: {
        totalQuantity: Number(summary.totalQuantity || 0),
        totalReserved: Number(summary.totalReserved || 0),
        totalDamaged: Number(summary.totalDamaged || 0),
        totalPendingFactoryQty: Object.values(pendingFactoryMap).reduce((a, b) => a + b, 0),
        lowStockCount: Number(summary.lowStockCount || 0),
        outOfStockCount: Number(summary.outOfStockCount || 0),
        damagedCount: Number(summary.damagedCount || 0),
        reservedCount: Number(summary.reservedCount || 0),
        ...(canViewSensitivePricing(req)
          ? { totalCostValue: Number(summary.totalCostValue || 0) }
          : {}),
      },
    });
  } catch (error) {
    logger.error("Error retrieving stock report:", error);
    return res.status(500).json({
      success: false,
      message: "Error retrieving stock report",
      error: error.message || "Internal server error",
    });
  }
};

exports.getTransactions = async (req, res) => {
  try {
    const { page = 1, limit = 20, variation, type, referenceType, search = "" } = req.query;
    const safePage = Math.max(1, Number(page || 1));
    const safeLimit = Math.min(200, Math.max(1, Number(limit || 20)));
    const skip = (safePage - 1) * safeLimit;

    const query = isSuperAdminGlobal(req) ? {} : { shop: req.shopId };
    if (variation) query.variation = variation;
    if (type) query.type = type;
    if (referenceType) query.referenceType = referenceType;
    if (search) query.sku = { $regex: search, $options: "i" };

    const [items, total] = await Promise.all([
      StockTransaction.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .populate("shop", "name shopCode")
        .populate("product", "name")
        .populate("model", "name")
        .populate("variation", "sku attributes")
        .populate("createdBy", "email role pFname pLname"),
      StockTransaction.countDocuments(query),
    ]);

    let variationMeta = null;
    if (variation && mongoose.Types.ObjectId.isValid(`${variation}`)) {
      try {
        const stockMatch = isSuperAdminGlobal(req) ? { variation } : { shop: req.shopId, variation };
        const [stockDoc, pendingWorks] = await Promise.all([
          Stock.findOne(stockMatch).lean(),
          StaffDailyWork.aggregate([
            {
              $match: {
                ...(isSuperAdminGlobal(req) ? {} : { shop: new mongoose.Types.ObjectId(req.shopId) }),
                stockPushStatus: { $ne: "PUSHED" },
                verificationStatus: { $ne: "REJECTED" },
                unitsCompleted: { $gt: 0 },
              },
            },
            {
              $lookup: {
                from: "factoryproducts",
                localField: "factoryProduct",
                foreignField: "_id",
                as: "fp",
              },
            },
            { $unwind: "$fp" },
            {
              $match: {
                "fp.shopVariation": new mongoose.Types.ObjectId(`${variation}`),
              },
            },
            {
              $group: {
                _id: null,
                totalPending: {
                  $sum: {
                    $subtract: ["$unitsCompleted", { $ifNull: ["$pushedQty", 0] }],
                  },
                },
              },
            },
          ]),
        ]);

        variationMeta = {
          currentQuantity: Number(stockDoc?.quantity || 0),
          reservedQuantity: Number(stockDoc?.reservedQuantity || 0),
          damagedQuantity: Number(stockDoc?.damagedQuantity || 0),
          availableQuantity: Math.max(
            0,
            Number(stockDoc?.quantity || 0) -
              Number(stockDoc?.reservedQuantity || 0) -
              Number(stockDoc?.damagedQuantity || 0)
          ),
          reorderLevel: Number(stockDoc?.reorderLevel || 0),
          pendingFactoryQty: (pendingWorks[0] && Number(pendingWorks[0].totalPending || 0)) || 0,
        };
      } catch (metaErr) {
        logger.error("Error retrieving variationMeta for stock transactions:", metaErr);
      }
    }

    return res.status(200).json({
      success: true,
      page: safePage,
      limit: safeLimit,
      total,
      data: items,
      variationMeta,
    });
  } catch (error) {
    logger.error("Error retrieving stock transactions:", error);
    return res.status(500).json({
      success: false,
      message: "Error retrieving stock transactions",
      error: error.message || "Internal server error",
    });
  }
};

exports.manualAdjust = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const { variation, type = "ADJUSTMENT", quantity, note = "", damageSource } = req.body;
    if (!variation || quantity === undefined) {
      return res.status(400).json({
        success: false,
        message: "variation and quantity are required",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(variation)) {
      return res.status(400).json({ success: false, message: "Invalid variation id" });
    }

    const variationDoc = await ProductVariation.findOne({
      _id: variation,
      shop: req.shopId,
    });

    if (!variationDoc) {
      return res.status(404).json({ success: false, message: "Variation not found for selected shop" });
    }

    const normalizedType = `${type || ""}`.trim().toUpperCase();
    let stock;
    let tx;

    if (["DAMAGED", "RESTORE_DAMAGE"].includes(normalizedType)) {
      const normalizedDamageSource = `${damageSource || ""}`.trim().toUpperCase();
      const resolvedDamageSource =
        normalizedType === "DAMAGED"
          ? (["PURCHASE_DAMAGE", "INTERNAL_DAMAGE", "CUSTOMER_RETURN_DAMAGE", "OTHER_DAMAGE"].includes(normalizedDamageSource)
              ? normalizedDamageSource
              : "INTERNAL_DAMAGE")
          : undefined;
      stock = await Stock.findOne({ shop: req.shopId, variation: variationDoc._id });
      if (!stock) {
        stock = await Stock.create({
          shop: req.shopId,
          product: variationDoc.product,
          model: variationDoc.model,
          variation: variationDoc._id,
          sku: variationDoc.sku,
          quantity: Number(variationDoc.quantity || 0),
          damagedQuantity: 0,
          reservedQuantity: 0,
        });
      }

      const adjustQty = Math.max(0, Number(quantity || 0));
      const currentDamaged = Number(stock.damagedQuantity || 0);
      const onHandQty = Number(stock.quantity || 0);
      const reservedQty = Number(stock.reservedQuantity || 0);
      const maxDamageable = Math.max(0, onHandQty - reservedQty);

      let nextDamaged = currentDamaged;
      if (normalizedType === "DAMAGED") {
        nextDamaged = currentDamaged + adjustQty;
        if (nextDamaged > maxDamageable) {
          return res.status(400).json({
            success: false,
            message: "Damaged quantity cannot exceed sellable stock",
          });
        }
      } else {
        nextDamaged = Math.max(0, currentDamaged - adjustQty);
      }

      stock.product = variationDoc.product;
      stock.model = variationDoc.model;
      stock.sku = variationDoc.sku;
      stock.damagedQuantity = nextDamaged;
      await stock.save();

      tx = await StockTransaction.create({
        shop: req.shopId,
        product: variationDoc.product,
        model: variationDoc.model,
        variation: variationDoc._id,
        sku: variationDoc.sku,
        type: normalizedType,
        quantity: adjustQty,
        deltaQuantity: 0,
        previousQuantity: onHandQty,
        newQuantity: onHandQty,
        referenceType: "MANUAL",
        note:
          note ||
          (normalizedType === "DAMAGED"
            ? resolvedDamageSource === "PURCHASE_DAMAGE"
              ? "Marked as damaged (received from distributor)"
              : resolvedDamageSource === "CUSTOMER_RETURN_DAMAGE"
                ? "Marked as damaged (customer return)"
                : resolvedDamageSource === "OTHER_DAMAGE"
                  ? "Marked as damaged (other source)"
                  : "Marked as damaged (internal damage)"
            : "Restored from damaged"),
        damageSource: normalizedType === "DAMAGED" ? resolvedDamageSource : undefined,
        createdBy: req.user?._id,
      });
    } else {
      ({ stock, tx } = await applyStockTransaction({
        shop: req.shopId,
        product: variationDoc.product,
        model: variationDoc.model,
        variation: variationDoc._id,
        sku: variationDoc.sku,
        type: normalizedType,
        quantity: Number(quantity),
        referenceType: "MANUAL",
        note,
        createdBy: req.user?._id,
      }));
    }

    return res.status(200).json({
      success: true,
      message: "Stock adjusted successfully",
    });
  } catch (error) {
    logger.error("Manual Stock Adjust Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to adjust stock",
    });
  }
};

const activeTransferLocks = new Set();

exports.transferStockBetweenShops = async (req, res) => {
  let lockKey = null;
  try {
    const { sourceShopId, targetShopId, variationId, transferQty, note } = req.body;

    if (!variationId || !targetShopId) {
      return res.status(400).json({ success: false, message: "Target Shop and Variation are required" });
    }

    const qty = Number(transferQty || 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ success: false, message: "Transfer quantity must be greater than 0" });
    }

    const sourceVariation = await ProductVariation.findById(variationId);
    if (!sourceVariation) {
      return res.status(404).json({ success: false, message: "Source product variation not found" });
    }

    // Determine the true source shop directly from the variation record
    const fromShopId = sourceVariation.shop ? sourceVariation.shop.toString() : (sourceShopId || req.shopId);
    if (!fromShopId) {
      return res.status(400).json({ success: false, message: "Unable to determine source shop for variation" });
    }

    if (`${fromShopId}` === `${targetShopId}`) {
      return res.status(400).json({ success: false, message: "Source Shop and Target Shop cannot be the same" });
    }

    // Concurrency Lock: Prevent duplicate in-flight transfers for the same variation & target shop
    lockKey = `transfer_${sourceVariation._id.toString()}_${targetShopId}`;
    if (activeTransferLocks.has(lockKey)) {
      return res.status(429).json({
        success: false,
        message: "A stock transfer for this product is currently processing. Please wait a moment.",
      });
    }

    // 10-second Duplicate Cooldown Protection (prevents rapid double-clicks from deducting twice)
    const recentDuplicateTx = await StockTransaction.findOne({
      shop: fromShopId,
      referenceId: targetShopId,
      variation: sourceVariation._id,
      quantity: qty,
      type: "OUT",
      referenceType: "TRANSFER",
      createdAt: { $gte: new Date(Date.now() - 10000) },
    });
    if (recentDuplicateTx) {
      return res.status(429).json({
        success: false,
        message: "Duplicate transfer detected within 10 seconds. Please wait before submitting again.",
      });
    }

    activeTransferLocks.add(lockKey);

    const [sourceShop, targetShop] = await Promise.all([
      mongoose.model("Shop").findById(fromShopId),
      mongoose.model("Shop").findById(targetShopId),
    ]);

    if (!sourceShop || !targetShop) {
      return res.status(404).json({ success: false, message: "Source or Target Shop not found" });
    }

    // Check available stock in source shop
    const sourceStockDoc = await Stock.findOne({ shop: sourceShop._id, variation: sourceVariation._id });
    const availableQty = sourceStockDoc ? Number(sourceStockDoc.quantity || 0) : Number(sourceVariation.quantity || 0);

    if (qty > availableQty) {
      return res.status(400).json({
        success: false,
        message: `Insufficient stock in ${sourceShop.shopCode || sourceShop.name}. Available: ${availableQty} Pcs, Requested: ${qty} Pcs`,
      });
    }

    const customNote = (note && `${note}`.trim() !== "Inter-shop stock transfer") ? ` - ${note.trim()}` : "";
    const sourceNote = `Transferred to ${targetShop.shopCode || targetShop.name} (${targetShop.name})${customNote}`;
    const targetNote = `Transferred from ${sourceShop.shopCode || sourceShop.name} (${sourceShop.name})${customNote}`;

    // 1. Find or Create matching Target Shop Product, Model & Variation FIRST (before any deduction)
    const cleanSku = `${sourceVariation.sku || ""}`.trim();
    const baseSku = cleanSku.replace(/-BV[A-Z0-9]+$/i, "").trim();
    const cleanBarcode = `${sourceVariation.barcode || ""}`.trim();
    const baseBarcode = cleanBarcode.replace(/-BV[A-Z0-9]+$/i, "").trim();

    const [sourceProduct, sourceModel] = await Promise.all([
      Product.findById(sourceVariation.product),
      ProductModel.findById(sourceVariation.model),
    ]);

    const cleanProductName = `${sourceProduct?.name || "Transferred Product"}`.trim();
    let targetProduct = await Product.findOne({
      shop: targetShop._id,
      name: { $regex: new RegExp(`^${cleanProductName.replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&")}$`, "i") },
    });

    if (targetProduct && targetProduct.isDeleted) {
      targetProduct.isDeleted = false;
      targetProduct.isActive = true;
      await targetProduct.save();
    } else if (!targetProduct && sourceProduct) {
      targetProduct = await Product.create({
        name: cleanProductName,
        slug: `${sourceProduct.slug || "product"}-${targetShop.shopCode || targetShop._id.toString().slice(-4)}`.toLowerCase(),
        category: sourceProduct.category,
        brand: sourceProduct.brand,
        description: sourceProduct.description,
        icon: sourceProduct.icon,
        images: sourceProduct.images || [],
        shop: targetShop._id,
        isActive: true,
      });
    }

    const cleanModelName = `${sourceModel?.name || "Default Model"}`.trim();
    let targetModel = targetProduct ? await ProductModel.findOne({
      shop: targetShop._id,
      product: targetProduct._id,
      name: { $regex: new RegExp(`^${cleanModelName.replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&")}$`, "i") },
    }) : null;

    if (targetModel && !targetModel.isActive) {
      targetModel.isActive = true;
      await targetModel.save();
    } else if (!targetModel && sourceModel && targetProduct) {
      targetModel = await ProductModel.create({
        name: cleanModelName,
        product: targetProduct._id,
        description: sourceModel.description,
        images: sourceModel.images || [],
        shop: targetShop._id,
        isActive: true,
      });
    }

    // Smart Variation Matching in Target Shop:
    // 1) Match by exact SKU or base SKU (e.g. TA400-NONE-NRT vs TA400-NONE-NRT-BVFH001)
    let targetVariation = await ProductVariation.findOne({
      shop: targetShop._id,
      $or: [
        { sku: { $regex: new RegExp(`^${cleanSku.replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&")}$`, "i") } },
        { sku: { $regex: new RegExp(`^${baseSku.replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&")}$`, "i") } },
      ],
    });

    // 2) Match by Barcode if available
    if (!targetVariation && baseBarcode) {
      targetVariation = await ProductVariation.findOne({
        shop: targetShop._id,
        $or: [
          { barcode: cleanBarcode },
          { barcode: baseBarcode },
        ],
      });
    }

    // 3) Match by Product + Model + Attributes (color, size, storage)
    if (!targetVariation && targetProduct && targetModel && sourceVariation.attributes) {
      const attrQuery = {
        shop: targetShop._id,
        product: targetProduct._id,
        model: targetModel._id,
      };
      if (sourceVariation.attributes.color) {
        attrQuery["attributes.color"] = { $regex: new RegExp(`^${sourceVariation.attributes.color.trim().replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&")}$`, "i") };
      }
      if (sourceVariation.attributes.size) {
        attrQuery["attributes.size"] = { $regex: new RegExp(`^${sourceVariation.attributes.size.trim().replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&")}$`, "i") };
      }
      if (sourceVariation.attributes.storage) {
        attrQuery["attributes.storage"] = { $regex: new RegExp(`^${sourceVariation.attributes.storage.trim().replace(/[-[\]{}()*+?.,\\^$|#]/g, "\\$&")}$`, "i") };
      }
      targetVariation = await ProductVariation.findOne(attrQuery);
    }

    // 4) If still not found, create new variation in target shop
    if (!targetVariation) {
      targetVariation = await ProductVariation.create({
        shop: targetShop._id,
        product: targetProduct?._id || sourceVariation.product,
        model: targetModel?._id || sourceVariation.model,
        sku: baseSku || cleanSku,
        barcode: baseBarcode || sourceVariation.barcode || "",
        attributes: sourceVariation.attributes,
        costPrice: sourceVariation.costPrice || 0,
        sellingPrice: sourceVariation.sellingPrice || 0,
        quantity: 0,
        isActive: true,
      });

      await Stock.updateOne(
        { shop: targetShop._id, variation: targetVariation._id },
        {
          $setOnInsert: { shop: targetShop._id, variation: targetVariation._id, quantity: 0 },
          $set: { product: targetVariation.product, model: targetVariation.model, sku: targetVariation.sku },
        },
        { upsert: true }
      );
    } else {
      if (!targetVariation.isActive) {
        targetVariation.isActive = true;
      }
      if (sourceVariation.sellingPrice > 0 && Number(targetVariation.sellingPrice || 0) === 0) {
        targetVariation.sellingPrice = sourceVariation.sellingPrice;
      }
      await targetVariation.save();
    }

    // 2. ATOMIC STOCK TRANSFER: Execute both OUT and IN inside a single MongoDB Transaction Session
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      // Step A: Deduct Stock from Source Shop (OUT)
      await applyStockTransaction({
        shop: sourceShop._id,
        product: sourceVariation.product,
        model: sourceVariation.model,
        variation: sourceVariation._id,
        sku: sourceVariation.sku,
        type: "OUT",
        quantity: qty,
        referenceType: "TRANSFER",
        referenceId: targetShop._id,
        note: sourceNote,
        createdBy: req.user._id,
        session,
      });

      // Step B: Add Stock to Target Shop (IN)
      await applyStockTransaction({
        shop: targetShop._id,
        product: targetVariation.product,
        model: targetVariation.model,
        variation: targetVariation._id,
        sku: targetVariation.sku,
        type: "IN",
        quantity: qty,
        referenceType: "TRANSFER",
        referenceId: sourceShop._id,
        note: targetNote,
        createdBy: req.user._id,
        session,
      });

      await session.commitTransaction();
    } catch (txError) {
      await session.abortTransaction();
      throw txError;
    } finally {
      await session.endSession();
    }

    return res.status(200).json({
      success: true,
      message: `Successfully transferred ${qty} Pcs of ${sourceVariation.sku} from ${sourceShop.shopCode || sourceShop.name} to ${targetShop.shopCode || targetShop.name}!`,
    });
  } catch (error) {
    logger.error("Transfer Stock Error:", error);
    return res.status(500).json({ success: false, message: error?.message || "Failed to complete inter-shop stock transfer" });
  } finally {
    if (lockKey) {
      activeTransferLocks.delete(lockKey);
    }
  }
};

exports.startReconciliation = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const monthKey = getMonthKey(req.body?.monthKey);
    if (!monthKey) {
      return res.status(400).json({ success: false, message: "Invalid month format. Use YYYY-MM." });
    }

    const existing = await StockReconciliation.findOne({
      shop: req.shopId,
      monthKey,
    }).populate("createdBy submittedBy approvedBy", "email role");
    if (existing) {
      if (existing.status === "DRAFT") {
        const stockRows = await Stock.find({ shop: req.shopId })
          .populate("product", "name")
          .populate("model", "name")
          .populate("variation", "sku")
          .sort({ sku: 1 });

        const stockMap = new Map();
        stockRows.forEach((r) => {
          const varId = (r.variation?._id || r.variation)?.toString();
          if (varId) stockMap.set(varId, r);
        });

        const existingVarIds = new Set();
        existing.lines = (existing.lines || []).map((line) => {
          const varId = line.variation?.toString();
          existingVarIds.add(varId);
          const liveStock = stockMap.get(varId);
          const currentSystemQty = liveStock ? Number(liveStock.quantity || 0) : 0;
          // If the line was untouched (countedQty equal to old systemQty or no note), update countedQty too so variance stays 0
          if (!line.note && (Number(line.countedQty || 0) === Number(line.systemQty || 0) || Number(line.countedQty || 0) === 0)) {
            line.countedQty = currentSystemQty;
          }
          line.systemQty = currentSystemQty;
          line.varianceQty = Number(line.countedQty || 0) - currentSystemQty;
          return line;
        });

        // Add any newly created products/variations missing from draft
        stockRows.forEach((row) => {
          const varId = (row.variation?._id || row.variation)?.toString();
          if (varId && !existingVarIds.has(varId)) {
            const systemQty = Number(row.quantity || 0);
            existing.lines.push({
              variation: row.variation?._id || row.variation,
              product: row.product?._id || row.product,
              model: row.model?._id || row.model,
              sku: row.sku || row?.variation?.sku || "-",
              productName: row?.product?.name || "",
              modelName: row?.model?.name || "",
              systemQty,
              countedQty: systemQty,
              varianceQty: 0,
              note: "",
            });
          }
        });

        existing.lines.sort((a, b) => {
          const qtyA = Number(a.systemQty || 0);
          const qtyB = Number(b.systemQty || 0);
          const hasA = qtyA > 0 ? 1 : 0;
          const hasB = qtyB > 0 ? 1 : 0;
          if (hasA !== hasB) return hasB - hasA;
          const nameA = `${a.productName || a.sku || ""}`.trim().toLowerCase();
          const nameB = `${b.productName || b.sku || ""}`.trim().toLowerCase();
          const cmp = nameA.localeCompare(nameB);
          if (cmp !== 0) return cmp;
          return `${a.sku || ""}`.localeCompare(`${b.sku || ""}`);
        });

        existing.summary = buildSummary(existing.lines);
        existing.markModified("lines");
        existing.markModified("summary");
        await existing.save();

        return res.status(200).json({
          success: true,
          message: "Reconciliation draft refreshed with live stock",
          data: existing,
        });
      }

      return res.status(200).json({
        success: true,
        message: "Reconciliation already exists",
        data: existing,
      });
    }

    const stockRows = await Stock.find({ shop: req.shopId })
      .populate("product", "name")
      .populate("model", "name")
      .populate("variation", "sku");

    const lines = stockRows.map((row) => {
      const systemQty = Number(row?.quantity || 0);
      return {
        variation: row.variation?._id || row.variation,
        product: row.product?._id || row.product,
        model: row.model?._id || row.model,
        sku: row.sku || row?.variation?.sku || "-",
        productName: row?.product?.name || "",
        modelName: row?.model?.name || "",
        systemQty,
        countedQty: systemQty,
        varianceQty: 0,
        note: "",
      };
    });

    lines.sort((a, b) => {
      const qtyA = Number(a.systemQty || 0);
      const qtyB = Number(b.systemQty || 0);
      const hasA = qtyA > 0 ? 1 : 0;
      const hasB = qtyB > 0 ? 1 : 0;
      if (hasA !== hasB) return hasB - hasA;
      const nameA = `${a.productName || a.sku || ""}`.trim().toLowerCase();
      const nameB = `${b.productName || b.sku || ""}`.trim().toLowerCase();
      const cmp = nameA.localeCompare(nameB);
      if (cmp !== 0) return cmp;
      return `${a.sku || ""}`.localeCompare(`${b.sku || ""}`);
    });

    const reconciliation = await StockReconciliation.create({
      shop: req.shopId,
      monthKey,
      status: "DRAFT",
      lines,
      summary: buildSummary(lines),
      createdBy: req.user?._id,
    });

    return res.status(201).json({
      success: true,
      message: "Stock reconciliation draft created",
      data: reconciliation,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Reconciliation already exists for this month",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Error creating stock reconciliation",
      error: "Internal server error",
    });
  }
};

exports.getCurrentReconciliation = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }
    const monthKey = getMonthKey(req.query?.monthKey);
    if (!monthKey) {
      return res.status(400).json({ success: false, message: "Invalid month format. Use YYYY-MM." });
    }

    const row = await StockReconciliation.findOne({
      shop: req.shopId,
      monthKey,
    }).populate("createdBy submittedBy approvedBy", "email role");

    return res.status(200).json({
      success: true,
      data: row || null,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching stock reconciliation",
      error: "Internal server error",
    });
  }
};

exports.saveReconciliationLines = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid reconciliation id" });
    }

    const payloadLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    if (!payloadLines.length) {
      return res.status(400).json({ success: false, message: "lines[] is required" });
    }

    const reconciliation = await StockReconciliation.findOne({ _id: id, shop: req.shopId });
    if (!reconciliation) {
      return res.status(404).json({ success: false, message: "Reconciliation not found" });
    }
    if (reconciliation.status !== "DRAFT") {
      return res.status(409).json({ success: false, message: "Only DRAFT reconciliation can be edited" });
    }

    const incoming = new Map();
    payloadLines.forEach((line) => {
      const key = `${line?.variation || ""}`.trim();
      if (!key) return;
      incoming.set(key, line);
    });

    reconciliation.lines = (reconciliation.lines || []).map((line) => {
      const key = `${line?.variation || ""}`;
      const inLine = incoming.get(key);
      if (!inLine) return line;
      const countedQty = Math.max(0, Number(inLine?.countedQty ?? line.countedQty ?? line.systemQty ?? 0));
      const systemQty = Number(line?.systemQty || 0);
      return {
        ...line.toObject(),
        countedQty,
        varianceQty: countedQty - systemQty,
        note: `${inLine?.note || line?.note || ""}`.trim(),
      };
    });

    reconciliation.summary = buildSummary(reconciliation.lines || []);
    await reconciliation.save();

    return res.status(200).json({
      success: true,
      message: "Reconciliation draft saved",
      data: reconciliation,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error saving reconciliation draft",
      error: "Internal server error",
    });
  }
};

exports.submitReconciliation = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid reconciliation id" });
    }

    const reconciliation = await StockReconciliation.findOne({ _id: id, shop: req.shopId });
    if (!reconciliation) {
      return res.status(404).json({ success: false, message: "Reconciliation not found" });
    }
    if (reconciliation.status !== "DRAFT") {
      return res.status(409).json({ success: false, message: "Only DRAFT can be submitted" });
    }

    reconciliation.status = "SUBMITTED";
    reconciliation.submittedAt = new Date();
    reconciliation.submittedBy = req.user?._id;
    reconciliation.summary = buildSummary(reconciliation.lines || []);
    await reconciliation.save();

    return res.status(200).json({
      success: true,
      message: "Reconciliation submitted for approval",
      data: reconciliation,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error submitting reconciliation",
      error: "Internal server error",
    });
  }
};

exports.approveReconciliation = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid reconciliation id" });
    }

    const reconciliation = await StockReconciliation.findOne({ _id: id, shop: req.shopId });
    if (!reconciliation) {
      return res.status(404).json({ success: false, message: "Reconciliation not found" });
    }
    if (reconciliation.status === "APPROVED") {
      return res.status(409).json({ success: false, message: "Reconciliation already approved" });
    }
    if (reconciliation.status !== "SUBMITTED") {
      return res.status(409).json({ success: false, message: "Only SUBMITTED reconciliation can be approved" });
    }

    const stockRows = await Stock.find({
      shop: req.shopId,
      variation: { $in: (reconciliation.lines || []).map((l) => l.variation) },
    }).select("variation quantity");
    const stockMap = new Map(stockRows.map((s) => [`${s.variation}`, Number(s.quantity || 0)]));

    for (const line of reconciliation.lines || []) {
      const countedQty = Math.max(0, Number(line?.countedQty || 0));
      const currentQty = Number(stockMap.get(`${line?.variation}`) || 0);
      const delta = countedQty - currentQty;
      if (delta === 0) continue;

      await applyStockTransaction({
        shop: req.shopId,
        product: line.product,
        model: line.model,
        variation: line.variation,
        sku: line.sku,
        type: "ADJUSTMENT",
        quantity: delta,
        referenceType: "MANUAL",
        referenceId: reconciliation._id,
        note:
          `${line?.note || ""}`.trim() ||
          `Stock reconciliation ${reconciliation.monthKey} (${currentQty} -> ${countedQty})`,
        createdBy: req.user?._id,
      });
    }

    reconciliation.status = "APPROVED";
    reconciliation.approvedAt = new Date();
    reconciliation.approvedBy = req.user?._id;
    reconciliation.summary = buildSummary(reconciliation.lines || []);
    await reconciliation.save();

    return res.status(200).json({
      success: true,
      message: "Reconciliation approved and stock adjusted",
      data: reconciliation,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error approving reconciliation",
      error: "Internal server error",
    });
  }
};
