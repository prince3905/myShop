const mongoose = require("mongoose");
const logger = require("../utils/logger");
const RawMaterial = require("../models/RawMaterial");
const RawMaterialPurchase = require("../models/RawMaterialPurchase");
const RawMaterialSale = require("../models/RawMaterialSale");
const StaffDailyWork = require("../models/StaffDailyWork");
const Distributor = require("../models/Distributor");
const Staff = require("../models/Staff");
const FactoryProduct = require("../models/FactoryProduct");
const User = require("../models/User");

const STAFF_ONLY_FILTER = (req) => `${req.user?.role || ""}` === "STAFF";
const MANAGER_AND_ABOVE = ["SUPER_ADMIN", "ADMIN", "MANAGER"];
const escapeRegex = (value = "") => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const objectIds = (materials) => materials.map((item) => item._id);

const buildMovementMatch = (req, extra = {}) => {
  return {
    shop: req.shopId,
    isDeleted: { $ne: true },
    ...extra,
  };
};

const toIstSaleDate = (raw) => {
  if (!raw) {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    return new Date(`${ist.toISOString().slice(0, 10)}T00:00:00.000Z`);
  }
  const str = `${raw}`.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return new Date(`${str}T00:00:00.000Z`);
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return new Date(`${ist.toISOString().slice(0, 10)}T00:00:00.000Z`);
};

const attachStockMetrics = async (req, materials, options = {}) => {
  if (!materials.length) {
    return [];
  }

  const ids = objectIds(materials);

  const [approvedPurchases, dailyWorks, directSales] = await Promise.all([
    RawMaterialPurchase.find(
      buildMovementMatch(req, {
        status: "APPROVED",
      }, options),
    )
      .select("items")
      .lean(),
    StaffDailyWork.find(
      buildMovementMatch(req, {
        factoryProduct: { $ne: null },
        attendanceStatus: { $ne: "ABSENT" },
        unitsCompleted: { $gt: 0 },
      }, options),
    )
      .select("factoryProduct unitsCompleted")
      .populate("factoryProduct", "standardMaterialLines")
      .lean(),
    RawMaterialSale.find(
      buildMovementMatch(req, {
        rawMaterial: { $in: ids },
      }),
    )
      .select("rawMaterial quantity costRate totalCost sellRate totalAmount profitAmount")
      .lean(),
  ]);

  const materialMap = new Map();
  materials.forEach((m) => materialMap.set(String(m._id), m));

  const receivedMap = new Map();
  for (const purchase of approvedPurchases || []) {
    for (const item of purchase?.items || []) {
      const rawMaterialId = item?.rawMaterial ? String(item.rawMaterial) : "";
      if (!rawMaterialId || !ids.some((id) => String(id) === rawMaterialId)) {
        continue;
      }
      const mat = materialMap.get(rawMaterialId);
      const matUnit = `${mat?.unitLabel || "PCS"}`.toUpperCase();
      const itemUnit = `${item?.unitLabel || matUnit}`.toUpperCase();
      const pcsPerPack = Number(mat?.pcsPerPack || 0);

      let rawQty = Number(item?.receivedQty || 0) || Number(item?.orderedQty || 0);
      let rate = Number(item?.rate || 0);

      if (itemUnit === "BAG" && matUnit === "PCS" && pcsPerPack > 0) {
        rawQty = rawQty * pcsPerPack;
        rate = rate / pcsPerPack;
      } else if (itemUnit === "PCS" && matUnit === "BAG" && pcsPerPack > 0) {
        rawQty = rawQty / pcsPerPack;
        rate = rate * pcsPerPack;
      }

      const existing = receivedMap.get(rawMaterialId) || { receivedQty: 0, receivedValue: 0 };
      existing.receivedQty = Number(existing.receivedQty || 0) + rawQty;
      existing.receivedValue = Number(existing.receivedValue || 0) + (rawQty * rate);
      receivedMap.set(rawMaterialId, existing);
    }
  }

  const consumedMap = new Map();

  for (const row of dailyWorks || []) {
    const unitsCompleted = Number(row?.unitsCompleted || 0);
    if (unitsCompleted <= 0) {
      continue;
    }
    for (const line of row?.factoryProduct?.standardMaterialLines || []) {
      const rawMaterialId = line?.rawMaterial ? String(line.rawMaterial) : "";
      if (!rawMaterialId || !ids.some((id) => String(id) === rawMaterialId)) {
        continue;
      }
      const qtyPerUnit = Number(line?.qtyPerUnit || 0);
      const rate = Number(line?.rate || 0);
      const consumedQty = qtyPerUnit * unitsCompleted;
      const existing = consumedMap.get(rawMaterialId) || { consumedQty: 0, consumedValue: 0 };
      existing.consumedQty = Number(existing.consumedQty || 0) + consumedQty;
      existing.consumedValue = Number(existing.consumedValue || 0) + (consumedQty * rate);
      consumedMap.set(rawMaterialId, existing);
    }
  }

  const soldMap = new Map();
  for (const sale of directSales || []) {
    const rawMaterialId = sale?.rawMaterial ? String(sale.rawMaterial) : "";
    if (!rawMaterialId) continue;
    const existing = soldMap.get(rawMaterialId) || {
      soldQty: 0,
      soldCostValue: 0,
      soldAmount: 0,
      soldProfit: 0,
    };
    existing.soldQty = Number(existing.soldQty || 0) + Number(sale?.quantity || 0);
    existing.soldCostValue = Number(existing.soldCostValue || 0) + Number(sale?.totalCost || 0);
    existing.soldAmount = Number(existing.soldAmount || 0) + Number(sale?.totalAmount || 0);
    existing.soldProfit = Number(existing.soldProfit || 0) + Number(sale?.profitAmount || 0);
    soldMap.set(rawMaterialId, existing);
  }

  return materials.map((material) => {
    const key = String(material._id);
    const received = receivedMap.get(key) || {};
    const consumed = consumedMap.get(key) || {};
    const sold = soldMap.get(key) || {};
    const currentRate = Number(material.currentRate || 0);
    const packPrice = Number(material.packPrice || 0);
    const pcsPerPack = Number(material.pcsPerPack || 0);
    const unitLabel = `${material.unitLabel || "PCS"}`.toUpperCase();

    const openingQty = Number(material.openingQty || 0);
    const receivedQty = Number(received.receivedQty || 0);
    const consumedQty = Number(consumed.consumedQty || 0);
    const soldQty = Number(sold.soldQty || 0);

    let currentBalanceQty = 0;
    let currentBalanceValue = 0;

    const isPackUnit = ["BAG", "SET", "PACKET", "PKT", "BOX"].includes(unitLabel) && pcsPerPack > 0;

    if (isPackUnit) {
      const consumedInPacks = consumedQty / pcsPerPack;
      currentBalanceQty = openingQty + receivedQty - consumedInPacks - soldQty;
      const packRate = packPrice > 0 ? packPrice : (currentRate * pcsPerPack);
      currentBalanceValue = currentBalanceQty * packRate;
    } else {
      currentBalanceQty = openingQty + receivedQty - consumedQty - soldQty;
      currentBalanceValue = currentBalanceQty * currentRate;
    }

    return {
      ...material,
      openingQty,
      receivedQty,
      receivedValue: Number(received.receivedValue || 0),
      consumedQty,
      consumedValue: Number(consumed.consumedValue || 0),
      soldQty,
      soldCostValue: Number(sold.soldCostValue || 0),
      soldAmount: Number(sold.soldAmount || 0),
      soldProfit: Number(sold.soldProfit || 0),
      currentBalanceQty,
      currentBalanceValue,
    };
  });
};

exports.createRawMaterial = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const payload = {
      shop: req.shopId,
      name: `${req.body?.name || ""}`.trim(),
      code: `${req.body?.code || ""}`.trim(),
      unitLabel: `${req.body?.unitLabel || "PCS"}`.trim().toUpperCase(),
      sizeLabel: `${req.body?.sizeLabel || ""}`.trim(),
      colorLabel: `${req.body?.colorLabel || ""}`.trim(),
      openingQty: Number(req.body?.openingQty || 0),
      packPrice: Number(req.body?.packPrice || 0),
      pcsPerPack: Number(req.body?.pcsPerPack || 0),
      currentRate: Number(req.body?.currentRate || 0),
      supplierName: "",
      note: `${req.body?.note || ""}`.trim(),
      active: req.body?.active !== false,
      createdBy: req.user._id,
    };

    if (!payload.name) {
      return res.status(400).json({ success: false, message: "Material name is required" });
    }

    if (!Number.isFinite(payload.currentRate) || payload.currentRate < 0) {
      return res.status(400).json({ success: false, message: "Current rate must be 0 or greater" });
    }

    const existingMaterial = await RawMaterial.findOne({
      shop: req.shopId,
      isDeleted: { $ne: true },
      name: new RegExp(`^${escapeRegex(payload.name)}$`, "i"),
      sizeLabel: new RegExp(`^${escapeRegex(payload.sizeLabel)}$`, "i"),
      colorLabel: new RegExp(`^${escapeRegex(payload.colorLabel)}$`, "i"),
    }).select("_id name sizeLabel colorLabel");
    if (existingMaterial) {
      return res.status(409).json({ success: false, message: "Raw material with same name, size and color already exists" });
    }

    const material = await RawMaterial.create(payload);
    const populated = await RawMaterial.findById(material._id).populate("createdBy", "email role pFname pLname");

    return res.status(201).json({
      success: true,
      message: "Raw material added",
      material: populated,
    });
  } catch (error) {
    logger.error("Create Raw Material Error:", error);
    return res.status(500).json({ success: false, message: "Failed to create raw material" });
  }
};

exports.getRawMaterials = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const filter = {
      shop: req.shopId,
      isDeleted: { $ne: true },
    };



    const { search, active } = req.query || {};
    if (`${active || ""}`.trim()) {
      filter.active = `${active}`.trim() === "true";
    }
    if (`${search || ""}`.trim()) {
      const regex = new RegExp(`${search}`.trim(), "i");
      filter.$or = [
        { name: regex },
        { code: regex },
        { sizeLabel: regex },
        { colorLabel: regex },
        { note: regex },
      ];
    }

    const materials = await RawMaterial.find(filter)
      .sort({ active: -1, createdAt: -1 })
      .populate("createdBy", "email role pFname pLname")
      .lean();

    const materialsWithMetrics = await attachStockMetrics(req, materials);

    return res.json({ success: true, materials: materialsWithMetrics });
  } catch (error) {
    logger.error("Get Raw Materials Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch raw materials" });
  }
};

exports.getRawMaterialOptions = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const filter = {
      shop: req.shopId,
      isDeleted: { $ne: true },
    };

    const { search, active } = req.query || {};
    if (`${active || ""}`.trim()) {
      filter.active = `${active}`.trim() === "true";
    }
    if (`${search || ""}`.trim()) {
      const regex = new RegExp(`${search}`.trim(), "i");
      filter.$or = [
        { name: regex },
        { code: regex },
        { sizeLabel: regex },
        { colorLabel: regex },
        { note: regex },
      ];
    }

    const materials = await RawMaterial.find(filter)
      .sort({ active: -1, createdAt: -1 })
      .populate("createdBy", "email role pFname pLname")
      .lean();

    const materialsWithMetrics = await attachStockMetrics(req, materials, { ignoreCreatorScope: true });

    return res.json({ success: true, materials: materialsWithMetrics });
  } catch (error) {
    logger.error("Get Raw Material Options Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch raw material options" });
  }
};

exports.getRawMaterialSummary = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const baseMatch = {
      shop: req.shopId,
      isDeleted: { $ne: true },
    };

    if (STAFF_ONLY_FILTER(req)) {
      baseMatch.createdBy = req.user._id;
    }

    const [materials, activeCount] = await Promise.all([
      RawMaterial.find(baseMatch).lean(),
      RawMaterial.countDocuments({ ...baseMatch, active: true }),
    ]);

    const materialsWithMetrics = await attachStockMetrics(req, materials);

    const summary = materialsWithMetrics.reduce((acc, item) => {
      acc.totalMaterials += 1;
      acc.totalConsumedQty += Number(item.consumedQty || 0);
      acc.totalConsumedValue += Number(item.consumedValue || 0);
      acc.totalSoldQty += Number(item.soldQty || 0);
      acc.totalSoldAmount += Number(item.soldAmount || 0);
      acc.totalSoldProfit += Number(item.soldProfit || 0);
      acc.currentBalanceQty += Number(item.currentBalanceQty || 0);
      acc.currentBalanceValue += Number(item.currentBalanceValue || 0);
      return acc;
    }, {
      totalMaterials: 0,
      totalConsumedQty: 0,
      totalConsumedValue: 0,
      totalSoldQty: 0,
      totalSoldAmount: 0,
      totalSoldProfit: 0,
      currentBalanceQty: 0,
      currentBalanceValue: 0,
    });

    return res.json({
      success: true,
      summary: {
        totalMaterials: Number(summary.totalMaterials || 0),
        activeMaterials: Number(activeCount || 0),
        inactiveMaterials: Number((summary.totalMaterials || 0) - activeCount || 0),
        totalConsumedQty: Number(summary.totalConsumedQty || 0),
        totalConsumedValue: Number(summary.totalConsumedValue || 0),
        totalSoldQty: Number(summary.totalSoldQty || 0),
        totalSoldAmount: Number(summary.totalSoldAmount || 0),
        totalSoldProfit: Number(summary.totalSoldProfit || 0),
        currentBalanceQty: Number(summary.currentBalanceQty || 0),
        currentBalanceValue: Number(summary.currentBalanceValue || 0),
      },
    });
  } catch (error) {
    logger.error("Raw Material Summary Error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch raw material summary" });
  }
};

exports.getRawMaterialHistory = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const isAll = `${req.params.id || ""}`.trim().toUpperCase() === "ALL";

    let material = null;
    let materialFilter = null;
    const allMaterialsMap = new Map();

    if (isAll) {
      const allMaterials = await RawMaterial.find({
        shop: req.shopId,
        isDeleted: { $ne: true },
      }).lean();

      allMaterials.forEach((m) => allMaterialsMap.set(String(m._id), m));
      const allIds = allMaterials.map((m) => m._id);

      const totalBalance = allMaterials.reduce((sum, m) => sum + Number(m.currentBalanceQty || 0), 0);
      const totalOpening = allMaterials.reduce((sum, m) => sum + Number(m.openingQty || 0), 0);

      material = {
        _id: "ALL",
        name: "Sabhi Chadra / All Materials (सभी सामान)",
        code: "ALL",
        unitLabel: "PCS",
        currentBalanceQty: totalBalance,
        openingQty: totalOpening,
        currentRate: 0,
      };
      materialFilter = { $in: allIds };
    } else {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid raw material ID" });
      }

      material = await RawMaterial.findOne({
        _id: req.params.id,
        shop: req.shopId,
        isDeleted: { $ne: true },
      }).lean();

      if (!material) {
        return res.status(404).json({ success: false, message: "Raw material not found" });
      }

      allMaterialsMap.set(String(material._id), material);
      materialFilter = material._id;
    }

    const [purchases, dailyWorks, directSales] = await Promise.all([
      RawMaterialPurchase.find({
        ...buildMovementMatch(req),
        "items.rawMaterial": materialFilter,
      })
        .sort({ purchaseDate: -1, createdAt: -1 })
        .populate("distributor", "name phone shopName")
        .populate("createdBy", "email role pFname pLname")
        .populate("approvedBy", "email role pFname pLname")
        .lean(),
      StaffDailyWork.find({
        ...buildMovementMatch(req),
        factoryProduct: { $ne: null },
        attendanceStatus: { $ne: "ABSENT" },
        unitsCompleted: { $gt: 0 },
      })
        .sort({ entryDate: -1, createdAt: -1 })
        .select("entryDate staff factoryProduct factoryProductName unitsCompleted unit createdBy")
        .populate("staff", "name phone workType")
        .populate("createdBy", "email role pFname pLname")
        .populate("factoryProduct", "name unitLabel standardWasteQtyPerUnit standardWasteUnitLabel standardWasteValuePerUnit standardMaterialLines")
        .lean(),
      RawMaterialSale.find({
        ...buildMovementMatch(req),
        rawMaterial: materialFilter,
      })
        .sort({ saleDate: -1, createdAt: -1 })
        .populate("createdBy", "email role pFname pLname")
        .lean(),
    ]);

    const history = [];
    for (const purchase of purchases || []) {
      for (const item of purchase?.items || []) {
        const itemMatId = `${item?.rawMaterial || ""}`;
        if (isAll) {
          if (!allMaterialsMap.has(itemMatId)) {
            continue;
          }
        } else {
          if (itemMatId !== `${material._id}`) {
            continue;
          }
        }
        const refMat = allMaterialsMap.get(itemMatId) || material;

        history.push({
          purchaseId: purchase._id,
          invoiceNo: purchase.invoiceNo || "",
          purchaseDate: purchase.purchaseDate,
          distributor: purchase.distributor || null,
          status: purchase.status,
          materialId: refMat._id,
          materialName: refMat.name || "",
          materialCode: refMat.code || "",
          orderedQty: Number(item?.orderedQty || 0),
          receivedQty: Number(item?.receivedQty || 0),
          sizeLabel: item?.sizeLabel || "",
          colorLabel: item?.colorLabel || "",
          rate: Number(item?.rate || 0),
          totalAmount: Number(item?.totalAmount || 0),
          unitLabel: item?.unitLabel || refMat.unitLabel || "PCS",
          note: item?.note || purchase?.note || "",
          createdBy: purchase.createdBy || null,
          approvedAt: purchase.approvedAt || null,
          approvedBy: purchase.approvedBy || null,
        });
      }
    }

    const usageHistory = [];
    for (const row of dailyWorks || []) {
      const unitsCompleted = Number(row?.unitsCompleted || 0);
      if (unitsCompleted <= 0) {
        continue;
      }

      for (const line of row?.factoryProduct?.standardMaterialLines || []) {
        const lineMatId = `${line?.rawMaterial || ""}`;
        if (isAll) {
          if (!allMaterialsMap.has(lineMatId)) {
            continue;
          }
        } else {
          if (lineMatId !== `${material._id}`) {
            continue;
          }
        }
        const refMat = allMaterialsMap.get(lineMatId) || material;

        const usedQty = Number(line?.qtyPerUnit || 0) * unitsCompleted;
        if (usedQty <= 0) {
          continue;
        }

        usageHistory.push({
          entryDate: row.entryDate,
          staff: row.staff || null,
          materialId: refMat._id,
          materialName: refMat.name || "",
          materialCode: refMat.code || "",
          factoryProductName: row.factoryProductName || row?.factoryProduct?.name || "",
          unitsCompleted,
          usedQty,
          unitLabel: line?.unitLabel || refMat.unitLabel || "PCS",
          rate: Number(line?.rate || 0),
          totalValue: usedQty * Number(line?.rate || 0),
          wasteQty:
            Number(row?.factoryProduct?.standardWasteQtyPerUnit || 0) * unitsCompleted,
          wasteUnitLabel: row?.factoryProduct?.standardWasteUnitLabel || "KG",
          wasteValue:
            Number(row?.factoryProduct?.standardWasteValuePerUnit || 0) * unitsCompleted,
          createdBy: row.createdBy || null,
        });
      }
    }

    const summary = history.reduce((acc, row) => {
      acc.purchaseCount += 1;
      acc.totalOrderedQty += Number(row.orderedQty || 0);
      acc.totalReceivedQty += Number(row.receivedQty || 0);
      acc.totalValue += Number(row.totalAmount || 0);
      if (row.rate > 0) {
        acc.lastRate = acc.lastRate || row.rate;
        acc.highestRate = Math.max(acc.highestRate, row.rate);
        acc.lowestRate = acc.lowestRate === 0 ? row.rate : Math.min(acc.lowestRate, row.rate);
      }
      return acc;
    }, {
      purchaseCount: 0,
      totalOrderedQty: 0,
      totalReceivedQty: 0,
      totalValue: 0,
      lastRate: 0,
      highestRate: 0,
      lowestRate: 0,
    });

    const averageRate = summary.totalReceivedQty > 0
      ? summary.totalValue / summary.totalReceivedQty
      : 0;

    const usageSummary = usageHistory.reduce((acc, row) => {
      acc.usageCount += 1;
      acc.totalUsedQty += Number(row.usedQty || 0);
      acc.totalUsedValue += Number(row.totalValue || 0);
      acc.totalWasteQty += Number(row.wasteQty || 0);
      acc.totalWasteValue += Number(row.wasteValue || 0);
      return acc;
    }, {
      usageCount: 0,
      totalUsedQty: 0,
      totalUsedValue: 0,
      totalWasteQty: 0,
      totalWasteValue: 0,
    });

    // ── Unified Chronological Ledger / Passbook ──
    const ledgerEvents = [];
    const openingQty = Number(material.openingQty || 0);

    // 1. Initial Opening Stock (if defined)
    if (isAll) {
      for (const m of allMaterialsMap.values()) {
        const oQty = Number(m.openingQty || 0);
        if (oQty > 0) {
          ledgerEvents.push({
            date: m.createdAt,
            type: "OPENING",
            source: "OPENING",
            refNo: `OPENING-${m.code || "STOCK"}`,
            partyOrWorker: "Opening Balance",
            description: `Initial stock: ${m.name}`,
            materialId: m._id,
            materialName: m.name || "",
            materialCode: m.code || "",
            productName: "",
            unitsProduced: 0,
            qtyIn: oQty,
            qtyOut: 0,
            rate: Number(m.currentRate || 0),
            totalAmount: oQty * Number(m.currentRate || 0),
            wasteQty: 0,
            unitLabel: m.unitLabel || "PCS",
            timestamp: new Date(m.createdAt).getTime(),
            sortOrder: 0,
          });
        }
      }
    } else if (openingQty > 0) {
      ledgerEvents.push({
        date: material.createdAt,
        type: "OPENING",
        source: "OPENING",
        refNo: "OPENING-STOCK",
        partyOrWorker: "Opening Balance",
        description: "Initial physical stock balance recorded",
        materialId: material._id,
        materialName: material.name || "",
        materialCode: material.code || "",
        productName: "",
        unitsProduced: 0,
        qtyIn: openingQty,
        qtyOut: 0,
        rate: Number(material.currentRate || 0),
        totalAmount: openingQty * Number(material.currentRate || 0),
        wasteQty: 0,
        unitLabel: material.unitLabel || "PCS",
        timestamp: new Date(material.createdAt).getTime(),
        sortOrder: 0,
      });
    }

    // 2. Inward entries (Purchases)
    for (const row of history) {
      const pDate = row.purchaseDate || row.approvedAt || row.createdAt;
      ledgerEvents.push({
        date: pDate,
        type: "INWARD",
        source: "PURCHASE",
        refNo: row.invoiceNo || "-",
        partyOrWorker: row.distributor?.name || "Supplier",
        description: isAll ? `${row.materialName} — Invoice #${row.invoiceNo || "-"}` : `Purchased via Invoice #${row.invoiceNo || "-"}`,
        materialId: row.materialId,
        materialName: row.materialName,
        materialCode: row.materialCode,
        productName: "",
        unitsProduced: 0,
        qtyIn: Number(row.receivedQty || 0),
        qtyOut: 0,
        rate: Number(row.rate || 0),
        totalAmount: Number(row.totalAmount || 0),
        wasteQty: 0,
        unitLabel: row.unitLabel || material.unitLabel || "PCS",
        timestamp: new Date(pDate).getTime(),
        sortOrder: 1,
      });
    }

    // 3. Outward entries (Production Daily Works)
    for (const row of usageHistory) {
      ledgerEvents.push({
        date: row.entryDate,
        type: "OUTWARD",
        source: "PRODUCTION",
        refNo: row.factoryProductName || "Factory Work",
        partyOrWorker: row.staff?.name || "Worker",
        description: isAll ? `${row.materialName} — Used in ${row.unitsCompleted} Pcs ${row.factoryProductName || "Item"}` : `Used in ${row.unitsCompleted} Pcs ${row.factoryProductName || "Item"}`,
        materialId: row.materialId,
        materialName: row.materialName,
        materialCode: row.materialCode,
        productName: row.factoryProductName || "",
        unitsProduced: Number(row.unitsCompleted || 0),
        qtyIn: 0,
        qtyOut: Number(row.usedQty || 0),
        rate: Number(row.rate || 0),
        totalAmount: Number(row.totalValue || 0),
        wasteQty: Number(row.wasteQty || 0),
        wasteUnitLabel: row.wasteUnitLabel || "KG",
        unitLabel: row.unitLabel || material.unitLabel || "PCS",
        timestamp: new Date(row.entryDate).getTime(),
        sortOrder: 2,
      });
    }

    // 4. Outward entries (Direct Raw Material / Chadra Sales)
    let totalDirectSoldQty = 0;
    let totalDirectSoldValue = 0;
    for (const sale of directSales || []) {
      const sMatId = `${sale?.rawMaterial || ""}`;
      if (isAll && !allMaterialsMap.has(sMatId)) continue;
      if (!isAll && sMatId !== `${material._id}`) continue;
      const qty = Number(sale.quantity || 0);
      if (qty <= 0) continue;
      totalDirectSoldQty += qty;
      totalDirectSoldValue += Number(sale.totalAmount || 0);
      const sDate = sale.saleDate || sale.createdAt;
      ledgerEvents.push({
        date: sDate,
        type: "OUTWARD",
        source: "DIRECT_SALE",
        refNo: `SALE-${sale.paymentMethod || "CASH"}`,
        partyOrWorker: sale.customerName || "Direct Customer",
        description: isAll
          ? `${sale.materialName} — Direct Sale (${qty} ${sale.unitLabel || "PCS"} @ ₹${Number(sale.sellRate || 0)})`
          : `Direct Sale @ ₹${Number(sale.sellRate || 0)}/${sale.unitLabel || "PCS"} (Cost ₹${Number(sale.costRate || 0)})`,
        materialId: sale.rawMaterial,
        materialName: sale.materialName || "",
        materialCode: sale.materialCode || "",
        productName: "Direct Sale",
        unitsProduced: 0,
        qtyIn: 0,
        qtyOut: qty,
        rate: Number(sale.sellRate || 0),
        costRate: Number(sale.costRate || 0),
        totalAmount: Number(sale.totalAmount || 0),
        profitAmount: Number(sale.profitAmount || 0),
        wasteQty: 0,
        unitLabel: sale.unitLabel || material.unitLabel || "PCS",
        timestamp: new Date(sDate).getTime(),
        sortOrder: 3,
      });
    }

    // Sort ascending by date to compute accurate running balance
    ledgerEvents.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      return (a.sortOrder || 0) - (b.sortOrder || 0);
    });

    let runningBal = 0;
    for (const ev of ledgerEvents) {
      runningBal += (ev.qtyIn - ev.qtyOut);
      ev.runningBalance = Number(runningBal.toFixed(2));
    }

    // Newest first for passbook view
    const ledger = [...ledgerEvents].reverse();
    const currentBalance = Number(runningBal.toFixed(2));
    const totalInward = Number((summary.totalReceivedQty + openingQty).toFixed(2));
    const totalOutward = Number((usageSummary.totalUsedQty + totalDirectSoldQty).toFixed(2));
    const effectiveRate = Number(material.currentRate || summary.lastRate || averageRate || 0);
    const stockValue = isAll
      ? Number(Array.from(allMaterialsMap.values()).reduce((sum, m) => sum + (Number(m.currentBalanceQty || 0) * Number(m.currentRate || 0)), 0).toFixed(2))
      : Number((currentBalance * effectiveRate).toFixed(2));

    return res.json({
      success: true,
      material,
      history,
      usageHistory,
      ledger,
      passbookSummary: {
        openingQty,
        totalInward,
        totalOutward,
        currentBalance,
        effectiveRate,
        stockValue,
        totalPurchasesCount: summary.purchaseCount,
        totalUsagesCount: usageSummary.usageCount,
        totalDirectSoldQty: Number(totalDirectSoldQty.toFixed(2)),
        totalDirectSoldValue: Number(totalDirectSoldValue.toFixed(2)),
        wasteQty: usageSummary.totalWasteQty,
        lastRate: summary.lastRate,
        averageRate,
      },
      summary: {
        ...summary,
        averageRate,
      },
      usageSummary,
    });
  } catch (error) {
    logger.error("Raw Material History Error:", error);
    return res.status(500).json({ success: false, message: "Failed to load raw material history" });
  }
};

exports.updateRawMaterial = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    if (!MANAGER_AND_ABOVE.includes(`${req.user?.role || ""}`)) {
      return res.status(403).json({ success: false, message: "You do not have permission to update materials" });
    }

    const material = await RawMaterial.findOne({
      _id: req.params.id,
      shop: req.shopId,
      isDeleted: { $ne: true },
    });

    if (!material) {
      return res.status(404).json({ success: false, message: "Raw material not found" });
    }

    material.name = `${req.body?.name || material.name || ""}`.trim();
    material.code = `${req.body?.code ?? material.code ?? ""}`.trim();
    material.unitLabel = `${req.body?.unitLabel || material.unitLabel || "PCS"}`.trim().toUpperCase();
    material.sizeLabel = `${req.body?.sizeLabel ?? material.sizeLabel ?? ""}`.trim();
    material.colorLabel = `${req.body?.colorLabel ?? material.colorLabel ?? ""}`.trim();
    material.openingQty = Number(req.body?.openingQty ?? material.openingQty ?? 0);
    material.packPrice = Number(req.body?.packPrice ?? material.packPrice ?? 0);
    material.pcsPerPack = Number(req.body?.pcsPerPack ?? material.pcsPerPack ?? 0);
    material.currentRate = Number(req.body?.currentRate ?? material.currentRate ?? 0);
    material.supplierName = "";
    material.note = `${req.body?.note ?? material.note ?? ""}`.trim();
    material.active = req.body?.active !== undefined ? !!req.body.active : material.active;
    material.updatedBy = req.user._id;

    if (!material.name) {
      return res.status(400).json({ success: false, message: "Material name is required" });
    }

    if (!Number.isFinite(material.currentRate) || material.currentRate < 0) {
      return res.status(400).json({ success: false, message: "Current rate must be 0 or greater" });
    }

    const existingMaterial = await RawMaterial.findOne({
      _id: { $ne: material._id },
      shop: req.shopId,
      isDeleted: { $ne: true },
      name: new RegExp(`^${escapeRegex(material.name)}$`, "i"),
      sizeLabel: new RegExp(`^${escapeRegex(material.sizeLabel || "")}$`, "i"),
      colorLabel: new RegExp(`^${escapeRegex(material.colorLabel || "")}$`, "i"),
    }).select("_id");
    if (existingMaterial) {
      return res.status(409).json({ success: false, message: "Raw material with same name, size and color already exists" });
    }

    await material.save();

    return res.json({ success: true, message: "Raw material updated", material });
  } catch (error) {
    logger.error("Update Raw Material Error:", error);
    return res.status(500).json({ success: false, message: "Failed to update raw material" });
  }
};

exports.deleteRawMaterial = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    if (!MANAGER_AND_ABOVE.includes(`${req.user?.role || ""}`)) {
      return res.status(403).json({ success: false, message: "You do not have permission to delete materials" });
    }

    const material = await RawMaterial.findOneAndUpdate(
      { _id: req.params.id, shop: req.shopId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, updatedBy: req.user._id } },
      { new: true },
    );

    if (!material) {
      return res.status(404).json({ success: false, message: "Raw material not found" });
    }

    return res.json({ success: true, message: "Raw material deleted" });
  } catch (error) {
    logger.error("Delete Raw Material Error:", error);
    return res.status(500).json({ success: false, message: "Failed to delete raw material" });
  }
};

exports.getRawMaterialSales = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const filter = {
      shop: req.shopId,
      isDeleted: { $ne: true },
    };

    if (STAFF_ONLY_FILTER(req)) {
      filter.createdBy = req.user._id;
    }

    if (req.query?.rawMaterial && mongoose.Types.ObjectId.isValid(`${req.query.rawMaterial}`)) {
      filter.rawMaterial = new mongoose.Types.ObjectId(`${req.query.rawMaterial}`);
    }

    const sales = await RawMaterialSale.find(filter)
      .sort({ saleDate: -1, createdAt: -1 })
      .populate("rawMaterial", "name code unitLabel currentRate packPrice pcsPerPack")
      .populate("createdBy", "email role pFname pLname")
      .lean();

    const materialIds = Array.from(new Set(sales.map((s) => String(s.rawMaterial?._id || s.rawMaterial)).filter(Boolean)));
    let currentStockMap = new Map();
    if (materialIds.length) {
      const mats = await RawMaterial.find({ _id: { $in: materialIds }, shop: req.shopId, isDeleted: { $ne: true } }).lean();
      const withMetrics = await attachStockMetrics(req, mats);
      withMetrics.forEach((m) => currentStockMap.set(String(m._id), Number(m.currentBalanceQty || 0)));
    }

    const enrichedSales = sales.map((s) => {
      const matId = String(s.rawMaterial?._id || s.rawMaterial || "");
      return {
        ...s,
        liveCurrentBalanceQty: currentStockMap.has(matId) ? currentStockMap.get(matId) : s.remainingStockSnapshot,
      };
    });

    const totals = enrichedSales.reduce((acc, s) => {
      acc.count += 1;
      acc.totalQty += Number(s.quantity || 0);
      acc.totalCost += Number(s.totalCost || 0);
      acc.totalAmount += Number(s.totalAmount || 0);
      acc.totalProfit += Number(s.profitAmount || 0);
      return acc;
    }, { count: 0, totalQty: 0, totalCost: 0, totalAmount: 0, totalProfit: 0 });

    return res.json({
      success: true,
      sales: enrichedSales,
      totals,
    });
  } catch (error) {
    logger.error("Get Raw Material Sales Error:", error);
    return res.status(500).json({ success: false, message: "Failed to load direct sales" });
  }
};

exports.createRawMaterialSale = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    const rawMaterialId = `${req.body?.rawMaterialId || req.body?.rawMaterial || ""}`.trim();
    if (!mongoose.Types.ObjectId.isValid(rawMaterialId)) {
      return res.status(400).json({ success: false, message: "Please select a valid raw material" });
    }

    const material = await RawMaterial.findOne({
      _id: rawMaterialId,
      shop: req.shopId,
      isDeleted: { $ne: true },
    }).lean();

    if (!material) {
      return res.status(404).json({ success: false, message: "Raw material not found" });
    }

    const quantity = Number(req.body?.quantity || 0);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return res.status(400).json({ success: false, message: "Sale quantity must be greater than 0" });
    }

    const saleDate = toIstSaleDate(req.body?.saleDate);
    if (!saleDate) {
      return res.status(400).json({ success: false, message: "Invalid sale date" });
    }

    const [materialWithMetrics] = await attachStockMetrics(req, [material]);
    const availableStock = Number(materialWithMetrics?.currentBalanceQty || 0);
    if (quantity > availableStock + 0.0001) {
      return res.status(400).json({
        success: false,
        message: `${material.name} ka stock kam hai. Available ${Number(availableStock.toFixed(2))} ${material.unitLabel || "PCS"}, aap ${quantity} bech rahe hain.`,
      });
    }

    const unitLabel = `${material.unitLabel || "PCS"}`.toUpperCase();
    const isPackUnit = ["BAG", "SET", "PACKET", "PKT", "BOX"].includes(unitLabel) && Number(material.pcsPerPack || 0) > 0;
    const defaultCostRate = isPackUnit && Number(material.packPrice || 0) > 0
      ? Number(material.packPrice)
      : isPackUnit
        ? Number(material.currentRate || 0) * Number(material.pcsPerPack || 1)
        : Number(material.currentRate || 0);

    const costRate = req.body?.costRate !== undefined && req.body?.costRate !== ""
      ? Number(req.body.costRate)
      : defaultCostRate;
    const sellRate = Number(req.body?.sellRate ?? req.body?.rate ?? 0);

    if (!Number.isFinite(costRate) || costRate < 0 || !Number.isFinite(sellRate) || sellRate < 0) {
      return res.status(400).json({ success: false, message: "Cost price and sell price must be 0 or greater" });
    }

    const totalCost = Number((quantity * costRate).toFixed(2));
    const totalAmount = Number((quantity * sellRate).toFixed(2));
    const profitAmount = Number((totalAmount - totalCost).toFixed(2));
    const remainingStockSnapshot = Number(Math.max(0, availableStock - quantity).toFixed(2));

    const allowedMethods = ["CASH", "UPI", "ONLINE", "BANK", "CARD", "DUE"];
    const reqMethod = `${req.body?.paymentMethod || "CASH"}`.trim().toUpperCase();
    const paymentMethod = allowedMethods.includes(reqMethod) ? reqMethod : "CASH";

    const sale = await RawMaterialSale.create({
      shop: req.shopId,
      rawMaterial: material._id,
      materialName: material.name,
      materialCode: material.code || "",
      unitLabel,
      saleDate,
      quantity,
      costRate,
      totalCost,
      sellRate,
      totalAmount,
      profitAmount,
      remainingStockSnapshot,
      paymentMethod,
      customerName: `${req.body?.customerName || ""}`.trim(),
      customerPhone: `${req.body?.customerPhone || ""}`.trim(),
      note: `${req.body?.note || ""}`.trim(),
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: `${material.name} direct sale recorded! Stock remaining: ${remainingStockSnapshot} ${unitLabel}`,
      sale,
      remainingBalanceQty: remainingStockSnapshot,
    });
  } catch (error) {
    logger.error("Create Raw Material Sale Error:", error);
    return res.status(500).json({ success: false, message: "Failed to record direct sale" });
  }
};

exports.deleteRawMaterialSale = async (req, res) => {
  try {
    if (!req.shopId) {
      return res.status(400).json({ success: false, message: "Please select a shop first" });
    }

    if (!MANAGER_AND_ABOVE.includes(`${req.user?.role || ""}`)) {
      return res.status(403).json({ success: false, message: "You do not have permission to delete direct sales" });
    }

    const sale = await RawMaterialSale.findOneAndUpdate(
      { _id: req.params.saleId, shop: req.shopId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, updatedBy: req.user._id } },
      { new: true },
    );

    if (!sale) {
      return res.status(404).json({ success: false, message: "Direct sale entry not found" });
    }

    return res.json({ success: true, message: "Direct sale deleted and stock restored" });
  } catch (error) {
    logger.error("Delete Raw Material Sale Error:", error);
    return res.status(500).json({ success: false, message: "Failed to delete direct sale" });
  }
};
