import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/rbac.js";
import { prisma } from "../lib/db.js";
import { getStock, getLedgerHistory, postLedgerEntry } from "../lib/ledger.js";
import { LedgerEventType } from "@prisma/client";

const router: Router = Router();
router.use(requireAuth);

/** Error carrying the HTTP status to return (stock guards). */
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Derived balance for one material in one warehouse (optionally one batch). */
async function currentBalance(
  db: any,
  materialId: string,
  warehouseId: string,
  batchLotId?: string | null
): Promise<number> {
  const sum = await db.inventoryTransaction.aggregate({
    where: {
      materialId,
      warehouseId,
      ...(batchLotId ? { batchLotId } : {}),
    },
    _sum: { quantity: true },
  });
  return Number(sum._sum.quantity ?? 0);
}

/**
 * GET /stock — derived current stock (SUM of ledger entries).
 * Query: ?materialId=&warehouseId=&batchLotId=
 */
router.get("/stock", requirePermission("inventory", "read"), async (req: Request, res: Response) => {
  try {
    const stock = await getStock(prisma, {
      materialId: (req.query.materialId as string) || undefined,
      warehouseId: (req.query.warehouseId as string) || undefined,
      batchLotId: (req.query.batchLotId as string) || undefined,
      includeFinished: false,
    });
    res.json({ stock });
  } catch (error) {
    console.error("GET /stock error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

/**
 * GET /stock/history — full audit trail of ledger entries.
 * Query: ?materialId=&batchLotId=
 */
router.get("/stock/history", requirePermission("inventory", "read"), async (req: Request, res: Response) => {
  try {
    const history = await getLedgerHistory(prisma, {
      materialId: (req.query.materialId as string) || undefined,
      batchLotId: (req.query.batchLotId as string) || undefined,
      excludeFinished: true,
    });
    res.json({ history });
  } catch (error) {
    console.error("GET /stock/history error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

/**
 * POST /stock — Add a new product/good directly to the Inventory.
 */
/**
 * POST /stock/transfer — internal transfer (issue from A, receive to B).
 * Writes two ledger entries in one atomic transaction.
 */
router.post("/stock/transfer", requirePermission("inventory", "create"), async (req: Request, res: Response) => {
  try {
    const { materialId, batchLotId, quantity, fromWarehouseId, toWarehouseId, fromBinId, toBinId, notes } = req.body;
    if (!materialId || !quantity || !fromWarehouseId || !toWarehouseId) {
      return res.status(400).json({ error: "materialId, quantity, fromWarehouseId and toWarehouseId are required" });
    }
    if (fromWarehouseId === toWarehouseId) {
      return res.status(400).json({ error: "Source and destination warehouses must differ" });
    }

    const material = await prisma.material.findUnique({
      where: { id: materialId },
      select: { unitOfMeasure: true },
    });
    if (!material) return res.status(404).json({ error: "Material not found" });

    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ error: "Quantity must be greater than zero" });
    }

    const result = await prisma.$transaction(async (tx) => {
      // Stock can never go below zero: check the source before posting the pair.
      const available = await currentBalance(tx, materialId, fromWarehouseId, batchLotId ?? null);
      if (available <= 0) {
        throw new HttpError(400, "There is no stock left to transfer from the source warehouse.");
      }
      if (qty > available) {
        throw new HttpError(400, `Only ${available} ${material.unitOfMeasure} available in the source warehouse.`);
      }

      // OUT from source
      await postLedgerEntry(tx, {
        eventType: LedgerEventType.TRANSFER_OUT,
        materialId,
        batchLotId: batchLotId ?? null,
        warehouseId: fromWarehouseId,
        binId: fromBinId ?? null,
        quantity: -qty,
        unitOfMeasure: material.unitOfMeasure,
        referenceType: "TRANSFER",
        createdById: req.user!.id,
        notes: notes ?? null,
      });
      // IN to destination
      const entry = await postLedgerEntry(tx, {
        eventType: LedgerEventType.TRANSFER_IN,
        materialId,
        batchLotId: batchLotId ?? null,
        warehouseId: toWarehouseId,
        binId: toBinId ?? null,
        quantity: qty,
        unitOfMeasure: material.unitOfMeasure,
        referenceType: "TRANSFER",
        createdById: req.user!.id,
        notes: notes ?? null,
      });
      return entry;
    });

    res.status(201).json({ transaction: result });
  } catch (error: any) {
    if (!(error instanceof HttpError)) console.error("POST /stock/transfer error:", error);
    res.status(error?.status ?? 500).json({ error: error?.message || "Database error" });
  }
});

/**
 * POST /stock/adjustment — manual stock adjustment.
 *
 * Posts an ADJUSTMENT ledger entry straight away. The stock balance is the sum of
 * the ledger, so the adjustment counts as soon as it is posted — there is no
 * pending state. Who made it and why is recorded on the entry, which is the
 * audit trail for manual changes.
 *
 * (A real approval gate would need an approve endpoint that sets approvedById
 * plus a matching filter in getStock, so unapproved entries are excluded.)
 */
router.post("/stock/adjustment", requirePermission("inventory", "create"), async (req: Request, res: Response) => {
  try {
    const { materialId, batchLotId, warehouseId, quantity, reason } = req.body;
    if (!materialId || !quantity || !warehouseId) {
      return res.status(400).json({ error: "materialId, quantity and warehouseId are required" });
    }
    if (quantity === 0) return res.status(400).json({ error: "Adjustment quantity cannot be zero" });

    const material = await prisma.material.findUnique({ where: { id: materialId } });
    if (!material) return res.status(404).json({ error: "Material not found" });

    const qty = Number(quantity);

    const entry = await prisma.$transaction(async (tx) => {
      // A reduction may empty a batch, never overdraw it.
      if (qty < 0) {
        const available = await currentBalance(tx, materialId, warehouseId, batchLotId ?? null);
        if (available + qty < 0) {
          throw new HttpError(
            400,
            `Only ${available} ${material.unitOfMeasure} available — stock cannot go below zero.`
          );
        }
      }

      return postLedgerEntry(tx, {
        eventType: LedgerEventType.ADJUSTMENT,
        materialId,
        batchLotId: batchLotId ?? null,
        warehouseId,
        quantity: qty,
        unitOfMeasure: material.unitOfMeasure,
        referenceType: "ADJUSTMENT",
        createdById: req.user!.id,
        notes: reason ?? null,
      });
    });

    res.status(201).json({ adjustment: entry });
  } catch (error: any) {
    if (!(error instanceof HttpError)) console.error("POST /stock/adjustment error:", error);
    res.status(error?.status ?? 500).json({ error: error?.message || "Database error" });
  }
});

/**
 * GET /finished-goods — QA-released finished product batches with their
 * derived stock per warehouse and the production order that produced them.
 * (Finished goods ledger / dispatch source.)
 */
router.get("/finished-goods", requirePermission("inventory", "read"), async (req: Request, res: Response) => {
  try {
    const finishedMaterials = await prisma.material.findMany({
      where: { type: "FINISHED" },
      select: { id: true },
    });
    const ids = finishedMaterials.map((m) => m.id);

    const grouped = ids.length
      ? await prisma.inventoryTransaction.groupBy({
          by: ["materialId", "warehouseId", "batchLotId"],
          where: { materialId: { in: ids }, batchLotId: { not: null } },
          _sum: { quantity: true },
        })
      : [];

    const materialIds = [...new Set(grouped.map((g) => g.materialId))];
    const warehouseIds = [...new Set(grouped.map((g) => g.warehouseId))];
    const batchIds = [...new Set(grouped.map((g) => g.batchLotId).filter(Boolean))] as string[];

    const [materials, warehouses, batchLots, prodOrders] = await Promise.all([
      materialIds.length
        ? prisma.material.findMany({ where: { id: { in: materialIds } }, select: { id: true, name: true, sku: true, unitOfMeasure: true } })
        : Promise.resolve([]),
      warehouseIds.length
        ? prisma.warehouse.findMany({ where: { id: { in: warehouseIds } }, select: { id: true, name: true, code: true } })
        : Promise.resolve([]),
      batchIds.length
        ? prisma.batchLot.findMany({ where: { id: { in: batchIds } }, select: { id: true, batchNumber: true, status: true, manufacturingDate: true, expiryDate: true } })
        : Promise.resolve([]),
      batchIds.length
        ? prisma.productionOrder.findMany({ where: { finishedBatchId: { in: batchIds } }, select: { id: true, orderNumber: true, finishedBatchId: true } })
        : Promise.resolve([]),
    ]);

    const materialMap = new Map(materials.map((m) => [m.id, m]));
    const warehouseMap = new Map(warehouses.map((w) => [w.id, w]));
    const batchMap = new Map(batchLots.map((b) => [b.id, b]));
    const orderMap = new Map(prodOrders.map((o) => [o.finishedBatchId, o]));

    const rows = grouped.map((g) => {
      const material = materialMap.get(g.materialId);
      const warehouse = warehouseMap.get(g.warehouseId);
      const batch = batchMap.get(g.batchLotId ?? "");
      const order = orderMap.get(g.batchLotId ?? "");
      return {
        materialId: g.materialId,
        materialName: material?.name ?? "—",
        sku: material?.sku ?? "",
        unitOfMeasure: material?.unitOfMeasure ?? "",
        warehouseId: g.warehouseId,
        warehouseName: warehouse?.name ?? "—",
        warehouseCode: warehouse?.code ?? "",
        batchLotId: g.batchLotId,
        batchNumber: batch?.batchNumber ?? "—",
        batchStatus: batch?.status ?? "—",
        manufacturingDate: batch?.manufacturingDate ?? null,
        expiryDate: batch?.expiryDate ?? null,
        quantity: Number(g._sum.quantity ?? 0),
        orderNumber: order?.orderNumber ?? null,
      };
    });

    res.json({ finishedGoods: rows });
  } catch (error) {
    console.error("GET /finished-goods error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

/**
 * GET /finished-goods/daily — finished goods as a DAILY stock ledger.
 *
 * One row per product per production/movement date (newest first) with that
 * day's output, outbound movement and the running balance. The latest row
 * carries the product's current stock. Batch-level balances are returned too
 * so the UI can still dispatch from a specific batch/warehouse.
 */
router.get("/finished-goods/daily", requirePermission("inventory", "read"), async (_req: Request, res: Response) => {
  try {
    const finishedMaterials = await prisma.material.findMany({
      where: { type: "FINISHED" },
      select: { id: true, name: true, sku: true, unitOfMeasure: true },
    });
    if (!finishedMaterials.length) return res.json({ products: [] });

    const materialIds = finishedMaterials.map((m) => m.id);
    // Finished output from the production station carries no batch lot (the
    // grinding batch number is the identity), so those rows are included too.
    const transactions = await prisma.inventoryTransaction.findMany({
      where: { materialId: { in: materialIds } },
      select: {
        materialId: true,
        batchLotId: true,
        warehouseId: true,
        quantity: true,
        eventType: true,
        referenceType: true,
        referenceId: true,
        createdAt: true,
      },
      orderBy: { createdAt: "asc" },
    });
    if (!transactions.length) return res.json({ products: [] });

    const batchIds = [...new Set(transactions.map((t) => t.batchLotId).filter(Boolean))] as string[];
    const warehouseIds = [...new Set(transactions.map((t) => t.warehouseId))];

    const [batchLots, warehouses, prodOrders] = await Promise.all([
      prisma.batchLot.findMany({
        where: { id: { in: batchIds } },
        select: {
          id: true,
          batchNumber: true,
          status: true,
          manufacturingDate: true,
          expiryDate: true,
        },
      }),
      prisma.warehouse.findMany({
        where: { id: { in: warehouseIds } },
        select: { id: true, name: true, code: true },
      }),
      prisma.productionOrder.findMany({
        where: { finishedBatchId: { in: batchIds } },
        select: { orderNumber: true, finishedBatchId: true },
      }),
    ]);

    const batchMap = new Map(batchLots.map((b) => [b.id, b]));
    const warehouseMap = new Map(warehouses.map((w) => [w.id, w]));
    const orderMap = new Map(prodOrders.map((o) => [o.finishedBatchId, o.orderNumber]));

    type Line = {
      batchLotId: string | null;
      batchNumber: string;
      batchStatus: string;
      manufacturingDate: Date | null;
      expiryDate: Date | null;
      warehouseId: string;
      warehouseName: string;
      warehouseCode: string;
      orderNumber: string | null;
      qtyIn: number;
      qtyOut: number;
      onHand: number;
    };

    const byMaterial = new Map<string, typeof transactions>();
    for (const tx of transactions) {
      const list = byMaterial.get(tx.materialId);
      if (list) list.push(tx);
      else byMaterial.set(tx.materialId, [tx]);
    }

    const products = finishedMaterials
      .map((material) => {
        const txs = byMaterial.get(material.id) ?? [];

        // Current balance per batch + warehouse (sum of the whole ledger).
        const balanceKey = (batchLotId: string, warehouseId: string) => `${batchLotId}|${warehouseId}`;
        const balances = new Map<string, number>();
        const days = new Map<
          string,
          { produced: number; qtyIn: number; qtyOut: number; lines: Map<string, { qtyIn: number; qtyOut: number }> }
        >();

        for (const tx of txs) {
          const balanceLot = tx.batchLotId ?? 'unbatched';
          const key = balanceKey(balanceLot, tx.warehouseId);
          const qty = Number(tx.quantity);
          balances.set(key, (balances.get(key) ?? 0) + qty);

          const date = tx.createdAt.toISOString().slice(0, 10);
          let day = days.get(date);
          if (!day) {
            day = { produced: 0, qtyIn: 0, qtyOut: 0, lines: new Map() };
            days.set(date, day);
          }
          if (qty >= 0) day.qtyIn += qty;
          else day.qtyOut += Math.abs(qty);
          if (tx.eventType === "PROD_OUTPUT") day.produced += qty;

          const line = day.lines.get(key) ?? { qtyIn: 0, qtyOut: 0 };
          if (qty >= 0) line.qtyIn += qty;
          else line.qtyOut += Math.abs(qty);
          day.lines.set(key, line);
        }

        // Running balance, newest first for display.
        const ordered = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
        let running = 0;
        const daysOut = ordered.map(([date, day]) => {
          const net = day.qtyIn - day.qtyOut;
          running += net;
          return {
            date,
            produced: day.produced,
            qtyIn: day.qtyIn,
            qtyOut: day.qtyOut,
            net,
            closingBalance: running,
            lines: [...day.lines.entries()].map(([key, line]) => {
              const [batchKey, warehouseId] = key.split("|");
              const batchLotId = batchKey === 'unbatched' ? null : batchKey;
              const batch = batchLotId ? batchMap.get(batchLotId) : undefined;
              const warehouse = warehouseMap.get(warehouseId);
              return {
                batchLotId,
                batchNumber: batch?.batchNumber ?? 'Unbatched',
                batchStatus: batch?.status ?? '—',
                manufacturingDate: batch?.manufacturingDate ?? null,
                expiryDate: batch?.expiryDate ?? null,
                warehouseId,
                warehouseName: warehouse?.name ?? "—",
                warehouseCode: warehouse?.code ?? "",
                orderNumber: batchLotId ? orderMap.get(batchLotId) ?? null : null,
                qtyIn: line.qtyIn,
                qtyOut: line.qtyOut,
                onHand: balances.get(key) ?? 0,
              } as Line;
            }),
          };
        });

        const currentBatches: Line[] = [...balances.entries()]
          .filter(([, qty]) => Math.abs(qty) > 0.00001)
          .map(([key, qty]) => {
            const [batchKey, warehouseId] = key.split("|");
            const batchLotId = batchKey === 'unbatched' ? null : batchKey;
            const batch = batchLotId ? batchMap.get(batchLotId) : undefined;
            const warehouse = warehouseMap.get(warehouseId);
            return {
              batchLotId,
              batchNumber: batch?.batchNumber ?? 'Unbatched',
              batchStatus: batch?.status ?? '—',
              manufacturingDate: batch?.manufacturingDate ?? null,
              expiryDate: batch?.expiryDate ?? null,
              warehouseId,
              warehouseName: warehouse?.name ?? "—",
              warehouseCode: warehouse?.code ?? "",
              orderNumber: batchLotId ? orderMap.get(batchLotId) ?? null : null,
              qtyIn: 0,
              qtyOut: 0,
              onHand: qty,
            } as Line;
          })
          .sort((a, b) => b.onHand - a.onHand);

        return {
          materialId: material.id,
          materialName: material.name,
          sku: material.sku,
          unitOfMeasure: material.unitOfMeasure,
          producedTotal: daysOut.reduce((sum, d) => sum + d.produced, 0),
          currentStock: running,
          latestDate: daysOut.length ? daysOut[daysOut.length - 1].date : null,
          batches: currentBatches,
          days: daysOut.slice().reverse(),
        };
      })
      .filter((p) => p.days.length > 0)
      .sort((a, b) => a.materialName.localeCompare(b.materialName));

    res.json({ products });
  } catch (error) {
    console.error("GET /finished-goods/daily error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

export default router;

/**
 * PUT /stock/:materialId — update stock item (minimum quantity).
 * Only updates the material's minQuantity field.
 */
router.put("/stock/:materialId", requirePermission("inventory", "update"), async (req: Request, res: Response) => {
  try {
    const { materialId } = req.params;
    const { minQuantity } = req.body;

    if (minQuantity === undefined) {
      return res.status(400).json({ error: "minQuantity is required" });
    }

    const material = await prisma.material.update({
      where: { id: materialId },
      data: {
        minQuantity: Number(minQuantity) || 0,
      },
      select: {
        id: true,
        name: true,
        sku: true,
        minQuantity: true,
      },
    });

    console.log(`Updated material ${materialId} minQuantity to ${minQuantity}`);

    res.json({ success: true, material });
  } catch (error: any) {
    console.error("PUT /stock/:materialId error:", error);
    if (error.code === "P2025") {
      return res.status(404).json({ error: "Material not found" });
    }
    res.status(500).json({ error: error?.message || "Failed to update stock item" });
  }
});

/**
 * DELETE /stock/history/:id — delete a ledger entry (reverses the transaction).
 * Only deletes the single entry (inventory manager/admin role).
 */
router.delete("/stock/history/:id", requirePermission("inventory", "delete"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    // Find the entry to verify it exists
    const entry = await prisma.inventoryTransaction.findUnique({
      where: { id },
    });

    if (!entry) {
      return res.status(404).json({ error: "Ledger entry not found" });
    }

    // Delete the entry
    await prisma.inventoryTransaction.delete({
      where: { id },
    });

    console.log(`Deleted ledger entry ${id} (${entry.eventType}, quantity: ${entry.quantity})`);

    res.json({ success: true, message: "Ledger entry deleted" });
  } catch (error: any) {
    console.error("DELETE /stock/history/:id error:", error);
    res.status(500).json({ error: error?.message || "Failed to delete ledger entry" });
  }
});
