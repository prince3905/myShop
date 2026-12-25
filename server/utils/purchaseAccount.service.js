const Purchase = require("../models/Purchase");
const RawMaterialPurchase = require("../models/RawMaterialPurchase");
const PurchaseReturn = require("../models/PurchaseReturn");
const DistributorLedger = require("../models/DistributorLedger");

const PAYMENT_METHODS = new Set(["CASH", "BANK", "ONLINE", "UPI", "CARD", "CHEQUE"]);

const roundAmount = (value) => Number(Number(value || 0).toFixed(2));

const normalizePaymentMethod = (value) => {
  const normalized = `${value || ""}`.trim().toUpperCase();
  return PAYMENT_METHODS.has(normalized) ? normalized : "CASH";
};

async function syncDistributorPurchaseSnapshots({ distributorId, shopId } = {}) {
  if (!distributorId) {
    return [];
  }

  const purchaseQuery = {
    distributor: distributorId,
    status: "CONFIRMED",
  };
  const rawMaterialQuery = {
    distributor: distributorId,
    status: "APPROVED",
    isDeleted: { $ne: true },
  };
  if (shopId) {
    purchaseQuery.shop = shopId;
    rawMaterialQuery.shop = shopId;
  }

  const [purchases, rawMaterialPurchases] = await Promise.all([
    Purchase.find(purchaseQuery).sort({ confirmedAt: 1, purchaseDate: 1, createdAt: 1, _id: 1 }),
    RawMaterialPurchase.find(rawMaterialQuery).sort({ approvedAt: 1, purchaseDate: 1, createdAt: 1, _id: 1 }),
  ]);

  if (!purchases.length && !rawMaterialPurchases.length) {
    return [];
  }

  const effectiveShopId = shopId || purchases[0]?.shop || rawMaterialPurchases[0]?.shop;
  const purchaseIds = purchases.map((purchase) => purchase._id);

  const [approvedReturns, allLedgers] = await Promise.all([
    purchaseIds.length
      ? PurchaseReturn.find({
          purchase: { $in: purchaseIds },
          status: "APPROVED",
          ...(effectiveShopId ? { shop: effectiveShopId } : {}),
        })
          .select("_id purchase totalAmount")
          .lean()
      : Promise.resolve([]),
    DistributorLedger.find({
      distributor: distributorId,
      isDeleted: { $ne: true },
      ...(effectiveShopId ? { shop: effectiveShopId } : {}),
    })
      .sort({ transactionDate: 1, createdAt: 1, _id: 1 })
      .select("_id type amount paymentMethod note transactionDate createdAt referenceId"),
  ]);

  const returnMap = new Map();
  const approvedReturnIds = new Set();
  for (const ret of approvedReturns || []) {
    approvedReturnIds.add(`${ret._id}`);
    const pId = `${ret.purchase}`;
    returnMap.set(pId, roundAmount((returnMap.get(pId) || 0) + Number(ret.totalAmount || 0)));
  }

  // Map invoice ledger transactionDate so invoice chronological order aligns with ledger running balance
  const ledgerDateByRefId = new Map();
  for (const ledger of allLedgers) {
    if (ledger.type === "purchase" && ledger.referenceId) {
      const refKey = `${ledger.referenceId}`;
      if (!ledgerDateByRefId.has(refKey)) {
        ledgerDateByRefId.set(refKey, ledger.transactionDate || ledger.createdAt || new Date());
      }
    }
  }

  const invoiceStates = [];
  for (const purchase of purchases) {
    const returnedAmount = roundAmount(returnMap.get(`${purchase._id}`) || 0);
    const sortDate = new Date(
      ledgerDateByRefId.get(`${purchase._id}`)
      || purchase.confirmedAt
      || purchase.purchaseDate
      || purchase.createdAt
      || Date.now(),
    );
    invoiceStates.push({
      kind: "PURCHASE",
      doc: purchase,
      id: `${purchase._id}`,
      sortDate: sortDate.getTime(),
      createdAt: new Date(purchase.createdAt || sortDate).getTime(),
      returnedAmount,
      netPayable: roundAmount(Math.max(0, Number(purchase.grandTotal || 0) - returnedAmount)),
      paidAmount: 0,
      paymentHistory: [],
    });
  }

  for (const rmPurchase of rawMaterialPurchases) {
    const sortDate = new Date(
      ledgerDateByRefId.get(`${rmPurchase._id}`)
      || rmPurchase.approvedAt
      || rmPurchase.purchaseDate
      || rmPurchase.createdAt
      || Date.now(),
    );
    invoiceStates.push({
      kind: "RAW_MATERIAL_PURCHASE",
      doc: rmPurchase,
      id: `${rmPurchase._id}`,
      sortDate: sortDate.getTime(),
      createdAt: new Date(rmPurchase.createdAt || sortDate).getTime(),
      returnedAmount: 0,
      netPayable: roundAmount(Math.max(0, Number(rmPurchase.subtotal || 0))),
      paidAmount: 0,
      paymentHistory: [],
    });
  }

  const invoiceStateMap = new Map(invoiceStates.map((entry) => [entry.id, entry]));

  // Include unlinked manual debit charges (e.g., opening balance, loading/labour charges) in FIFO obligation order
  const manualCharges = [];
  const creditLedgers = [];

  for (const ledger of allLedgers) {
    const amount = Number(ledger.amount || 0);
    const refId = ledger.referenceId ? `${ledger.referenceId}` : "";
    const ts = new Date(ledger.transactionDate || ledger.createdAt || Date.now()).getTime();
    const createdTs = new Date(ledger.createdAt || ts).getTime();

    if (ledger.type === "opening" && amount > 0) {
      manualCharges.push({
        kind: "MANUAL_CHARGE",
        id: `${ledger._id}`,
        sortDate: ts,
        createdAt: createdTs,
        netPayable: roundAmount(amount),
        paidAmount: 0,
      });
    } else if (ledger.type === "purchase" && amount > 0 && (!refId || !invoiceStateMap.has(refId))) {
      manualCharges.push({
        kind: "MANUAL_CHARGE",
        id: `${ledger._id}`,
        sortDate: ts,
        createdAt: createdTs,
        netPayable: roundAmount(amount),
        paidAmount: 0,
      });
    } else if (ledger.type === "adjustment" && amount > 0) {
      manualCharges.push({
        kind: "MANUAL_CHARGE",
        id: `${ledger._id}`,
        sortDate: ts,
        createdAt: createdTs,
        netPayable: roundAmount(amount),
        paidAmount: 0,
      });
    } else if (ledger.type === "payment" && amount > 0) {
      creditLedgers.push(ledger);
    } else if (ledger.type === "adjustment" && amount < 0) {
      creditLedgers.push({
        _id: ledger._id,
        type: "adjustment",
        amount: Math.abs(amount),
        paymentMethod: "CASH",
        note: ledger.note || "",
        transactionDate: ledger.transactionDate,
        createdAt: ledger.createdAt,
        referenceId: null,
      });
    } else if (ledger.type === "purchase_return" && amount > 0 && (!refId || !approvedReturnIds.has(refId))) {
      creditLedgers.push({
        _id: ledger._id,
        type: "purchase_return",
        amount,
        paymentMethod: "CASH",
        note: ledger.note || "",
        transactionDate: ledger.transactionDate,
        createdAt: ledger.createdAt,
        referenceId: null,
      });
    }
  }

  const obligationList = [...invoiceStates, ...manualCharges].sort((a, b) => {
    if (a.sortDate !== b.sortDate) return a.sortDate - b.sortDate;
    if (a.kind !== b.kind) {
      if (a.kind !== "MANUAL_CHARGE" && b.kind === "MANUAL_CHARGE") return -1;
      if (a.kind === "MANUAL_CHARGE" && b.kind !== "MANUAL_CHARGE") return 1;
    }
    return a.createdAt - b.createdAt;
  });

  const appendPayment = (targetState, amountToApply, ledger) => {
    const safeAmount = roundAmount(amountToApply);
    if (!targetState || safeAmount <= 0) return 0;

    const allowed = roundAmount(Math.max(0, targetState.netPayable - targetState.paidAmount));
    if (allowed <= 0) return 0;

    const applied = roundAmount(Math.min(allowed, safeAmount));
    if (applied <= 0) return 0;

    targetState.paidAmount = roundAmount(targetState.paidAmount + applied);
    if (targetState.kind !== "MANUAL_CHARGE" && ledger) {
      targetState.paymentHistory.push({
        ledgerId: ledger._id,
        amount: applied,
        paymentMethod: normalizePaymentMethod(ledger.paymentMethod),
        note: ledger.note || "",
        collectedAt: ledger.transactionDate || ledger.createdAt || new Date(),
      });
    }
    return applied;
  };

  const overflowQueue = [];

  // Pass 1: Apply invoice-linked payments strictly to their referenced invoice first
  for (const ledger of creditLedgers) {
    let remaining = roundAmount(ledger.amount || 0);
    if (remaining <= 0) continue;

    if (ledger.referenceId) {
      const referencedState = invoiceStateMap.get(`${ledger.referenceId}`);
      if (!referencedState) {
        // Payment references a cancelled/archived invoice outside active invoices
        continue;
      }
      const applied = appendPayment(referencedState, remaining, ledger);
      remaining = roundAmount(remaining - applied);
      if (remaining > 0) {
        overflowQueue.push({ ledger, remaining });
      }
    } else {
      overflowQueue.push({ ledger, remaining });
    }
  }

  // Pass 2: Allocate unlinked payments (and any referenced excess) chronologically across unpaid invoices & manual charges
  for (const entry of overflowQueue) {
    let remaining = roundAmount(entry.remaining);
    for (const state of obligationList) {
      if (remaining <= 0) break;
      const applied = appendPayment(state, remaining, entry.ledger);
      remaining = roundAmount(remaining - applied);
    }
  }

  // Persist updated snapshots for Stock Purchases
  for (const state of invoiceStates) {
    if (state.kind === "PURCHASE") {
      state.doc.paidAmount = roundAmount(state.paidAmount);
      state.doc.returnedAmount = roundAmount(state.returnedAmount);
      state.doc.dueAmount = roundAmount(
        Math.max(0, Number(state.netPayable || 0) - Number(state.paidAmount || 0)),
      );
      if (state.doc.paidAmount > 0 && state.paymentHistory.length > 0) {
        const lastPayment = state.paymentHistory[state.paymentHistory.length - 1];
        state.doc.paymentMethod = normalizePaymentMethod(
          lastPayment?.paymentMethod || state.doc.paymentMethod,
        );
      }
      state.doc.paymentHistory = state.paymentHistory;
      await state.doc.save();
    } else if (state.kind === "RAW_MATERIAL_PURCHASE") {
      const nextPaid = roundAmount(state.paidAmount);
      const nextDue = roundAmount(Math.max(0, Number(state.netPayable || 0) - nextPaid));
      let nextMethod = state.doc.paymentMethod;
      if (nextPaid > 0 && state.paymentHistory.length > 0) {
        const lastPayment = state.paymentHistory[state.paymentHistory.length - 1];
        nextMethod = normalizePaymentMethod(lastPayment?.paymentMethod || nextMethod);
      }
      const changed = (
        roundAmount(state.doc.paidAmount) !== nextPaid
        || roundAmount(state.doc.dueAmount) !== nextDue
        || `${state.doc.paymentMethod || ""}` !== `${nextMethod || ""}`
      );
      if (changed) {
        state.doc.paidAmount = nextPaid;
        state.doc.dueAmount = nextDue;
        state.doc.paymentMethod = nextMethod;
        await state.doc.save();
      }
    }
  }

  return purchases;
}

async function syncPurchaseSnapshot({ purchaseId, shopId } = {}) {
  if (!purchaseId) {
    return null;
  }

  const query = { _id: purchaseId };
  if (shopId) {
    query.shop = shopId;
  }

  let purchase = await Purchase.findOne(query).select("_id distributor shop status");
  if (purchase) {
    if (purchase.status === "CONFIRMED") {
      await syncDistributorPurchaseSnapshots({
        distributorId: purchase.distributor,
        shopId: shopId || purchase.shop,
      });
    }
    return Purchase.findById(purchase._id);
  }

  const rmPurchase = await RawMaterialPurchase.findOne({ ...query, isDeleted: { $ne: true } })
    .select("_id distributor shop status");
  if (rmPurchase) {
    if (rmPurchase.status === "APPROVED") {
      await syncDistributorPurchaseSnapshots({
        distributorId: rmPurchase.distributor,
        shopId: shopId || rmPurchase.shop,
      });
    }
    return RawMaterialPurchase.findById(rmPurchase._id);
  }

  return null;
}

module.exports = {
  syncPurchaseSnapshot,
  syncDistributorPurchaseSnapshots,
  roundAmount,
};
