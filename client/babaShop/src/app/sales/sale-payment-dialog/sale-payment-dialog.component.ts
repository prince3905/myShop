import { Component, Inject, OnInit } from "@angular/core";
import { FormBuilder, FormGroup, Validators } from "@angular/forms";
import { MAT_DIALOG_DATA, MatDialogRef } from "@angular/material/dialog";
import { MatSnackBar } from "@angular/material/snack-bar";
import { SalesService } from "app/shared/services/sales.service";

interface SplitRow {
  method: string;
  amount: number | null;
}

@Component({
  selector: "app-sale-payment-dialog",
  templateUrl: "./sale-payment-dialog.component.html",
  styleUrls: ["./sale-payment-dialog.component.css"],
})
export class SalePaymentDialogComponent implements OnInit {
  form!: FormGroup;
  saving = false;
  dueAmount = 0;
  useSplit = false;
  splitRows: SplitRow[] = [];
  readonly methods = ["CASH", "UPI", "ONLINE", "BANK", "CARD", "CHEQUE"];

  constructor(
    @Inject(MAT_DIALOG_DATA) public data: any,
    private dialogRef: MatDialogRef<SalePaymentDialogComponent>,
    private fb: FormBuilder,
    private salesService: SalesService,
    private snackBar: MatSnackBar,
  ) {}

  ngOnInit(): void {
    this.dueAmount = Math.max(0, Number(Number(this.data?.sale?.dueAmount || 0).toFixed(2)));
    this.form = this.fb.group({
      amount: [this.dueAmount, [Validators.required, Validators.min(0.01)]],
      paymentMethod: ["CASH", Validators.required],
      note: [""],
    });
    this.form.get("amount")?.valueChanges.subscribe(() => this.clampAmount());
    this.initDefaultSplitRows();
  }

  private initDefaultSplitRows(): void {
    this.splitRows = [
      { method: "CASH", amount: 0 },
      { method: "UPI", amount: this.dueAmount },
    ];
  }

  setMode(isSplit: boolean): void {
    if (this.useSplit === isSplit) return;
    this.useSplit = isSplit;
    if (isSplit) {
      const currentSingle = Math.max(0, Number(this.form.value?.amount || this.dueAmount));
      const target = Math.min(this.dueAmount, currentSingle > 0 ? currentSingle : this.dueAmount);
      this.splitRows = [
        { method: "CASH", amount: 0 },
        { method: "UPI", amount: Number(target.toFixed(2)) },
      ];
    } else {
      const splitTotal = this.getSplitTotal();
      const target = splitTotal > 0 ? Math.min(this.dueAmount, splitTotal) : this.dueAmount;
      this.form.patchValue({ amount: Number(target.toFixed(2)) }, { emitEvent: false });
    }
  }

  addSplitRow(): void {
    const used = new Set(this.splitRows.map((r) => r.method));
    const nextMethod = this.methods.find((m) => !used.has(m)) || "ONLINE";
    this.splitRows.push({ method: nextMethod, amount: 0 });
  }

  removeSplitRow(index: number): void {
    if (this.splitRows.length > 1) {
      this.splitRows.splice(index, 1);
    }
  }

  fillRemainingInRow(index: number): void {
    const othersTotal = this.splitRows.reduce(
      (sum, row, idx) => (idx === index ? sum : sum + Math.max(0, Number(row.amount || 0))),
      0,
    );
    const remaining = Math.max(0, Number((this.dueAmount - othersTotal).toFixed(2)));
    if (this.splitRows[index]) {
      this.splitRows[index].amount = remaining;
    }
  }

  setFullSingleAmount(): void {
    this.form.patchValue({ amount: this.dueAmount }, { emitEvent: false });
  }

  getSplitTotal(): number {
    return Number(
      this.splitRows
        .reduce((sum, r) => sum + Math.max(0, Number(r.amount || 0)), 0)
        .toFixed(2),
    );
  }

  getSplitCashTotal(): number {
    return Number(
      this.splitRows
        .filter((r) => `${r.method || ""}`.toUpperCase() === "CASH")
        .reduce((sum, r) => sum + Math.max(0, Number(r.amount || 0)), 0)
        .toFixed(2),
    );
  }

  getSplitOnlineTotal(): number {
    return Number(
      this.splitRows
        .filter((r) => `${r.method || ""}`.toUpperCase() !== "CASH")
        .reduce((sum, r) => sum + Math.max(0, Number(r.amount || 0)), 0)
        .toFixed(2),
    );
  }

  getEffectivePayTotal(): number {
    if (this.useSplit) {
      return this.getSplitTotal();
    }
    return Number(Math.max(0, Number(this.form.value?.amount || 0)).toFixed(2));
  }

  getRemainingDueAfterPayment(): number {
    return Number(Math.max(0, this.dueAmount - this.getEffectivePayTotal()).toFixed(2));
  }

  submit(): void {
    if (this.saving) return;

    const note = `${this.form.value?.note || ""}`.trim();
    let payload: any;

    if (this.useSplit) {
      const validRows = this.splitRows
        .map((r) => ({
          method: `${r.method || ""}`.trim().toUpperCase(),
          amount: Number(Math.max(0, Number(r.amount || 0)).toFixed(2)),
        }))
        .filter((r) => r.method && r.amount > 0);

      const splitTotal = Number(validRows.reduce((s, r) => s + r.amount, 0).toFixed(2));
      if (validRows.length === 0 || splitTotal <= 0) {
        this.snackBar.open("Enter valid split payment amount", "Close", { duration: 2500 });
        return;
      }
      if (splitTotal > this.dueAmount + 0.01) {
        this.snackBar.open("Total split payment cannot exceed due amount", "Close", { duration: 3000 });
        return;
      }
      payload = { splitPayments: validRows, note };
    } else {
      const amount = Number(Math.max(0, Number(this.form.value?.amount || 0)).toFixed(2));
      if (amount <= 0) {
        this.snackBar.open("Enter a valid payment amount", "Close", { duration: 2500 });
        return;
      }
      if (amount > this.dueAmount + 0.01) {
        this.snackBar.open("Payment cannot exceed due amount", "Close", { duration: 3000 });
        return;
      }
      payload = {
        amount: Math.min(amount, this.dueAmount),
        paymentMethod: this.form.value?.paymentMethod || "CASH",
        note,
      };
    }

    this.saving = true;
    this.salesService.collectSalePayment(this.data?.sale?._id, payload).subscribe({
      next: (res: any) => {
        this.saving = false;
        this.snackBar.open(res?.message || "Payment collected", "Close", { duration: 2400 });
        this.dialogRef.close(true);
      },
      error: (err) => {
        this.saving = false;
        this.snackBar.open(err?.error?.message || "Failed to collect payment", "Close", {
          duration: 3200,
        });
      },
    });
  }

  private clampAmount(): void {
    const amount = Math.max(0, Number(this.form.get("amount")?.value || 0));
    if (amount > this.dueAmount) {
      this.form.patchValue({ amount: this.dueAmount }, { emitEvent: false });
    }
  }
}
