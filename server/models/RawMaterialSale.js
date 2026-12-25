const mongoose = require("mongoose");

const rawMaterialSaleSchema = new mongoose.Schema(
  {
    shop: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shop",
      required: true,
      index: true,
    },
    rawMaterial: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "RawMaterial",
      required: true,
      index: true,
    },
    materialName: {
      type: String,
      trim: true,
      required: true,
    },
    materialCode: {
      type: String,
      trim: true,
      default: "",
    },
    unitLabel: {
      type: String,
      trim: true,
      default: "PCS",
    },
    saleDate: {
      type: Date,
      required: true,
      index: true,
    },
    quantity: {
      type: Number,
      required: true,
      min: 0.0001,
    },
    costRate: {
      type: Number,
      required: true,
      min: 0,
    },
    totalCost: {
      type: Number,
      required: true,
      min: 0,
    },
    sellRate: {
      type: Number,
      required: true,
      min: 0,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    profitAmount: {
      type: Number,
      default: 0,
    },
    remainingStockSnapshot: {
      type: Number,
      default: 0,
      min: 0,
    },
    paymentMethod: {
      type: String,
      enum: ["CASH", "UPI", "ONLINE", "BANK", "CARD", "DUE"],
      default: "CASH",
    },
    customerName: {
      type: String,
      trim: true,
      default: "",
    },
    customerPhone: {
      type: String,
      trim: true,
      default: "",
    },
    note: {
      type: String,
      trim: true,
      default: "",
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

rawMaterialSaleSchema.index({ shop: 1, isDeleted: 1, saleDate: -1 });
rawMaterialSaleSchema.index({ shop: 1, rawMaterial: 1, isDeleted: 1, saleDate: -1 });

module.exports = mongoose.model("RawMaterialSale", rawMaterialSaleSchema);
