import { Router, type Request, type Response } from "express";
import { createClient } from "@supabase/supabase-js";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/rbac.js";
import { prisma } from "../lib/db.js";
import { logActivity } from "../services/userActivityLogger.js";
import { sendWelcomeEmail } from "../services/welcomeEmail.js";

const router: Router = Router();
router.use(requireAuth);

const PERMISSION_DENIED = "You don't have permission to carry out this action";
const LOCKED_STATUSES = ["reviewed", "hr_review", "finalized", "approved"];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function appraisalPerms(role: string) {
  if (role === "SUPER_ADMIN") {
    return { canCreate: true, canRead: true, canUpdate: true, canDelete: true, canApprove: true };
  }
  const p = await prisma.rolePermission.findUnique({
    where: { role_module: { role, module: "appraisal" } },
  });
  return {
    canCreate: p?.canCreate ?? false,
    canRead: p?.canRead ?? false,
    canUpdate: p?.canUpdate ?? false,
    canDelete: p?.canDelete ?? false,
    canApprove: p?.canApprove ?? false,
  };
}

const DEFAULT_SETTINGS: Record<string, string> = {
  scale_max: "10",
  scale_min: "1",
  weight_total: "100",
  self_eval_enabled: "true",
  cycle_frequency: "semi_annual",
  bonus_months: "12",
};

async function getSettings(): Promise<Record<string, string>> {
  const rows = await prisma.appraisalSetting.findMany();
  const map: Record<string, string> = { ...DEFAULT_SETTINGS };
  for (const r of rows) map[r.key] = r.value;
  return map;
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

/** Weighted score as a percentage (0–100), ported from the appraisal app. */
function weightedScore(
  rows: Array<{ rating: number | null | undefined; weight: number | null | undefined }>,
  scaleMax: number
): number | null {
  const rated = rows.filter((r) => typeof r.rating === "number" && r.rating > 0);
  if (!rated.length) return null;
  const totalWeight = rated.reduce((s, r) => s + (Number(r.weight) || 0), 0);
  if (totalWeight <= 0) {
    const avg = rated.reduce((s, r) => s + (r.rating as number), 0) / rated.length;
    return round2((avg / scaleMax) * 100);
  }
  const score = rated.reduce(
    (s, r) => s + ((r.rating as number) / scaleMax) * ((Number(r.weight) || 0) / totalWeight),
    0
  );
  return round2(score * 100);
}

type TierRow = { label: string; minScore: unknown; maxScore: unknown; bonusPct: unknown };

function tierFor(tiers: TierRow[], score: number | null | undefined) {
  if (score == null) return null;
  return (
    [...tiers]
      .sort((a, b) => Number(b.minScore) - Number(a.minScore))
      .find((t) => score >= Number(t.minScore) && score <= Number(t.maxScore)) ?? null
  );
}

/** Is `managerId` anywhere above `employeeId` in the reporting line? */
async function isInReportingLine(managerId: string, employeeId: string): Promise<boolean> {
  let current: string | null = employeeId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const user: { managerId: string | null } | null = await prisma.user.findUnique({
      where: { id: current },
      select: { managerId: true },
    });
    if (!user?.managerId) return false;
    if (user.managerId === managerId) return true;
    current = user.managerId;
  }
  return false;
}

async function logEvent(
  appraisalId: string,
  actor: { id: string; fullName: string } | { id: string; fullName?: string | null },
  action: string,
  fromStatus: string | null,
  toStatus: string | null,
  note?: string | null
) {
  await prisma.appraisalEvent.create({
    data: {
      appraisalId,
      actorId: actor.id,
      actorName: actor.fullName ?? null,
      action,
      fromStatus,
      toStatus,
      note: note ?? null,
    },
  });
}

/**
 * Make sure every active KPI for the employee's job title has a snapshot
 * rating line while the appraisal is still open. Existing lines keep their
 * frozen KPI snapshot (name/target/weight).
 */
async function ensureRatingRows(appraisal: { id: string; status: string; employeeId: string }) {
  if (!["draft", "submitted"].includes(appraisal.status)) return;
  const employee = await prisma.user.findUnique({
    where: { id: appraisal.employeeId },
    select: { jobTitle: true },
  });
  if (!employee?.jobTitle) return;

  const [kpis, existing] = await Promise.all([
    prisma.kpiDefinition.findMany({
      where: { jobTitle: employee.jobTitle, active: true },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    }),
    prisma.appraisalRating.findMany({
      where: { appraisalId: appraisal.id },
      select: { kpiDefinitionId: true },
    }),
  ]);

  const have = new Set(existing.map((r) => r.kpiDefinitionId));
  const missing = kpis.filter((k) => !have.has(k.id));
  if (!missing.length) return;

  await prisma.appraisalRating.createMany({
    data: missing.map((k) => ({
      appraisalId: appraisal.id,
      kpiDefinitionId: k.id,
      kpiName: k.kpiName,
      kpiTarget: k.target,
      kpiFrequency: k.frequency,
      weight: k.weight,
      sortOrder: k.sortOrder,
    })),
  });
}

const employeeSelect = {
  id: true,
  fullName: true,
  email: true,
  jobTitle: true,
  department: true,
  grade: true,
  monthlySalary: true,
  managerId: true,
  isActive: true,
  manager: { select: { id: true, fullName: true } },
} as const;

const userBrief = { select: { id: true, fullName: true } } as const;

// ---------------------------------------------------------------------------
// Context + dashboards
// ---------------------------------------------------------------------------

router.get("/context", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const perms = await appraisalPerms(req.user!.role);
    const [settings, tiers, recommendations, reportCount] = await Promise.all([
      getSettings(),
      prisma.ratingTier.findMany({ orderBy: [{ sortOrder: "asc" }, { minScore: "desc" }] }),
      prisma.recommendationOption.findMany({ where: { active: true }, orderBy: [{ sortOrder: "asc" }, { label: "asc" }] }),
      prisma.user.count({ where: { managerId: req.user!.id, isActive: true } }),
    ]);

    res.json({
      settings: {
        scaleMax: Number(settings.scale_max ?? 10),
        scaleMin: Number(settings.scale_min ?? 1),
        weightTotal: Number(settings.weight_total ?? 100),
        selfEvalEnabled: settings.self_eval_enabled !== "false",
        cycleFrequency: settings.cycle_frequency ?? "semi_annual",
        bonusMonths: Number(settings.bonus_months ?? 12),
      },
      tiers,
      recommendations,
      perms,
      isManager: reportCount > 0,
    });
  } catch (error: any) {
    console.error("GET /appraisal/context error:", error);
    res.status(500).json({ error: error?.message || "Failed to load appraisal context" });
  }
});

router.get("/my", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const appraisals = await prisma.appraisal.findMany({
      where: { employeeId: req.user!.id },
      include: { cycle: true },
      orderBy: { createdAt: "desc" },
    });
    res.json({ appraisals });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load your appraisals" });
  }
});

router.get("/team", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const appraisals = await prisma.appraisal.findMany({
      where: { employee: { managerId: req.user!.id } },
      include: {
        cycle: true,
        employee: { select: { id: true, fullName: true, email: true, jobTitle: true, department: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    res.json({ appraisals });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load team appraisals" });
  }
});

router.get("/all", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const perms = await appraisalPerms(req.user!.role);
    if (!(perms.canApprove || perms.canCreate || perms.canUpdate)) {
      return res.status(403).json({ error: PERMISSION_DENIED });
    }

    const { cycleId, status } = req.query;
    const appraisals = await prisma.appraisal.findMany({
      where: {
        ...(cycleId ? { cycleId: String(cycleId) } : {}),
        ...(status ? { status: String(status) } : {}),
      },
      include: {
        cycle: true,
        employee: { select: { id: true, fullName: true, email: true, jobTitle: true, department: true } },
      },
      orderBy: [{ cycle: { periodStart: "desc" } }, { employee: { fullName: "asc" } }],
    });
    res.json({ appraisals });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load appraisals" });
  }
});

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

router.get("/detail/:id", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const ap = await prisma.appraisal.findUnique({
      where: { id },
      include: {
        cycle: true,
        employee: { select: employeeSelect },
        reviewer: userBrief,
        hrReviewer: userBrief,
        cooActor: userBrief,
        meetingBy: userBrief,
        mdApprover: userBrief,
        events: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });

    const perms = await appraisalPerms(req.user!.role);
    const isOwner = ap.employeeId === req.user!.id;
    const inLine = await isInReportingLine(req.user!.id, ap.employeeId);

    if (!isOwner && !inLine && !perms.canApprove && !perms.canUpdate && !perms.canCreate) {
      return res.status(403).json({ error: PERMISSION_DENIED });
    }

    await ensureRatingRows(ap);

    const [ratings, tiers, recommendations, settingsRows] = await Promise.all([
      prisma.appraisalRating.findMany({
        where: { appraisalId: id },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      }),
      prisma.ratingTier.findMany({ orderBy: [{ sortOrder: "asc" }, { minScore: "desc" }] }),
      prisma.recommendationOption.findMany({ where: { active: true }, orderBy: [{ sortOrder: "asc" }, { label: "asc" }] }),
      getSettings(),
    ]);

    res.json({
      appraisal: { ...ap, ratings },
      tiers,
      recommendations,
      settings: {
        scaleMax: Number(settingsRows.scale_max ?? 10),
        scaleMin: Number(settingsRows.scale_min ?? 1),
        weightTotal: Number(settingsRows.weight_total ?? 100),
        selfEvalEnabled: settingsRows.self_eval_enabled !== "false",
        bonusMonths: Number(settingsRows.bonus_months ?? 12),
      },
      perms,
      isOwner,
      inLine,
    });
  } catch (error: any) {
    console.error("GET /appraisal/:id error:", error);
    res.status(500).json({ error: error?.message || "Failed to load appraisal" });
  }
});

// ---------------------------------------------------------------------------
// Self appraisal
// ---------------------------------------------------------------------------

router.post("/:id/self", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const ap = await prisma.appraisal.findUnique({ where: { id }, include: { cycle: true } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });
    if (ap.employeeId !== req.user!.id) {
      return res.status(403).json({ error: PERMISSION_DENIED });
    }
    if (ap.cycle.closedAt) {
      return res.status(400).json({ error: "This appraisal cycle is closed." });
    }
    if (ap.status !== "draft") {
      return res.status(400).json({ error: "Already submitted" });
    }

    const settings = await getSettings();
    const scaleMax = Number(settings.scale_max ?? 10);
    const scaleMin = Number(settings.scale_min ?? 1);
    const { selfOverallComment, ratings, submit } = req.body ?? {};
    const list: Array<{ rating_id?: string; id?: string; self_rating?: unknown; selfRating?: unknown; self_comment?: unknown; selfComment?: unknown }> =
      Array.isArray(ratings) ? ratings : [];

    for (const r of list) {
      const ratingId = String(r.rating_id ?? r.id ?? "");
      if (!ratingId) continue;
      const existing = await prisma.appraisalRating.findUnique({ where: { id: ratingId }, select: { appraisalId: true } });
      if (!existing || existing.appraisalId !== ap.id) continue;
      const raw = r.self_rating ?? r.selfRating ?? null;
      const num = raw === "" || raw == null ? null : Number(raw);
      if (num != null && (!Number.isFinite(num) || num < scaleMin || num > scaleMax)) {
        return res.status(400).json({ error: `Self rating must be between ${scaleMin} and ${scaleMax}` });
      }
      await prisma.appraisalRating.update({
        where: { id: ratingId },
        data: {
          selfRating: num == null ? null : Math.round(num),
          selfComment: typeof (r.self_comment ?? r.selfComment) === "string" ? String(r.self_comment ?? r.selfComment) : null,
        },
      });
    }

    await prisma.appraisal.update({
      where: { id: ap.id },
      data: {
        selfOverallComment: typeof selfOverallComment === "string" ? selfOverallComment : null,
        ...(submit ? { status: "submitted", selfSubmittedAt: new Date() } : {}),
      },
    });

    if (submit) {
      await logEvent(ap.id, req.user!, "self_submitted", ap.status, "submitted", null);
      await logActivity({
        userId: req.user!.id,
        activityType: "UPDATE",
        module: "appraisal",
        description: "Self-appraisal submitted",
        entityType: "Appraisal",
        entityId: ap.id,
      });
    }

    res.json({ ok: true });
  } catch (error: any) {
    console.error("POST /appraisal/:id/self error:", error);
    res.status(500).json({ error: error?.message || "Failed to save self appraisal" });
  }
});

// ---------------------------------------------------------------------------
// Manager scoring
// ---------------------------------------------------------------------------

router.post("/:id/manager-review", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const ap = await prisma.appraisal.findUnique({ where: { id }, include: { cycle: true } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });

    const perms = await appraisalPerms(req.user!.role);
    const inLine = await isInReportingLine(req.user!.id, ap.employeeId);
    if (!inLine && !perms.canUpdate && !perms.canApprove) {
      return res.status(403).json({ error: PERMISSION_DENIED });
    }
    if (ap.cycle.closedAt) {
      return res.status(400).json({ error: "This appraisal cycle is closed." });
    }
    if (LOCKED_STATUSES.includes(ap.status) && !(perms.canUpdate || perms.canApprove)) {
      return res.status(400).json({ error: "This appraisal is locked — scoring was already submitted." });
    }
    if (ap.status === "draft" && !(perms.canUpdate || perms.canApprove)) {
      return res.status(400).json({ error: "Waiting for the staff self-appraisal to be submitted." });
    }

    const settings = await getSettings();
    const scaleMax = Number(settings.scale_max ?? 10);
    const scaleMin = Number(settings.scale_min ?? 1);
    const { ratings, overallRating, overallComment, recommendation, recommendationNote, finalize } = req.body ?? {};
    const list: Array<{ rating_id?: string; id?: string; manager_rating?: unknown; managerRating?: unknown; manager_comment?: unknown; managerComment?: unknown }> =
      Array.isArray(ratings) ? ratings : [];

    for (const r of list) {
      const ratingId = String(r.rating_id ?? r.id ?? "");
      if (!ratingId) continue;
      const existing = await prisma.appraisalRating.findUnique({ where: { id: ratingId }, select: { appraisalId: true } });
      if (!existing || existing.appraisalId !== ap.id) continue;
      const raw = r.manager_rating ?? r.managerRating ?? null;
      const num = raw === "" || raw == null ? null : Number(raw);
      if (num != null && (!Number.isFinite(num) || num < scaleMin || num > scaleMax)) {
        return res.status(400).json({ error: `Manager rating must be between ${scaleMin} and ${scaleMax}` });
      }
      const comment = r.manager_comment ?? r.managerComment;
      await prisma.appraisalRating.update({
        where: { id: ratingId },
        data: {
          managerRating: num == null ? null : Math.round(num),
          managerComment: typeof comment === "string" ? comment : null,
        },
      });
    }

    // Recalculate weighted score, rating tier and bonus % from the saved sheet.
    const fresh = await prisma.appraisalRating.findMany({ where: { appraisalId: ap.id } });
    const score = weightedScore(
      fresh.map((r) => ({ rating: r.managerRating, weight: Number(r.weight) })),
      scaleMax
    );
    const tiers = await prisma.ratingTier.findMany();
    const tier = tierFor(tiers, score);

    if (finalize) {
      if (!recommendation) {
        return res.status(400).json({ error: "A recommended action is required before submitting the review" });
      }
      if (score == null) {
        return res.status(400).json({ error: "Score every KPI before submitting the review" });
      }
    }

    const overall = overallRating === "" || overallRating == null ? null : Number(overallRating);

    await prisma.appraisal.update({
      where: { id: ap.id },
      data: {
        managerOverallRating: overall != null && Number.isFinite(overall) ? Math.round(overall) : null,
        managerOverallComment: typeof overallComment === "string" ? overallComment : null,
        managerRecommendation: typeof recommendation === "string" && recommendation ? recommendation : null,
        managerRecommendationNote: typeof recommendationNote === "string" ? recommendationNote : null,
        weightedScore: score,
        ratingTier: tier?.label ?? null,
        bonusPct: tier ? Number(tier.bonusPct) : null,
        ...(finalize
          ? {
              status: "reviewed",
              managerReviewerId: req.user!.id,
              managerReviewedAt: new Date(),
              lockedAt: new Date(),
              lockedById: req.user!.id,
            }
          : {}),
      },
    });

    if (finalize) {
      await logEvent(
        ap.id,
        req.user!,
        "manager_reviewed",
        ap.status,
        "reviewed",
        tier ? `Weighted score ${score}% · ${tier.label}` : null
      );
      await logActivity({
        userId: req.user!.id,
        activityType: "UPDATE",
        module: "appraisal",
        description: `Manager review submitted${tier ? ` · ${tier.label}` : ""}`,
        entityType: "Appraisal",
        entityId: ap.id,
      });
    }

    res.json({
      ok: true,
      weightedScore: score,
      ratingTier: tier?.label ?? null,
      bonusPct: tier ? Number(tier.bonusPct) : null,
    });
  } catch (error: any) {
    console.error("POST /appraisal/:id/manager-review error:", error);
    res.status(500).json({ error: error?.message || "Failed to save manager review" });
  }
});

// ---------------------------------------------------------------------------
// HR review, COO action, MD approval, meeting, acknowledgement
// ---------------------------------------------------------------------------

router.post("/:id/hr-review", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const perms = await appraisalPerms(req.user!.role);
    if (!perms.canApprove) return res.status(403).json({ error: PERMISSION_DENIED });
    const ap = await prisma.appraisal.findUnique({ where: { id } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });
    if (ap.status !== "reviewed") {
      return res.status(400).json({ error: "HR review is available once the manager has submitted scoring" });
    }
    const { note } = req.body ?? {};
    await prisma.appraisal.update({
      where: { id },
      data: {
        status: "hr_review",
        hrReviewById: req.user!.id,
        hrReviewedAt: new Date(),
        hrReviewNote: typeof note === "string" && note.trim() ? note.trim() : null,
      },
    });
    await logEvent(id, req.user!, "hr_review", ap.status, "hr_review", typeof note === "string" ? note : null);
    res.json({ ok: true });
  } catch (error: any) {
    console.error("POST /appraisal/:id/hr-review error:", error);
    res.status(500).json({ error: error?.message || "Failed to record HR review" });
  }
});

router.post("/:id/coo-action", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const perms = await appraisalPerms(req.user!.role);
    if (!perms.canApprove) return res.status(403).json({ error: PERMISSION_DENIED });
    const { status, finalAction, rationale } = req.body ?? {};
    if (!["approved", "overridden"].includes(status)) {
      return res.status(400).json({ error: "Decision must be approved or overridden" });
    }
    if (!finalAction) return res.status(400).json({ error: "Select the final action" });
    if (!rationale || !String(rationale).trim()) {
      return res.status(400).json({ error: "A written rationale is required for the audit trail" });
    }
    const ap = await prisma.appraisal.findUnique({ where: { id } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });
    if (!["reviewed", "hr_review", "finalized", "approved"].includes(ap.status)) {
      return res.status(400).json({ error: "The manager must submit scoring before final action can be taken" });
    }
    await prisma.appraisal.update({
      where: { id },
      data: {
        cooActionStatus: status,
        cooFinalAction: finalAction,
        cooActionRationale: rationale,
        cooActionById: req.user!.id,
        cooActionAt: new Date(),
        status: "finalized",
      },
    });
    await logEvent(
      id,
      req.user!,
      status === "overridden" ? "coo_override" : "coo_approve_recommendation",
      ap.status,
      "finalized",
      `${status === "overridden" ? `Overrode "${ap.managerRecommendation ?? "—"}" with "${finalAction}"` : `Approved "${finalAction}"`} — ${rationale}`
    );
    res.json({ ok: true });
  } catch (error: any) {
    console.error("POST /appraisal/:id/coo-action error:", error);
    res.status(500).json({ error: error?.message || "Failed to record final action" });
  }
});

router.post("/:id/md-approve", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const perms = await appraisalPerms(req.user!.role);
    if (!perms.canApprove) return res.status(403).json({ error: PERMISSION_DENIED });
    const { decision, note } = req.body ?? {};
    if (!["approved", "rejected", "deferred"].includes(decision)) {
      return res.status(400).json({ error: "Decision must be approved, rejected or deferred" });
    }
    const ap = await prisma.appraisal.findUnique({ where: { id } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });
    if (!["finalized", "approved"].includes(ap.status)) {
      return res.status(400).json({ error: "Final action must be recorded before approval" });
    }
    await prisma.appraisal.update({
      where: { id },
      data: {
        mdDecision: decision,
        mdDecisionNote: typeof note === "string" && note.trim() ? note.trim() : null,
        mdApproverId: req.user!.id,
        mdApprovedAt: new Date(),
        ...(decision === "approved" ? { status: "approved" } : {}),
      },
    });
    await logEvent(id, req.user!, "md_decision", ap.status, decision === "approved" ? "approved" : ap.status, note ?? null);
    res.json({ ok: true });
  } catch (error: any) {
    console.error("POST /appraisal/:id/md-approve error:", error);
    res.status(500).json({ error: error?.message || "Failed to record approval decision" });
  }
});

router.post("/:id/meeting", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const ap = await prisma.appraisal.findUnique({ where: { id } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });
    const perms = await appraisalPerms(req.user!.role);
    const inLine = await isInReportingLine(req.user!.id, ap.employeeId);
    if (!inLine && !perms.canApprove && !perms.canUpdate) {
      return res.status(403).json({ error: PERMISSION_DENIED });
    }
    if (!["reviewed", "hr_review", "finalized", "approved"].includes(ap.status)) {
      return res.status(400).json({ error: "The appraisal must be reviewed before the meeting can be recorded" });
    }
    const { heldAt, notes } = req.body ?? {};
    if (!notes || !String(notes).trim()) {
      return res.status(400).json({ error: "Capture what was discussed and agreed" });
    }
    const when = heldAt ? new Date(heldAt) : new Date();
    await prisma.appraisal.update({
      where: { id },
      data: {
        meetingHeldAt: Number.isNaN(when.getTime()) ? new Date() : when,
        meetingNotes: String(notes).trim(),
        meetingManagerId: req.user!.id,
      },
    });
    await logEvent(id, req.user!, "meeting_held", ap.status, ap.status, String(notes).trim());
    res.json({ ok: true });
  } catch (error: any) {
    console.error("POST /appraisal/:id/meeting error:", error);
    res.status(500).json({ error: error?.message || "Failed to record meeting" });
  }
});

router.post("/:id/acknowledge", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const ap = await prisma.appraisal.findUnique({ where: { id } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });
    if (ap.employeeId !== req.user!.id) {
      return res.status(403).json({ error: "Only the appraisee can acknowledge the meeting" });
    }
    if (!ap.meetingHeldAt) {
      return res.status(400).json({ error: "The appraisal meeting must be recorded before you can acknowledge it." });
    }
    const { comment } = req.body ?? {};
    await prisma.appraisal.update({
      where: { id },
      data: {
        staffAcknowledgedAt: new Date(),
        staffAcknowledgement: typeof comment === "string" && comment.trim() ? comment.trim() : null,
      },
    });
    await logEvent(id, req.user!, "staff_acknowledged", ap.status, ap.status, typeof comment === "string" ? comment : null);
    res.json({ ok: true });
  } catch (error: any) {
    console.error("POST /appraisal/:id/acknowledge error:", error);
    res.status(500).json({ error: error?.message || "Failed to acknowledge meeting" });
  }
});

// ---------------------------------------------------------------------------
// Admin: reopen + reset
// ---------------------------------------------------------------------------

router.post("/:id/reopen", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const perms = await appraisalPerms(req.user!.role);
    if (!(perms.canUpdate || perms.canApprove)) return res.status(403).json({ error: PERMISSION_DENIED });
    const { to, reason } = req.body ?? {};
    if (!["draft", "submitted", "reviewed"].includes(to)) {
      return res.status(400).json({ error: "Reopen target must be draft, submitted or reviewed" });
    }
    const ap = await prisma.appraisal.findUnique({ where: { id } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });
    await prisma.appraisal.update({
      where: { id },
      data: { status: to, lockedAt: null, lockedById: null },
    });
    await logEvent(id, req.user!, "reopen", ap.status, to, typeof reason === "string" ? reason : null);
    res.json({ ok: true });
  } catch (error: any) {
    console.error("POST /appraisal/:id/reopen error:", error);
    res.status(500).json({ error: error?.message || "Failed to reopen appraisal" });
  }
});

router.post("/:id/reset", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const perms = await appraisalPerms(req.user!.role);
    if (!(perms.canUpdate || perms.canApprove)) return res.status(403).json({ error: PERMISSION_DENIED });
    const { scope, reason } = req.body ?? {};
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: "A reason is required" });
    }
    const ap = await prisma.appraisal.findUnique({ where: { id }, include: { cycle: true } });
    if (!ap) return res.status(404).json({ error: "Appraisal not found" });
    if (ap.cycle.closedAt) {
      return res.status(400).json({ error: "This cycle is closed — reopen the cycle first." });
    }
    const fullReset = scope === "all";

    await prisma.appraisalRating.updateMany({
      where: { appraisalId: id },
      data: fullReset
        ? { selfRating: null, selfComment: null, managerRating: null, managerComment: null }
        : { selfRating: null, selfComment: null },
    });

    await prisma.appraisal.update({
      where: { id },
      data: {
        status: "draft",
        selfOverallComment: null,
        selfSubmittedAt: null,
        lockedAt: null,
        lockedById: null,
        managerReviewedAt: null,
        hrReviewById: null,
        hrReviewedAt: null,
        hrReviewNote: null,
        cooActionStatus: null,
        cooActionById: null,
        cooActionAt: null,
        cooActionRationale: null,
        staffAcknowledgedAt: null,
        staffAcknowledgement: null,
        mdDecision: null,
        mdDecisionNote: null,
        mdApproverId: null,
        mdApprovedAt: null,
        ...(fullReset
          ? {
              managerOverallRating: null,
              managerOverallComment: null,
              managerRecommendation: null,
              managerRecommendationNote: null,
              weightedScore: null,
              ratingTier: null,
              bonusPct: null,
              cooFinalAction: null,
            }
          : {}),
      },
    });

    await logEvent(
      id,
      req.user!,
      "reset",
      ap.status,
      "draft",
      `${fullReset ? "Full reset (staff + manager)" : "Self-appraisal reset"}: ${String(reason).trim()}`
    );
    res.json({ ok: true });
  } catch (error: any) {
    console.error("POST /appraisal/:id/reset error:", error);
    res.status(500).json({ error: error?.message || "Failed to reset appraisal" });
  }
});

// ---------------------------------------------------------------------------
// Cycles
// ---------------------------------------------------------------------------

router.get("/cycles", requirePermission("appraisal", "read"), async (_req: Request, res: Response) => {
  try {
    const cycles = await prisma.appraisalCycle.findMany({
      orderBy: [{ periodStart: "desc" }],
      include: { _count: { select: { appraisals: true } } },
    });
    res.json({ cycles });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load cycles" });
  }
});

router.post("/cycles", requirePermission("appraisal", "create"), async (req: Request, res: Response) => {
  try {
    const { year, half, name } = req.body ?? {};
    const y = Number(year);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) {
      return res.status(400).json({ error: "Enter a valid year" });
    }
    if (!["H1", "H2"].includes(half)) {
      return res.status(400).json({ error: "Half must be H1 or H2" });
    }
    const start = new Date(Date.UTC(y, half === "H1" ? 0 : 6, 1));
    const end = new Date(Date.UTC(y, half === "H1" ? 5 : 11, half === "H1" ? 30 : 31, 23, 59, 59));
    const cycleName = typeof name === "string" && name.trim() ? name.trim() : `${y} ${half} Appraisal`;
    const cycle = await prisma.appraisalCycle.create({
      data: { name: cycleName, periodStart: start, periodEnd: end, isActive: false },
    });
    await logActivity({
      userId: req.user!.id,
      activityType: "CREATE",
      module: "appraisal",
      description: `Appraisal cycle created: ${cycle.name}`,
      entityType: "AppraisalCycle",
      entityId: cycle.id,
    });
    res.status(201).json({ cycle });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to create cycle" });
  }
});

router.patch("/cycles/:id/activate", requirePermission("appraisal", "update"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const cycle = await prisma.appraisalCycle.findUnique({ where: { id } });
    if (!cycle) return res.status(404).json({ error: "Cycle not found" });
    if (cycle.closedAt) return res.status(400).json({ error: "Reopen the cycle before making it active" });
    await prisma.$transaction([
      prisma.appraisalCycle.updateMany({ where: { isActive: true }, data: { isActive: false } }),
      prisma.appraisalCycle.update({ where: { id }, data: { isActive: true } }),
    ]);
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to activate cycle" });
  }
});

router.patch("/cycles/:id/close", requirePermission("appraisal", "update"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { reopen } = req.body ?? {};
    const cycle = await prisma.appraisalCycle.findUnique({ where: { id } });
    if (!cycle) return res.status(404).json({ error: "Cycle not found" });
    await prisma.appraisalCycle.update({
      where: { id },
      data: reopen
        ? { closedAt: null, closedById: null }
        : { closedAt: new Date(), closedById: req.user!.id, isActive: false },
    });
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to update cycle" });
  }
});

/** Create a draft appraisal for every active staff member (users with a job title). */
router.post("/cycles/:id/generate", requirePermission("appraisal", "create"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const cycle = await prisma.appraisalCycle.findUnique({ where: { id } });
    if (!cycle) return res.status(404).json({ error: "Cycle not found" });
    if (cycle.closedAt) return res.status(400).json({ error: "This cycle is closed" });

    const [staff, existing] = await Promise.all([
      prisma.user.findMany({ where: { isActive: true }, select: { id: true, jobTitle: true } }),
      prisma.appraisal.findMany({ where: { cycleId: id }, select: { employeeId: true } }),
    ]);
    const have = new Set(existing.map((e) => e.employeeId));
    const toCreate = staff.filter((s) => s.jobTitle && s.jobTitle.trim() && !have.has(s.id));

    if (toCreate.length) {
      await prisma.appraisal.createMany({
        data: toCreate.map((s) => ({ cycleId: id, employeeId: s.id, status: "draft" })),
      });
    }
    res.json({ created: toCreate.length });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to generate appraisals" });
  }
});

// ---------------------------------------------------------------------------
// KPI definitions
// ---------------------------------------------------------------------------

router.get("/kpis", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { jobTitle } = req.query;
    const [kpis, users, defs] = await Promise.all([
      prisma.kpiDefinition.findMany({
        where: jobTitle ? { jobTitle: String(jobTitle) } : undefined,
        orderBy: [{ jobTitle: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
      }),
      prisma.user.findMany({
        where: { isActive: true, jobTitle: { not: null } },
        select: { jobTitle: true },
        distinct: ["jobTitle"],
      }),
      prisma.kpiDefinition.findMany({ select: { jobTitle: true }, distinct: ["jobTitle"] }),
    ]);
    const titles = [
      ...new Set([
        ...users.map((u) => (u.jobTitle ?? "").trim()),
        ...defs.map((d) => d.jobTitle.trim()),
      ].filter(Boolean)),
    ].sort();
    res.json({ kpis, jobTitles: titles });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load KPIs" });
  }
});

function cleanKpiBody(body: any) {
  const jobTitle = typeof body?.jobTitle === "string" ? body.jobTitle.trim() : "";
  const kpiName = typeof body?.kpiName === "string" ? body.kpiName.trim() : "";
  const target = typeof body?.target === "string" ? body.target.trim() : "";
  const frequency = typeof body?.frequency === "string" ? body.frequency.trim() : "";
  const rationale = typeof body?.rationale === "string" ? body.rationale.trim() : "";
  const weight = Number(body?.weight ?? 0);
  const sortOrder = Number.isFinite(Number(body?.sortOrder)) ? Math.round(Number(body.sortOrder)) : 0;
  const active = body?.active === undefined ? true : Boolean(body.active);
  return { jobTitle, kpiName, target, frequency, rationale, weight, sortOrder, active };
}

router.post("/kpis", requirePermission("appraisal", "create"), async (req: Request, res: Response) => {
  try {
    const data = cleanKpiBody(req.body);
    if (!data.jobTitle || !data.kpiName || !data.target || !data.frequency || !data.rationale) {
      return res.status(400).json({ error: "Job title, KPI, target, frequency and rationale are required" });
    }
    if (!Number.isFinite(data.weight) || data.weight < 0) {
      return res.status(400).json({ error: "Weight must be zero or more" });
    }
    const kpi = await prisma.kpiDefinition.create({ data });
    res.status(201).json({ kpi });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to create KPI" });
  }
});

router.patch("/kpis/:id", requirePermission("appraisal", "update"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.kpiDefinition.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "KPI not found" });
    const data = cleanKpiBody({ ...existing, ...req.body });
    if (!data.jobTitle || !data.kpiName || !data.target || !data.frequency || !data.rationale) {
      return res.status(400).json({ error: "Job title, KPI, target, frequency and rationale are required" });
    }
    if (!Number.isFinite(data.weight) || data.weight < 0) {
      return res.status(400).json({ error: "Weight must be zero or more" });
    }
    const kpi = await prisma.kpiDefinition.update({ where: { id }, data });
    res.json({ kpi });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to update KPI" });
  }
});

router.delete("/kpis/:id", requirePermission("appraisal", "delete"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.kpiDefinition.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "KPI not found" });
    await prisma.kpiDefinition.delete({ where: { id } });
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to delete KPI" });
  }
});

// ---------------------------------------------------------------------------
// Rating tiers
// ---------------------------------------------------------------------------

router.get("/tiers", requirePermission("appraisal", "read"), async (_req: Request, res: Response) => {
  try {
    const tiers = await prisma.ratingTier.findMany({ orderBy: [{ sortOrder: "asc" }, { minScore: "desc" }] });
    res.json({ tiers });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load rating tiers" });
  }
});

function cleanTierBody(body: any, existing?: any) {
  const source = { ...(existing ?? {}), ...body };
  return {
    label: typeof source.label === "string" ? source.label.trim() : "",
    descriptor: typeof source.descriptor === "string" ? source.descriptor.trim() : "",
    minScore: Number(source.minScore ?? source.min_score ?? 0),
    maxScore: Number(source.maxScore ?? source.max_score ?? 100),
    bonusPct: Number(source.bonusPct ?? source.bonus_pct ?? 0),
    sortOrder: Number.isFinite(Number(source.sortOrder ?? source.sort_order))
      ? Math.round(Number(source.sortOrder ?? source.sort_order))
      : 0,
  };
}

router.post("/tiers", requirePermission("appraisal", "create"), async (req: Request, res: Response) => {
  try {
    const data = cleanTierBody(req.body);
    if (!data.label) return res.status(400).json({ error: "Tier label is required" });
    if (!Number.isFinite(data.minScore) || !Number.isFinite(data.maxScore) || data.maxScore < data.minScore) {
      return res.status(400).json({ error: "Scores must be a valid range" });
    }
    if (!Number.isFinite(data.bonusPct) || data.bonusPct < 0) {
      return res.status(400).json({ error: "Bonus % must be zero or more" });
    }
    const tier = await prisma.ratingTier.create({ data });
    res.status(201).json({ tier });
  } catch (error: any) {
    if (error?.code === "P2002") return res.status(400).json({ error: "A tier with that label already exists" });
    res.status(500).json({ error: error?.message || "Failed to create rating tier" });
  }
});

router.patch("/tiers/:id", requirePermission("appraisal", "update"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.ratingTier.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "Rating tier not found" });
    const data = cleanTierBody(req.body, existing);
    if (!data.label) return res.status(400).json({ error: "Tier label is required" });
    if (!Number.isFinite(data.minScore) || !Number.isFinite(data.maxScore) || data.maxScore < data.minScore) {
      return res.status(400).json({ error: "Scores must be a valid range" });
    }
    const tier = await prisma.ratingTier.update({ where: { id }, data });
    res.json({ tier });
  } catch (error: any) {
    if (error?.code === "P2002") return res.status(400).json({ error: "A tier with that label already exists" });
    res.status(500).json({ error: error?.message || "Failed to update rating tier" });
  }
});

router.delete("/tiers/:id", requirePermission("appraisal", "delete"), async (req: Request, res: Response) => {
  try {
    const existing = await prisma.ratingTier.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: "Rating tier not found" });
    await prisma.ratingTier.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to delete rating tier" });
  }
});

// ---------------------------------------------------------------------------
// Recommendation options
// ---------------------------------------------------------------------------

router.get("/recommendations", requirePermission("appraisal", "read"), async (_req: Request, res: Response) => {
  try {
    const recommendations = await prisma.recommendationOption.findMany({
      orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
    });
    res.json({ recommendations });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load recommendations" });
  }
});

function cleanRecommendationBody(body: any, existing?: any) {
  const source = { ...(existing ?? {}), ...body };
  const label = typeof source.label === "string" ? source.label.trim() : "";
  const rawCode = typeof source.code === "string" ? source.code.trim() : "";
  const code = (rawCode || label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return {
    code,
    label,
    requiresNote: Boolean(source.requiresNote ?? source.requires_note),
    active: source.active === undefined ? true : Boolean(source.active),
    sortOrder: Number.isFinite(Number(source.sortOrder ?? source.sort_order))
      ? Math.round(Number(source.sortOrder ?? source.sort_order))
      : 0,
  };
}

router.post("/recommendations", requirePermission("appraisal", "create"), async (req: Request, res: Response) => {
  try {
    const data = cleanRecommendationBody(req.body);
    if (!data.label || !data.code) return res.status(400).json({ error: "Label is required" });
    const recommendation = await prisma.recommendationOption.create({ data });
    res.status(201).json({ recommendation });
  } catch (error: any) {
    if (error?.code === "P2002") return res.status(400).json({ error: "A recommendation with that label/code already exists" });
    res.status(500).json({ error: error?.message || "Failed to create recommendation" });
  }
});

router.patch("/recommendations/:id", requirePermission("appraisal", "update"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.recommendationOption.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "Recommendation not found" });
    const data = cleanRecommendationBody(req.body, existing);
    if (!data.label || !data.code) return res.status(400).json({ error: "Label is required" });
    const recommendation = await prisma.recommendationOption.update({ where: { id }, data });
    res.json({ recommendation });
  } catch (error: any) {
    if (error?.code === "P2002") return res.status(400).json({ error: "A recommendation with that label/code already exists" });
    res.status(500).json({ error: error?.message || "Failed to update recommendation" });
  }
});

router.delete("/recommendations/:id", requirePermission("appraisal", "delete"), async (req: Request, res: Response) => {
  try {
    const existing = await prisma.recommendationOption.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: "Recommendation not found" });
    await prisma.recommendationOption.delete({ where: { id: req.params.id } });
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to delete recommendation" });
  }
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

router.get("/settings", requirePermission("appraisal", "read"), async (_req: Request, res: Response) => {
  try {
    const settings = await prisma.appraisalSetting.findMany({ orderBy: { key: "asc" } });
    res.json({ settings });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load settings" });
  }
});

router.put("/settings", requirePermission("appraisal", "update"), async (req: Request, res: Response) => {
  try {
    const body = req.body?.settings;
    if (!body || typeof body !== "object") {
      return res.status(400).json({ error: "settings object is required" });
    }
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (!/^[a-z_]+$/.test(key)) continue;
      const str = typeof value === "boolean" ? String(value) : String(value ?? "");
      await prisma.appraisalSetting.upsert({
        where: { key },
        update: { value: str },
        create: { key, value: str },
      });
    }
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to save settings" });
  }
});

// ---------------------------------------------------------------------------
// Departments (selectable options for staff profiles)
// ---------------------------------------------------------------------------

router.get("/departments", requirePermission("appraisal", "read"), async (_req: Request, res: Response) => {
  try {
    const departments = await prisma.appraisalDepartment.findMany({
      orderBy: { name: "asc" },
      select: { id: true, name: true, createdAt: true },
    });
    res.json({ departments });
  } catch (error: any) {
    console.error("GET /appraisal/departments error:", error);
    res.status(500).json({ error: error?.message || "Failed to load departments" });
  }
});

router.post("/departments", requirePermission("appraisal", "create"), async (req: Request, res: Response) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return res.status(400).json({ error: "Department name is required" });
    const existing = await prisma.appraisalDepartment.findFirst({
      where: { name: { equals: name, mode: "insensitive" } },
      select: { id: true },
    });
    if (existing) return res.status(400).json({ error: `Department "${name}" already exists` });
    const department = await prisma.appraisalDepartment.create({
      data: { name },
      select: { id: true, name: true, createdAt: true },
    });
    res.status(201).json({ department });
  } catch (error: any) {
    console.error("POST /appraisal/departments error:", error);
    res.status(500).json({ error: error?.message || "Failed to add department" });
  }
});

// ---------------------------------------------------------------------------
// Non-user staff (appraisal roster without an ERP login)
// ---------------------------------------------------------------------------

const NON_USER_SELECT = {
  id: true,
  fullName: true,
  department: true,
  jobTitle: true,
  grade: true,
  monthlySalary: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
};

function cleanNonUserBody(body: any) {
  const fullName = typeof body?.fullName === "string" ? body.fullName.trim() : "";
  const department =
    typeof body?.department === "string" && body.department.trim() ? body.department.trim() : null;
  const jobTitle =
    typeof body?.jobTitle === "string" && body.jobTitle.trim() ? body.jobTitle.trim() : null;
  const grade = typeof body?.grade === "string" && body.grade.trim() ? body.grade.trim() : null;
  const salaryRaw = body?.monthlySalary;
  const salaryNum = salaryRaw === "" || salaryRaw == null ? null : Number(salaryRaw);
  const monthlySalary = salaryNum != null && Number.isFinite(salaryNum) && salaryNum >= 0 ? salaryNum : null;
  const isActive = body?.isActive === undefined ? true : Boolean(body.isActive);
  return { fullName, department, jobTitle, grade, monthlySalary, isActive };
}

router.get("/non-users", requirePermission("appraisal", "read"), async (_req: Request, res: Response) => {
  try {
    const nonUsers = await prisma.appraisalNonUser.findMany({
      orderBy: { fullName: "asc" },
      select: NON_USER_SELECT,
    });
    res.json({ nonUsers });
  } catch (error: any) {
    console.error("GET /appraisal/non-users error:", error);
    res.status(500).json({ error: error?.message || "Failed to load non-user staff" });
  }
});

router.post("/non-users", requirePermission("appraisal", "create"), async (req: Request, res: Response) => {
  try {
    const data = cleanNonUserBody(req.body);
    if (!data.fullName) return res.status(400).json({ error: "Full name is required" });
    const nonUser = await prisma.appraisalNonUser.create({ data, select: NON_USER_SELECT });
    await logActivity({
      userId: req.user!.id,
      activityType: "CREATE",
      module: "appraisal",
      description: `Appraisal non-user staff added: ${data.fullName}`,
      entityType: "AppraisalNonUser",
      entityId: nonUser.id,
    });
    res.status(201).json({ nonUser });
  } catch (error: any) {
    console.error("POST /appraisal/non-users error:", error);
    res.status(500).json({ error: error?.message || "Failed to add non-user staff" });
  }
});

router.patch("/non-users/:id", requirePermission("appraisal", "update"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.appraisalNonUser.findUnique({ where: { id }, select: { id: true } });
    if (!existing) return res.status(404).json({ error: "Non-user staff not found" });
    const { fullName, department, jobTitle, grade, monthlySalary, isActive } = req.body ?? {};
    if (fullName !== undefined && !String(fullName).trim()) {
      return res.status(400).json({ error: "Full name is required" });
    }
    const salaryNum = monthlySalary === "" || monthlySalary == null ? null : Number(monthlySalary);
    const nonUser = await prisma.appraisalNonUser.update({
      where: { id },
      data: {
        ...(fullName !== undefined
          ? { fullName: typeof fullName === "string" ? fullName.trim() : "" }
          : {}),
        ...(department !== undefined
          ? { department: typeof department === "string" && department.trim() ? department.trim() : null }
          : {}),
        ...(jobTitle !== undefined
          ? { jobTitle: typeof jobTitle === "string" && jobTitle.trim() ? jobTitle.trim() : null }
          : {}),
        ...(grade !== undefined
          ? { grade: typeof grade === "string" && grade.trim() ? grade.trim() : null }
          : {}),
        ...(monthlySalary !== undefined
          ? {
              monthlySalary:
                salaryNum != null && Number.isFinite(salaryNum) && salaryNum >= 0 ? salaryNum : null,
            }
          : {}),
        ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
      },
      select: NON_USER_SELECT,
    });
    res.json({ nonUser });
  } catch (error: any) {
    console.error("PATCH /appraisal/non-users/:id error:", error);
    res.status(500).json({ error: error?.message || "Failed to update non-user staff" });
  }
});

router.delete("/non-users/:id", requirePermission("appraisal", "delete"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.appraisalNonUser.findUnique({ where: { id }, select: { id: true, fullName: true } });
    if (!existing) return res.status(404).json({ error: "Non-user staff not found" });
    await prisma.appraisalNonUser.delete({ where: { id } });
    await logActivity({
      userId: req.user!.id,
      activityType: "DELETE",
      module: "appraisal",
      description: `Appraisal non-user staff removed: ${existing.fullName}`,
      entityType: "AppraisalNonUser",
      entityId: id,
    });
    res.json({ ok: true });
  } catch (error: any) {
    console.error("DELETE /appraisal/non-users/:id error:", error);
    res.status(500).json({ error: error?.message || "Failed to delete non-user staff" });
  }
});

// ---------------------------------------------------------------------------
// Staff (appraisal profile management — admin/assigned-role only)
// ---------------------------------------------------------------------------

router.get("/staff", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const perms = await appraisalPerms(req.user!.role);
    if (!(perms.canCreate || perms.canUpdate || perms.canApprove)) {
      return res.status(403).json({ error: PERMISSION_DENIED });
    }
    const [staff, roles] = await Promise.all([
      prisma.user.findMany({
        orderBy: { fullName: "asc" },
        select: {
          id: true,
          fullName: true,
          email: true,
          role: true,
          jobTitle: true,
          department: true,
          managerId: true,
          monthlySalary: true,
          grade: true,
          isActive: true,
          manager: { select: { id: true, fullName: true } },
        },
      }),
      prisma.role.findMany({ select: { key: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    res.json({ staff, roles });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || "Failed to load staff" });
  }
});

router.post("/staff", requirePermission("appraisal", "create"), async (req: Request, res: Response) => {
  try {
    const {
      firstName,
      lastName,
      email,
      role,
      jobTitle,
      department,
      managerId,
      monthlySalary,
      grade,
    } = req.body ?? {};

    if (!firstName || !lastName || !email || !role) {
      return res.status(400).json({ error: "firstName, lastName, email and role are required" });
    }

    const roleDef = await prisma.role.findUnique({ where: { key: role }, select: { key: true, name: true } });
    if (!roleDef) return res.status(400).json({ error: `Unknown role "${role}"` });

    const existing = await prisma.user.findUnique({ where: { email: String(email) }, select: { id: true } });
    if (existing) return res.status(400).json({ error: "A user with that email already exists" });

    if (managerId) {
      const manager = await prisma.user.findUnique({ where: { id: String(managerId) }, select: { id: true } });
      if (!manager) return res.status(400).json({ error: "Line manager not found" });
    }

    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceRoleKey) {
      return res.status(500).json({ error: "Staff provisioning is not configured on this server" });
    }

    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let tempPass = "KIB-";
    for (let i = 0; i < 6; i++) tempPass += chars[Math.floor(Math.random() * chars.length)];

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const fullName = `${firstName} ${lastName}`.trim();
    const { data: created, error: createErr } = await admin.auth.admin.createUser({
      email,
      password: tempPass,
      email_confirm: true,
      user_metadata: { full_name: fullName },
    });
    if (createErr) return res.status(400).json({ error: createErr.message });

    let username = String(email).split("@")[0];
    const taken = await prisma.user.findUnique({ where: { username }, select: { id: true } });
    if (taken) username = `${username}${Math.floor(1000 + Math.random() * 9000)}`;

    const salaryNum = monthlySalary === "" || monthlySalary == null ? null : Number(monthlySalary);

    const staff = await prisma.user.create({
      data: {
        id: created.user.id,
        email: String(email),
        username,
        passwordHash: "managed-by-supabase-auth",
        fullName,
        role: roleDef.key,
        jobTitle: typeof jobTitle === "string" && jobTitle.trim() ? jobTitle.trim() : null,
        department: typeof department === "string" && department.trim() ? department.trim() : null,
        managerId: managerId ? String(managerId) : null,
        monthlySalary: salaryNum != null && Number.isFinite(salaryNum) ? salaryNum : null,
        grade: typeof grade === "string" && grade.trim() ? grade.trim() : null,
      },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        jobTitle: true,
        department: true,
        managerId: true,
        monthlySalary: true,
        grade: true,
        isActive: true,
      },
    });

    const welcome = await sendWelcomeEmail({ fullName, email: String(email), role: roleDef.name, tempPassword: tempPass });

    await logActivity({
      userId: req.user!.id,
      activityType: "CREATE",
      module: "appraisal",
      description: `Appraisal staff added: ${fullName}`,
      entityType: "User",
      entityId: staff.id,
    });

    res.status(201).json({ staff, tempPass, welcomeEmailSent: welcome.sent });
  } catch (error: any) {
    console.error("POST /appraisal/staff error:", error);
    res.status(500).json({ error: error?.message || "Failed to add staff" });
  }
});

router.patch("/staff/:userId", requirePermission("appraisal", "read"), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const perms = await appraisalPerms(req.user!.role);
    if (!(perms.canCreate || perms.canUpdate)) return res.status(403).json({ error: PERMISSION_DENIED });

    const existing = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!existing) return res.status(404).json({ error: "User not found" });

    const { jobTitle, department, managerId, monthlySalary, grade } = req.body ?? {};

    if (managerId === userId) {
      return res.status(400).json({ error: "A user cannot be their own line manager" });
    }
    if (managerId) {
      const manager = await prisma.user.findUnique({ where: { id: String(managerId) }, select: { id: true } });
      if (!manager) return res.status(400).json({ error: "Line manager not found" });
      // Prevent reporting-line cycles.
      if (await isInReportingLine(userId, String(managerId))) {
        return res.status(400).json({ error: "That manager reports to this user — reporting line would loop" });
      }
    }

    const salaryNum = monthlySalary === "" || monthlySalary == null ? null : Number(monthlySalary);
    const staff = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(jobTitle !== undefined
          ? { jobTitle: typeof jobTitle === "string" && jobTitle.trim() ? jobTitle.trim() : null }
          : {}),
        ...(department !== undefined
          ? { department: typeof department === "string" && department.trim() ? department.trim() : null }
          : {}),
        ...(managerId !== undefined ? { managerId: managerId ? String(managerId) : null } : {}),
        ...(monthlySalary !== undefined
          ? { monthlySalary: salaryNum != null && Number.isFinite(salaryNum) ? salaryNum : null }
          : {}),
        ...(grade !== undefined
          ? { grade: typeof grade === "string" && grade.trim() ? grade.trim() : null }
          : {}),
      },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        jobTitle: true,
        department: true,
        managerId: true,
        monthlySalary: true,
        grade: true,
        isActive: true,
        manager: { select: { id: true, fullName: true } },
      },
    });
    res.json({ staff });
  } catch (error: any) {
    console.error("PATCH /appraisal/staff/:userId error:", error);
    res.status(500).json({ error: error?.message || "Failed to update staff" });
  }
});

export default router;
