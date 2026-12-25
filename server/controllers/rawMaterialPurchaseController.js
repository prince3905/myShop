const logger = require("../utils/logger");
const mongoose = require("mongoose");
const Distributor = require("../models/Distributor");
const RawMaterial = require("../models/RawMaterial");
const RawMaterialPurchase = require("../models/RawMaterialPurchase");
const { generateInvoiceNo } = require("../utils/invoice.service");
const { createDistributorLedgerEntry } = require("../utils/distributorLedger.service");
const { syncDistributorPurchaseSnapshots } = require("../utils/purchaseAccount.service");

const STAFF_ONLY_FILTER = (req) => `${req.user?.role || ""}` === "STAFF";
const normalizeDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const toNumber = (value, fallback = 0) => {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
};

const normalizePaymentMethod = (value) => {
  const normalized = `${value || "CASH"}`.trim().toUpperCase();
  return ["CASH", "BANK", "ONLINE", "UPI", "CARD", "CHEQUE"].includes(normalized)
    ? normalized
    : "CASH";
};

const buildNormalizedItems = async (shopId, items = []) => {
  const normalizedItems = (Array.isArray(items) ? items : []).map((item) => ({
    rawMaterial: `${item?.rawMaterial || ""}`.trim(),
    orderedQty: toNumber(item?.orderedQty, 0),
    receivedQty: toNumber(item?.receivedQty ?? item?.orderedQty, 0),
    rate: toNumber(item?.rate, 0),
    note: `${item?.note || ""}`.trim(),
  }));

  if (!normalizedItems.length) {
    return { error: "At least one raw material item is required", items: [] };
  }

  const rawMaterialIds = normalizedItems.map((item) => item.rawMaterial).filter(Boolean);
  if (!rawMaterialIds.length) {
    return { error: "Please select raw materials", items: [] };
  }

  const uniqueIds = [...new Set(rawMaterialIds)];
  let rawMaterials = await RawMaterial.find({
    _id: { $in: uniqueIds },
    shop: shopId,
    isDeleted: { $ne: true },
  }).select("_id name unitLabel currentRate active shop");

  let resolvedShopId = shopId;

  if (rawMaterials.length !== uniqueIds.length) {
    // Cross-shop fallback: Check if raw materials exist in DB across shops
    const allMatching = await RawMaterial.find({
      _id: { $in: uniqueIds },
      isDeleted: { $ne: true },
    }).select("_id name unitLabel currentRate active shop");

    if (allMatching.length === uniqueIds.length) {
      const materialShops = [...new Set(allMatching.map((m) => m.shop?.toString()).filter(Boolean))];
      if (materialShops.length === 1 && materialShops[0]) {
        rawMaterials = allMatching;
        resolvedShopId = materialShops[0];
      } else if (materialShops.length > 1) {
        return { error: "Selected raw materials belong to different shops. Please select materials from the same shop.", items: [] };
      }
    } else {
      return { error: "One or more raw materials were not found or have been deleted", items: [] };
    }
  }

  const rawMaterialMap = new Map(rawMaterials.map((material) => [`${material._id}`, material]));

  const itemsWithMaterial = [];
  for (const item of normalizedItems) {
    const material = rawMaterialMap.get(item.rawMaterial);
    if (!material) {
      return { error: "One or more raw materials are invalid for selected shop", items: [] };
    }
    if (item.orderedQty <= 0) {
      return { error: `Ordered quantity must be greater than 0 for ${material.name}`, items: [] };
    }
    if (item.receivedQty < 0) {
      return { error: `Received quantity cannot be negative for ${material.name}`, items: [] };
    }
    if (item.rate < 0) {
      return { error: `Rate cannot be negative for ${material.name}`, items: [] };
    }

    itemsWithMaterial.push({
      rawMaterial: material._id,
      materialName: material.name,
      unitLabel: material.unitLabel || "PCS",
      orderedQty: item.orderedQty,
      receivedQty: item.receivedQty,
      rate: item.rate,
      totalAmount: item.receivedQty * item.rate,
      note: item.note,
    });
  }

  return { error: null, items: itemsWithMaterial, resolvedShopId };
};

const applyLandedCostAllocation = (items = [], extraCost = 0) => {
  const safeExtra = Math.max(0, toNumber(extraCost, 0));
  const totalBaseValue = items.reduce((sum, item) => sum + Number(item?.totalAmount || 0), 0);
  const totalQty = items.reduce((sum, item) => sum + Number(item?.receivedQty || 0), 0);

  return items.map((item) => {
    const qty = Number(item?.receivedQty || 0);
    let allocatedExtra = 0;
    if (safeExtra > 0 && qty > 0) {
      if (totalBaseValue > 0) {
        allocatedExtra = (Number(item.totalAmount || 0) / totalBaseValue) * safeExtra;
      } else if (totalQty > 0) {
        allocatedExtra = (qty / totalQty) * safeExtra;
      }
    }
    const transportRatePerUnit = qty > 0 ? Number((allocatedExtra / qty).toFixed(2)) : 0;
    const baseRate = Number(item?.rate || 0);
    const landedRate = Number((baseRate + transportRatePerUnit).toFixed(2));
    return {
      ...item,
      transportRatePerUnit,
      landedRate,
    };
  });
};

const buildQuery = (req) => {
  const query = {
    shop: req.shopId,
    isDeleted: { $ne: true },
  };

  if (STAFF_ONLY_FILTER(req)) {
    query.createdBy = req.user._id;
  }

  const { status, search, distributor, dateFrom, dateTo } = req.query || {};
  if (`${status || ""}`.trim()) query.status = `${status}`.trim().toUpperCase();
  if (`${distributor || ""}`.trim()) query.distributor = `${distributor}`.trim();
  if (`${search || ""}`.trim()) {
    const regex = new RegExp(`${search}`.trim(), "i");
    query.$or = [
      { invoiceNo: regex },
      { note: regex },
      { "items.materialName": regex },
    ];
  }

  const from = normalizeDate(dateFrom);
  const to = normalizeDate(dateTo);
  if (from || to) {
    query.purchaseDate = {};
    if (from) query.purchaseDate.$gte = from;
    if (to) {
      to.setHours(23, 59, 59, 999);
      query.purchaseDate.$lte = to;
    }
  }

  return query;
};

exports.createPurchase = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const distributorId = `${req.body?.distributor || ""}`.trim();
    if (!mongoose.Types.ObjectId.isValid(distributorId)) {
      return res.status(400).json({ success: false, message: "Please select a distributor" });
    }

    const { error, items, resolvedShopId } = await buildNormalizedItems(req.shopId, req.body?.items || []);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    const effectiveShopId = resolvedShopId || req.shopId;

    let distributor = await Distributor.findOne({ _id: distributorId, shop: effectiveShopId, isDeleted: { $ne: true } });
    if (!distributor) {
      distributor = await Distributor.findOne({ _id: distributorId, isDeleted: { $ne: true } });
    }
    if (!distributor) {
      return res.status(404).json({ success: false, message: "Distributor not found for selected shop" });
    }

    const subtotal = items.reduce((sum, item) => sum + Number(item.totalAmount || 0), 0);
    const extraCost = Math.max(0, toNumber(req.body?.extraCost, 0));
    const extraCostNote = `${req.body?.extraCostNote || ""}`.trim();
    const itemsWithLanded = applyLandedCostAllocation(items, extraCost);
    const paidAmount = Math.max(0, toNumber(req.body?.paidAmount, 0));
    if (paidAmount > subtotal) {
      return res.status(400).json({ success: false, message: "Paid amount cannot be greater than purchase value" });
    }
    const paymentMethod = normalizePaymentMethod(req.body?.paymentMethod);

    const normalizedInvoiceNo = `${req.body?.invoiceNo || ""}`.trim()
      || (await generateInvoiceNo({ type: "RAW_MATERIAL_PURCHASE" }));

    const purchase = await RawMaterialPurchase.create({
      shop: effectiveShopId,
      distributor: distributor._id,
      invoiceNo: normalizedInvoiceNo,
      purchaseDate: normalizeDate(req.body?.purchaseDate) || new Date(),
      status: "PENDING_RECEIPT",
      items: itemsWithLanded,
      subtotal,
      extraCost,
      extraCostNote,
      paidAmount,
      paymentMethod,
      dueAmount: Math.max(0, subtotal - paidAmount),
      note: `${req.body?.note || ""}`.trim(),
      createdBy: req.user._id,
    });

    const populated = await RawMaterialPurchase.findById(purchase._id)
      .populate("distributor", "name phone shopName")
      .populate("createdBy", "email role pFname pLname")
      .lean();

    return res.status(201).json({ success: true, message: "Raw material purchase saved", purchase: populated });
  } catch (error) {
    logger.error("Create Raw Material Purchase Error:", error);
    if (error?.code === 11000 && error?.keyPattern?.invoiceNo) {
      return res.status(409).json({ success: false, message: "Invoice number already exists for this shop" });
    }
    return res.status(500).json({ success: false, message: "Failed to save raw material purchase" });
  }
};

exports.listPurchases = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const purchases = await RawMaterialPurchase.find(buildQuery(req))
      .sort({ purchaseDate: -1, createdAt: -1 })
      .populate("distributor", "name phone shopName")
      .populate("createdBy", "email role pFname pLname")
      .populate("approvedBy", "email role pFname pLname")
      .lean();

    const summary = purchases.reduce((acc, purchase) => {
      acc.totalPurchases += 1;
      acc.totalValue += Number(purchase?.subtotal || 0);
      acc.totalPaid += Number(purchase?.paidAmount || 0);
      acc.totalDue += Number(purchase?.dueAmount || 0);
      if (`${purchase?.status || ""}` === "PENDING_RECEIPT") acc.pendingCount += 1;
      if (`${purchase?.status || ""}` === "APPROVED") acc.approvedCount += 1;
      if (`${purchase?.status || ""}` === "CANCELLED") acc.cancelledCount += 1;
      acc.totalReceivedQty += (purchase?.items || []).reduce((sum, item) => sum + Number(item?.receivedQty || 0), 0);
      return acc;
    }, {
      totalPurchases: 0,
      pendingCount: 0,
      approvedCount: 0,
      cancelledCount: 0,
      totalValue: 0,
      totalPaid: 0,
      totalDue: 0,
      totalReceivedQty: 0,
    });

    return res.json({ success: true, purchases, summary });
  } catch (error) {
    logger.error("List Raw Material Purchases Error:", error);
    return res.status(500).json({ success: false, message: "Failed to load raw material purchases" });
  }
};

exports.updatePurchase = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }
    const purchase = await RawMaterialPurchase.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: { $ne: true },
    });
    if (!purchase) {
      return res.status(404).json({ success: false, message: "Raw material purchase not found" });
    }
    if (purchase.status !== "PENDING_RECEIPT") {
      return res.status(400).json({ success: false, message: "Only pending receipt can be edited" });
    }

    const distributorId = `${req.body?.distributor || purchase.distributor || ""}`.trim();
    if (!mongoose.Types.ObjectId.isValid(distributorId)) {
      return res.status(400).json({ success: false, message: "Please select a distributor" });
    }

    const { error, items, resolvedShopId } = await buildNormalizedItems(req.shopId, req.body?.items || []);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    const effectiveShopId = resolvedShopId || req.shopId;
    let distributor = await Distributor.findOne({ _id: distributorId, shop: effectiveShopId, isDeleted: { $ne: true } });
    if (!distributor) {
      distributor = await Distributor.findOne({ _id: distributorId, isDeleted: { $ne: true } });
    }
    if (!distributor) {
      return res.status(404).json({ success: false, message: "Distributor not found for selected shop" });
    }
    const subtotal = items.reduce((sum, item) => sum + Number(item.totalAmount || 0), 0);
    const extraCost = Math.max(0, toNumber(req.body?.extraCost ?? purchase.extraCost, 0));
    const extraCostNote = req.body?.extraCostNote !== undefined
      ? `${req.body.extraCostNote || ""}`.trim()
      : `${purchase.extraCostNote || ""}`.trim();
    const itemsWithLanded = applyLandedCostAllocation(items, extraCost);
    const paidAmount = Math.max(0, toNumber(req.body?.paidAmount ?? purchase.paidAmount, 0));
    if (paidAmount > subtotal) {
      return res.status(400).json({ success: false, message: "Paid amount cannot be greater than purchase value" });
    }
    const paymentMethod = normalizePaymentMethod(req.body?.paymentMethod || purchase.paymentMethod);

    purchase.distributor = distributor._id;
    purchase.invoiceNo = `${req.body?.invoiceNo || ""}`.trim()
      || purchase.invoiceNo
      || (await generateInvoiceNo({ type: "RAW_MATERIAL_PURCHASE" }));
    purchase.purchaseDate = normalizeDate(req.body?.purchaseDate) || purchase.purchaseDate || new Date();
    purchase.items = itemsWithLanded;
    purchase.subtotal = subtotal;
    purchase.extraCost = extraCost;
    purchase.extraCostNote = extraCostNote;
    purchase.paidAmount = paidAmount;
    purchase.paymentMethod = paymentMethod;
    purchase.dueAmount = Math.max(0, subtotal - paidAmount);
    purchase.note = `${req.body?.note || ""}`.trim();
    purchase.updatedBy = req.user._id;

    await purchase.save();

    return res.json({ success: true, message: "Raw material purchase updated" });
  } catch (error) {
    logger.error("Update Raw Material Purchase Error:", error);
    if (error?.code === 11000 && error?.keyPattern?.invoiceNo) {
      return res.status(409).json({ success: false, message: "Invoice number already exists for this shop" });
    }
    return res.status(500).json({ success: false, message: "Failed to update raw material purchase" });
  }
};

exports.approvePurchase = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }
    const purchase = await RawMaterialPurchase.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: { $ne: true },
    });
    if (!purchase) {
      return res.status(404).json({ success: false, message: "Raw material purchase not found" });
    }
    if (purchase.status === "APPROVED") {
      return res.status(409).json({ success: false, message: "Purchase already approved" });
    }
    if (purchase.status === "CANCELLED") {
      return res.status(400).json({ success: false, message: "Cancelled purchase cannot be approved" });
    }

    const approvalTime = new Date();
    const initialPaidAmount = Number(purchase.paidAmount || 0);
    const initialPaymentMethod = purchase.paymentMethod || "CASH";
    purchase.status = "APPROVED";
    purchase.approvedAt = approvalTime;
    purchase.approvedBy = req.user._id;
    purchase.updatedBy = req.user._id;
    await purchase.save();

    // Auto-update RawMaterial currentRate and packPrice in Master with latest landed purchase rate
    const RawMaterial = require("../models/RawMaterial");
    for (const item of purchase.items || []) {
      const effectiveItemRate = Number(item.landedRate || 0) > 0
        ? Number(item.landedRate)
        : Number(item.rate || 0);
      if (item.rawMaterial && effectiveItemRate > 0) {
        const mat = await RawMaterial.findById(item.rawMaterial);
        if (mat) {
          let updatedRate = effectiveItemRate;
          let updatedPackPrice = mat.packPrice;
          const unit = `${item.unitLabel || mat.unitLabel || ""}`.toUpperCase();
          if (unit === "BAG" && mat.pcsPerPack > 0) {
            updatedPackPrice = effectiveItemRate;
            updatedRate = Number((effectiveItemRate / mat.pcsPerPack).toFixed(2));
          }
          mat.currentRate = updatedRate;
          if (updatedPackPrice > 0) mat.packPrice = updatedPackPrice;
          mat.updatedBy = req.user._id;
          await mat.save();
        }
      }
    }

    await createDistributorLedgerEntry({
      shop: req.shopId,
      distributor: purchase.distributor,
      type: "purchase",
      amount: Number(purchase.subtotal || 0),
      referenceId: purchase._id,
      note: `Raw Material Purchase ${purchase.invoiceNo || ""}`.trim(),
      transactionDate: approvalTime,
      createdBy: req.user._id,
    });

    if (initialPaidAmount > 0) {
      await createDistributorLedgerEntry({
        shop: req.shopId,
        distributor: purchase.distributor,
        type: "payment",
        amount: initialPaidAmount,
        paymentMethod: initialPaymentMethod,
        referenceId: purchase._id,
        note: `Raw Material Purchase Payment ${purchase.invoiceNo || ""}`.trim(),
        transactionDate: approvalTime,
        createdBy: req.user._id,
      });
    }

    return res.json({ success: true, message: "Material receipt approved" });
  } catch (error) {
    logger.error("Approve Raw Material Purchase Error:", error);
    return res.status(500).json({ success: false, message: "Failed to approve raw material purchase" });
  }
};

exports.addPayment = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const purchase = await RawMaterialPurchase.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: { $ne: true },
    });

    if (!purchase) {
      return res.status(404).json({ success: false, message: "Raw material purchase not found" });
    }

    if (purchase.status !== "APPROVED") {
      return res.status(400).json({ success: false, message: "Payment can be added only after receipt approval" });
    }

    const amount = Math.max(0, toNumber(req.body?.amount, 0));
    if (amount <= 0) {
      return res.status(400).json({ success: false, message: "Payment amount must be greater than 0" });
    }

    const currentDue = Math.max(0, Number(purchase.dueAmount || 0));
    if (amount > currentDue) {
      return res.status(400).json({ success: false, message: `Payment cannot exceed due amount ${currentDue.toFixed(2)}` });
    }

    const paymentMethod = normalizePaymentMethod(req.body?.paymentMethod);
    const note = `${req.body?.note || ""}`.trim() || `Raw Material Purchase Payment ${purchase.invoiceNo || ""}`.trim();

    await createDistributorLedgerEntry({
      shop: req.shopId,
      distributor: purchase.distributor,
      type: "payment",
      amount,
      paymentMethod,
      referenceId: purchase._id,
      note,
      transactionDate: new Date(),
      createdBy: req.user._id,
    });

    await syncDistributorPurchaseSnapshots({
      distributorId: purchase.distributor,
      shopId: req.shopId,
    });

    await RawMaterialPurchase.updateOne(
      { _id: purchase._id },
      { $set: { updatedBy: req.user._id } },
    );

    return res.json({ success: true, message: "Payment added successfully" });
  } catch (error) {
    logger.error("Raw Material Purchase Add Payment Error:", error);
    return res.status(500).json({ success: false, message: "Failed to add payment" });
  }
};

exports.cancelPurchase = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }
    const purchase = await RawMaterialPurchase.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: { $ne: true },
    });
    if (!purchase) {
      return res.status(404).json({ success: false, message: "Raw material purchase not found" });
    }
    if (purchase.status === "APPROVED") {
      return res.status(400).json({ success: false, message: "Approved purchase cannot be cancelled" });
    }

    purchase.status = "CANCELLED";
    purchase.updatedBy = req.user._id;
    await purchase.save();

    return res.json({ success: true, message: "Raw material purchase cancelled" });
  } catch (error) {
    logger.error("Cancel Raw Material Purchase Error:", error);
    return res.status(500).json({ success: false, message: "Failed to cancel raw material purchase" });
  }
};
