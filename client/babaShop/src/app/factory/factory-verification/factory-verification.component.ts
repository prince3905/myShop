import { Component, OnInit } from "@angular/core";
import { MatSnackBar } from "@angular/material/snack-bar";
import { AuthService } from "app/shared/services/auth.service";
import { ShopService } from "app/shared/services/shop.service";
import { StaffDailyWorkService } from "app/shared/services/staff-daily-work.service";

@Component({
  selector: "app-factory-verification",
  templateUrl: "./factory-verification.component.html",
  styleUrls: ["./factory-verification.component.css"],
})
export class FactoryVerificationComponent implements OnInit {
  filters = {
    search: "",
    verificationStatus: "",
    dateFrom: "",
    dateTo: "",
  };

  loading = false;
  actingId: string | null = null;
  rows: any[] = [];
  pushHistoryRows: any[] = [];
  targetShopOptions: any[] = [];
  selectedTargetShopByRow: Record<string, string> = {};
  transportCostByRow: Record<string, number> = {};
  transportNoteByRow: Record<string, string> = {};
  summary = {
    pending: 0,
    approved: 0,
    partial: 0,
    rejected: 0,
  };

  constructor(
    private staffDailyWorkService: StaffDailyWorkService,
    private shopService: ShopService,
    public authService: AuthService,
    private snackBar: MatSnackBar,
  ) {}

  get canViewSensitivePricing(): boolean {
    return this.authService.canViewSensitivePricing();
  }

  get currentShopId(): string {
    return this.authService.getShopId() || "";
  }

  get filteredTargetShopOptions(): any[] {
    return this.targetShopOptions;
  }

  get factoryPendingRows(): any[] {
    return this.rows.filter((row: any) =>
      row?.stockPushStatus !== "PUSHED" &&
      ["APPROVED", "PARTIAL"].includes(`${row?.verificationStatus || ""}`) &&
      Number(row?.verifiedQty || 0) > 0
    );
  }

  get factoryPendingQty(): number {
    return this.factoryPendingRows.reduce((sum: number, row: any) => sum + Number(row?.verifiedQty || 0), 0);
  }

  get readyToPushCount(): number {
    return this.factoryPendingRows.length;
  }

  getVariationLabel(item: any): string {
    if (!item) return "";
    const fp = item?.factoryProduct || item;
    const variation = fp?.shopVariation || item?.shopVariation;

    const sku = item?.factoryProductSku || fp?.code || variation?.sku || "";
    const size = fp?.variationSize || variation?.attributes?.size || "";
    const color = fp?.variationColor || variation?.attributes?.color || "";
    const modelName = fp?.shopModel?.name || variation?.model?.name || "";

    const parts: string[] = [];
    if (modelName && modelName.toUpperCase() !== (fp?.name || "").toUpperCase()) {
      parts.push(modelName);
    }
    if (size) {
      parts.push(size);
    }
    if (color && !["NONE", "NETURAL", "NATURAL"].includes(color.toUpperCase())) {
      parts.push(color);
    }
    if (sku) {
      parts.push(sku);
    }

    return parts.join(" · ");
  }

  get productWiseFactoryPending(): any[] {
    const grouped = new Map<string, any>();

    this.factoryPendingRows.forEach((row: any) => {
      const key = `${row?.factoryProduct?._id || row?.factoryProduct || row?._id}`;
      const varLabel = this.getVariationLabel(row);
      const existing = grouped.get(key) || {
        key,
        productName: row?.factoryProductName || row?.factoryProduct?.name || "-",
        variationLabel: varLabel,
        unit: row?.unit || row?.factoryProduct?.unitLabel || "PCS",
        qty: 0,
        entries: 0,
        lastProductionDate: row?.entryDate || null,
      };

      existing.qty += Number(row?.verifiedQty || 0);
      existing.entries += 1;

      if (!existing.lastProductionDate || new Date(row?.entryDate || 0) > new Date(existing.lastProductionDate || 0)) {
        existing.lastProductionDate = row?.entryDate || existing.lastProductionDate;
      }

      grouped.set(key, existing);
    });

    return Array.from(grouped.values()).sort((a, b) => {
      if (b.qty !== a.qty) {
        return b.qty - a.qty;
      }
      return `${a.productName}`.localeCompare(`${b.productName}`);
    });
  }

  ngOnInit(): void {
    this.loadTargetShops();
    this.loadRows();
    this.loadPushHistory();
  }

  allRows: any[] = [];
  private searchDebounceTimer: any = null;

  loadRows(updateAll: boolean = true): void {
    this.loading = true;
    this.staffDailyWorkService.getDailyWorks({
      ...this.filters,
      dateFrom: this.formatDate(this.filters.dateFrom),
      dateTo: this.formatDate(this.filters.dateTo),
      verificationStatus: this.filters.verificationStatus || "",
    }).subscribe({
      next: (response) => {
        const fetchedRows = (response?.dailyWorks || []).filter(
          (row: any) => !!row?.factoryProduct && Number(row?.unitsCompleted || 0) > 0
        );
        if (updateAll || !this.allRows.length) {
          this.allRows = [...fetchedRows];
        }
        this.rows = fetchedRows;
        this.rows.forEach((row: any) => this.ensureTargetShopSelection(row));
        this.summary = this.buildSummary(this.allRows.length ? this.allRows : this.rows);
        this.loading = false;
      },
      error: (error) => {
        this.loading = false;
        this.snackBar.open(error?.error?.message || "Failed to load verification list", "Close", { duration: 2500 });
      },
    });
  }

  onSearchInput(): void {
    const q = (this.filters.search || "").trim().toLowerCase();
    if (this.allRows && this.allRows.length > 0) {
      if (!q) {
        this.rows = [...this.allRows];
      } else {
        this.rows = this.allRows.filter((row: any) => {
          const pName = (row.factoryProductName || row.factoryProduct?.name || "").toLowerCase();
          const sName = (row.staff?.name || "").toLowerCase();
          const note = (row.note || "").toLowerCase();
          const status = (row.verificationStatus || "").toLowerCase();
          const varLabel = (this.getVariationLabel(row) || "").toLowerCase();
          return pName.includes(q) || sName.includes(q) || note.includes(q) || status.includes(q) || varLabel.includes(q);
        });
      }
    }

    if (this.searchDebounceTimer) {
      clearTimeout(this.searchDebounceTimer);
    }
    this.searchDebounceTimer = setTimeout(() => {
      this.loadRows(false);
    }, 300);
  }

  resetFilters(): void {
    this.filters = {
      search: "",
      verificationStatus: "",
      dateFrom: "",
      dateTo: "",
    };
    this.loadRows();
  }

  showAll(): void {
    this.filters.verificationStatus = "";
    this.loadRows();
  }

  showStatus(status: string): void {
    this.filters.verificationStatus = status;
    this.loadRows();
  }

  approve(row: any): void {
    this.runVerification(row, {
      verificationStatus: "APPROVED",
      verifiedQty: Number(row?.unitsCompleted || 0),
      verificationNote: "",
    });
  }

  partialApprove(row: any): void {
    const defaultQty = Number(row?.unitsCompleted || 0);
    const entered = window.prompt(`Kitna qty approve karna hai? Max ${defaultQty}`, `${defaultQty}`);
    if (entered === null) {
      return;
    }
    const verifiedQty = Number(entered);
    const note = window.prompt("Partial approve note (optional)", row?.verificationNote || "") || "";
    this.runVerification(row, {
      verificationStatus: verifiedQty >= defaultQty ? "APPROVED" : "PARTIAL",
      verifiedQty,
      verificationNote: note,
    });
  }

  reject(row: any): void {
    const note = window.prompt("Reject reason / note", row?.verificationNote || "");
    if (note === null) {
      return;
    }
    this.runVerification(row, {
      verificationStatus: "REJECTED",
      verifiedQty: 0,
      verificationNote: note,
    });
  }

  pushToShop(row: any): void {
    if (!row?._id || this.actingId) {
      return;
    }
    const targetShopId = this.selectedTargetShopByRow[row._id] || "";
    const targetShop = this.targetShopOptions.find((item: any) => item?._id === targetShopId);
    if (!targetShopId) {
      this.snackBar.open("Target shop select karo", "Close", { duration: 2500 });
      return;
    }
    const sourceShopId = this.getRowSourceShopId(row);
    const sourceShop = this.targetShopOptions.find((item: any) => item?._id === sourceShopId);
    const targetLabel = this.getShopLabel(targetShop) !== "-" ? this.getShopLabel(targetShop) : "selected shop";
    const productName = row?.factoryProductName || row?.factoryProduct?.name || "Factory Product";
    const pushQtyLabel = `${row?.verifiedQty || 0} ${row?.unit || "PCS"}`;
    const isCrossShop = !!sourceShopId && targetShopId !== sourceShopId;

    const transportCost = Math.max(0, Number(this.transportCostByRow[row._id] || 0));
    const transportNote = `${this.transportNoteByRow[row._id] || ""}`.trim();
    const transportLine = transportCost > 0 ? `\nTransport Charge: ₹${transportCost}` : "";

    const confirmMessage = isCrossShop
      ? `⚠️ DHYAN DEIN: ALAG DUKAN ME PUSH!\n\nFactory Shop: ${this.getShopLabel(sourceShop) !== "-" ? this.getShopLabel(sourceShop) : "Current Factory Shop"}\nTarget Shop: ${targetLabel}\nProduct: ${productName} (${pushQtyLabel})${transportLine}\n\nKya aap sach me doosri dukan (${targetLabel}) me stock push karna chahte hain?`
      : `Verified qty (${pushQtyLabel}) ko ${targetLabel} me push karna hai?\n\n${productName}${transportLine}`;

    const confirmed = window.confirm(confirmMessage);
    if (!confirmed) {
      return;
    }
    this.actingId = row._id;
    this.staffDailyWorkService.pushDailyWorkToStock(row._id, {
      targetShop: targetShopId,
      transportCost,
      transportNote,
    }).subscribe({
      next: (response) => {
        this.actingId = null;
        delete this.transportCostByRow[row._id];
        delete this.transportNoteByRow[row._id];
        this.snackBar.open(response?.message || "Shop stock updated", "Close", { duration: 2500 });
        this.loadRows();
        this.loadPushHistory();
      },
      error: (error) => {
        this.actingId = null;
        this.snackBar.open(error?.error?.message || "Failed to push stock", "Close", { duration: 3000 });
      },
    });
  }

  getMaterialCost(row: any): number {
    const qty = Number(row?.unitsCompleted || 0);
    return (row?.factoryProduct?.standardMaterialLines || []).reduce((sum: number, line: any) => {
      return sum + (Number(line?.qtyPerUnit || 0) * qty * Number(line?.rate || 0));
    }, 0);
  }

  getActualBoxCost(row: any): number {
    const qty = Number(row?.unitsCompleted || 0);
    if (qty <= 0) {
      return 0;
    }
    const materialCost = this.getMaterialCost(row);
    const workerCost = Number(row?.earnedAmount || 0);
    return (materialCost + workerCost) / qty;
  }

  getShopSellingPrice(row: any): number {
    const variationPrice = Number(row?.factoryProduct?.shopVariation?.sellingPrice || 0);
    if (variationPrice > 0) {
      return variationPrice;
    }
    return Number(row?.factoryProduct?.defaultSellingPrice || 0);
  }

  getDisplayedCostPrice(row: any): number {
    const currentShopCost = Number(row?.factoryProduct?.shopVariation?.costPrice || 0);
    if (currentShopCost > 0) {
      return currentShopCost;
    }
    return this.getActualBoxCost(row);
  }

  getProductMetaBadges(row: any): string[] {
    const fp = row?.factoryProduct || row;
    const variation = fp?.shopVariation || row?.shopVariation;

    const badges: string[] = [];

    const category = fp?.shopCategory?.name;
    if (category) badges.push(`Category: ${category}`);

    const brand = fp?.shopBrand?.name;
    if (brand) badges.push(`Brand: ${brand}`);

    const model = fp?.shopModel?.name;
    if (model) badges.push(`Model: ${model}`);

    const color = fp?.variationColor || variation?.attributes?.color;
    if (color && !["NONE", "NETURAL", "NATURAL"].includes(color.toUpperCase())) {
      badges.push(`Color: ${color}`);
    }

    const size = fp?.variationSize || variation?.attributes?.size;
    if (size) badges.push(`Size: ${size}`);

    const rate = fp?.workerPieceRate || row?.pieceRate;
    if (Number(rate || 0) > 0) {
      badges.push(`Worker Rate: ₹${rate}/${fp?.unitLabel || row?.unit || "PCS"}`);
    }

    return badges;
  }

  getFinancialSummary(row: any): any {
    const qty = Number(row?.unitsCompleted || 0);
    const pieceRate = Number(row?.factoryProduct?.workerPieceRate || row?.pieceRate || 0);
    const workerPay = Number(row?.earnedAmount ?? (qty * pieceRate));
    const fp = row?.factoryProduct || {};
    const cb = row?.costBreakdown || null;

    const materialLines = Array.isArray(cb?.materialLines) && cb.materialLines.length
      ? cb.materialLines
      : (fp?.standardMaterialLines || [])
          .map((line: any) => {
            const q = Number(line?.qtyPerUnit || 0);
            const r = Number(line?.rate || 0);
            return {
              materialName: `${line?.materialName || line?.rawMaterial?.name || "Material"}`.trim(),
              qtyPerUnit: q,
              unitLabel: `${line?.unitLabel || "PCS"}`.trim(),
              rate: r,
              costPerUnit: Number((q * r).toFixed(2)),
            };
          })
          .filter((l: any) => l.qtyPerUnit > 0);

    const matCostPerUnit = cb?.materialCostPerUnit !== undefined
      ? Number(cb.materialCostPerUnit)
      : Number(materialLines.reduce((s: number, l: any) => s + Number(l.costPerUnit || 0), 0).toFixed(2));
    const workerPayPerUnit = cb?.workerCostPerUnit !== undefined
      ? Number(cb.workerCostPerUnit)
      : Number((qty > 0 ? workerPay / qty : pieceRate).toFixed(2));

    const khorakiPerUnit = Number(cb?.khorakiPerUnit || 0);
    const khorakiDayTotal = Number(cb?.khorakiDayTotal || 0);
    const khorakiDayUnits = Number(cb?.khorakiDayUnits || 0);

    const standardLabourPerUnit = cb?.standardLabourPerUnit !== undefined
      ? Number(cb.standardLabourPerUnit)
      : Number(fp?.standardLabourCost || 0);
    const overheadPerUnit = cb?.overheadPerUnit !== undefined
      ? Number(cb.overheadPerUnit)
      : Number(fp?.standardOtherCost || 0);
    const wasteValuePerUnit = cb?.wasteCostPerUnit !== undefined
      ? Number(cb.wasteCostPerUnit)
      : Number(fp?.standardWasteValuePerUnit || 0);

    const isPushed = `${row?.stockPushStatus || ""}` === "PUSHED";
    const pushQty = isPushed ? Number(row?.pushedQty || qty) : (Number(row?.verifiedQty || 0) || qty);
    const transportTotal = isPushed
      ? Number(cb?.transportCost || 0)
      : Math.max(0, Number(this.transportCostByRow[row?._id] || 0));
    const transportPerUnit = isPushed
      ? Number(cb?.transportPerUnit || 0)
      : (pushQty > 0 ? Number((transportTotal / pushQty).toFixed(2)) : 0);
    const transportNote = isPushed
      ? (cb?.transportNote || "")
      : `${this.transportNoteByRow[row?._id] || ""}`.trim();

    const costPerPiece = Number((
      matCostPerUnit +
      workerPayPerUnit +
      khorakiPerUnit +
      standardLabourPerUnit +
      overheadPerUnit +
      wasteValuePerUnit +
      transportPerUnit
    ).toFixed(2));
    const totalBatchCost = Number((qty * costPerPiece).toFixed(2));

    const sellPricePerPiece = this.getShopSellingPrice(row);
    const totalSellingValue = qty * sellPricePerPiece;
    const estimatedBatchMargin = Number((totalSellingValue - totalBatchCost).toFixed(2));

    return {
      qty,
      pushQty,
      pieceRate,
      workerPay,
      workerPayPerUnit,
      materialLines,
      matCostPerUnit,
      khorakiPerUnit,
      khorakiDayTotal,
      khorakiDayUnits,
      standardLabourPerUnit,
      overheadPerUnit,
      wasteValuePerUnit,
      transportTotal,
      transportPerUnit,
      transportNote,
      costPerPiece,
      totalBatchCost,
      sellPricePerPiece,
      totalSellingValue,
      estimatedBatchMargin,
      unit: row?.unit || fp?.unitLabel || "PCS",
    };
  }

  getMaterialPreview(row: any): string {
    const qty = Number(row?.unitsCompleted || 0);
    return (row?.factoryProduct?.standardMaterialLines || [])
      .map((line: any) => {
        const used = Number(line?.qtyPerUnit || 0) * qty;
        const label = `${line?.materialName || line?.rawMaterial?.name || "Material"}`.trim();
        const unit = `${line?.unitLabel || "PCS"}`.trim();
        return used > 0 ? `${label} ${used} ${unit}` : "";
      })
      .filter(Boolean)
      .join(" | ");
  }

  private runVerification(row: any, payload: any): void {
    if (!row?._id || this.actingId) {
      return;
    }
    this.actingId = row._id;
    this.staffDailyWorkService.verifyDailyWork(row._id, payload).subscribe({
      next: (response) => {
        this.actingId = null;
        this.snackBar.open(response?.message || "Verification updated", "Close", { duration: 2500 });
        this.loadRows();
      },
      error: (error) => {
        this.actingId = null;
        this.snackBar.open(error?.error?.message || "Failed to update verification", "Close", { duration: 3000 });
      },
    });
  }

  private buildSummary(rows: any[]): any {
    return {
      pending: rows.filter((row: any) => row?.verificationStatus === "PENDING").length,
      approved: rows.filter((row: any) => row?.verificationStatus === "APPROVED").length,
      partial: rows.filter((row: any) => row?.verificationStatus === "PARTIAL").length,
      rejected: rows.filter((row: any) => row?.verificationStatus === "REJECTED").length,
    };
  }

  private loadTargetShops(): void {
    this.shopService.getPushTargetShops().subscribe({
      next: (response) => {
        this.targetShopOptions = response?.data || [];
        this.rows.forEach((row) => this.ensureTargetShopSelection(row));
      },
      error: () => {
        this.targetShopOptions = [];
      },
    });
  }

  private loadPushHistory(): void {
    this.staffDailyWorkService.getPushHistory({}).subscribe({
      next: (response) => {
        this.pushHistoryRows = response?.rows || [];
      },
      error: () => {
        this.pushHistoryRows = [];
      },
    });
  }

  getRowSourceShopId(row: any): string {
    return `${row?.shop?._id || row?.shop || this.currentShopId || ""}`.trim();
  }

  isCrossShopSelection(row: any): boolean {
    const selectedId = `${this.selectedTargetShopByRow[row?._id] || ""}`.trim();
    const sourceId = this.getRowSourceShopId(row);
    return !!selectedId && !!sourceId && selectedId !== sourceId;
  }

  getSelectedTargetShop(row: any): any {
    const selectedId = `${this.selectedTargetShopByRow[row?._id] || ""}`.trim();
    return this.targetShopOptions.find((item: any) => `${item?._id || ""}` === selectedId) || null;
  }

  private ensureTargetShopSelection(row: any): void {
    if (!row?._id) {
      return;
    }
    const existing = `${this.selectedTargetShopByRow[row._id] || ""}`.trim();
    if (
      existing &&
      (!this.targetShopOptions.length || this.targetShopOptions.some((s: any) => `${s?._id || ""}` === existing))
    ) {
      return;
    }
    const pushedShopId = `${row?.pushedToShop?._id || ""}`.trim();
    if (pushedShopId) {
      this.selectedTargetShopByRow[row._id] = pushedShopId;
      return;
    }
    const defaultShopId = this.getRowSourceShopId(row);
    if (
      defaultShopId &&
      (!this.targetShopOptions.length || this.targetShopOptions.some((s: any) => `${s?._id || ""}` === defaultShopId))
    ) {
      this.selectedTargetShopByRow[row._id] = defaultShopId;
      return;
    }
    this.selectedTargetShopByRow[row._id] = "";
  }

  getShopLabel(shop: any): string {
    if (!shop) {
      return "-";
    }
    const name = `${shop?.name || ""}`.trim();
    const code = `${shop?.shopCode || ""}`.trim();
    return code && name ? `${name} (${code})` : name || code || "-";
  }

  isSameShopPush(row: any): boolean {
    return `${row?.sourceShop?._id || ""}` !== "" && `${row?.sourceShop?._id || ""}` === `${row?.targetShop?._id || ""}`;
  }

  private formatDate(date: any): string {
    if (!date) return "";
    if (typeof date === "string") {
      const trimmed = date.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    }
    const d = new Date(date);
    if (isNaN(d.getTime())) return "";
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }
}
