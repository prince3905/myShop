const crypto = require("crypto");
const mongoose = require("mongoose");
const IdempotencyKey = require("../models/IdempotencyKey");
const logger = require("../utils/logger");

const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
const STALE_PROCESSING_MS = 90 * 1000;

const canonicalStringify = (value) => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
};

const hashRequestBody = (body) =>
  crypto
    .createHash("sha256")
    .update(canonicalStringify(body === undefined ? {} : body))
    .digest("hex");

const buildScope = (req) => {
  const authSeed = `${req.get("authorization") || req.ip || "anonymous"}`;
  const authDigest = crypto.createHash("sha256").update(authSeed).digest("hex").slice(0, 24);
  const shopKey = `${req.get("x-shop-id") || "global"}`.trim();
  return `${authDigest}:${shopKey}:${req.method}:${req.originalUrl}`;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const idempotencyGuard = async (req, res, next) => {
  if (req.method !== "POST") {
    return next();
  }
  if (!req.path.startsWith("/api/") || req.path.startsWith("/api/auth/")) {
    return next();
  }

  const rawKey = req.get("x-idempotency-key");
  const key = `${rawKey || ""}`.trim().slice(0, 128);
  if (!key) {
    return next();
  }

  if (mongoose.connection.readyState !== 1) {
    return next();
  }

  const scope = buildScope(req);
  const requestHash = hashRequestBody(req.body);
  const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_MS);

  try {
    let acquired = false;
    try {
      await IdempotencyKey.create({
        scope,
        key,
        requestHash,
        status: "PROCESSING",
        expiresAt,
      });
      acquired = true;
    } catch (createErr) {
      if (createErr?.code !== 11000) {
        throw createErr;
      }

      let existing = await IdempotencyKey.findOne({ scope, key }).lean();

      // Wait briefly if another identical request is actively finishing right now
      for (let attempt = 0; attempt < 3 && existing && existing.status === "PROCESSING"; attempt += 1) {
        const ageMs = Date.now() - new Date(existing.updatedAt || existing.createdAt || Date.now()).getTime();
        if (ageMs > STALE_PROCESSING_MS) {
          break;
        }
        await sleep(400);
        existing = await IdempotencyKey.findOne({ scope, key }).lean();
      }

      if (existing) {
        if (existing.requestHash !== requestHash) {
          return res.status(409).json({
            success: false,
            message: "Request data badal gaya hai. Please form dobara check karke Save karein.",
          });
        }

        if (existing.status === "COMPLETED") {
          res.setHeader("X-Idempotency-Replayed", "true");
          return res.status(existing.responseStatus || 200).json(existing.responseBody);
        }

        const ageMs = Date.now() - new Date(existing.updatedAt || existing.createdAt || Date.now()).getTime();
        if (ageMs <= STALE_PROCESSING_MS) {
          return res.status(409).json({
            success: false,
            retrySameKey: true,
            message: "Entry abhi process ho rahi hai, please 2 second me dobara check karein.",
          });
        }

        // Stale crashed PROCESSING record: take over
        await IdempotencyKey.updateOne(
          { _id: existing._id },
          { $set: { status: "PROCESSING", requestHash, expiresAt } },
        );
        acquired = true;
      } else {
        // Record expired cleanly between create and findOne
        await IdempotencyKey.create({
          scope,
          key,
          requestHash,
          status: "PROCESSING",
          expiresAt,
        });
        acquired = true;
      }
    }

    if (!acquired) {
      return next();
    }

    const originalJson = res.json.bind(res);
    let settled = false;

    res.json = (body) => {
      if (settled) {
        return originalJson(body);
      }
      settled = true;

      const statusCode = res.statusCode || 200;
      const persistPromise =
        statusCode >= 200 && statusCode < 300
          ? IdempotencyKey.updateOne(
              { scope, key },
              {
                $set: {
                  status: "COMPLETED",
                  responseStatus: statusCode,
                  responseBody: body,
                  expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
                },
              },
            )
          : IdempotencyKey.deleteOne({ scope, key });

      persistPromise
        .catch((err) => {
          logger.warn("Idempotency persistence warning:", err?.message || err);
        })
        .finally(() => {
          originalJson(body);
        });

      return res;
    };

    return next();
  } catch (err) {
    logger.warn("Idempotency guard skipped due to error:", err?.message || err);
    return next();
  }
};

module.exports = { idempotencyGuard };
