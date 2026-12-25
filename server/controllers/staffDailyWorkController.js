const logger = require("../utils/logger");
const mongoose = require("mongoose");
const User = require("../models/User");
const StaffDailyWork = require("../models/StaffDailyWork");
const Staff = require("../models/Staff");
const StaffWorkItem = require("../models/StaffWorkItem");
const FactoryProduct = require("../models/FactoryProduct");
const RawMaterialPurchase = require("../models/RawMaterialPurchase");
const RawMaterialSale = require("../models/RawMaterialSale");
const ProductVariation = require("../models/ProductVariation");
const Stock = require("../models/Stock");
const Shop = require("../models/Shop");
const FactoryPushHistory = require("../models/FactoryPushHistory");
const { applyStockTransaction } = require("../utils/stock.service");

const STAFF_ONLY_FILTER = (req) => `${req.user?.role || ""}` === "STAFF";
const MANAGER_AND_ABOVE = ["SUPER_ADMIN", "ADMIN", "MANAGER"];

const toDateString = (raw) => {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  // IST offset is +5:30 (5.5 hours)
  const istDate = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return istDate.toISOString().slice(0, 10);
};

const startOfDay = (raw) => {
  const dateStr = toDateString(raw);
  return dateStr ? new Date(`${dateStr}T00:00:00.000Z`) : null;
};

const endOfDay = (raw) => {
  const dateStr = toDateString(raw);
  return dateStr ? new Date(`${dateStr}T23:59:59.999Z`) : null;
};

const normalizeDate = (raw) => {
  const dateStr = toDateString(raw) || toDateString(new Date());
  return dateStr ? new Date(`${dateStr}T00:00:00.000Z`) : new Date();
};

const normalizeOptionalDate = (raw) => {
  if (raw === undefined || raw === null || `${raw}`.trim() === "") {
    return null;
  }
  const dateStr = toDateString(raw);
  return dateStr ? new Date(`${dateStr}T00:00:00.000Z`) : null;
};

const findExistingKhorakiForDay = async ({ shopId, staffId, entryDate, excludeWorkId = null }) => {
  const dayStart = startOfDay(entryDate);
  const dayEnd = endOfDay(entryDate);
  if (!dayStart || !dayEnd) return null;

  const query = {
    shop: shopId,
    staff: staffId,
    entryDate: { $gte: dayStart, $lte: dayEnd },
    isDeleted: false,
    isKhorakiIncluded: true,
    khorakiAmount: { $gt: 0 },
  };
  if (excludeWorkId) {
    query._id = { $ne: excludeWorkId };
  }

  return StaffDailyWork.findOne(query)
    .select("_id khorakiAmount factoryProductName attendanceStatus createdAt")
    .lean();
};

const findRecentDuplicateDailyWork = async ({
  shopId,
  staffId,
  entryDate,
  factoryProductId = null,
  workItemId = null,
  unitsCompleted = 0,
}) => {
  const dayStart = startOfDay(entryDate);
  const dayEnd = endOfDay(entryDate);
  if (!dayStart || !dayEnd) return null;

  const cooldownSince = new Date(Date.now() - 3 * 60 * 1000);
  return StaffDailyWork.findOne({
    shop: shopId,
    staff: staffId,
    entryDate: { $gte: dayStart, $lte: dayEnd },
    factoryProduct: factoryProductId || null,
    workItem: workItemId || null,
    unitsCompleted: Number(unitsCompleted || 0),
    isDeleted: false,
    createdAt: { $gte: cooldownSince },
  })
    .select("_id unitsCompleted factoryProductName khorakiAmount createdAt")
    .lean();
};

const populateDailyWorkQuery = (query) =>
  query
    .populate("staff", "name phone staffType workType rateType rate active")
    .populate({
      path: "factoryProduct",
      select: "name code unitLabel workerPieceRate standardLabourCost standardOtherCost standardWasteQtyPerUnit standardWasteUnitLabel standardWasteValuePerUnit standardMaterialLines shopCategory shopBrand shopModel shopVariation variationColor variationSize defaultSellingPrice",
      populate: [
        { path: "shopCategory", select: "name" },
        { path: "shopBrand", select: "name" },
        { path: "shopModel", select: "name" },
        { path: "shopVariation", select: "sku sellingPrice costPrice attributes" },
      ],
    })
    .populate("workItem", "itemName workType pieceRate unit active")
    .populate("createdBy", "email role pFname pLname")
    .populate("updatedBy", "email role pFname pLname")
    .populate("verifiedBy", "email role pFname pLname")
    .populate("pushedBy", "email role pFname pLname")
    .populate("pushedToShop", "name shopCode")
    .populate("pushedToVariation", "sku attributes");

const populatePushHistoryQuery = (query) =>
  query
    .populate("sourceShop", "name shopCode")
    .populate("targetShop", "name shopCode")
    .populate("staff", "name workType")
    .populate("factoryProduct", "name shopVariation unitLabel workerPieceRate")
    .populate("sourceVariation", "sku")
    .populate("targetVariation", "sku")
    .populate("product", "name")
    .populate("model", "name")
    .populate("pushedBy", "email role pFname pLname");

const resolveAccessibleStaffIds = async (req) => {
  return null;
};

const calculateEarnedAmount = (staff, attendanceStatus, unitsCompleted, incomingAmount, pieceRate) => {
  const explicitAmount = Number(incomingAmount);
  if (Number.isFinite(explicitAmount) && explicitAmount > 0) {
    return explicitAmount;
  }

  const units = Number(unitsCompleted || 0);
  const resolvedPieceRate = Number(pieceRate);
  if (Number.isFinite(resolvedPieceRate) && resolvedPieceRate > 0 && units > 0) {
    return resolvedPieceRate * units;
  }

  const rate = Number(staff?.rate || 0);
  if (!Number.isFinite(rate) || rate <= 0) {
    return 0;
  }

  if (`${staff?.rateType || ""}` === "PIECE") {
    return units > 0 ? rate * units : 0;
  }

  if (`${staff?.rateType || ""}` === "MONTHLY") {
    if (attendanceStatus === "ABSENT") {
      return 0;
    }
    const dailyEquivalent = rate / 30;
    return attendanceStatus === "HALF_DAY" ? dailyEquivalent / 2 : dailyEquivalent;
  }

  if (attendanceStatus === "HALF_DAY") {
    return rate / 2;
  }
  if (attendanceStatus === "ABSENT") {
    return 0;
  }
  return rate;
};

const resolveWorkItem = async (req, staff, rawWorkItemId) => {
  const workItemId = `${rawWorkItemId || ""}`.trim();
  if (!workItemId) {
    return null;
  }

  if (!mongoose.Types.ObjectId.isValid(workItemId)) {
    return { error: { status: 400, success: false, message: "Valid work item is required" } };
  }

  const item = await StaffWorkItem.findOne({
    _id: workItemId,
    shop: req.shopId,
    isDeleted: false,
  });

  if (!item) {
    return { error: { status: 404, success: false, message: "Work item not found" } };
  }

  if (`${staff?.workType || ""}`.trim() && `${item.workType || ""}`.trim() !== `${staff.workType || ""}`.trim()) {
    return { error: { status: 400, success: false, message: "Selected item does not belong to the staff work type" } };
  }

  return item;
};

const resolveFactoryProduct = async (req, rawFactoryProductId) => {
  const factoryProductId = `${rawFactoryProductId || ""}`.trim();
  if (!factoryProductId) {
    return null;
  }

  if (!mongoose.Types.ObjectId.isValid(factoryProductId)) {
    return { error: { status: 400, success: false, message: "Valid factory product is required" } };
  }

  const product = await FactoryProduct.findOne({
    _id: factoryProductId,
    shop: req.shopId,
    isDeleted: false,
  }).lean();

  if (!product) {
    return { error: { status: 404, success: false, message: "Factory product not found" } };
  }

  return product;
};

const validateFactoryProductStock = async ({ req, factoryProduct, unitsCompleted, excludeDailyWorkId = null }) => {
  if (!factoryProduct || Number(unitsCompleted || 0) <= 0) {
    return null;
  }

  const requiredMap = new Map();
  for (const line of factoryProduct?.standardMaterialLines || []) {
    const rawMaterialId = line?.rawMaterial ? String(line.rawMaterial) : "";
    const qtyPerUnit = Number(line?.qtyPerUnit || 0);
    if (qtyPerUnit <= 0) {
      continue;
    }
    if (!rawMaterialId) {
      return {
        status: 400,
        success: false,
        message: `Factory product "${factoryProduct.name}" me raw material mapping missing hai. Product template thik karo.`,
      };
    }

    const existing = requiredMap.get(rawMaterialId) || {
      materialName: `${line?.materialName || "Raw Material"}`.trim(),
      unitLabel: `${line?.unitLabel || "PCS"}`.trim(),
      requiredQty: 0,
    };
    existing.requiredQty += qtyPerUnit * Number(unitsCompleted || 0);
    requiredMap.set(rawMaterialId, existing);
  }

  if (!requiredMap.size) {
    return null;
  }

  const materialIds = Array.from(requiredMap.keys()).map((id) => new mongoose.Types.ObjectId(id));

  const RawMaterial = require("../models/RawMaterial");
  const rawMaterials = await RawMaterial.find({ _id: { $in: materialIds } }).lean();
  const rawMaterialMap = new Map();
  rawMaterials.forEach((m) => rawMaterialMap.set(String(m._id), m));

  const [approvedPurchases, dailyWorks, directSales] = await Promise.all([
    RawMaterialPurchase.find({
      shop: req.shopId,
      isDeleted: false,
      status: "APPROVED",
      "items.rawMaterial": { $in: materialIds },
    })
      .select("items")
      .lean(),
    StaffDailyWork.find({
      shop: req.shopId,
      isDeleted: false,
      attendanceStatus: { $ne: "ABSENT" },
      unitsCompleted: { $gt: 0 },
      factoryProduct: { $ne: null },
      ...(excludeDailyWorkId && mongoose.Types.ObjectId.isValid(`${excludeDailyWorkId}`)
        ? { _id: { $ne: new mongoose.Types.ObjectId(`${excludeDailyWorkId}`) } }
        : {}),
    })
      .select("factoryProduct unitsCompleted")
      .populate("factoryProduct", "standardMaterialLines")
      .lean(),
    RawMaterialSale.find({
      shop: req.shopId,
      isDeleted: { $ne: true },
      rawMaterial: { $in: materialIds },
    })
      .select("rawMaterial quantity")
      .lean(),
  ]);

  const receivedMap = new Map();
  for (const purchase of approvedPurchases || []) {
    for (const item of purchase?.items || []) {
      const rawMaterialId = item?.rawMaterial ? String(item.rawMaterial) : "";
      if (!requiredMap.has(rawMaterialId)) {
        continue;
      }
      const PACK_UNITS = ["BAG", "SET", "PACKET", "PKT", "BOX"];
      const mat = rawMaterialMap.get(rawMaterialId);
      const matUnit = `${mat?.unitLabel || "PCS"}`.toUpperCase();
      const itemUnit = `${item?.unitLabel || matUnit}`.toUpperCase();
      const pcsPerPack = Number(mat?.pcsPerPack || 0);

      let rawQty = Number(item?.receivedQty || 0) || Number(item?.orderedQty || 0);
      if ((PACK_UNITS.includes(itemUnit) || PACK_UNITS.includes(matUnit)) && pcsPerPack > 0) {
        rawQty = rawQty * pcsPerPack;
      }

      const existing = receivedMap.get(rawMaterialId) || 0;
      receivedMap.set(rawMaterialId, existing + rawQty);
    }
  }

  const consumedMap = new Map();
  for (const row of dailyWorks || []) {
    const doneQty = Number(row?.unitsCompleted || 0);
    if (doneQty <= 0) {
      continue;
    }
    for (const line of row?.factoryProduct?.standardMaterialLines || []) {
      const rawMaterialId = line?.rawMaterial ? String(line.rawMaterial) : "";
      if (!requiredMap.has(rawMaterialId)) {
        continue;
      }
      const qtyPerUnit = Number(line?.qtyPerUnit || 0);
      const existing = consumedMap.get(rawMaterialId) || 0;
      consumedMap.set(rawMaterialId, existing + (qtyPerUnit * doneQty));
    }
  }

  const directSoldMap = new Map();
  for (const sale of directSales || []) {
    const rawMaterialId = sale?.rawMaterial ? String(sale.rawMaterial) : "";
    if (!requiredMap.has(rawMaterialId)) {
      continue;
    }
    const mat = rawMaterialMap.get(rawMaterialId);
    const matUnit = `${mat?.unitLabel || "PCS"}`.toUpperCase();
    const pcsPerPack = Number(mat?.pcsPerPack || 0);
    const PACK_UNITS = ["BAG", "SET", "PACKET", "PKT", "BOX"];
    let soldQty = Number(sale?.quantity || 0);
    if (PACK_UNITS.includes(matUnit) && pcsPerPack > 0) {
      soldQty = soldQty * pcsPerPack;
    }
    directSoldMap.set(rawMaterialId, (directSoldMap.get(rawMaterialId) || 0) + soldQty);
  }

  const PACK_UNITS = ["BAG", "SET", "PACKET", "PKT", "BOX"];
  for (const [rawMaterialId, required] of requiredMap.entries()) {
    const mat = rawMaterialMap.get(rawMaterialId);
    const matUnit = `${mat?.unitLabel || "PCS"}`.toUpperCase();
    const pcsPerPack = Number(mat?.pcsPerPack || 0);

    const openingQty = Number(mat?.openingQty || 0);
    const isPackUnit = PACK_UNITS.includes(matUnit) && pcsPerPack > 0;
    const openingInPcs = isPackUnit ? (openingQty * pcsPerPack) : openingQty;
    
    const receivedInPcs = Number(receivedMap.get(rawMaterialId) || 0);
    const consumedQty = Number(consumedMap.get(rawMaterialId) || 0);
    const directSoldQty = Number(directSoldMap.get(rawMaterialId) || 0);

    const totalIncomingInPcs = openingInPcs + receivedInPcs;
    const availableQtyInPcs = totalIncomingInPcs - consumedQty - directSoldQty;

    // Only enforce stock check if raw material stock has been initialized/purchased
    if (totalIncomingInPcs > 0 && required.requiredQty > availableQtyInPcs + 0.0001) {
      return {
        status: 400,
        success: false,
        message: `${required.materialName} ka stock kam hai. Required ${required.requiredQty} PCS, available ${Math.max(0, Math.floor(availableQtyInPcs))} PCS.`,
      };
    }
  }

  return null;
};

const roundCost = (val) => Number(Number(val || 0).toFixed(2));

const buildDailyKhorakiMap = async (shopId, dailyWorks = []) => {
  const resultMap = new Map();
  const factoryRows = (dailyWorks || []).filter((r) => r?.staff && r?.entryDate);
  if (!shopId || !factoryRows.length) return resultMap;

  const staffIds = Array.from(new Set(factoryRows.map((r) => String(r.staff?._id || r.staff)).filter(Boolean)));
  const dates = factoryRows.map((r) => startOfDay(r.entryDate)).filter(Boolean);
  if (!staffIds.length || !dates.length) return resultMap;

  const minDate = new Date(Math.min(...dates.map((d) => d.getTime())));
  const maxDate = endOfDay(new Date(Math.max(...dates.map((d) => d.getTime()))));

  const sameDayEntries = await StaffDailyWork.find({
    shop: shopId,
    staff: { $in: staffIds },
    entryDate: { $gte: minDate, $lte: maxDate },
    isDeleted: false,
  })
    .select("staff entryDate isKhorakiIncluded khorakiAmount factoryProduct unitsCompleted attendanceStatus")
    .lean();

  for (const row of sameDayEntries) {
    const key = `${String(row.staff)}:${toDateString(row.entryDate)}`;
    const bucket = resultMap.get(key) || { khorakiDayTotal: 0, khorakiDayUnits: 0, khorakiPerUnit: 0 };
    if (row.isKhorakiIncluded && Number(row.khorakiAmount || 0) > 0) {
      bucket.khorakiDayTotal += Number(row.khorakiAmount || 0);
    }
    if (row.factoryProduct && `${row.attendanceStatus || ""}` !== "ABSENT" && Number(row.unitsCompleted || 0) > 0) {
      bucket.khorakiDayUnits += Number(row.unitsCompleted || 0);
    }
    bucket.khorakiPerUnit = bucket.khorakiDayUnits > 0
      ? Number((bucket.khorakiDayTotal / bucket.khorakiDayUnits).toFixed(2))
      : 0;
    resultMap.set(key, bucket);
  }

  return resultMap;
};

const computeFactoryCosts = ({ factoryProduct, unitsCompleted, earnedAmount, khorakiInfo = null, transportCost = 0 }) => {
  const qty = Number(unitsCompleted || 0);
  const materialLines = (factoryProduct?.standardMaterialLines || [])
    .map((line) => {
      const qtyPerUnit = Number(line?.qtyPerUnit || 0);
      const rate = Number(line?.rate || 0);
      return {
        materialName: `${line?.materialName || line?.rawMaterial?.name || "Material"}`.trim(),
        qtyPerUnit,
        unitLabel: `${line?.unitLabel || "PCS"}`.trim(),
        rate,
        costPerUnit: roundCost(qtyPerUnit * rate),
      };
    })
    .filter((l) => l.qtyPerUnit > 0);

  const materialCostPerUnit = roundCost(materialLines.reduce((sum, l) => sum + Number(l.costPerUnit || 0), 0));
  const materialCost = roundCost(materialCostPerUnit * qty);
  const workerCost = roundCost(Number(earnedAmount || 0));
  const workerCostPerUnit = qty > 0 ? roundCost(workerCost / qty) : roundCost(Number(factoryProduct?.workerPieceRate || 0));

  const khorakiDayTotal = roundCost(Number(khorakiInfo?.khorakiDayTotal || 0));
  const khorakiDayUnits = Number(khorakiInfo?.khorakiDayUnits || 0);
  const khorakiPerUnit = roundCost(Number(khorakiInfo?.khorakiPerUnit || 0));
  const khorakiBatchCost = roundCost(khorakiPerUnit * qty);

  const standardLabourPerUnit = roundCost(Number(factoryProduct?.standardLabourCost || 0));
  const overheadPerUnit = roundCost(Number(factoryProduct?.standardOtherCost || 0));
  const wasteCostPerUnit = roundCost(Number(factoryProduct?.standardWasteValuePerUnit || 0));

  const safeTransportTotal = roundCost(Math.max(0, Number(transportCost || 0)));
  const transportPerUnit = qty > 0 ? roundCost(safeTransportTotal / qty) : 0;

  const otherCost = roundCost((standardLabourPerUnit + overheadPerUnit + wasteCostPerUnit) * qty);
  const actualBatchCost = roundCost(materialCost + workerCost + khorakiBatchCost + otherCost + safeTransportTotal);
  const actualCostPerUnit = qty > 0
    ? roundCost(actualBatchCost / qty)
    : roundCost(materialCostPerUnit + workerCostPerUnit + khorakiPerUnit + standardLabourPerUnit + overheadPerUnit + wasteCostPerUnit);

  return {
    materialCost,
    otherCost,
    workerCost,
    khorakiBatchCost,
    transportTotal: safeTransportTotal,
    actualBatchCost,
    actualCostPerUnit,
    costBreakdown: {
      materialCostPerUnit,
      workerCostPerUnit,
      khorakiPerUnit,
      khorakiDayTotal,
      khorakiDayUnits,
      standardLabourPerUnit,
      overheadPerUnit,
      wasteCostPerUnit,
      transportPerUnit,
      totalCostPerUnit: actualCostPerUnit,
      materialLines,
    },
  };
};

exports.createDailyWork = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const entryDate = normalizeDate(req.body?.entryDate);
    if (!entryDate) {
      return res.status(400).json({ success: false, message: "Valid entry date is required" });
    }

    const staffId = `${req.body?.staff || ""}`.trim();
    if (!mongoose.Types.ObjectId.isValid(staffId)) {
      return res.status(400).json({ success: false, message: "Valid staff is required" });
    }

    const staff = await Staff.findOne({
      _id: staffId,
      shop: req.shopId,
      isDeleted: false,
    });

    if (!staff) {
      return res.status(404).json({ success: false, message: "Staff not found" });
    }

    const attendanceStatus = `${req.body?.attendanceStatus || "PRESENT"}`.trim().toUpperCase();
    if (!["PRESENT", "HALF_DAY", "ABSENT"].includes(attendanceStatus)) {
      return res.status(400).json({ success: false, message: "Invalid attendance status" });
    }

    const unitsCompleted = Number(req.body?.unitsCompleted || 0);
    if (!Number.isFinite(unitsCompleted) || unitsCompleted < 0) {
      return res.status(400).json({ success: false, message: "Units completed must be 0 or greater" });
    }

    const factoryProduct = await resolveFactoryProduct(req, req.body?.factoryProduct);
    if (factoryProduct?.error) {
      return res.status(factoryProduct.error.status).json(factoryProduct.error);
    }

    const workItem = await resolveWorkItem(req, staff, req.body?.workItem);
    if (workItem?.error) {
      return res.status(workItem.error.status).json(workItem.error);
    }
    const isKhorakiOnly = (req.body?.isKhorakiIncluded === true || req.body?.isKhorakiOnly === true) && Number(unitsCompleted || 0) === 0;

    if (`${staff?.rateType || ""}` === "PIECE" && !factoryProduct && !isKhorakiOnly) {
      return res.status(400).json({ success: false, message: "Piece-rate staff requires a factory product for production work" });
    }

    const stockError = await validateFactoryProductStock({
      req,
      factoryProduct,
      unitsCompleted,
    });
    if (stockError) {
      return res.status(stockError.status).json(stockError);
    }

    const rawKhorakiFlag = req.body?.isKhorakiIncluded === true || req.body?.includeKhoraki === true || req.body?.khoraki === true;
    let computedKhorakiAmount = Number(req.body?.khorakiAmount ?? (attendanceStatus === "HALF_DAY" ? 50 : 100));
    if (attendanceStatus === "ABSENT" || !Number.isFinite(computedKhorakiAmount) || computedKhorakiAmount <= 0) {
      computedKhorakiAmount = 0;
    }
    const isKhorakiIncluded = rawKhorakiFlag && computedKhorakiAmount > 0;

    if (req.body?.allowDuplicate !== true) {
      const recentDuplicate = await findRecentDuplicateDailyWork({
        shopId: req.shopId,
        staffId: staff._id,
        entryDate,
        factoryProductId: factoryProduct?._id || null,
        workItemId: workItem?._id || null,
        unitsCompleted,
      });
      if (recentDuplicate) {
        const unitLabel = `${factoryProduct?.unitLabel || workItem?.unit || "PCS"}`.trim();
        return res.status(409).json({
          success: false,
          code: "RECENT_DUPLICATE_WORK",
          message:
            unitsCompleted > 0
              ? `${staff.name} ke liye ${toDateString(entryDate)} ko same item (${unitsCompleted} ${unitLabel}) ki entry abhi thodi der pehle save hui hai!`
              : `${staff.name} ke liye ${toDateString(entryDate)} ki entry abhi thodi der pehle save hui hai!`,
        });
      }
    }

    if (isKhorakiIncluded && req.body?.allowExtraKhoraki !== true) {
      const existingKhoraki = await findExistingKhorakiForDay({
        shopId: req.shopId,
        staffId: staff._id,
        entryDate,
      });
      if (existingKhoraki) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_KHORAKI",
          existingKhorakiAmount: Number(existingKhoraki.khorakiAmount || 0),
          message: `${staff.name} ko ${toDateString(entryDate)} ki Khoraki (₹${existingKhoraki.khorakiAmount}) pehle hi mil chuki hai! Double Khoraki bachane ke liye roka gaya hai.`,
        });
      }
    }

    const dailyWork = await StaffDailyWork.create({
      shop: req.shopId,
      staff: staff._id,
      entryDate,
      attendanceStatus,
      workType: `${req.body?.workType || staff.workType || ""}`.trim(),
      factoryProduct: factoryProduct?._id || null,
      factoryProductName: `${factoryProduct?.name || ""}`.trim(),
      factoryProductSku: factoryProduct?.shopVariation?.sku || "",
      workItem: workItem?._id || null,
      workItemName: `${workItem?.itemName || ""}`.trim(),
      unit: `${factoryProduct?.unitLabel || workItem?.unit || "PCS"}`.trim(),
      pieceRate: Number(factoryProduct?.workerPieceRate || workItem?.pieceRate || 0),
      workDetails: `${req.body?.workDetails || ""}`.trim(),
      linkedJob: `${req.body?.linkedJob || ""}`.trim(),
      unitsCompleted,
      earnedAmount: calculateEarnedAmount(
        staff,
        attendanceStatus,
        unitsCompleted,
        req.body?.earnedAmount,
        factoryProduct?.workerPieceRate ?? workItem?.pieceRate,
      ),
      isKhorakiIncluded,
      khorakiAmount: isKhorakiIncluded ? computedKhorakiAmount : 0,
      verificationStatus: "PENDING",
      verifiedQty: 0,
      verificationNote: "",
      verifiedAt: null,
      verifiedBy: null,
      stockPushStatus: "NOT_PUSHED",
      pushedQty: 0,
      pushedAt: null,
      pushedBy: null,
      note: `${req.body?.note || ""}`.trim(),
      createdBy: req.user._id,
    });



    const populated = await populateDailyWorkQuery(StaffDailyWork.findById(dailyWork._id));

    return res.status(201).json({
      success: true,
      message: isKhorakiIncluded ? `Daily work entry added + Khoraki (₹${computedKhorakiAmount}) logged` : "Daily work entry added",
      dailyWork: populated,
    });
  } catch (error) {
    logger.error("Create Staff Daily Work Error:", error);
    return res.status(500).json({ success: false, message: "Failed to create daily work entry" });
  }
};

exports.getDailyWorks = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const filter = {
      shop: req.shopId,
      isDeleted: false,
    };

    const staffIds = await resolveAccessibleStaffIds(req);
    if (staffIds && staffIds.length === 0) {
      return res.json({ success: true, dailyWorks: [] });
    }
    if (staffIds) {
      filter.staff = { $in: staffIds };
    }

    const { search, staff, attendanceStatus, verificationStatus, dateFrom, dateTo } = req.query || {};

    if (`${staff || ""}`.trim() && mongoose.Types.ObjectId.isValid(`${staff}`.trim())) {
      filter.staff = new mongoose.Types.ObjectId(`${staff}`.trim());
    }
    if (`${attendanceStatus || ""}`.trim()) {
      filter.attendanceStatus = `${attendanceStatus}`.trim().toUpperCase();
    }
    if (`${verificationStatus || ""}`.trim()) {
      filter.verificationStatus = `${verificationStatus}`.trim().toUpperCase();
    }

    const from = startOfDay(dateFrom);
    const to = endOfDay(dateTo);
    if (from || to) {
      filter.entryDate = {};
      if (from) filter.entryDate.$gte = from;
      if (to) filter.entryDate.$lte = to;
    }

    if (`${search || ""}`.trim()) {
      const regex = new RegExp(`${search}`.trim(), "i");
      const staffMatches = await Staff.find({
        shop: req.shopId,
        isDeleted: false,
        $or: [{ name: regex }, { phone: regex }, { workType: regex }],
      }).select("_id");
      const matchedIds = staffMatches.map((row) => row._id);
      filter.$or = [
        { workType: regex },
        { factoryProductName: regex },
        { workItemName: regex },
        { workDetails: regex },
        { linkedJob: regex },
        { note: regex },
      ];
      if (matchedIds.length) {
        filter.$or.push({ staff: { $in: matchedIds } });
      }
    }

    const dailyWorksRaw = await populateDailyWorkQuery(
      StaffDailyWork.find(filter).sort({ entryDate: -1, createdAt: -1 }),
    );

    const khorakiMap = await buildDailyKhorakiMap(req.shopId, dailyWorksRaw);
    const pushedIds = dailyWorksRaw.filter((d) => `${d.stockPushStatus}` === "PUSHED").map((d) => d._id);
    const pushHistoryByWork = new Map();
    if (pushedIds.length) {
      const phRows = await FactoryPushHistory.find({ dailyWork: { $in: pushedIds } })
        .select("dailyWork transportCost transportNote costBreakdown costPerUnit totalCost")
        .lean();
      for (const ph of phRows) {
        pushHistoryByWork.set(String(ph.dailyWork), ph);
      }
    }

    const dailyWorks = dailyWorksRaw.map((doc) => {
      const obj = typeof doc.toObject === "function" ? doc.toObject() : doc;
      if (obj.factoryProduct && Number(obj.unitsCompleted || 0) > 0) {
        const staffId = String(obj.staff?._id || obj.staff || "");
        const dateKey = toDateString(obj.entryDate);
        const khorakiInfo = khorakiMap.get(`${staffId}:${dateKey}`) || null;
        const ph = pushHistoryByWork.get(String(obj._id));
        const liveCalc = computeFactoryCosts({
          factoryProduct: obj.factoryProduct,
          unitsCompleted: Number(obj.unitsCompleted || 0),
          earnedAmount: Number(obj.earnedAmount || 0),
          khorakiInfo,
          transportCost: Number(ph?.transportCost || 0),
        });
        obj.costBreakdown = {
          ...(ph?.costBreakdown?.totalCostPerUnit ? ph.costBreakdown : liveCalc.costBreakdown),
          transportCost: Number(ph?.transportCost || 0),
          transportNote: ph?.transportNote || "",
        };
      }
      return obj;
    });

    return res.json({ success: true, dailyWorks });
  } catch (error) {
    logger.error("Get Staff Daily Works Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch daily work entries" });
  }
};

exports.getFactoryPushHistory = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const filter = {
      sourceShop: req.shopId,
    };

    const { search, targetShop, dateFrom, dateTo } = req.query || {};

    if (`${targetShop || ""}`.trim() && mongoose.Types.ObjectId.isValid(`${targetShop}`.trim())) {
      filter.targetShop = new mongoose.Types.ObjectId(`${targetShop}`.trim());
    }

    const from = normalizeOptionalDate(dateFrom);
    const to = normalizeOptionalDate(dateTo);
    if (from || to) {
      filter.pushedAt = {};
      if (from) filter.pushedAt.$gte = startOfDay(from);
      if (to) filter.pushedAt.$lte = endOfDay(to);
    }

    if (`${search || ""}`.trim()) {
      const regex = new RegExp(`${search}`.trim(), "i");
      filter.$or = [
        { sku: regex },
        { note: regex },
      ];
    }

    const rows = await populatePushHistoryQuery(
      FactoryPushHistory.find(filter).sort({ pushedAt: -1, createdAt: -1 }),
    );

    return res.json({ success: true, rows });
  } catch (error) {
    logger.error("Get Factory Push History Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch factory push history" });
  }
};

exports.getDailyWorkSummary = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const baseMatch = {
      shop: req.shopId,
      isDeleted: false,
    };

    const staffIds = await resolveAccessibleStaffIds(req);
    if (staffIds && staffIds.length === 0) {
      return res.json({
        success: true,
        summary: {
          totalEntries: 0,
          presentCount: 0,
          halfDayCount: 0,
          absentCount: 0,
          totalEarned: 0,
          totalUnitsCompleted: 0,
          byAttendance: [],
        },
      });
    }
    if (staffIds) {
      baseMatch.staff = { $in: staffIds };
    }

    const [totals, byAttendance] = await Promise.all([
      StaffDailyWork.aggregate([
        { $match: baseMatch },
        {
          $group: {
            _id: null,
            totalEntries: { $sum: 1 },
            totalEarned: { $sum: "$earnedAmount" },
            totalUnitsCompleted: { $sum: "$unitsCompleted" },
          },
        },
      ]),
      StaffDailyWork.aggregate([
        { $match: baseMatch },
        {
          $group: {
            _id: "$attendanceStatus",
            count: { $sum: 1 },
            totalEarned: { $sum: "$earnedAmount" },
          },
        },
      ]),
    ]);

    return res.json({
      success: true,
      summary: {
        totalEntries: Number(totals?.[0]?.totalEntries || 0),
        presentCount: Number(byAttendance.find((row) => row._id === "PRESENT")?.count || 0),
        halfDayCount: Number(byAttendance.find((row) => row._id === "HALF_DAY")?.count || 0),
        absentCount: Number(byAttendance.find((row) => row._id === "ABSENT")?.count || 0),
        totalEarned: Number(totals?.[0]?.totalEarned || 0),
        totalUnitsCompleted: Number(totals?.[0]?.totalUnitsCompleted || 0),
        byAttendance,
      },
    });
  } catch (error) {
    logger.error("Staff Daily Work Summary Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch daily work summary" });
  }
};

exports.updateDailyWork = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const dailyWork = await StaffDailyWork.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: false,
    });

    if (!dailyWork) {
      return res.status(404).json({ success: false, message: "Daily work entry not found" });
    }

    if (`${dailyWork.stockPushStatus || ""}` === "PUSHED" || Number(dailyWork.pushedQty || 0) > 0) {
      return res.status(400).json({ success: false, message: "Stock me push ho chuki entry ko edit nahi kar sakte" });
    }

    if (STAFF_ONLY_FILTER(req) && `${dailyWork.createdBy}` !== `${req.user._id}`) {
      return res.status(403).json({ success: false, message: "You can only update your own daily work entries" });
    }

    const staffId = `${req.body?.staff || dailyWork.staff || ""}`.trim();
    if (!mongoose.Types.ObjectId.isValid(staffId)) {
      return res.status(400).json({ success: false, message: "Valid staff is required" });
    }

    const staff = await Staff.findOne({
      _id: staffId,
      shop: req.shopId,
      isDeleted: false,
    });

    if (!staff) {
      return res.status(404).json({ success: false, message: "Staff not found" });
    }

    const entryDate = req.body?.entryDate ? normalizeDate(req.body.entryDate) : dailyWork.entryDate;
    if (!entryDate) {
      return res.status(400).json({ success: false, message: "Valid entry date is required" });
    }

    const attendanceStatus = `${req.body?.attendanceStatus || dailyWork.attendanceStatus || "PRESENT"}`.trim().toUpperCase();
    if (!["PRESENT", "HALF_DAY", "ABSENT"].includes(attendanceStatus)) {
      return res.status(400).json({ success: false, message: "Invalid attendance status" });
    }

    const unitsCompleted = Number(req.body?.unitsCompleted ?? dailyWork.unitsCompleted ?? 0);
    if (!Number.isFinite(unitsCompleted) || unitsCompleted < 0) {
      return res.status(400).json({ success: false, message: "Units completed must be 0 or greater" });
    }

    const factoryProduct = await resolveFactoryProduct(req, req.body?.factoryProduct ?? dailyWork.factoryProduct);
    if (factoryProduct?.error) {
      return res.status(factoryProduct.error.status).json(factoryProduct.error);
    }

    const workItem = await resolveWorkItem(req, staff, req.body?.workItem ?? dailyWork.workItem);
    if (workItem?.error) {
      return res.status(workItem.error.status).json(workItem.error);
    }
    if (`${staff?.rateType || ""}` === "PIECE" && !factoryProduct) {
      return res.status(400).json({ success: false, message: "Piece-rate staff requires a factory product" });
    }

    const stockError = await validateFactoryProductStock({
      req,
      factoryProduct,
      unitsCompleted,
      excludeDailyWorkId: dailyWork._id,
    });
    if (stockError) {
      return res.status(stockError.status).json(stockError);
    }

    dailyWork.staff = staff._id;
    dailyWork.entryDate = entryDate;
    dailyWork.attendanceStatus = attendanceStatus;
    dailyWork.workType = `${req.body?.workType || dailyWork.workType || staff.workType || ""}`.trim();
    dailyWork.factoryProduct = factoryProduct?._id || null;
    dailyWork.factoryProductName = `${factoryProduct?.name || ""}`.trim();
    dailyWork.factoryProductSku = factoryProduct?.shopVariation?.sku || "";
    dailyWork.workItem = workItem?._id || null;
    dailyWork.workItemName = `${workItem?.itemName || ""}`.trim();
    dailyWork.unit = `${factoryProduct?.unitLabel || workItem?.unit || dailyWork.unit || "PCS"}`.trim();
    dailyWork.pieceRate = Number(factoryProduct?.workerPieceRate || workItem?.pieceRate || 0);
    dailyWork.workDetails = `${req.body?.workDetails ?? dailyWork.workDetails ?? ""}`.trim();
    dailyWork.linkedJob = `${req.body?.linkedJob ?? dailyWork.linkedJob ?? ""}`.trim();
    dailyWork.unitsCompleted = unitsCompleted;
    dailyWork.earnedAmount = calculateEarnedAmount(
      staff,
      attendanceStatus,
      unitsCompleted,
      req.body?.earnedAmount ?? dailyWork.earnedAmount,
      factoryProduct?.workerPieceRate ?? workItem?.pieceRate ?? dailyWork.pieceRate,
    );
    const rawKhorakiFlag = req.body?.isKhorakiIncluded === true;
    let computedKhorakiAmount = Number(req.body?.khorakiAmount ?? (attendanceStatus === "HALF_DAY" ? 50 : 100));
    if (attendanceStatus === "ABSENT" || !Number.isFinite(computedKhorakiAmount) || computedKhorakiAmount <= 0) {
      computedKhorakiAmount = 0;
    }
    const isKhorakiIncluded = rawKhorakiFlag && computedKhorakiAmount > 0;

    if (isKhorakiIncluded && req.body?.allowExtraKhoraki !== true) {
      const existingKhoraki = await findExistingKhorakiForDay({
        shopId: req.shopId,
        staffId: staff._id,
        entryDate,
        excludeWorkId: dailyWork._id,
      });
      if (existingKhoraki) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_KHORAKI",
          existingKhorakiAmount: Number(existingKhoraki.khorakiAmount || 0),
          message: `${staff.name} ko ${toDateString(entryDate)} ki Khoraki (₹${existingKhoraki.khorakiAmount}) pehle hi mil chuki hai!`,
        });
      }
    }

    dailyWork.isKhorakiIncluded = isKhorakiIncluded;
    dailyWork.khorakiAmount = isKhorakiIncluded ? computedKhorakiAmount : 0;
    dailyWork.verificationStatus = "PENDING";
    dailyWork.verifiedQty = 0;
    dailyWork.verificationNote = "";
    dailyWork.verifiedAt = null;
    dailyWork.verifiedBy = null;
    dailyWork.stockPushStatus = "NOT_PUSHED";
    dailyWork.pushedQty = 0;
    dailyWork.pushedAt = null;
    dailyWork.pushedBy = null;
    dailyWork.note = `${req.body?.note ?? dailyWork.note ?? ""}`.trim();
    dailyWork.updatedBy = req.user._id;

    await dailyWork.save();

    const populated = await populateDailyWorkQuery(StaffDailyWork.findById(dailyWork._id));

    return res.json({ success: true, message: "Daily work entry updated", dailyWork: populated });
  } catch (error) {
    logger.error("Update Staff Daily Work Error:", error);
    return res.status(500).json({ success: false, message: "Failed to update daily work entry" });
  }
};

exports.deleteDailyWork = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    if (!MANAGER_AND_ABOVE.includes(`${req.user?.role || ""}`)) {
      return res.status(403).json({ success: false, message: "You do not have permission to delete daily work entries" });
    }

    const dailyWork = await StaffDailyWork.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: false,
    });

    if (!dailyWork) {
      return res.status(404).json({ success: false, message: "Daily work entry not found" });
    }

    if (`${dailyWork.stockPushStatus || ""}` === "PUSHED" || Number(dailyWork.pushedQty || 0) > 0) {
      return res.status(400).json({ success: false, message: "Stock me push ho chuki entry ko delete nahi kar sakte" });
    }

    dailyWork.isDeleted = true;
    dailyWork.updatedBy = req.user._id;
    await dailyWork.save();

    return res.json({ success: true, message: "Daily work entry deleted" });
  } catch (error) {
    logger.error("Delete Staff Daily Work Error:", error);
    return res.status(500).json({ success: false, message: "Failed to delete daily work entry" });
  }
};

exports.pushDailyWorkToStock = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    if (!MANAGER_AND_ABOVE.includes(`${req.user?.role || ""}`)) {
      return res.status(403).json({ success: false, message: "You do not have permission to push stock" });
    }

    const dailyWork = await StaffDailyWork.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: false,
    });

    if (!dailyWork) {
      return res.status(404).json({ success: false, message: "Daily work entry not found" });
    }

    if (!["APPROVED", "PARTIAL"].includes(`${dailyWork.verificationStatus || ""}`)) {
      return res.status(400).json({ success: false, message: "Approve verification first, then push to shop stock" });
    }

    if (`${dailyWork.stockPushStatus || ""}` === "PUSHED" || Number(dailyWork.pushedQty || 0) > 0) {
      return res.status(400).json({ success: false, message: "This entry is already pushed to shop stock" });
    }

    const pushQty = Number(dailyWork.verifiedQty || 0);
    if (!Number.isFinite(pushQty) || pushQty <= 0) {
      return res.status(400).json({ success: false, message: "Verified qty must be greater than 0 before pushing stock" });
    }

    const factoryProduct = await FactoryProduct.findOne({
      _id: dailyWork.factoryProduct,
      shop: req.shopId,
      isDeleted: false,
    }).select("name shopProduct shopModel shopVariation defaultSellingPrice workerPieceRate standardMaterialLines standardLabourCost standardOtherCost standardWasteValuePerUnit");

    if (!factoryProduct) {
      return res.status(400).json({ success: false, message: "Linked factory product not found" });
    }

    const sourceVariationId = `${factoryProduct.shopVariation || ""}`.trim();
    if (!mongoose.Types.ObjectId.isValid(sourceVariationId)) {
      return res.status(400).json({ success: false, message: "Factory product me shop variation link missing hai" });
    }

    const sourceVariation = await ProductVariation.findOne({
      _id: sourceVariationId,
      shop: req.shopId,
    }).select("_id product model sku quantity costPrice sellingPrice");

    if (!sourceVariation) {
      return res.status(400).json({ success: false, message: "Mapped shop variation not found for current shop" });
    }

    const requestedTargetShopId = `${req.body?.targetShop || req.shopId || ""}`.trim();
    if (!mongoose.Types.ObjectId.isValid(requestedTargetShopId)) {
      return res.status(400).json({ success: false, message: "Valid target shop is required" });
    }

    const targetShop = await Shop.findOne({
      _id: requestedTargetShopId,
      isActive: true,
    }).select("_id name shopCode");

    if (!targetShop) {
      return res.status(404).json({ success: false, message: "Target shop not found or inactive" });
    }

    let targetVariation = null;

    if (`${targetShop._id}` === `${req.shopId}`) {
      targetVariation = sourceVariation;
    } else {
      targetVariation = await ProductVariation.findOne({
        shop: targetShop._id,
        product: sourceVariation.product,
      }).select("_id product model sku quantity costPrice sellingPrice");

      if (!targetVariation) {
        targetVariation = await ProductVariation.findOne({
          shop: targetShop._id,
          sku: sourceVariation.sku,
        }).select("_id product model sku quantity costPrice sellingPrice");
      }

      if (!targetVariation) {
        const product = await Product.findOne({ _id: sourceVariation.product, shop: req.shopId }).select("_id name category brand");
        const model = await ProductModel.findOne({ _id: sourceVariation.model, shop: req.shopId }).select("_id name");

        const newVariation = await ProductVariation.create({
          product: sourceVariation.product,
          model: sourceVariation.model,
          sku: sourceVariation.sku,
          barcode: sourceVariation.barcode || "",
          attributes: sourceVariation.attributes,
          sellingPrice: sourceVariation.sellingPrice,
          costPrice: 0,
          quantity: 0,
          discount: { type: "FLAT", value: 0 },
          images: [],
          isActive: true,
          shop: targetShop._id,
        });

        await Stock.updateOne(
          { shop: targetShop._id, variation: newVariation._id },
          {
            $setOnInsert: { shop: targetShop._id, variation: newVariation._id, quantity: 0 },
            $set: { product: sourceVariation.product, model: sourceVariation.model, sku: newVariation.sku },
          },
          { upsert: true }
        );

        targetVariation = newVariation;
      }
    }

    if (!targetVariation) {
      return res.status(400).json({
        success: false,
        message: `SKU ${sourceVariation.sku} target shop ${targetShop.shopCode || targetShop.name} me mapped nahi mila`,
      });
    }

    const rawTransportCost = Number(req.body?.transportCost || 0);
    if (!Number.isFinite(rawTransportCost) || rawTransportCost < 0) {
      return res.status(400).json({ success: false, message: "Transport cost must be 0 or greater" });
    }
    const transportCost = roundCost(rawTransportCost);
    const transportNote = `${req.body?.transportNote || ""}`.trim();

    const khorakiMap = await buildDailyKhorakiMap(req.shopId, [dailyWork]);
    const khorakiKey = `${String(dailyWork.staff)}:${toDateString(dailyWork.entryDate)}`;
    const khorakiInfo = khorakiMap.get(khorakiKey) || null;

    const costSnapshot = computeFactoryCosts({
      factoryProduct,
      unitsCompleted: pushQty,
      earnedAmount: Number(dailyWork.unitsCompleted || 0) > 0
        ? (Number(dailyWork.earnedAmount || 0) / Number(dailyWork.unitsCompleted || 1)) * pushQty
        : 0,
      khorakiInfo,
      transportCost,
    });

    const existingQty = Number(targetVariation.quantity || 0);
    const existingCostPrice = Number(targetVariation.costPrice || 0);
    const nextQty = existingQty + pushQty;
    const nextCostPrice = nextQty > 0
      ? (((existingQty * existingCostPrice) + (pushQty * Number(costSnapshot.actualCostPerUnit || 0))) / nextQty)
      : Number(costSnapshot.actualCostPerUnit || 0);

    await applyStockTransaction({
      shop: targetShop._id,
      product: targetVariation.product,
      model: targetVariation.model,
      variation: targetVariation._id,
      sku: targetVariation.sku,
      type: "IN",
      quantity: pushQty,
      referenceType: "MANUAL",
      referenceId: dailyWork._id,
      note: `Factory verified output push to ${targetShop.shopCode || targetShop.name} - ${factoryProduct.name || dailyWork.factoryProductName || "Factory Product"}`,
      createdBy: req.user._id,
    });

    const resolvedSellingPrice = Number(factoryProduct.defaultSellingPrice || 0) || Number(sourceVariation.sellingPrice || 0) || Number(targetVariation.sellingPrice || 0);

    const variationUpdate = {
      costPrice: Number(nextCostPrice || 0),
    };
    if (resolvedSellingPrice > 0) {
      variationUpdate.sellingPrice = resolvedSellingPrice;
    }

    await ProductVariation.findByIdAndUpdate(targetVariation._id, variationUpdate);
    if (`${sourceVariation._id}` !== `${targetVariation._id}` && resolvedSellingPrice > 0) {
      await ProductVariation.findByIdAndUpdate(sourceVariation._id, { sellingPrice: resolvedSellingPrice });
    }

    await Stock.findOneAndUpdate(
      { shop: targetShop._id, variation: targetVariation._id },
      { $set: { product: targetVariation.product, model: targetVariation.model, sku: targetVariation.sku } },
    );

    await FactoryPushHistory.create({
      sourceShop: req.shopId,
      targetShop: targetShop._id,
      dailyWork: dailyWork._id,
      staff: dailyWork.staff || null,
      factoryProduct: factoryProduct._id || null,
      sourceVariation: sourceVariation._id,
      targetVariation: targetVariation._id,
      product: targetVariation.product,
      model: targetVariation.model,
      sku: targetVariation.sku || sourceVariation.sku || "",
      quantity: pushQty,
      unit: `${dailyWork.unit || "PCS"}`.trim(),
      productionDate: dailyWork.entryDate || null,
      verifiedAt: dailyWork.verifiedAt || null,
      verificationStatus: `${dailyWork.verificationStatus || ""}`.trim().toUpperCase(),
      costPerUnit: Number(costSnapshot.actualCostPerUnit || 0),
      totalCost: Number(costSnapshot.actualBatchCost || 0),
      transportCost,
      transportNote,
      costBreakdown: costSnapshot.costBreakdown,
      sellingPriceSnapshot: Number(targetVariation.sellingPrice || sourceVariation.sellingPrice || factoryProduct.defaultSellingPrice || 0),
      note: `Factory push from ${req.shopId} to ${targetShop.shopCode || targetShop.name}`,
      pushedAt: new Date(),
      pushedBy: req.user._id,
    });

    dailyWork.stockPushStatus = "PUSHED";
    dailyWork.pushedQty = pushQty;
    dailyWork.pushedToShop = targetShop._id;
    dailyWork.pushedToVariation = targetVariation._id;
    dailyWork.pushedAt = new Date();
    dailyWork.pushedBy = req.user._id;
    dailyWork.updatedBy = req.user._id;
    await dailyWork.save();

    const populated = await populateDailyWorkQuery(StaffDailyWork.findById(dailyWork._id));

    return res.json({
      success: true,
      message: `Approved factory output pushed to ${targetShop.shopCode || targetShop.name}`,
      dailyWork: populated,
    });
  } catch (error) {
    logger.error("Push Staff Daily Work To Stock Error:", error);
    return res.status(500).json({ success: false, message: "Failed to push output to shop stock" });
  }
};

exports.verifyDailyWork = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    if (!MANAGER_AND_ABOVE.includes(`${req.user?.role || ""}`)) {
      return res.status(403).json({ success: false, message: "You do not have permission to verify daily work entries" });
    }

    const dailyWork = await StaffDailyWork.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: false,
    });

    if (!dailyWork) {
      return res.status(404).json({ success: false, message: "Daily work entry not found" });
    }

    if (`${dailyWork.stockPushStatus || ""}` === "PUSHED" || Number(dailyWork.pushedQty || 0) > 0) {
      return res.status(400).json({
        success: false,
        message: "Shop stock me push ho chuki entry ki verification badal nahi sakte",
      });
    }

    const status = `${req.body?.verificationStatus || ""}`.trim().toUpperCase();
    if (!["APPROVED", "PARTIAL", "REJECTED"].includes(status)) {
      return res.status(400).json({ success: false, message: "Valid verification status is required" });
    }

    const totalQty = Number(dailyWork.unitsCompleted || 0);
    const requestedQty = Number(req.body?.verifiedQty ?? totalQty);

    if (status === "REJECTED") {
      dailyWork.verificationStatus = "REJECTED";
      dailyWork.verifiedQty = 0;
    } else if (status === "APPROVED") {
      dailyWork.verificationStatus = "APPROVED";
      dailyWork.verifiedQty = totalQty;
    } else {
      if (!Number.isFinite(requestedQty) || requestedQty <= 0 || requestedQty > totalQty) {
        return res.status(400).json({ success: false, message: "Partial approve qty must be greater than 0 and within completed qty" });
      }
      dailyWork.verificationStatus = "PARTIAL";
      dailyWork.verifiedQty = requestedQty;
    }

    dailyWork.verificationNote = `${req.body?.verificationNote || ""}`.trim();
    dailyWork.verifiedAt = new Date();
    dailyWork.verifiedBy = req.user._id;
    dailyWork.updatedBy = req.user._id;

    await dailyWork.save();

    const populated = await populateDailyWorkQuery(StaffDailyWork.findById(dailyWork._id));

    return res.json({
      success: true,
      message:
        status === "REJECTED"
          ? "Daily work rejected"
          : status === "PARTIAL"
            ? "Daily work partially approved"
            : "Daily work approved",
      dailyWork: populated,
    });
  } catch (error) {
    logger.error("Verify Staff Daily Work Error:", error);
    return res.status(500).json({ success: false, message: "Failed to verify daily work entry" });
  }
};

exports.updateKhorakiEntry = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const dailyWork = await StaffDailyWork.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: false,
    });

    if (!dailyWork) {
      return res.status(404).json({ success: false, message: "Khoraki entry not found" });
    }

    if (STAFF_ONLY_FILTER(req) && `${dailyWork.createdBy}` !== `${req.user._id}`) {
      return res.status(403).json({ success: false, message: "You can only update your own Khoraki entries" });
    }

    const newAmount = Number(req.body?.khorakiAmount);
    if (!Number.isFinite(newAmount) || newAmount < 0) {
      return res.status(400).json({ success: false, message: "Khoraki amount must be a valid number (0 or greater)" });
    }

    if (req.body?.entryDate) {
      const parsedDate = normalizeDate(req.body.entryDate);
      if (parsedDate) {
        dailyWork.entryDate = parsedDate;
      }
    }

    if (req.body?.attendanceStatus && ["PRESENT", "HALF_DAY", "ABSENT"].includes(req.body.attendanceStatus)) {
      dailyWork.attendanceStatus = req.body.attendanceStatus;
    }

    if (newAmount > 0 && req.body?.allowExtraKhoraki !== true) {
      const existingKhoraki = await findExistingKhorakiForDay({
        shopId: req.shopId,
        staffId: dailyWork.staff,
        entryDate: dailyWork.entryDate,
        excludeWorkId: dailyWork._id,
      });
      if (existingKhoraki) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_KHORAKI",
          existingKhorakiAmount: Number(existingKhoraki.khorakiAmount || 0),
          message: `${toDateString(dailyWork.entryDate)} ko is worker ki Khoraki (₹${existingKhoraki.khorakiAmount}) pehle hi add ho chuki hai!`,
        });
      }
    }

    dailyWork.isKhorakiIncluded = newAmount > 0;
    dailyWork.khorakiAmount = newAmount;

    if (req.body?.factoryProduct !== undefined) {
      if (req.body.factoryProduct && mongoose.Types.ObjectId.isValid(`${req.body.factoryProduct}`)) {
        const prod = await FactoryProduct.findOne({ _id: req.body.factoryProduct, shop: req.shopId, isDeleted: false }).lean();
        if (prod) {
          dailyWork.factoryProduct = prod._id;
          dailyWork.factoryProductName = `${prod.name || ""}`.trim();
          dailyWork.factoryProductSku = prod.shopVariation?.sku || "";
          if (!dailyWork.unit || dailyWork.unit === "PCS") {
            dailyWork.unit = `${prod.unitLabel || "PCS"}`.trim();
          }
        }
      } else if (!req.body.factoryProduct) {
        dailyWork.factoryProduct = null;
        dailyWork.factoryProductName = "";
        dailyWork.factoryProductSku = "";
      }
    }

    if (req.body?.note !== undefined) {
      dailyWork.note = `${req.body.note || ""}`.trim();
    }
    dailyWork.updatedBy = req.user._id;

    await dailyWork.save();

    const populated = await populateDailyWorkQuery(StaffDailyWork.findById(dailyWork._id));
    return res.json({
      success: true,
      message: `Khoraki updated to ₹${newAmount} successfully`,
      dailyWork: populated,
    });
  } catch (error) {
    logger.error("Update Khoraki Error:", error);
    return res.status(500).json({ success: false, message: "Failed to update Khoraki" });
  }
};

exports.removeKhorakiFromDailyWork = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    if (!MANAGER_AND_ABOVE.includes(`${req.user?.role || ""}`)) {
      return res.status(403).json({ success: false, message: "You do not have permission to modify daily work entries" });
    }

    const dailyWork = await StaffDailyWork.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: false,
    });

    if (!dailyWork) {
      return res.status(404).json({ success: false, message: "Daily work entry not found" });
    }

    // If entry contains actual production work, just turn OFF Khoraki so production work stays 100% intact!
    if (Number(dailyWork.unitsCompleted || 0) > 0 || Number(dailyWork.earnedAmount || 0) > 0) {
      dailyWork.isKhorakiIncluded = false;
      dailyWork.khorakiAmount = 0;
      dailyWork.updatedBy = req.user._id;
      await dailyWork.save();
      return res.json({ success: true, message: "Khoraki removed! Production work remains 100% safe." });
    } else {
      // Pure Khoraki entry: soft delete the entry
      dailyWork.isDeleted = true;
      dailyWork.updatedBy = req.user._id;
      await dailyWork.save();
      return res.json({ success: true, message: "Khoraki entry deleted" });
    }
  } catch (error) {
    logger.error("Remove Khoraki Error:", error);
    return res.status(500).json({ success: false, message: "Failed to remove Khoraki" });
  }
};
