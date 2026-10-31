import { Component, Inject, OnInit, HostListener } from "@angular/core";
import { MAT_DIALOG_DATA, MatDialogRef } from "@angular/material/dialog";
import { StocksService } from "app/shared/services/stocks.service";
import { MatSnackBar } from "@angular/material/snack-bar";

@Component({
  selector: "app-stock-passbook-dialog",
  templateUrl: "./stock-passbook-dialog.component.html",
  styleUrls: ["./stock-passbook-dialog.component.css"],
})
export class StockPassbookDialogComponent implements OnInit {
  row: any = null;
  variationId: string = "";
  loading: boolean = true;
  transactions: any[] = [];
  variationMeta: any = null;
  activeFilter: "ALL" | "FACTORY" | "SALE" | "TRANSFER" | "ADJUSTMENT" = "ALL";
  viewMode: "table" | "cards" =
    typeof window !== "undefined" && window.innerWidth <= 768 ? "cards" : "table";
  isSmallScreen: boolean =
    typeof window !== "undefined" && window.innerWidth <= 768;

  @HostListener("window:resize")
  onResize(): void {
    if (typeof window !== "undefined") {
      this.isSmallScreen = window.innerWidth <= 768;
    }
  }

  setViewMode(mode: "table" | "cards"): void {
    this.viewMode = mode;
  }

  constructor(
    @Inject(MAT_DIALOG_DATA) public data: any,
    private dialogRef: MatDialogRef<StockPassbookDialogComponent>,
    private stocksService: StocksService,
    private snackBar: MatSnackBar,
  ) {
    this.row = data?.row || null;
    this.variationId =
      this.row?.variation?._id ||
      this.row?.variation ||
      this.row?._id ||
      "";
  }

  ngOnInit(): void {
    this.fetchTransactions();
  }

  fetchTransactions(): void {
    if (!this.variationId) {
      this.loading = false;
      return;
    }
    this.loading = true;
    this.stocksService
      .getTransactions({
        variation: this.variationId,
        limit: 100,
      })
      .subscribe({
        next: (res: any) => {
          this.transactions = Array.isArray(res?.data) ? res.data : [];
          this.variationMeta = res?.variationMeta || null;
          this.loading = false;
        },
        error: (err: any) => {
          this.loading = false;
          this.snackBar.open(
            err?.error?.message || "Error loading stock transactions",
            "Close",
            { duration: 3000 }
          );
        },
      });
  }

  get currentStock(): number {
    if (this.variationMeta?.currentQuantity !== undefined) {
      return Number(this.variationMeta.currentQuantity || 0);
    }
    return Number(this.row?.quantity || 0);
  }

  get pendingFactoryQty(): number {
    if (this.variationMeta?.pendingFactoryQty !== undefined) {
      return Number(this.variationMeta.pendingFactoryQty || 0);
    }
    return Number(this.row?.pendingFactoryQty || 0);
  }

  get totalIn(): number {
    return this.transactions.reduce((acc, t) => {
      const delta = Number(t?.deltaQuantity || 0);
      return delta > 0 ? acc + delta : acc;
    }, 0);
  }

  get totalOut(): number {
    return this.transactions.reduce((acc, t) => {
      const delta = Number(t?.deltaQuantity || 0);
      return delta < 0 ? acc + Math.abs(delta) : acc;
    }, 0);
  }

  get filteredTransactions(): any[] {
    if (this.activeFilter === "ALL") return this.transactions;
    return this.transactions.filter((tx) => {
      const ref = `${tx?.referenceType || ""}`.toUpperCase();
      const note = `${tx?.note || ""}`.toLowerCase();
      if (this.activeFilter === "FACTORY") {
        return (
          ref === "PURCHASE" ||
          note.includes("factory") ||
          note.includes("push") ||
          note.includes("verified")
        );
      }
      if (this.activeFilter === "SALE") {
        return ref === "SALE" || note.includes("sinv-") || note.includes("pos sale");
      }
      if (this.activeFilter === "TRANSFER") {
        return ref === "TRANSFER" || note.includes("transfer");
      }
      if (this.activeFilter === "ADJUSTMENT") {
        return (
          ref === "MANUAL" ||
          ref === "RESERVATION" ||
          tx?.type === "ADJUSTMENT" ||
          tx?.type === "DAMAGED"
        );
      }
      return true;
    });
  }

  setFilter(filter: "ALL" | "FACTORY" | "SALE" | "TRANSFER" | "ADJUSTMENT"): void {
    this.activeFilter = filter;
  }

  getTypeLabel(tx: any): string {
    const type = `${tx?.type || ""}`.toUpperCase();
    const ref = `${tx?.referenceType || ""}`.toUpperCase();
    const note = `${tx?.note || ""}`.toLowerCase();

    if (note.includes("factory") || note.includes("verified output")) {
      return "Factory Push (IN)";
    }
    if (ref === "SALE" || note.includes("sinv-")) {
      return "POS Sale (OUT)";
    }
    if (ref === "TRANSFER" || note.includes("transfer")) {
      return Number(tx?.deltaQuantity || 0) < 0
        ? "Transfer OUT"
        : "Transfer IN";
    }
    if (type === "DAMAGED") return "Damaged";
    if (type === "ADJUSTMENT") return "Manual Adj.";
    if (type === "IN") return "Stock IN";
    if (type === "OUT") return "Stock OUT";
    return type || "Movement";
  }

  getTypeClass(tx: any): string {
    const delta = Number(tx?.deltaQuantity || 0);
    const type = `${tx?.type || ""}`.toUpperCase();
    const note = `${tx?.note || ""}`.toLowerCase();

    if (note.includes("factory")) return "badge-factory";
    if (type === "DAMAGED") return "badge-damaged";
    if (delta > 0) return "badge-in";
    if (delta < 0) return "badge-out";
    return "badge-neutral";
  }

  getActorName(tx: any): string {
    const u = tx?.createdBy;
    if (!u) return "System";
    const name = `${u.pFname || ""} ${u.pLname || ""}`.trim();
    if (name) return name;
    if (u.email) return u.email.split("@")[0];
    return "Staff";
  }

  exportCsv(): void {
    if (!this.transactions.length) return;
    const headers = [
      "Date & Time",
      "Type",
      "Event/Action",
      "Particulars / Note",
      "In (+)",
      "Out (-)",
      "Running Balance",
      "Created By",
    ];

    const rows = this.transactions.map((tx) => {
      const delta = Number(tx?.deltaQuantity || 0);
      const inQty = delta > 0 ? delta : 0;
      const outQty = delta < 0 ? Math.abs(delta) : 0;
      const dateStr = new Date(tx?.createdAt).toLocaleString("en-IN");
      return [
        `"${dateStr}"`,
        `"${tx?.type || ""}"`,
        `"${this.getTypeLabel(tx)}"`,
        `"${(tx?.note || "").replace(/"/g, '""')}"`,
        inQty,
        outQty,
        tx?.newQuantity ?? "",
        `"${this.getActorName(tx)}"`,
      ].join(",");
    });

    const csvContent =
      "data:text/csv;charset=utf-8," + [headers.join(","), ...rows].join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    const safeSku = (this.row?.sku || this.row?.variation?.sku || "SKU").replace(
      /[^a-zA-Z0-9_-]/g,
      "_"
    );
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", `Stock_Passbook_${safeSku}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  close(): void {
    this.dialogRef.close();
  }
}
