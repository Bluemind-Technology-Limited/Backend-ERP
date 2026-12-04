import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/rbac.js";
import { prisma } from "../lib/db.js";
import * as auditReportService from "../services/auditReportService.js";

const router: Router = Router();
router.use(requireAuth);

/**
 * GET /reports/production-efficiency — yield % per production order (actual/target).
 */
router.get("/production-efficiency", requirePermission("reports", "read"), async (req: Request, res: Response) => {
  try {
    const orders = await prisma.productionOrder.findMany({
      include: {
        bom: {
          select: {
            productName: true,
            expectedYield: true,
            finishedSku: { select: { name: true, sku: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    const rows = orders.map((o) => {
      const batches = Number(o.targetQuantity);
      // The order target is a batch count; yield % compares finished units to
      // what those batches should have produced.
      const target = batches * Number(o.bom.expectedYield ?? 0);
      const actual = o.actualYield ? Number(o.actualYield) : null;
      const yieldPct = actual !== null && target > 0 ? Math.round((actual / target) * 1000) / 10 : null;
      return {
        orderNumber: o.orderNumber,
        productName: o.bom.finishedSku?.name ?? o.bom.productName,
        sku: o.bom.finishedSku?.sku ?? "",
        status: o.status,
        batches,
        targetQuantity: target,
        actualYield: actual,
        yieldPct,
        completedAt: o.actualEnd ?? null,
      };
    });

    const completed = rows.filter((r) => r.yieldPct !== null);
    const summary = {
      totalOrders: rows.length,
      completedOrders: completed.length,
      avgYieldPct: completed.length
        ? Math.round((completed.reduce((sum, r) => sum + (r.yieldPct ?? 0), 0) / completed.length) * 10) / 10
        : null,
      inProgress: rows.filter((r) => r.status === "PROCESSING").length,
      scheduled: rows.filter((r) => r.status === "SCHEDULED").length,
    };

    res.json({ rows, summary });
  } catch (error) {
    console.error("GET /reports/production-efficiency error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

/**
 * GET /reports/production-flow
 * Date-filtered whole-flow report: plan -> issue -> grinding -> finishing -> QA,
 * with ledger movements, remainders and target-vs-achieved variance.
 */
router.get("/production-flow", requirePermission("reports", "read"), async (req: Request, res: Response) => {
  try {
    const report = await auditReportService.getProductionFlowReport({
      dateFrom: req.query.dateFrom as string | undefined,
      dateTo: req.query.dateTo as string | undefined,
      planId: req.query.planId as string | undefined,
      status: req.query.status as string | undefined,
      limit: req.query.limit ? parseInt(String(req.query.limit)) : undefined,
    });
    res.json(report);
  } catch (error: any) {
    console.error("GET /reports/production-flow error:", error);
    res.status(500).json({ error: error?.message || "Database error" });
  }
});

/**
 * GET /reports/erp-activity
 * Unified activity feed across inventory, production, QA and procurement.
 */
router.get("/erp-activity", requirePermission("reports", "read"), async (req: Request, res: Response) => {
  try {
    const report = await auditReportService.getErpActivityReport({
      dateFrom: req.query.dateFrom as string | undefined,
      dateTo: req.query.dateTo as string | undefined,
      entity: req.query.entity as string | undefined,
      userId: req.query.userId as string | undefined,
      limit: req.query.limit ? parseInt(String(req.query.limit)) : undefined,
    });
    res.json(report);
  } catch (error: any) {
    console.error("GET /reports/erp-activity error:", error);
    res.status(500).json({ error: error?.message || "Database error" });
  }
});

export default router;
