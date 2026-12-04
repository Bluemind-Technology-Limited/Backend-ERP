import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/rbac.js";
import { prisma } from "../lib/db.js";
import { handleApiError, validateRequired } from "../lib/errorHandler.js";
import { buildPackLabel, normalizePackUnit, parsePackLabel } from "../lib/uom.js";
import { logActivity } from "../services/userActivityLogger.js";
import { MaterialType, RecordStatus } from "@prisma/client";

const router: Router = Router();
router.use(requireAuth);

/**
 * Resolve the pack definition from a request body.
 *
 * Preferred: `packSize` + `packUnit` (25 + KG). Legacy `unitOfMeasure` inputs
 * are accepted when they look like a rendered label ("25 KG") or a plain unit
 * ("kg", treated as 1 × KG).
 */
function resolvePackInput(body: any) {
  const hasPack = body?.packSize !== undefined || body?.packUnit !== undefined;
  if (hasPack) {
    const packSize = Number(body.packSize ?? 1);
    if (!Number.isFinite(packSize) || packSize <= 0) {
      throw new Error("Pack size must be greater than zero");
    }
    return { packSize, packUnit: normalizePackUnit(body.packUnit ?? "KG") };
  }

  const parsed = parsePackLabel(body?.unitOfMeasure);
  if (parsed) return parsed;

  try {
    return { packSize: 1, packUnit: normalizePackUnit(body?.unitOfMeasure ?? "KG") };
  } catch {
    return { packSize: 1, packUnit: "KG" as const };
  }
}

/** How much history a material has — drives the pack-change confirmation. */
async function getMaterialUsage(materialId: string) {
  const [batches, ledger, poLines, bomLines, consignmentLines, requisitionLines] =
    await Promise.all([
      prisma.batchLot.count({ where: { materialId } }),
      prisma.inventoryTransaction.count({ where: { materialId } }),
      prisma.purchaseOrderItem.count({ where: { materialId } }),
      prisma.bomIngredient.count({ where: { materialId } }),
      prisma.consignmentItem.count({ where: { materialId } }),
      prisma.requisitionItem.count({ where: { materialId } }),
    ]);

  return {
    batches,
    ledger,
    poLines,
    bomLines,
    consignmentLines,
    requisitionLines,
    total: batches + ledger + poLines + bomLines + consignmentLines + requisitionLines,
  };
}

// ---------------------------------------------------------------------------
// Warehouses
// ---------------------------------------------------------------------------

router.get("/warehouses", requirePermission("master_data", "read"), async (req: Request, res: Response) => {
  try {
    const identifier = typeof req.query.identifier === "string" ? req.query.identifier.toUpperCase() : undefined;
    if (identifier && !["MATERIAL", "FINISHED"].includes(identifier)) {
      return res.status(400).json({ error: "identifier must be MATERIAL or FINISHED" });
    }
    const warehouses = await prisma.warehouse.findMany({
      where: identifier ? { identifier } : undefined,
      orderBy: { createdAt: "asc" },
      include: {
        zones: { include: { bins: true }, orderBy: { name: "asc" } },
      },
    });
    res.json({ warehouses });
  } catch (error) {
    return handleApiError(error, res, "GET /master-data/warehouses");
  }
});

router.post("/warehouses", requirePermission("master_data", "create"), async (req: Request, res: Response) => {
  try {
    const { name, code, address, identifier, status } = req.body;
    if (!name || !code) {
      return res.status(400).json({ error: "name and code are required" });
    }
    const holds = String(identifier ?? "MATERIAL").toUpperCase();
    if (!["MATERIAL", "FINISHED"].includes(holds)) {
      return res.status(400).json({ error: "identifier must be MATERIAL or FINISHED" });
    }
    const warehouse = await prisma.warehouse.create({
      data: { name, code, address, identifier: holds, status: status ?? "ACTIVE" },
    });
    res.status(201).json({ warehouse });
  } catch (error: any) {
    if (error?.code === "P2002") return res.status(409).json({ error: `Warehouse code "${req.body.code}" already exists` });
    console.error("POST /master-data/warehouses error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.patch("/warehouses/:id", requirePermission("master_data", "update"), async (req: Request, res: Response) => {
  try {
    const { name, address, identifier, status } = req.body;
    let holds: string | undefined;
    if (identifier !== undefined) {
      holds = String(identifier).toUpperCase();
      if (!["MATERIAL", "FINISHED"].includes(holds)) {
        return res.status(400).json({ error: "identifier must be MATERIAL or FINISHED" });
      }
    }
    const warehouse = await prisma.warehouse.update({
      where: { id: req.params.id },
      data: { name, address, ...(holds ? { identifier: holds } : {}), status },
    });
    res.json({ warehouse });
  } catch (error) {
    console.error("PATCH /master-data/warehouses/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.delete("/warehouses/:id", requirePermission("master_data", "delete"), async (req: Request, res: Response) => {
  try {
    await prisma.warehouse.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (error: any) {
    if (error?.code === "P2003") return res.status(409).json({ error: "Cannot delete: warehouse has zones/bins or transactions" });
    console.error("DELETE /master-data/warehouses/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

// ---------------------------------------------------------------------------
// Zones
// ---------------------------------------------------------------------------

router.post("/zones", requirePermission("master_data", "create"), async (req: Request, res: Response) => {
  try {
    const { warehouseId, name, code } = req.body;
    if (!warehouseId || !name || !code) {
      return res.status(400).json({ error: "warehouseId, name and code are required" });
    }
    const zone = await prisma.zone.create({
      data: { warehouseId, name, code },
    });
    res.status(201).json({ zone });
  } catch (error) {
    console.error("POST /master-data/zones error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.patch("/zones/:id", requirePermission("master_data", "update"), async (req: Request, res: Response) => {
  try {
    const { name, code, status } = req.body;
    const zone = await prisma.zone.update({
      where: { id: req.params.id },
      data: { name, code, status },
    });
    res.json({ zone });
  } catch (error) {
    console.error("PATCH /master-data/zones/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.delete("/zones/:id", requirePermission("master_data", "delete"), async (req: Request, res: Response) => {
  try {
    await prisma.zone.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (error) {
    console.error("DELETE /master-data/zones/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

// ---------------------------------------------------------------------------
// Bins
// ---------------------------------------------------------------------------

router.post("/bins", requirePermission("master_data", "create"), async (req: Request, res: Response) => {
  try {
    const { zoneId, warehouseId, name, code } = req.body;
    if (!zoneId || !warehouseId || !name || !code) {
      return res.status(400).json({ error: "zoneId, warehouseId, name and code are required" });
    }
    const bin = await prisma.warehouseBin.create({
      data: { zoneId, warehouseId, name, code },
    });
    res.status(201).json({ bin });
  } catch (error) {
    console.error("POST /master-data/bins error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.patch("/bins/:id", requirePermission("master_data", "update"), async (req: Request, res: Response) => {
  try {
    const { name, code, status } = req.body;
    const bin = await prisma.warehouseBin.update({
      where: { id: req.params.id },
      data: { name, code, status },
    });
    res.json({ bin });
  } catch (error) {
    console.error("PATCH /master-data/bins/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.delete("/bins/:id", requirePermission("master_data", "delete"), async (req: Request, res: Response) => {
  try {
    await prisma.warehouseBin.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (error) {
    console.error("DELETE /master-data/bins/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

/**
 * GET /warehouse-bins — flat, active-bin list for pickers (e.g. distributing a
 * consignment to a bin). Query: ?warehouseId=
 */
router.get("/warehouse-bins", requirePermission("master_data", "read"), async (req: Request, res: Response) => {
  try {
    const { warehouseId } = req.query;
    const bins = await prisma.warehouseBin.findMany({
      where: {
        ...(warehouseId ? { warehouseId: String(warehouseId) } : {}),
        status: "ACTIVE",
      },
      select: {
        id: true,
        name: true,
        code: true,
        zoneId: true,
        warehouseId: true,
        status: true,
        zone: { select: { name: true } },
      },
      orderBy: [{ warehouseId: "asc" }, { code: "asc" }],
    });

    res.json({
      bins: bins.map((bin) => ({
        id: bin.id,
        name: bin.name,
        code: bin.code,
        // Older views read `binCode`; keep it as an alias of `code`.
        binCode: bin.code,
        zoneId: bin.zoneId,
        zoneName: bin.zone?.name ?? null,
        warehouseId: bin.warehouseId,
        status: bin.status,
      })),
    });
  } catch (error) {
    return handleApiError(error, res, "GET /master-data/warehouse-bins");
  }
});

// ---------------------------------------------------------------------------
// Materials (Material Master)
// ---------------------------------------------------------------------------

router.get("/materials", requirePermission("master_data", "read"), async (req: Request, res: Response) => {
  try {
    const { type, status, q, supplierId } = req.query;
    const materials = await prisma.material.findMany({
      where: {
        ...(type ? { type: type as MaterialType } : {}),
        ...(status ? { status: status as RecordStatus } : {}),
        ...(supplierId
          ? { suppliers: { some: { supplierId: supplierId as string } } }
          : {}),
        ...(q
          ? {
              OR: [
                { name: { contains: q as string, mode: "insensitive" } },
                { sku: { contains: q as string, mode: "insensitive" } },
                { barcode: { contains: q as string, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      include: {
        suppliers: {
          include: {
            supplier: {
              select: {
                id: true,
                name: true,
                contactPerson: true,
                email: true,
                phone: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    res.json({ materials });
  } catch (error) {
    return handleApiError(error, res, "GET /master-data/materials");
  }
});

router.post("/materials", requirePermission("master_data", "create"), async (req: Request, res: Response) => {
  try {
    const { name, sku, type, category, unitOfMeasure, packSize, packUnit, barcode, defaultExpiryDate, shelfLifeDays, requiresLot, attachments, supplierIds, traceabilityCode } = req.body;
    if (!name || !type) {
      return res.status(400).json({ error: "name and type are required" });
    }
    const pack = resolvePackInput(req.body);
    const unitLabel = buildPackLabel(pack.packSize, pack.packUnit);
    const shelfLife = shelfLifeDays === undefined || shelfLifeDays === null || shelfLifeDays === "" ? null : Number(shelfLifeDays);
    if (shelfLife !== null && (!Number.isFinite(shelfLife) || shelfLife <= 0)) {
      return res.status(400).json({ error: "shelfLifeDays must be a positive number of days" });
    }
    const expiry = defaultExpiryDate
      ? new Date(defaultExpiryDate)
      : shelfLife !== null
        ? new Date(Date.now() + shelfLife * 86_400_000)
        : null;
    const finalSku = sku && sku.trim() !== "" ? sku : `SKU-${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
    const material = await prisma.material.create({
      data: {
        name,
        sku: finalSku,
        type,
        category: category ?? null,
        unitOfMeasure: unitLabel,
        packSize: pack.packSize,
        packUnit: pack.packUnit,
        barcode: barcode ?? null,
        defaultExpiryDate: expiry,
        shelfLifeDays: shelfLife,
        requiresLot: requiresLot ?? true,
        traceabilityCode: traceabilityCode ? String(traceabilityCode).trim() : null,
        attachments: attachments ?? [],
        suppliers: Array.isArray(supplierIds) && supplierIds.length
          ? { create: supplierIds.map((sid: string) => ({ supplierId: sid })) }
          : undefined,
      },
    });
    res.status(201).json({ material });
  } catch (error: any) {
    if (error?.code === "P2002") return res.status(409).json({ error: `SKU "${req.body.sku}" already exists` });
    if (error?.message?.includes("Pack size") || error?.message?.includes("Unit must be")) {
      return res.status(400).json({ error: error.message });
    }
    console.error("POST /master-data/materials error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.patch("/materials/:id", requirePermission("master_data", "update"), async (req: Request, res: Response) => {
  try {
    const { name, type, category, unitOfMeasure, packSize, packUnit, barcode, defaultExpiryDate, shelfLifeDays, requiresLot, attachments, status, supplierIds, traceabilityCode, forcePackChange } = req.body;
    const forcedPackChange = forcePackChange === true || forcePackChange === "true";
    const shelfLife = shelfLifeDays === undefined
      ? undefined
      : shelfLifeDays === null || shelfLifeDays === ""
        ? null
        : Number(shelfLifeDays);
    if (shelfLife !== undefined && shelfLife !== null && (!Number.isFinite(shelfLife) || shelfLife <= 0)) {
      return res.status(400).json({ error: "shelfLifeDays must be a positive number of days" });
    }

    // Pack edits are allowed freely for unused materials. If the material has
    // history, the client must explicitly confirm the change (forcePackChange),
    // which is recorded in the audit trail.
    let packUpdate: { packSize: number; packUnit: string; unitOfMeasure: string } | null = null;
    let packChangeAudit: {
      oldLabel: string;
      newLabel: string;
      usage: Awaited<ReturnType<typeof getMaterialUsage>>;
    } | null = null;
    if (packSize !== undefined || packUnit !== undefined || unitOfMeasure !== undefined) {
      const existing = await prisma.material.findUnique({
        where: { id: req.params.id },
        select: { packSize: true, packUnit: true, unitOfMeasure: true },
      });
      if (!existing) return res.status(404).json({ error: "Material not found" });

      const requested =
        packSize !== undefined || packUnit !== undefined
          ? resolvePackInput({
              packSize: packSize ?? existing.packSize,
              packUnit: packUnit ?? existing.packUnit,
            })
          : parsePackLabel(unitOfMeasure);

      if (requested) {
        const changed =
          Number(requested.packSize) !== Number(existing.packSize) ||
          normalizePackUnit(requested.packUnit) !== normalizePackUnit(existing.packUnit);

        if (changed) {
          const usage = await getMaterialUsage(req.params.id);
          const requestedLabel = buildPackLabel(requested.packSize, requested.packUnit);

          if (usage.total > 0 && !forcedPackChange) {
            return res.status(409).json({
              error:
                "This material already has stock, batch, BOM or purchasing history. Confirm the pack change to save it.",
              code: "PACK_CHANGE_REQUIRES_CONFIRMATION",
              requiresConfirmation: true,
              usage: usage.total,
              currentPack: {
                packSize: Number(existing.packSize),
                packUnit: existing.packUnit,
                unitOfMeasure: existing.unitOfMeasure,
              },
              requestedPack: {
                packSize: requested.packSize,
                packUnit: requested.packUnit,
                unitOfMeasure: requestedLabel,
              },
            });
          }

          if (usage.total > 0) {
            packChangeAudit = {
              oldLabel: existing.unitOfMeasure,
              newLabel: requestedLabel,
              usage,
            };
          }
        }

        packUpdate = {
          packSize: requested.packSize,
          packUnit: requested.packUnit,
          unitOfMeasure: buildPackLabel(requested.packSize, requested.packUnit),
        };
      }
    }

    const material = await prisma.material.update({
      where: { id: req.params.id },
      data: {
        name,
        type,
        category,
        ...(packUpdate ?? {}),
        barcode,
        shelfLifeDays: shelfLife,
        defaultExpiryDate:
          defaultExpiryDate !== undefined
            ? (defaultExpiryDate ? new Date(defaultExpiryDate) : null)
            : shelfLife !== undefined && shelfLife !== null
              ? new Date(Date.now() + shelfLife * 86_400_000)
              : undefined,
        requiresLot,
        traceabilityCode: traceabilityCode !== undefined ? (traceabilityCode ? String(traceabilityCode).trim() : null) : undefined,
        attachments,
        status,
        ...(Array.isArray(supplierIds)
          ? {
              suppliers: {
                deleteMany: {},
                create: supplierIds.map((sid: string) => ({ supplierId: sid })),
              },
            }
          : {}),
      },
    });

    if (packChangeAudit) {
      await logActivity({
        userId: req.user!.id,
        activityType: "UPDATE",
        module: "admin",
        description: `Pack changed for ${material.name}: ${packChangeAudit.oldLabel} → ${packChangeAudit.newLabel} (confirmed despite existing history)`,
        entityType: "Material",
        entityId: material.id,
        details: {
          oldPack: packChangeAudit.oldLabel,
          newPack: packChangeAudit.newLabel,
          usage: packChangeAudit.usage,
        },
      });
    }

    res.json({ material });
  } catch (error: any) {
    if (error?.statusCode) return res.status(error.statusCode).json({ error: error.message });
    if (error?.code === "P2002") {
      return res.status(409).json({ error: `SKU "${req.body.sku ?? ""}" already exists` });
    }
    if (error?.message?.includes("Pack size") || error?.message?.includes("Unit must be")) {
      return res.status(400).json({ error: error.message });
    }
    console.error("PATCH /master-data/materials/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.delete("/materials/:id", requirePermission("master_data", "delete"), async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    await prisma.$transaction(async (tx) => {
      // 1. Get all batches for this material to handle relations
      const batches = await tx.batchLot.findMany({ where: { materialId: id }, select: { id: true } });
      const batchIds = batches.map(b => b.id);

      // 2. Get all BOM Versions where this is the finished SKU
      const boms = await tx.bom.findMany({ where: { finishedSkuId: id }, select: { id: true } });
      const bomIds = boms.map((bom: any) => bom.id);

      // 3. Cleanup Production Orders linked to these BOM Versions
      // (ProductionIngredient will be cleaned up in step 4 anyway)
      await tx.productionOrder.deleteMany({ where: { bomId: { in: bomIds } } });

      // 4. Cleanup references in other Production Orders (where this material was a finished batch)
      await tx.productionOrder.updateMany({ 
        where: { finishedBatchId: { in: batchIds } }, 
        data: { finishedBatchId: null } 
      });

      // 5. Cleanup Production Ingredients
      await (tx as any).productionIngredient.deleteMany({ where: { materialId: id } });

      // 6. Cleanup Inventory Transactions
      await tx.inventoryTransaction.deleteMany({ where: { materialId: id } });

      // 7. Cleanup Inspection Records
      await tx.inspectionRecord.deleteMany({ where: { materialId: id } });

      // 8. Cleanup GRN items
      await tx.goodsReceiptItem.deleteMany({ where: { materialId: id } });

      // 9. Cleanup PO items
      await tx.purchaseOrderItem.deleteMany({ where: { materialId: id } });

      // 10. Cleanup Requisition items
      await tx.requisitionItem.deleteMany({ where: { materialId: id } });

      // 11. Cleanup BOM ingredients
      await tx.bomIngredient.deleteMany({ where: { materialId: id } });

      // 12. Cleanup BOM versions (where this is the output SKU)
      await tx.bom.deleteMany({ where: { finishedSkuId: id } });

      // 13. Cleanup Material Supplier links
      await tx.materialSupplier.deleteMany({ where: { materialId: id } });

      // 14. Cleanup Batches
      await tx.batchLot.deleteMany({ where: { materialId: id } });

      // 15. Finally delete material
      await tx.material.delete({ where: { id } });
    });
    res.json({ ok: true });
  } catch (error: any) {
    console.error("DELETE /master-data/materials/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

// ---------------------------------------------------------------------------
// Suppliers (Supplier Directory)
// ---------------------------------------------------------------------------

router.get("/suppliers", requirePermission("master_data", "read"), async (req: Request, res: Response) => {
  try {
    const { q, status } = req.query;
    const suppliers = await prisma.supplier.findMany({
      where: {
        ...(status ? { status: status as RecordStatus } : {}),
        ...(q
          ? {
              OR: [
                { name: { contains: q as string, mode: "insensitive" } },
                { contactPerson: { contains: q as string, mode: "insensitive" } },
                { email: { contains: q as string, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    res.json({ suppliers });
  } catch (error) {
    console.error("GET /master-data/suppliers error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.post("/suppliers", requirePermission("master_data", "create"), async (req: Request, res: Response) => {
  try {
    const { name, contactPerson, email, phone, address, taxId, vendorCode } = req.body;
    if (!name) return res.status(400).json({ error: "name is required" });
    const supplier = await prisma.supplier.create({
      data: {
        name,
        contactPerson,
        email,
        phone,
        address,
        taxId,
        vendorCode: vendorCode ? String(vendorCode).trim() : null,
      },
    });
    res.status(201).json({ supplier });
  } catch (error) {
    console.error("POST /master-data/suppliers error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.patch("/suppliers/:id", requirePermission("master_data", "update"), async (req: Request, res: Response) => {
  try {
    const { name, contactPerson, email, phone, address, taxId, status, vendorCode } = req.body;
    const supplier = await prisma.supplier.update({
      where: { id: req.params.id },
      data: {
        name,
        contactPerson,
        email,
        phone,
        address,
        taxId,
        status,
        vendorCode: vendorCode !== undefined ? (vendorCode ? String(vendorCode).trim() : null) : undefined,
      },
    });
    res.json({ supplier });
  } catch (error) {
    console.error("PATCH /master-data/suppliers/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

router.delete("/suppliers/:id", requirePermission("master_data", "delete"), async (req: Request, res: Response) => {
  try {
    const id = req.params.id;
    await prisma.$transaction(async (tx) => {
      // 1. Get all POs for this supplier
      const pos = await tx.purchaseOrder.findMany({ where: { supplierId: id }, select: { id: true } });
      const poIds = pos.map(p => p.id);

      // 2. Cleanup Goods Receipts linked to these POs
      // (GoodsReceiptItem will cascade delete)
      await tx.goodsReceipt.deleteMany({ where: { poId: { in: poIds } } });

      // 3. Cleanup Purchase Orders
      // (PurchaseOrderItem will cascade delete)
      await tx.purchaseOrder.deleteMany({ where: { supplierId: id } });

      // 4. Cleanup Material links
      await tx.materialSupplier.deleteMany({ where: { supplierId: id } });

      // 5. Finally delete supplier
      await tx.supplier.delete({ where: { id } });
    });
    res.json({ ok: true });
  } catch (error: any) {
    console.error("DELETE /master-data/suppliers/:id error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

export default router;
