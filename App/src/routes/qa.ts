import { Router, raw, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/rbac.js";
import { prisma } from "../lib/db.js";
import { postLedgerEntry } from "../lib/ledger.js";
import { LedgerEventType } from "@prisma/client";
import {
  buildR2PublicUrl,
  deleteR2Object,
  isR2Configured,
  sanitizeFileName,
  uploadR2Object,
} from "../lib/r2.js";
import { logActivity } from "../services/userActivityLogger.js";
import { updateBatchLotSetNumber, type SetNumberEditResult } from "../lib/lotCode.js";
import * as quantityAdjustmentService from "../services/quantityAdjustmentService.js";
import {
  applyFinishedBatchApproval,
  applyFinishedBatchRejection,
} from "../services/productionBatchService.js";

const router: Router = Router();
router.use(requireAuth);

/** Audit a QA set-number edit. No-op when the number did not change. */
async function logSetNumberChange(
  userId: string,
  change: SetNumberEditResult | null,
  fallbackBatchNumber?: string | null
) {
  if (!change || change.oldSetNumber === change.setNumber) return;
  await logActivity({
    userId,
    activityType: "UPDATE",
    module: "qa",
    description: `Lot code set number changed to ${change.setNumber} for ${
      change.lotCode ?? change.oldLotCode ?? fallbackBatchNumber ?? "batch"
    }`,
    entityType: "BatchLot",
    entityId: change.batchLotId,
    details: {
      oldSetNumber: change.oldSetNumber,
      newSetNumber: change.setNumber,
      oldLotCode: change.oldLotCode,
      newLotCode: change.lotCode,
    },
  });
}

// ---------------------------------------------------------------------------
// QA Inspections — incoming GRNs + finished production batches
// ---------------------------------------------------------------------------

router.get("/inspections", requirePermission("qa", "read"), async (req: Request, res: Response) => {
  try {
    const { result } = req.query;
    // QA reviews received goods and finished production batches.
    const where: any = { inspectionType: { in: ["GRN", "FINISHED_BATCH"] } };
    if (result) where.result = result;

    const inspections = await prisma.inspectionRecord.findMany({
      where,
      include: {
        material: { select: { id: true, name: true, sku: true, unitOfMeasure: true } },
        warehouse: { select: { id: true, name: true } },
        batchLot: {
          select: {
            id: true,
            batchNumber: true,
            lotCode: true,
            setNumber: true,
            vendorCode: true,
            ingredientCode: true,
            yearCode: true,
            status: true,
            expiryDate: true,
          },
        },
        inspector: { select: { fullName: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // Resolve the reference (GRN or Production Order) for context
    const grnIds = inspections.filter((i) => i.inspectionType === "GRN").map((i) => i.referenceId).filter(Boolean) as string[];
    const prodIds = inspections.filter((i) => i.inspectionType === "FINISHED_BATCH").map((i) => i.referenceId).filter(Boolean) as string[];
    const [grns, prodOrders, planItems, grnItems] = await Promise.all([
      grnIds.length
        ? prisma.goodsReceipt.findMany({ where: { id: { in: grnIds } }, select: { id: true, number: true } })
        : Promise.resolve([]),
      prodIds.length
        ? prisma.productionOrder.findMany({ where: { id: { in: prodIds } }, select: { id: true, orderNumber: true } })
        : Promise.resolve([]),
      // Finished batches also originate from production-plan line items.
      prodIds.length
        ? prisma.productionPlanItem.findMany({
            where: { id: { in: prodIds } },
            select: {
              id: true,
              bom: { select: { productName: true } },
              productionPlan: { select: { planNumber: true } },
            },
          })
        : Promise.resolve([]),
      grnIds.length
        ? prisma.goodsReceiptItem.findMany({
            where: { grnId: { in: grnIds } },
            select: {
              grnId: true,
              materialId: true,
              batchLotId: true,
              quantity: true,
              unitOfMeasure: true,
              warehouse: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
    ]);
    const grnMap = new Map(grns.map((g) => [g.id, g.number]));
    const prodMap = new Map(prodOrders.map((p) => [p.id, p.orderNumber]));
    const planItemMap = new Map(
      planItems.map((p) => [
        p.id,
        `${p.productionPlan?.planNumber ?? "PLAN"} · ${p.bom?.productName ?? "batch"}`,
      ])
    );
    const grnItemMap = new Map(
      grnItems.map((item) => [
        `${item.grnId}:${item.materialId}:${item.batchLotId}`,
        item,
      ])
    );

    // Pending received-quantity corrections raised from these inspections.
    const pendingCorrections = await quantityAdjustmentService.getPendingAdjustmentsForInspections(
      inspections.map((i) => i.id)
    );
    const correctionMap = new Map(
      pendingCorrections.map((adjustment) => [adjustment.inspectionId, adjustment])
    );

    const rows = inspections.map((i) => {
      const grnItem =
        i.inspectionType === "GRN" && i.referenceId
          ? grnItemMap.get(`${i.referenceId}:${i.materialId}:${i.batchLotId}`)
          : null;
      return {
        ...i,
        receivedQuantity: grnItem?.quantity ?? null,
        receivedUnitOfMeasure: grnItem?.unitOfMeasure ?? null,
        warehouse: i.warehouse ?? grnItem?.warehouse ?? null,
        quantityCorrection: correctionMap.get(i.id) ?? null,
        referenceLabel:
          i.inspectionType === "GRN"
            ? grnMap.get(i.referenceId ?? "") ?? i.referenceId
            : prodMap.get(i.referenceId ?? "") ?? planItemMap.get(i.referenceId ?? "") ?? i.referenceId,
      };
    });

    res.json({ inspections: rows });
  } catch (error) {
    console.error("GET /qa/inspections error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

/**
 * Raises a PENDING quantity correction from an inspection's received-qty edit.
 * Nothing in stock moves until the Head of QC approves it.
 */
async function proposeQuantityCorrection(
  inspection: { id: string; inspectionType: string; result: string },
  rawQuantity: unknown,
  userId: string,
  reason?: string
) {
  if (inspection.inspectionType !== "GRN") return null;
  if (rawQuantity === undefined || rawQuantity === null || String(rawQuantity).trim() === "") return null;

  const newQuantity = Number(rawQuantity);
  if (!Number.isFinite(newQuantity) || newQuantity <= 0) {
    throw new Error("Received quantity must be greater than zero");
  }

  return quantityAdjustmentService.proposeInspectionQuantityAdjustment({
    inspectionId: inspection.id,
    newQuantity,
    reason,
    requestedById: userId,
  });
}

/**
 * Received-quantity edits are no longer applied here. They become PENDING
 * quantity adjustments raised from the inspection and applied only when the
 * Head of QC approves them (Quantity Approvals).
 */
router.post("/inspections/:id/release", requirePermission("qa", "approve"), async (req: Request, res: Response) => {
  try {
    const { notes, setNumber, quantity, correctionNote } = req.body;
    const inspection = await prisma.inspectionRecord.findUnique({
      where: { id: req.params.id },
      include: { batchLot: true },
    });
    if (!inspection) return res.status(404).json({ error: "Inspection record not found" });
    if (inspection.result !== "PENDING") {
      return res.status(400).json({ error: "Only PENDING inspections can be released" });
    }

    // A changed received quantity is a proposal, not an immediate edit.
    const correctionReason =
      typeof correctionNote === "string" && correctionNote.trim()
        ? correctionNote.trim()
        : typeof notes === "string"
          ? notes.trim() || undefined
          : undefined;
    const pendingCorrection = await proposeQuantityCorrection(
      inspection,
      quantity,
      req.user!.id,
      correctionReason
    );

    const { updated, codeChange } = await prisma.$transaction(async (tx) => {
      const isFinishedBatch = inspection.inspectionType === "FINISHED_BATCH";
      const codeChange =
        inspection.batchLot
          ? await updateBatchLotSetNumber(tx, inspection.batchLot.id, setNumber)
          : null;

      let updated;
      if (isFinishedBatch && inspection.batchLot) {
        await applyFinishedBatchApproval(tx, {
          inspectionId: inspection.id,
          batchLotId: inspection.batchLot.id,
          userId: req.user!.id,
          notes: notes ?? null,
          lotCode: codeChange?.lotCode ?? inspection.batchLot.lotCode,
        });
        updated = await tx.inspectionRecord.findUnique({ where: { id: inspection.id } });
      } else {
        updated = await tx.inspectionRecord.update({
          where: { id: inspection.id },
          data: { result: "PASSED", notes: notes ?? inspection.notes, inspectedById: req.user!.id, inspectedAt: new Date() },
        });
        if (inspection.batchLot) {
          await tx.batchLot.update({
            where: { id: inspection.batchLot.id },
            data: { status: "ACTIVE" },
          });
        }
      }

      // If this is a GRN inspection, check if all inspections for this GRN are now PASSED
      if (inspection.inspectionType === "GRN" && inspection.referenceId) {
        const pendingInspections = await tx.inspectionRecord.count({
          where: {
            referenceId: inspection.referenceId,
            inspectionType: "GRN",
            result: "PENDING",
          },
        });

        // If no more pending inspections, mark GRN as APPROVED
        if (pendingInspections === 0) {
          await tx.goodsReceipt.update({
            where: { id: inspection.referenceId },
            data: { status: "APPROVED" },
          });
        }
      }
      return { updated, codeChange };
    });

    await logSetNumberChange(req.user!.id, codeChange, inspection.batchLot?.batchNumber);

    res.json({
      ok: true,
      inspection: updated,
      lotCode: codeChange?.lotCode ?? inspection.batchLot?.lotCode ?? null,
      setNumber: codeChange?.setNumber ?? inspection.batchLot?.setNumber ?? null,
      quantityCorrection: pendingCorrection,
      message: `Lot ${codeChange?.lotCode ?? inspection.batchLot?.lotCode ?? inspection.batchLot?.batchNumber ?? ""} released to stock`,
    });
  } catch (error: any) {
    if (error?.message?.includes("already used")) {
      return res.status(409).json({ error: error.message });
    }
    if (error?.code === "P2002") {
      return res.status(409).json({ error: "That set number is already in use — choose another one." });
    }
    console.error("POST /qa/inspections/:id/release error:", error);
    res.status(500).json({ error: error?.message || "Database error" });
  }
});

/**
 * POST /inspections/:id/reject
 * FAIL the inspection, mark the batch REJECTED and reverse its stock via a WASTE ledger entry.
 */
router.post("/inspections/:id/reject", requirePermission("qa", "approve"), async (req: Request, res: Response) => {
  try {
    const { notes, setNumber } = req.body;
    const inspection = await prisma.inspectionRecord.findUnique({
      where: { id: req.params.id },
      include: { batchLot: true },
    });
    if (!inspection) return res.status(404).json({ error: "Inspection record not found" });
    if (inspection.result !== "PENDING") {
      return res.status(400).json({ error: "Only PENDING inspections can be rejected" });
    }

    const { updated, codeChange } = await prisma.$transaction(async (tx) => {
      const isFinishedBatch = inspection.inspectionType === "FINISHED_BATCH";
      const codeChange =
        inspection.batchLot
          ? await updateBatchLotSetNumber(tx, inspection.batchLot.id, setNumber)
          : null;

      let updated;
      if (isFinishedBatch && inspection.batchLot) {
        await applyFinishedBatchRejection(tx, {
          inspectionId: inspection.id,
          batchLotId: inspection.batchLot.id,
          userId: req.user!.id,
          notes: notes ?? inspection.notes,
        });
        updated = await tx.inspectionRecord.findUnique({ where: { id: inspection.id } });
      } else {
        updated = await tx.inspectionRecord.update({
          where: { id: inspection.id },
          data: { result: "FAILED", notes: notes ?? inspection.notes, inspectedById: req.user!.id, inspectedAt: new Date() },
        });
        if (inspection.batchLot) {
          await tx.batchLot.update({
            where: { id: inspection.batchLot.id },
            data: { status: "REJECTED" },
          });
        }
      }

      if (inspection.batchLot) {
        // Reverse the stock this batch put in (PO_RECEIPT / PROD_OUTPUT) via a WASTE entry.
        const incoming = await tx.inventoryTransaction.findMany({
          where: { batchLotId: inspection.batchLot.id, quantity: { gt: 0 } },
          select: { quantity: true, unitOfMeasure: true, warehouseId: true },
        });
        const totalIn = incoming.reduce((sum, t) => sum + Number(t.quantity), 0);
        if (totalIn > 0) {
          await postLedgerEntry(tx, {
            eventType: LedgerEventType.WASTE,
            materialId: inspection.materialId,
            batchLotId: inspection.batchLot.id,
            warehouseId: incoming[0].warehouseId,
            quantity: -totalIn,
            unitOfMeasure: incoming[0].unitOfMeasure,
            referenceType: "QA_REJECT",
            referenceId: inspection.id,
            createdById: req.user!.id,
            notes: `Rejected lot ${codeChange?.lotCode ?? inspection.batchLot.lotCode ?? inspection.batchLot.batchNumber} (${notes ?? "failed inspection"})`,
          });
        }
      }

      // A rejected inspection voids any correction raised from it.
      await tx.quantityAdjustment.deleteMany({
        where: { inspectionId: inspection.id, status: "PENDING" },
      });

      // If this is a GRN inspection and it's FAILED, mark the GRN as REJECTED
      if (inspection.inspectionType === "GRN" && inspection.referenceId) {
        await tx.goodsReceipt.update({
          where: { id: inspection.referenceId },
          data: { status: "REJECTED" },
        });
      }
      return { updated, codeChange };
    });

    await logSetNumberChange(req.user!.id, codeChange, inspection.batchLot?.batchNumber);

    res.json({
      ok: true,
      inspection: updated,
      lotCode: codeChange?.lotCode ?? inspection.batchLot?.lotCode ?? null,
      setNumber: codeChange?.setNumber ?? inspection.batchLot?.setNumber ?? null,
      message: `Lot ${codeChange?.lotCode ?? inspection.batchLot?.lotCode ?? inspection.batchLot?.batchNumber ?? ""} rejected and quarantined stock reversed`,
    });
  } catch (error: any) {
    if (error?.message?.includes("already used")) {
      return res.status(409).json({ error: error.message });
    }
    if (error?.code === "P2002") {
      return res.status(409).json({ error: "That set number is already in use — choose another one." });
    }
    console.error("POST /qa/inspections/:id/reject error:", error);
    res.status(500).json({ error: error?.message || "Database error" });
  }
});

// ---------------------------------------------------------------------------
// QA comment
// ---------------------------------------------------------------------------

/**
 * PATCH /inspections/:id/comment
 * Saves the inspector's observations and (optionally) an edited set number while
 * the item is pending. Editing the set number rebuilds the lot code. Release /
 * reject freeze both.
 */
router.patch(
  "/inspections/:id/comment",
  requirePermission("qa", "update"),
  async (req: Request, res: Response) => {
    try {
      const { notes, setNumber, quantity, correctionNote } = req.body ?? {};
      if (notes !== undefined && notes !== null && typeof notes !== "string") {
        return res.status(400).json({ error: "notes must be text" });
      }
      if (correctionNote !== undefined && correctionNote !== null && typeof correctionNote !== "string") {
        return res.status(400).json({ error: "correctionNote must be text" });
      }

      const inspection = await prisma.inspectionRecord.findUnique({
        where: { id: req.params.id },
        select: { id: true, result: true, batchLotId: true, inspectionType: true, referenceId: true, materialId: true },
      });
      if (!inspection) return res.status(404).json({ error: "Inspection record not found" });
      if (inspection.result !== "PENDING") {
        return res.status(409).json({ error: "Comments are locked once the item is released or rejected" });
      }

      const { updated, codeChange } = await prisma.$transaction(async (tx) => {
        const codeChange =
          inspection.batchLotId
            ? await updateBatchLotSetNumber(tx, inspection.batchLotId, setNumber)
            : null;

        if (codeChange?.lotCode && inspection.batchLotId) {
          await tx.productionStageRecord.updateMany({
            where: { batchLotId: inspection.batchLotId },
            data: { batchNumber: codeChange.lotCode },
          });
        }

        const updated = await tx.inspectionRecord.update({
          where: { id: inspection.id },
          data: {
            ...(notes !== undefined
              ? { notes: typeof notes === "string" ? notes.trim() || null : null }
              : {}),
          },
        });

        return { updated, codeChange };
      });

      // A changed received quantity becomes a proposal for Head of QC approval.
      const correctionReason =
        typeof correctionNote === "string" && correctionNote.trim()
          ? correctionNote.trim()
          : typeof notes === "string"
            ? notes.trim() || undefined
            : undefined;
      const pendingCorrection = await proposeQuantityCorrection(
        inspection,
        quantity,
        req.user!.id,
        correctionReason
      );

      await logSetNumberChange(req.user!.id, codeChange);

      res.json({
        inspection: updated,
        lotCode: codeChange?.lotCode ?? null,
        setNumber: codeChange?.setNumber ?? null,
        quantityCorrection: pendingCorrection,
      });
    } catch (error: any) {
      const message = error?.message || "Database error";
      if (error?.code === "P2002") {
        return res.status(409).json({ error: "That set number is already in use — choose another one." });
      }
      if (/not found/i.test(message)) return res.status(404).json({ error: message });
      if (/already used/i.test(message)) return res.status(409).json({ error: message });
      if (/must be/i.test(message)) return res.status(400).json({ error: message });
      console.error("PATCH /qa/inspections/:id/comment error:", error);
      res.status(500).json({ error: message });
    }
  }
);

// ---------------------------------------------------------------------------
// QA review document (Cloudflare R2)
//
// The browser uploads directly to R2 and posts back only the resulting URL.
// If the browser is blocked (bucket CORS), it falls back to the upload route
// below, which streams the file from the API to R2 instead.
// ---------------------------------------------------------------------------

/**
 * POST /inspections/:id/review-document/upload?fileName=...
 * Fallback upload: raw file body, MIME type in `x-file-type`.
 */
router.post(
  "/inspections/:id/review-document/upload",
  requirePermission("qa", "update"),
  raw({ type: "application/octet-stream", limit: "25mb" }),
  async (req: Request, res: Response) => {
    try {
      if (!isR2Configured()) {
        return res.status(503).json({ error: "Review document storage is not configured" });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: "file body is required" });
      }

      const inspection = await prisma.inspectionRecord.findUnique({
        where: { id: req.params.id },
        select: { id: true },
      });
      if (!inspection) return res.status(404).json({ error: "Inspection record not found" });

      const fileName =
        typeof req.query.fileName === "string" && req.query.fileName.trim()
          ? req.query.fileName.trim()
          : "document";
      const contentType =
        typeof req.headers["x-file-type"] === "string" && req.headers["x-file-type"].trim()
          ? req.headers["x-file-type"].trim()
          : "application/octet-stream";

      const stamp = Date.now();
      const rand = Math.random().toString(36).slice(2, 10);
      const key = `inspections/${inspection.id}/review-docs/${stamp}-${rand}-${sanitizeFileName(fileName)}`;

      const url = await uploadR2Object(key, req.body, contentType);
      res.status(201).json({ url, key });
    } catch (error: any) {
      console.error("POST /qa/inspections/:id/review-document/upload error:", error);
      res.status(500).json({ error: error?.message || "Failed to upload review document" });
    }
  }
);

/**
 * POST /inspections/:id/review-document
 * Body: { url, fileName, mimeType?, fileSize? }
 * Persists the URL returned by the direct browser -> R2 upload. The key is
 * derived from the URL so the object can still be replaced/deleted.
 */
router.post(
  "/inspections/:id/review-document",
  requirePermission("qa", "update"),
  async (req: Request, res: Response) => {
    try {
      const { url, fileName, mimeType, fileSize } = req.body ?? {};
      if (typeof url !== "string" || !url.trim()) {
        return res.status(400).json({ error: "url is required" });
      }
      if (typeof fileName !== "string" || !fileName.trim()) {
        return res.status(400).json({ error: "fileName is required" });
      }
      if (!isR2Configured()) {
        return res.status(503).json({ error: "Review document storage is not configured" });
      }

      const expectedPrefix = buildR2PublicUrl(
        `inspections/${req.params.id}/review-docs/`
      );
      const cleanUrl = url.trim();
      if (!cleanUrl.startsWith(expectedPrefix)) {
        return res.status(400).json({ error: "url does not belong to this inspection" });
      }

      const key = cleanUrl.slice(expectedPrefix.length);

      const inspection = await prisma.inspectionRecord.findUnique({
        where: { id: req.params.id },
        select: { id: true, reviewDocumentKey: true },
      });
      if (!inspection) return res.status(404).json({ error: "Inspection record not found" });

      const updated = await prisma.inspectionRecord.update({
        where: { id: inspection.id },
        data: {
          reviewDocumentUrl: cleanUrl,
          reviewDocumentKey: key,
          reviewDocumentName: fileName.trim(),
          reviewDocumentMime:
            typeof mimeType === "string" && mimeType.trim()
              ? mimeType.trim()
              : "application/octet-stream",
          reviewDocumentSize:
            Number.isFinite(Number(fileSize)) && Number(fileSize) > 0
              ? Math.round(Number(fileSize))
              : null,
          reviewDocumentUploadedAt: new Date(),
          reviewDocumentUploadedById: req.user!.id,
        },
      });

      // Replacing a document: remove the previous object (best effort).
      if (inspection.reviewDocumentKey && inspection.reviewDocumentKey !== key) {
        deleteR2Object(inspection.reviewDocumentKey).catch((err) =>
          console.error("Failed to remove previous review document:", err)
        );
      }

      await logActivity({
        userId: req.user!.id,
        activityType: "UPDATE",
        module: "qa",
        description: `Attached review document ${fileName.trim()} to inspection ${inspection.id}`,
        entityType: "InspectionRecord",
        entityId: inspection.id,
        details: { fileName: fileName.trim(), url: cleanUrl },
      });

      res.status(201).json({ inspection: updated });
    } catch (error: any) {
      console.error("POST /qa/inspections/:id/review-document error:", error);
      res.status(500).json({ error: error?.message || "Failed to save review document" });
    }
  }
);

/**
 * DELETE /inspections/:id/review-document
 * Removes the object from R2 and clears the stored document fields.
 */
router.delete(
  "/inspections/:id/review-document",
  requirePermission("qa", "update"),
  async (req: Request, res: Response) => {
    try {
      const inspection = await prisma.inspectionRecord.findUnique({
        where: { id: req.params.id },
        select: { id: true, reviewDocumentKey: true },
      });
      if (!inspection) return res.status(404).json({ error: "Inspection record not found" });

      if (inspection.reviewDocumentKey) {
        try {
          await deleteR2Object(inspection.reviewDocumentKey);
        } catch (error) {
          // Still clear the row so the UI isn't stuck showing a broken link.
          console.error("Failed to remove review document object:", error);
        }
      }

      await prisma.inspectionRecord.update({
        where: { id: inspection.id },
        data: {
          reviewDocumentUrl: null,
          reviewDocumentKey: null,
          reviewDocumentName: null,
          reviewDocumentMime: null,
          reviewDocumentSize: null,
          reviewDocumentUploadedAt: null,
          reviewDocumentUploadedById: null,
        },
      });

      await logActivity({
        userId: req.user!.id,
        activityType: "DELETE",
        module: "qa",
        description: `Removed review document from inspection ${inspection.id}`,
        entityType: "InspectionRecord",
        entityId: inspection.id,
      });

      res.json({ ok: true });
    } catch (error: any) {
      console.error("DELETE /qa/inspections/:id/review-document error:", error);
      res.status(500).json({ error: error?.message || "Failed to remove review document" });
    }
  }
);

// ---------------------------------------------------------------------------
// QA Weight Checks — fill-weight verification samples
// ---------------------------------------------------------------------------

const WEIGHT_UNITS = new Set(["KG", "G"]);
const SAMPLE_TYPES = new Set(["PIECE", "PACK"]);

/** 8AM–12PM is the 1st half check; 12PM–5PM (and after) is the 2nd. */
function halfFor(date: Date): "FIRST" | "SECOND" {
  return date.getHours() < 12 ? "FIRST" : "SECOND";
}

function weightLabel(weight: unknown, unit: string) {
  const n = Number(weight);
  const pretty = Number.isInteger(n) ? n.toLocaleString() : n.toLocaleString(undefined, { maximumFractionDigits: 3 });
  return `${pretty} ${unit === "KG" ? "kg" : "g"}`;
}

const weightCheckInclude = {
  product: { select: { id: true, name: true, sku: true, unitOfMeasure: true } },
  machine: { select: { id: true, name: true, code: true } },
  recordedBy: { select: { id: true, fullName: true, role: true } },
} as const;

/**
 * GET /qa/weight-checks — recorded fill-weight samples, newest first.
 * Optional filters: date=YYYY-MM-DD, productId, machineId.
 */
router.get("/weight-checks", requirePermission("qa", "read"), async (req: Request, res: Response) => {
  try {
    const { date, productId, machineId } = req.query;
    const where: any = {};
    if (productId) where.productId = String(productId);
    if (machineId) where.machineId = String(machineId);
    if (date) {
      const start = new Date(`${String(date)}T00:00:00`);
      if (!Number.isNaN(start.getTime())) {
        const end = new Date(start);
        end.setHours(23, 59, 59, 999);
        where.recordedAt = { gte: start, lte: end };
      }
    }

    const records = await prisma.weightCheck.findMany({
      where,
      orderBy: { recordedAt: "desc" },
      take: 500,
      include: weightCheckInclude,
    });

    res.json({ records });
  } catch (error: any) {
    console.error("GET /qa/weight-checks error:", error);
    res.status(500).json({ error: error?.message || "Failed to load weight checks" });
  }
});

/**
 * POST /qa/weight-checks — record one or more fill-weight samples.
 *
 * Accepts `weights: [{ weight, weightUnit }]` (or a single `weight` /
 * `weightUnit`); each sample becomes its own check record for the product +
 * machine + half of the day, numbered sequentially. The recorder and the
 * timestamp are captured server-side.
 */
router.post("/weight-checks", requirePermission("qa", "create"), async (req: Request, res: Response) => {
  try {
    const { productId, machineId, sampleType, weights, weight, weightUnit, notes } = req.body ?? {};

    if (!productId || !machineId) {
      return res.status(400).json({ error: "Product and machine are required" });
    }

    const sample = String(sampleType ?? "PIECE").toUpperCase();
    if (!SAMPLE_TYPES.has(sample)) {
      return res.status(400).json({ error: "Sample type must be PIECE or PACK" });
    }

    const rawWeights: Array<{ weight?: unknown; weightUnit?: unknown }> = Array.isArray(weights)
      ? weights
      : [{ weight, weightUnit }];

    if (rawWeights.length === 0) {
      return res.status(400).json({ error: "Add at least one weight" });
    }

    const cleanWeights: Array<{ value: number; unit: string }> = [];
    for (let i = 0; i < rawWeights.length; i++) {
      const entry = rawWeights[i] ?? {};
      const unit = String(entry.weightUnit ?? "G").toUpperCase();
      if (!WEIGHT_UNITS.has(unit)) {
        return res.status(400).json({ error: `Weight ${i + 1}: unit must be KG or G` });
      }
      const value = Number(entry.weight);
      if (!Number.isFinite(value) || value <= 0) {
        return res.status(400).json({ error: `Weight ${i + 1} must be greater than zero` });
      }
      cleanWeights.push({ value, unit });
    }

    const [product, machine] = await Promise.all([
      prisma.material.findUnique({ where: { id: String(productId) }, select: { id: true, type: true } }),
      prisma.machine.findUnique({ where: { id: String(machineId) }, select: { id: true } }),
    ]);

    if (!product) return res.status(400).json({ error: "Product not found" });
    if (product.type !== "FINISHED") {
      return res.status(400).json({ error: "Weight checks are recorded against finished products" });
    }
    if (!machine) return res.status(400).json({ error: "Machine not found" });

    const when = new Date();
    const half = halfFor(when);
    const dayStart = new Date(when);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(when);
    dayEnd.setHours(23, 59, 59, 999);

    // Sequence of the check within this product + machine + half of the day.
    const priorChecks = await prisma.weightCheck.count({
      where: {
        productId: product.id,
        machineId: machine.id,
        half,
        recordedAt: { gte: dayStart, lte: dayEnd },
      },
    });

    const cleanNotes = typeof notes === "string" && notes.trim() ? notes.trim() : null;

    const records = await prisma.$transaction(
      cleanWeights.map((entry, i) =>
        prisma.weightCheck.create({
          data: {
            productId: product.id,
            machineId: machine.id,
            recordedById: req.user!.id,
            sampleType: sample,
            weight: entry.value,
            weightUnit: entry.unit,
            half,
            checkNumber: priorChecks + i + 1,
            notes: cleanNotes,
          },
          include: weightCheckInclude,
        })
      )
    );

    for (const record of records) {
      await logActivity({
        userId: req.user!.id,
        activityType: "CREATE",
        module: "qa",
        description: `Weight check recorded · ${record.product.name} · ${record.machine.name} · ${weightLabel(record.weight, record.weightUnit)}`,
        entityType: "WeightCheck",
        entityId: record.id,
        details: {
          productId: record.productId,
          machineId: record.machineId,
          sampleType: record.sampleType,
          weight: Number(record.weight),
          weightUnit: record.weightUnit,
          half: record.half,
          checkNumber: record.checkNumber,
        },
      });
    }

    res.status(201).json({ records, record: records[records.length - 1] });
  } catch (error: any) {
    console.error("POST /qa/weight-checks error:", error);
    res.status(500).json({ error: error?.message || "Failed to record weight check" });
  }
});

// ---------------------------------------------------------------------------
// QA Lab Tests — quality lab analysis results (moisture / CFU counts)
// ---------------------------------------------------------------------------

const labTestInclude = {
  product: { select: { id: true, name: true, sku: true, unitOfMeasure: true, type: true } },
  batchLot: { select: { id: true, batchNumber: true, lotCode: true, status: true } },
  recordedBy: { select: { id: true, fullName: true, role: true } },
} as const;

/**
 * GET /qa/lab-tests — recorded lab test results, newest first.
 * Optional filters: date=YYYY-MM-DD, productId.
 */
router.get("/lab-tests", requirePermission("qa", "read"), async (req: Request, res: Response) => {
  try {
    const { date, productId } = req.query;
    const where: any = {};
    if (productId) where.productId = String(productId);
    if (date) {
      const start = new Date(`${String(date)}T00:00:00`);
      if (!Number.isNaN(start.getTime())) {
        const end = new Date(start);
        end.setHours(23, 59, 59, 999);
        where.recordedAt = { gte: start, lte: end };
      }
    }

    const records = await prisma.labTest.findMany({
      where,
      orderBy: { recordedAt: "desc" },
      take: 500,
      include: labTestInclude,
    });

    res.json({ records });
  } catch (error: any) {
    console.error("GET /qa/lab-tests error:", error);
    res.status(500).json({ error: error?.message || "Failed to load lab tests" });
  }
});

/**
 * POST /qa/lab-tests — record one quality lab test result.
 * The recorder and timestamp are captured server-side.
 */
router.post("/lab-tests", requirePermission("qa", "create"), async (req: Request, res: Response) => {
  try {
    const { productId, batchLotId, moisture, bacteriaCfu, fungalCfu, verdict } = req.body ?? {};

    if (!productId) {
      return res.status(400).json({ error: "Product is required" });
    }

    const moistureValue = Number(moisture);
    if (!Number.isFinite(moistureValue) || moistureValue < 0 || moistureValue > 100) {
      return res.status(400).json({ error: "Moisture must be between 0 and 100 percent" });
    }

    // Isolate counts are free text (e.g. "100", "<10", "TNTC").
    const bacteria = bacteriaCfu !== null && bacteriaCfu !== undefined ? String(bacteriaCfu).trim() : "";
    if (!bacteria) {
      return res.status(400).json({ error: "Enter the bacteria isolate (CFU)" });
    }

    const fungal = fungalCfu !== null && fungalCfu !== undefined ? String(fungalCfu).trim() : "";
    if (!fungal) {
      return res.status(400).json({ error: "Enter the fungal isolate (CFU)" });
    }

    const verdictValue = typeof verdict === "string" ? verdict.trim() : "";
    if (!verdictValue) {
      return res.status(400).json({ error: "Verdict comment is required" });
    }

    const product = await prisma.material.findUnique({
      where: { id: String(productId) },
      select: { id: true, type: true },
    });
    if (!product) return res.status(400).json({ error: "Product not found" });
    if (product.type !== "FINISHED" && product.type !== "RAW") {
      return res.status(400).json({ error: "Lab tests are recorded against raw materials or finished products" });
    }

    // Raw materials must be tied to the batch lot that was sampled.
    let resolvedBatchLotId: string | null = null;
    if (product.type === "RAW") {
      if (!batchLotId) {
        return res.status(400).json({ error: "Select the batch lot for this raw material" });
      }
      const batchLot = await prisma.batchLot.findUnique({
        where: { id: String(batchLotId) },
        select: { id: true, materialId: true },
      });
      if (!batchLot) return res.status(400).json({ error: "Batch lot not found" });
      if (batchLot.materialId !== product.id) {
        return res.status(400).json({ error: "That batch lot does not belong to the selected raw material" });
      }
      resolvedBatchLotId = batchLot.id;
    } else if (batchLotId) {
      resolvedBatchLotId = String(batchLotId);
    }

    const record = await prisma.labTest.create({
      data: {
        productId: product.id,
        batchLotId: resolvedBatchLotId,
        recordedById: req.user!.id,
        moisture: moistureValue,
        bacteriaCfu: bacteria,
        fungalCfu: fungal,
        verdict: verdictValue,
      },
      include: labTestInclude,
    });

    const batchLabel = record.batchLot?.lotCode ?? record.batchLot?.batchNumber;
    await logActivity({
      userId: req.user!.id,
      activityType: "CREATE",
      module: "qa",
      description: `Lab test recorded · ${record.product.name}${batchLabel ? ` (${batchLabel})` : ""} · moisture ${Number(record.moisture)}% · bacteria ${record.bacteriaCfu} CFU · fungal ${record.fungalCfu} CFU · ${record.verdict}`,
      entityType: "LabTest",
      entityId: record.id,
      details: {
        productId: record.productId,
        batchLotId: record.batchLotId,
        moisture: Number(record.moisture),
        bacteriaCfu: record.bacteriaCfu,
        fungalCfu: record.fungalCfu,
        verdict: record.verdict,
      },
    });

    res.status(201).json({ record });
  } catch (error: any) {
    console.error("POST /qa/lab-tests error:", error);
    res.status(500).json({ error: error?.message || "Failed to record lab test" });
  }
});

export default router;
