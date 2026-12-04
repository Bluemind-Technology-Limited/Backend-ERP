/**
 * Production Line Service
 *
 * The three hand-off stations behind a production plan:
 *
 *   1. INGREDIENTS STATION (STORE_OFFICER) — receives the released order, then
 *      releases the requirement to grinding (the only point stock is deducted).
 *   2. GRINDING SUPERVISOR — receives the plan's batches, records the actual
 *      ground output for the day and returns any unused input ingredients.
 *   3. PRODUCTION SUPERVISOR — receives the required finished-goods output,
 *      records what was achieved and reports unused batches.
 *
 * Remainders are captured per material and posted back to stock as a positive
 * ledger entry, so the store balance always matches reality.
 */
import { prisma } from '../lib/db.js';
import { LedgerEventType } from '@prisma/client';
import { postLedgerEntry } from '../lib/ledger.js';
import { logActivity } from './userActivityLogger.js';
import { consumePlanRequirements, planBatchCount, planExpectedOutput } from './productionPlan.js';
import { notifyStationWorkOrders, refreshStationWorkOrders, syncWorkInProgress, STATION_LABELS, STATION_ORDER } from './productionStationService.js';

const ISSUABLE_PLAN_STATUSES = ['SCHEDULED', 'IN_PROGRESS'];
const ACTIVE_PLAN_STATUSES = ['SCHEDULED', 'IN_PROGRESS', 'COMPLETED'];

/** Sequence key for the continuous grinding batch number. */
export const GRINDING_BATCH_SEQUENCE_KEY = 'grinding_batch_number';

/**
 * Current grinding batch serial. `lastNumber` is the highest number used so far
 * (null until the operator seeds it). `nextNumber` is the start of the next
 * block — every grinding record consumes one number per batch it grinds.
 */
export async function getGrindingBatchSequence() {
  const [counter, highest] = await Promise.all([
    prisma.sequenceCounter.findUnique({ where: { key: GRINDING_BATCH_SEQUENCE_KEY } }),
    prisma.productionStageRecord.aggregate({
      where: { grindingBatchNumber: { not: null } },
      _max: { grindingBatchNumber: true },
    }),
  ]);

  // Once the operator has set the serial it is authoritative, even when they
  // move it backwards. Before that, fall back to whatever is already on record.
  const usedValue = Number(highest._max.grindingBatchNumber ?? 0);
  const lastNumber = counter ? counter.value : usedValue || null;

  return { lastNumber, nextNumber: lastNumber === null ? null : lastNumber + 1 };
}

/** Seed/correct the serial. Any whole number, zero or greater — the operator
 *  has full control over where the next block starts. */
export async function setGrindingBatchSequence(lastNumber: number) {
  if (!Number.isInteger(lastNumber) || lastNumber < 0) {
    throw new Error('Last grinding batch number must be a whole number, zero or greater');
  }

  await prisma.sequenceCounter.upsert({
    where: { key: GRINDING_BATCH_SEQUENCE_KEY },
    update: { value: lastNumber },
    create: { key: GRINDING_BATCH_SEQUENCE_KEY, value: lastNumber },
  });

  return { lastNumber, nextNumber: lastNumber + 1 };
}

/**
 * How many serial numbers a grinding record consumes.
 *
 * One number per batch actually ground, so grinding 50 batches walks the serial
 * forward 50. A record always takes at least one number, which keeps every
 * grinding entry individually identifiable.
 */
export function grindingBatchBlockSize(batchesProcessed: number): number {
  const rounded = Math.round(Number(batchesProcessed));
  if (!Number.isFinite(rounded) || rounded < 1) return 1;
  return rounded;
}

/**
 * True when [from..to] intersects a block already issued. Blocks are derived
 * from (grinding_batch_number = end, batches_processed = width).
 */
async function grindingBlockOverlaps(tx: any, from: number, to: number): Promise<boolean> {
  const rows: Array<{ one: number }> = await tx.$queryRaw`
    SELECT 1 AS one
      FROM production_stage_records
     WHERE stage = 'GRINDING'
       AND grinding_batch_number IS NOT NULL
       AND (grinding_batch_number - GREATEST(1, ROUND(batches_processed)) + 1) <= ${to}
       AND grinding_batch_number >= ${from}
     LIMIT 1
  `;
  return rows.length > 0;
}

/**
 * Reserve the grinding batch block for one record.
 *
 * - No start supplied: the counter is incremented by `size` atomically and the
 *   returned block is [new - size + 1 .. new].
 * - Start supplied (operator override/backfill): the block is
 *   [start .. start + size - 1]; it may not overlap a block already issued, and
 *   the counter only ever moves forward.
 */
async function claimGrindingBatchBlock(
  tx: any,
  rawStart: unknown,
  size: number
): Promise<{ from: number; to: number }> {
  const provided =
    rawStart === undefined || rawStart === null || String(rawStart).trim() === ''
      ? null
      : Number(rawStart);

  if (provided === null) {
    // Atomic block reservation. The row must have been seeded by the operator first.
    const updated = await tx.sequenceCounter
      .update({
        where: { key: GRINDING_BATCH_SEQUENCE_KEY },
        data: { value: { increment: size } },
        select: { value: true },
      })
      .catch((error: any) => {
        if (error?.code === 'P2025') {
          throw new Error('A grinding batch number is required — set the last grinding batch number first');
        }
        throw error;
      });

    const to = Number(updated.value);
    const from = to - size + 1;

    // The operator can re-seat the serial anywhere, so skip past numbers that
    // are already on record instead of colliding with them.
    if (await grindingBlockOverlaps(tx, from, to)) {
      const highest = await tx.productionStageRecord.aggregate({
        where: { stage: 'GRINDING', grindingBatchNumber: { not: null } },
        _max: { grindingBatchNumber: true },
      });
      const base = Math.max(Number(highest._max.grindingBatchNumber ?? 0), to);
      const jumped = await tx.sequenceCounter.update({
        where: { key: GRINDING_BATCH_SEQUENCE_KEY },
        data: { value: base + size },
        select: { value: true },
      });
      const jumpedTo = Number(jumped.value);
      return { from: jumpedTo - size + 1, to: jumpedTo };
    }

    return { from, to };
  }

  if (!Number.isInteger(provided) || provided <= 0) {
    throw new Error('Grinding batch number must be a positive whole number');
  }

  const from = provided;
  const to = from + size - 1;

  // Blocks are derived from (grinding_batch_number = end, batches_processed =
  // width), so an overlap check is a range comparison in SQL.
  if (await grindingBlockOverlaps(tx, from, to)) {
    throw new Error(
      `Grinding batch numbers ${from}-${to} overlap numbers that are already used`
    );
  }

  const counter = await tx.sequenceCounter.findUnique({
    where: { key: GRINDING_BATCH_SEQUENCE_KEY },
  });
  if (!counter) {
    await tx.sequenceCounter.create({
      data: { key: GRINDING_BATCH_SEQUENCE_KEY, value: to },
    });
  } else if (to > counter.value) {
    await tx.sequenceCounter.update({
      where: { key: GRINDING_BATCH_SEQUENCE_KEY },
      data: { value: to },
    });
  }

  return { from, to };
}

/**
 * WIP carryover pool per BOM: unused ground output from prior finishing records,
 * minus whatever later batches already drew on. Purely computed — no ledger.
 */
async function computeCarryoverByBom(bomIds: string[]): Promise<Map<string, number>> {
  const unique = [...new Set(bomIds.filter(Boolean))];
  const map = new Map<string, number>();
  if (unique.length === 0) return map;

  const records = await prisma.productionStageRecord.findMany({
    where: { stage: 'FINISHING', planItem: { bomId: { in: unique } } },
    select: {
      remainderQuantity: true,
      carryoverUsedQuantity: true,
      planItem: { select: { bomId: true } },
    },
  });

  for (const r of records) {
    const bomId = r.planItem?.bomId;
    if (!bomId) continue;
    map.set(
      bomId,
      (map.get(bomId) ?? 0) + Number(r.remainderQuantity) - Number(r.carryoverUsedQuantity)
    );
  }
  for (const [k, v] of [...map.entries()]) map.set(k, Math.max(0, v));
  return map;
}

// ---------------------------------------------------------------------------
// Serialization / progress
// ---------------------------------------------------------------------------

function summarize(plan: any) {
  const items: any[] = plan.items ?? [];
  const aggs: any[] = plan.aggregatedIngredients ?? [];

  const totalOf = (item: any, stage: string, field: string) =>
    (item.stageRecords ?? [])
      .filter((record: any) => record.stage === stage)
      .reduce((sum: number, record: any) => sum + Number(record[field] ?? 0), 0);

  const grindingDone = items.filter((item) => {
    const target = planBatchCount(item);
    return target > 0 && totalOf(item, 'GRINDING', 'achievedQuantity') >= target - 0.0001;
  }).length;
  const finishingDone = items.filter((item) => {
    const target = planExpectedOutput(item);
    return (
      target > 0 && totalOf(item, 'FINISHING', 'achievedQuantity') >= target - 0.0001
    );
  }).length;
  const issuedIngredients = aggs.filter((a) => a.status === 'RELEASED').length;

  return {
    issue: {
      totalIngredients: aggs.length,
      issuedIngredients,
      complete: aggs.length > 0 && issuedIngredients === aggs.length,
    },
    grinding: {
      totalItems: items.length,
      done: grindingDone,
      complete: items.length > 0 && grindingDone === items.length,
    },
    finishing: {
      totalItems: items.length,
      done: finishingDone,
      complete: items.length > 0 && finishingDone === items.length,
    },
  };
}

/** Per-item view: expected vs received vs processed vs finished, with WIP. */
function enrichItems(plan: any, carryover?: Map<string, number>) {
  const items: any[] = plan.items ?? [];
  return items.map((item) => {
    const stageRecords: any[] = item.stageRecords ?? [];
    const grinding = stageRecords.filter((r) => r.stage === 'GRINDING');
    const finishing = stageRecords.filter((r) => r.stage === 'FINISHING');

    const batches = planBatchCount(item);
    const expectedYield = Number(item.bom?.expectedYield ?? 0);
    // The plan target is a batch count; the formula's yield turns it into the
    // finished quantity every station compares against.
    const expectedOutput = planExpectedOutput(item);

    const groundQuantity = grinding.reduce((sum, r) => sum + Number(r.achievedQuantity), 0);
    const receivedQuantity = grinding.reduce(
      (sum, r) => sum + Number(r.receivedQuantity ?? r.inputQuantity),
      0
    );
    const batchesGround = grinding.reduce((sum, r) => sum + Number(r.batchesProcessed ?? 0), 0);
    const achievedQuantity = finishing.reduce((sum, r) => sum + Number(r.achievedQuantity), 0);
    const rejectedQuantity = finishing.reduce((sum, r) => sum + Number(r.rejectedQuantity ?? 0), 0);
    // Achieved is net of rejects on entry, so it is already the finished quantity.
    const netFinished = Math.max(0, Number(achievedQuantity.toFixed(4)));

    const grindingOutstanding = Math.max(0, Number((batches - groundQuantity).toFixed(4)));
    const finishingOutstanding = Math.max(0, Number((expectedOutput - netFinished).toFixed(4)));
    // Ground batches in the finished unit: the production station receives the
    // batches the grinder produced, and each batch yields `expectedYield` cartons.
    const groundedOutput = Number(
      ((expectedYield > 0 ? groundQuantity * expectedYield : groundQuantity)).toFixed(4)
    );
    const grindingStatus =
      grindingOutstanding <= 0.0001
        ? 'COMPLETED'
        : groundQuantity > 0 || receivedQuantity > 0
          ? 'IN_PROGRESS'
          : 'PENDING';
    const finishingStatus =
      finishingOutstanding <= 0.0001
        ? 'COMPLETED'
        : achievedQuantity > 0 || groundQuantity > 0
          ? 'IN_PROGRESS'
          : 'PENDING';

    return {
      ...item,
      grindingRecords: grinding,
      finishingRecords: finishing,
      // Backwards-compatible convenience fields.
      grindingRecord: grinding[grinding.length - 1] ?? null,
      finishingRecord: finishing[finishing.length - 1] ?? null,
      expectedYield: Number(expectedYield.toFixed(4)),
      expectedBatches: Number(batches.toFixed(4)),
      expectedOutput: Number(expectedOutput.toFixed(4)),
      groundQuantity: Number(groundQuantity.toFixed(4)),
      /** Ground output converted to the finished unit (batches × yield). */
      groundedOutput,
      receivedQuantity: Number(receivedQuantity.toFixed(4)),
      batchesGround: Number(batchesGround.toFixed(4)),
      achievedQuantity: Number(netFinished.toFixed(4)),
      rejectedQuantity: Number(rejectedQuantity.toFixed(4)),
      grindingOutstanding,
      finishingOutstanding,
      variance: Number((netFinished - expectedOutput).toFixed(4)),
      grindingStatus,
      finishingStatus,
      stationStatus: finishingStatus,
      // Unfinished output from earlier batches of this product.
      carryoverAvailable: carryover?.get(item.bomId) ?? 0,
    };
  });
}

function serializePlan(plan: any, carryover?: Map<string, number>) {
  const orders: any[] = plan.stationWorkOrders ?? [];
  return {
    id: plan.id,
    planNumber: plan.planNumber,
    description: plan.description,
    status: plan.status,
    scheduledFor: plan.scheduledFor,
    startedAt: plan.startedAt,
    completedAt: plan.completedAt,
    createdBy: plan.createdBy ?? null,
    releasedAt: plan.releasedAt ?? null,
    outstandingClosedAt: plan.outstandingClosedAt ?? null,
    outstandingCloseReason: plan.outstandingCloseReason ?? null,
    items: enrichItems(plan, carryover),
    aggregatedIngredients: plan.aggregatedIngredients ?? [],
    ingredientIssues: plan.ingredientIssues ?? [],
    stationWorkOrders: STATION_ORDER.map((station) => {
      const order = orders.find((row) => row.station === station);
      const expected = Number(order?.expectedQuantity ?? 0);
      const processed = Number(order?.processedQuantity ?? 0);
      return {
        station,
        label: STATION_LABELS[station],
        status: order?.status ?? 'PENDING',
        expectedQuantity: expected,
        receivedQuantity: Number(order?.receivedQuantity ?? 0),
        processedQuantity: processed,
        transferredQuantity: Number(order?.transferredQuantity ?? 0),
        outstandingQuantity: Number(order?.outstandingQuantity ?? 0),
        variance: Number((processed - expected).toFixed(4)),
        unitOfMeasure: order?.unitOfMeasure ?? 'kg',
      };
    }),
    progress: summarize(plan),
  };
}

const PLAN_INCLUDE = {
  createdBy: { select: { id: true, fullName: true } },
  items: {
    include: {
      bom: {
        include: {
          finishedSku: { select: { id: true, name: true, sku: true, unitOfMeasure: true } },
        },
      },
      stageRecords: { include: { remainders: true }, orderBy: { recordedAt: 'desc' as const } },
    },
    orderBy: { sequence: 'asc' as const },
  },
  aggregatedIngredients: {
    include: { material: { select: { id: true, name: true, sku: true, unitOfMeasure: true } } },
    orderBy: { materialId: 'asc' as const },
  },
  ingredientIssues: {
    include: { material: { select: { id: true, name: true, sku: true, unitOfMeasure: true } } },
    orderBy: { issuedAt: 'desc' as const },
  },
  stationWorkOrders: true,
} as const;

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export async function getProductionLinePlans(filters?: { status?: string }) {
  const plans = await prisma.productionPlan.findMany({
    where: filters?.status
      ? { status: filters.status as never }
      : { status: { in: ACTIVE_PLAN_STATUSES as never } },
    include: PLAN_INCLUDE,
    orderBy: { scheduledFor: 'desc' },
  });

  // Older plans predate the work-order feature: backfill them once, then reuse.
  await Promise.all(
    (plans as any[]).map(async (plan) => {
      if ((plan.stationWorkOrders ?? []).length < 3) {
        plan.stationWorkOrders = await refreshStationWorkOrders(plan.id).catch(() => []);
      }
    })
  );

  const carryover = await computeCarryoverByBom(plans.flatMap((p) => p.items.map((i) => i.bomId)));
  return plans.map((plan) => serializePlan(plan, carryover));
}

export async function getPlanStationView(planId: string) {
  const plan = await prisma.productionPlan.findUnique({
    where: { id: planId },
    include: PLAN_INCLUDE,
  });
  if (!plan) throw new Error('Production plan not found');
  const existing = (plan as any).stationWorkOrders ?? [];
  const stationWorkOrders = existing.length < 3 ? await refreshStationWorkOrders(plan.id) : existing;
  const carryover = await computeCarryoverByBom(plan.items.map((i) => i.bomId));
  const view = serializePlan({ ...plan, stationWorkOrders }, carryover);

  const availability = await getStockAvailability(
    (view.aggregatedIngredients ?? []).map((agg: any) => agg.materialId as string)
  );
  for (const agg of view.aggregatedIngredients as any[]) {
    agg.availableQuantity = Number((availability.get(agg.materialId) ?? 0).toFixed(4));
  }

  return view;
}

/**
 * Work queues per station:
 *  ISSUE     — active plans with ingredients not yet issued
 *  GRINDING  — in-progress plans with items not yet ground
 *  FINISHING — items ground but not yet finished
 */
/**
 * Stock actually on hand for a set of materials, in each material's own stock
 * unit. Mirrors the release check: only positive per-warehouse balances count, so
 * a negative bucket in one warehouse cannot silently cover a shortage in another.
 */
async function getStockAvailability(materialIds: string[]) {
  const availability = new Map<string, number>();
  if (materialIds.length === 0) return availability;

  const norm = (value: unknown) =>
    String(value ?? '')
      .toUpperCase()
      .replace(/\s+/g, '')
      .trim();

  const materials = await prisma.material.findMany({
    where: { id: { in: materialIds } },
    select: { id: true, unitOfMeasure: true },
  });
  const stockUnit = new Map(materials.map((material) => [material.id, material.unitOfMeasure]));

  const balances = await prisma.inventoryTransaction.groupBy({
    by: ['materialId', 'warehouseId', 'unitOfMeasure'],
    where: { materialId: { in: materialIds } },
    _sum: { quantity: true },
  });

  for (const row of balances) {
    const unit = norm(stockUnit.get(row.materialId));
    if (!unit || unit !== norm(row.unitOfMeasure)) continue;
    const quantity = Number(row._sum.quantity ?? 0);
    if (quantity <= 0) continue;
    availability.set(row.materialId, (availability.get(row.materialId) ?? 0) + quantity);
  }

  return availability;
}

export async function getStationQueue(station: 'ISSUE' | 'GRINDING' | 'FINISHING') {
  const plans = await getProductionLinePlans();

  if (station === 'ISSUE') {
    // Let the Ingredients Station see what is actually on hand before releasing.
    const materialIds = [
      ...new Set(
        plans.flatMap((plan: any) =>
          (plan.aggregatedIngredients ?? []).map((agg: any) => agg.materialId as string)
        )
      ),
    ];
    const availability = await getStockAvailability(materialIds);
    for (const plan of plans as any[]) {
      for (const agg of plan.aggregatedIngredients ?? []) {
        agg.availableQuantity = Number(
          (availability.get(agg.materialId) ?? 0).toFixed(4)
        );
      }
    }
  }

  return plans.filter((plan) => {
    if (station === 'ISSUE') {
      // Released by production and not yet fully handed over: a partial release
      // keeps the order on this station until every ingredient is out.
      return (
        plan.status === 'SCHEDULED' ||
        (plan.status === 'IN_PROGRESS' &&
          plan.aggregatedIngredients.some(
            (agg: any) => Number(agg.totalQuantity) - Number(agg.issuedQuantity ?? 0) > 0.0001
          ))
      );
    }
    if (station === 'GRINDING') {
      // Every day that has grinding work — including finished days, so the
      // station keeps its history by date.
      return ['SCHEDULED', 'IN_PROGRESS', 'COMPLETED'].includes(plan.status);
    }
    return (
      ['SCHEDULED', 'IN_PROGRESS'].includes(plan.status)
    );
  });
}

// ---------------------------------------------------------------------------
// Release records — one row per ingredient lot handed to the floor
// ---------------------------------------------------------------------------

/**
 * Every release line across the line, newest first. This is the Ingredients
 * Station's record of what was handed over, by whom and from which lot.
 */
export async function getReleaseHistory(filters?: {
  planId?: string;
  limit?: number;
}) {
  const rows = await prisma.planIngredientIssue.findMany({
    where: filters?.planId ? { productionPlanId: filters.planId } : {},
    orderBy: { issuedAt: 'desc' },
    take: Math.min(Math.max(Number(filters?.limit ?? 100), 1), 500),
    include: {
      material: { select: { id: true, name: true, sku: true, unitOfMeasure: true } },
      productionPlan: {
        select: {
          id: true,
          planNumber: true,
          status: true,
          scheduledFor: true,
        },
      },
    },
  });

  const userIds = [...new Set(rows.map((row) => row.issuedById).filter(Boolean))];
  const users = userIds.length
    ? await prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, fullName: true, email: true },
      })
    : [];
  const userById = new Map(users.map((user) => [user.id, user]));

  const warehouseIds = [
    ...new Set(rows.map((row) => row.warehouseId).filter(Boolean)),
  ] as string[];
  const warehouses = warehouseIds.length
    ? await prisma.warehouse.findMany({
        where: { id: { in: warehouseIds } },
        select: { id: true, name: true },
      })
    : [];
  const warehouseById = new Map(warehouses.map((warehouse) => [warehouse.id, warehouse]));

  return rows.map((row) => ({
    id: row.id,
    planId: row.productionPlanId,
    planNumber: row.productionPlan?.planNumber ?? null,
    planStatus: row.productionPlan?.status ?? null,
    scheduledFor: row.productionPlan?.scheduledFor ?? null,
    materialId: row.materialId,
    materialName: row.material?.name ?? "Ingredient",
    materialSku: row.material?.sku ?? "",
    unitOfMeasure: row.unitOfMeasure,
    quantity: Number(row.quantity),
    unitCost: Number(row.unitCost ?? 0),
    batchLotId: row.batchLotId,
    warehouseId: row.warehouseId,
    warehouseName: row.warehouseId ? warehouseById.get(row.warehouseId)?.name ?? null : null,
    issuedAt: row.issuedAt,
    issuedById: row.issuedById,
    issuedByName:
      userById.get(row.issuedById)?.fullName ??
      userById.get(row.issuedById)?.email ??
      null,
  }));
}

// ---------------------------------------------------------------------------
// Notifications — one per station when work is planned or issued
// ---------------------------------------------------------------------------

const STATION_ROLES = [
  'STORE_OFFICER',
  'GRINDING_SUPERVISOR',
  'PRODUCTION_MANAGER',
  'PRODUCTION_SUPERVISOR',
] as const;

/**
 * Notify the ingredient, grinding and production stations that work exists.
 * One notification row per active user in those roles; it also renders on each
 * station page because the page lists the same plan queue.
 */
export async function notifyStations(input: {
  planId: string;
  planNumber: string;
  title: string;
  body: string;
}) {
  const users = await prisma.user.findMany({
    where: { role: { in: STATION_ROLES as unknown as any[] }, isActive: true },
    select: { id: true },
  });
  if (users.length === 0) return;

  await prisma.notification.createMany({
    data: users.map((u) => ({
      userId: u.id,
      title: input.title,
      body: input.body,
      type: 'SYSTEM',
      notificationType: 'SYSTEM',
      referenceId: input.planId,
      isActionable: true,
    })),
    skipDuplicates: false,
  });
}

// ---------------------------------------------------------------------------
// Daily records — expected vs achieved per day, with WIP carry-over
// ---------------------------------------------------------------------------

export interface DailyRecordDay {
  date: string;
  complete: boolean;
  achieved: {
    outputQty: number;
    outputValue: number;
    grindingQty: number;
    lines: Array<{
      id: string;
      stage: 'GRINDING' | 'FINISHING';
      planNumber: string;
      product: string;
      expected: number;
      achieved: number;
      unit: string;
      value: number;
      machine: string | null;
    }>;
    materials: Array<{
      materialId: string;
      name: string;
      sku: string;
      unit: string;
      quantity: number;
      lots: Array<{ batchNumber: string; quantity: number }>;
    }>;
    ingredients: Array<{
      materialId: string;
      name: string;
      sku: string;
      unit: string;
      quantity: number;
      value: number;
      lots: Array<{ batchNumber: string; quantity: number }>;
    }>;
  };
  wip: {
    quantity: number;
    value: number;
    lines: Array<{
      arm: 'INGREDIENTS' | 'GRINDING' | 'PRODUCTION';
      materialId: string | null;
      name: string;
      unit: string;
      quantity: number;
      value: number;
      lots: Array<{ batchNumber: string; quantity: number }>;
    }>;
  };
}

const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/**
 * Daily production records.
 *
 * Groups stage records by production date and returns, for each day:
 *  - achieved: what each arm actually did (with the per-receipt breakdown),
 *  - wip: what is left over and rolls to the next day,
 *  - complete: nothing left over for the day.
 */
export async function getDailyRecords(filters?: { from?: string; to?: string }) {
  const to = filters?.to ? new Date(filters.to) : new Date();
  to.setHours(23, 59, 59, 999);
  const from = filters?.from ? new Date(filters.from) : new Date(to.getTime() - 29 * 24 * 60 * 60 * 1000);
  from.setHours(0, 0, 0, 0);

  const [stageRecords, issueLines] = await Promise.all([
    prisma.productionStageRecord.findMany({
      where: { productionDate: { gte: from, lte: to } },
      include: {
        productionPlan: { select: { id: true, planNumber: true } },
        machine: { select: { name: true, code: true } },
        planItem: {
          select: {
            targetQuantity: true,
            bom: {
              select: {
                productName: true,
                expectedYield: true,
                finishedSku: { select: { name: true, unitOfMeasure: true } },
              },
            },
          },
        },
        remainders: true,
        grindingInputs: {
          include: {
            material: { select: { id: true, name: true, sku: true, unitOfMeasure: true, standardCost: true } },
            batchLot: { select: { batchNumber: true } },
          },
        },
      },
      orderBy: { productionDate: 'asc' },
    }),
    prisma.planIngredientIssue.findMany({
      where: { issuedAt: { gte: from, lte: to } },
      include: {
        material: { select: { id: true, name: true, sku: true, unitOfMeasure: true } },
      },
      orderBy: { issuedAt: 'asc' },
    }),
  ]);

  // Materials / lots referenced by remainder rows (they are scalar ids).
  const remainderMaterialIds = [...new Set(stageRecords.flatMap((r) => r.remainders.map((x) => x.materialId)))];
  const remainderLotIds = [
    ...new Set(stageRecords.flatMap((r) => r.remainders.map((x) => x.batchLotId).filter(Boolean))),
  ] as string[];

  const [remainderMaterials, remainderLots] = await Promise.all([
    remainderMaterialIds.length
      ? prisma.material.findMany({
          where: { id: { in: remainderMaterialIds } },
          select: { id: true, name: true, sku: true, unitOfMeasure: true, standardCost: true },
        })
      : Promise.resolve([]),
    remainderLotIds.length
      ? prisma.batchLot.findMany({ where: { id: { in: remainderLotIds } }, select: { id: true, batchNumber: true } })
      : Promise.resolve([]),
  ]);
  const materialMap = new Map(remainderMaterials.map((m) => [m.id, m]));
  const lotMap = new Map(remainderLots.map((l) => [l.id, l.batchNumber]));

  const days = new Map<string, DailyRecordDay>();
  /** Plan items that recorded work on each day — completion is judged on these. */
  const dayPlanItems = new Map<string, Set<string>>();
  const day = (date: Date) => {
    const key = dayKey(date);
    let entry = days.get(key);
    if (!entry) {
      entry = {
        date: key,
        complete: true,
        achieved: { outputQty: 0, outputValue: 0, grindingQty: 0, lines: [], materials: [], ingredients: [] },
        wip: { quantity: 0, value: 0, lines: [] },
      };
      days.set(key, entry);
    }
    return entry;
  };

  for (const record of stageRecords) {
    const entry = day(new Date(record.productionDate));
    const product = record.planItem?.bom?.finishedSku?.name ?? record.planItem?.bom?.productName ?? '—';
    // "Expected" is what the plan's batch target should produce. Grinding is
    // recorded in batches; finishing is recorded in finished units.
    const expected = record.planItem
      ? record.stage === 'GRINDING'
        ? planBatchCount(record.planItem)
        : planExpectedOutput(record.planItem)
      : Number(record.inputQuantity);
    const achieved = Number(record.achievedQuantity);
    const value = achieved * Number(record.unitCost ?? 0);

    const planIds = dayPlanItems.get(entry.date) ?? new Set<string>();
    planIds.add(record.planItemId);
    dayPlanItems.set(entry.date, planIds);

    entry.achieved.lines.push({
      id: record.id,
      stage: record.stage as 'GRINDING' | 'FINISHING',
      planNumber: record.productionPlan?.planNumber ?? '—',
      product,
      expected,
      achieved,
      unit: record.stage === 'GRINDING' ? 'batch' : record.unitOfMeasure,
      value,
      machine: record.machine
        ? `${record.machine.name}${record.machine.code ? ` (${record.machine.code})` : ''}`
        : null,
    });

    if (record.stage === 'FINISHING') {
      entry.achieved.outputQty += achieved;
      entry.achieved.outputValue += value;
    } else {
      entry.achieved.grindingQty += achieved;
    }

    // Grinding inputs: the "Turmeric 200 kg (20 kg × 10 receipts)" breakdown.
    for (const input of record.grindingInputs) {
      const existing = entry.achieved.materials.find((m) => m.materialId === input.materialId);
      const lot = {
        batchNumber: input.batchLot?.batchNumber ?? '—',
        quantity: Number(input.quantity),
      };
      if (existing) {
        existing.quantity += lot.quantity;
        existing.lots.push(lot);
      } else {
        entry.achieved.materials.push({
          materialId: input.materialId,
          name: input.material.name,
          sku: input.material.sku,
          unit: input.unitOfMeasure,
          quantity: lot.quantity,
          lots: [lot],
        });
      }
    }

    // Remainders become WIP for the next day.
    for (const remainder of record.remainders) {
      const material = materialMap.get(remainder.materialId);
      const unitCost = Number(material?.standardCost ?? 0);
      const quantity = Number(remainder.quantity);
      entry.wip.lines.push({
        arm: record.stage === 'FINISHING' ? 'PRODUCTION' : 'GRINDING',
        materialId: remainder.materialId,
        name: material?.name ?? 'Material',
        unit: remainder.unitOfMeasure,
        quantity,
        value: quantity * unitCost,
        lots: [
          {
            batchNumber: remainder.batchLotId ? lotMap.get(remainder.batchLotId) ?? '—' : '—',
            quantity,
          },
        ],
      });
    }

    // A finishing record with a remainder keeps the product itself in WIP.
    if (record.stage === 'FINISHING' && Number(record.remainderQuantity) > 0 && record.remainders.length === 0) {
      const quantity = Number(record.remainderQuantity);
      entry.wip.lines.push({
        arm: 'PRODUCTION',
        materialId: null,
        name: product,
        unit: record.unitOfMeasure,
        quantity,
        value: quantity * Number(record.unitCost ?? 0),
        lots: [{ batchNumber: record.batchNumber ?? '—', quantity }],
      });
    }

    if (record.remainders.length > 0 || Number(record.remainderQuantity) > 0) {
      entry.complete = false;
    }
  }

  for (const issue of issueLines) {
    const entry = day(new Date(issue.issuedAt));
    const quantity = Number(issue.quantity);
    const value = quantity * Number(issue.unitCost ?? 0);
    const existing = entry.achieved.ingredients.find((i) => i.materialId === issue.materialId);
    const lot = { batchNumber: '—', quantity };

    if (existing) {
      existing.quantity += quantity;
      existing.value += value;
      existing.lots.push(lot);
    } else {
      entry.achieved.ingredients.push({
        materialId: issue.materialId,
        name: issue.material.name,
        sku: issue.material.sku,
        unit: issue.unitOfMeasure,
        quantity,
        value,
        lots: [lot],
      });
    }
  }

  const result = [...days.values()].sort((a, b) => b.date.localeCompare(a.date));

  // A day is only complete when nothing is carried forward AND every plan item
  // touched that day has reached its finishing target. Cumulative finishing is
  // read across all days because a plan may finish on a later day.
  const involvedPlanItemIds = [...new Set(stageRecords.map((r) => r.planItemId))];
  const [planItemTargets, finishingTotals] = involvedPlanItemIds.length
    ? await Promise.all([
        prisma.productionPlanItem.findMany({
          where: { id: { in: involvedPlanItemIds } },
          select: {
            id: true,
            targetQuantity: true,
            bom: { select: { expectedYield: true } },
          },
        }),
        prisma.productionStageRecord.groupBy({
          by: ['planItemId'],
          where: { planItemId: { in: involvedPlanItemIds }, stage: 'FINISHING' },
          _sum: { achievedQuantity: true },
        }),
      ])
    : [[], []];

  const targetMap = new Map(
    planItemTargets.map((item) => [item.id, planExpectedOutput(item as any)])
  );
  const finishedMap = new Map(
    finishingTotals.map((row) => [row.planItemId, Number(row._sum.achievedQuantity ?? 0)])
  );

  for (const entry of result) {
    entry.wip.quantity = entry.wip.lines.reduce((sum, l) => sum + l.quantity, 0);
    entry.wip.value = entry.wip.lines.reduce((sum, l) => sum + l.value, 0);
    if (entry.wip.quantity > 0) entry.complete = false;

    for (const planItemId of dayPlanItems.get(entry.date) ?? []) {
      const target = targetMap.get(planItemId) ?? 0;
      const finished = finishedMap.get(planItemId) ?? 0;
      if (target > 0 && finished < target - 0.0001) entry.complete = false;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Station 1 — Stock Manager issues ingredients
// ---------------------------------------------------------------------------

/**
 * Station 1 — the Ingredients Manager releases the order to grinding.
 *
 * This is the only place ingredient stock leaves the store. The manager enters
 * how much of each ingredient they are handing over; the release is deducted
 * earliest-expiry lot first across every warehouse holding the material. Omitting
 * `lines` releases every outstanding requirement in full.
 */
export async function issuePlanIngredients(data: {
  planId: string;
  issuedById: string;
  /** Quantities to release now, in the ingredient's displayed unit. */
  lines?: Array<{ aggregatedIngredientId: string; quantity: number }>;
  /** Release from this warehouse only. Omitted = any warehouse (FEFO). */
  warehouseId?: string | null;
}) {
  const plan = await prisma.productionPlan.findUnique({
    where: { id: data.planId },
    include: { aggregatedIngredients: true },
  });
  if (!plan) throw new Error('Production order not found');

  if (!['SCHEDULED', 'IN_PROGRESS'].includes(plan.status)) {
    throw new Error(
      `Ingredients can only be released for a released order (current: ${plan.status})`
    );
  }
  if (plan.aggregatedIngredients.length === 0) {
    throw new Error('This order has no ingredient requirement to release');
  }

  const outstandingIds = plan.aggregatedIngredients
    .filter(
      (agg) => Number(agg.totalQuantity) - Number(agg.issuedQuantity ?? 0) > 0.0001
    )
    .map((agg) => agg.id);
  if (outstandingIds.length === 0) {
    throw new Error('All ingredients for this order have already been released');
  }

  // A cap per ingredient makes partial releases possible; no lines means "all".
  let requested: Map<string, number> | undefined;
  if (data.lines && data.lines.length > 0) {
    requested = new Map();
    for (const line of data.lines) {
      const quantity = Number(line.quantity);
      if (!(quantity > 0)) continue;
      if (!plan.aggregatedIngredients.some((agg) => agg.id === line.aggregatedIngredientId)) {
        throw new Error('Ingredient line does not belong to this order');
      }
      requested.set(line.aggregatedIngredientId, quantity);
    }
    if (requested.size === 0) throw new Error('Enter a quantity to release');
  }

  const warehouses = data.warehouseId
    ? await prisma.warehouse.findMany({ where: { id: data.warehouseId }, select: { id: true } })
    : await prisma.warehouse.findMany({ select: { id: true } });
  if (warehouses.length === 0) throw new Error('No warehouse is configured');

  await prisma.$transaction(async (tx) => {
    await consumePlanRequirements(
      tx,
      plan.id,
      warehouses.map((warehouse) => warehouse.id),
      data.issuedById,
      requested
    );

    if (plan.status === 'SCHEDULED') {
      await tx.productionPlan.update({
        where: { id: plan.id },
        data: { status: 'IN_PROGRESS', startedAt: new Date() },
      });
    }
  });

  const releaseSummary =
    data.lines?.length
      ? `released ${data.lines.filter((l) => Number(l.quantity) > 0).length} ingredient line(s)`
      : 'released the full requirement';

  await logActivity({
    userId: data.issuedById,
    activityType: 'TRANSFER',
    module: 'production',
    description: `Ingredients ${releaseSummary} to grinding for ${plan.planNumber}`,
    entityType: 'ProductionPlan',
    entityId: plan.id,
  });

  // Grinding and production stations now have work waiting.
  await syncWorkInProgress(plan.id).catch((error) =>
    console.error('syncWorkInProgress (issue) failed:', error)
  );
  await refreshStationWorkOrders(plan.id).catch((error) =>
    console.error('refreshStationWorkOrders (issue) failed:', error)
  );
  await notifyStationWorkOrders({
    planId: plan.id,
    stations: ['GRINDING'],
    action: 'Ingredients have been released to grinding. Receive them and record the throughput.',
  }).catch((error) => console.error('notifyStationWorkOrders (issue) failed:', error));

  return getPlanStationView(plan.id);
}

/**
 * Recorded stage work, newest first — the station history panel.
 */
export async function getStageRecordHistory(stage: 'GRINDING' | 'FINISHING', limit = 100) {
  const records = await prisma.productionStageRecord.findMany({
    where: { stage },
    orderBy: { recordedAt: 'desc' },
    take: Math.min(Math.max(Number(limit) || 100, 1), 500),
    include: {
      productionPlan: { select: { planNumber: true } },
      planItem: {
        select: {
          bom: {
            select: {
              productName: true,
              yieldUnit: true,
              finishedSku: { select: { name: true } },
            },
          },
        },
      },
      machine: { select: { name: true } },
    },
  });

  const userIds = [...new Set(records.map((record) => record.recordedById))];
  const warehouseIds = [...new Set(records.map((record) => record.warehouseId).filter(Boolean))] as string[];

  const [users, warehouses] = await Promise.all([
    userIds.length
      ? prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, fullName: true },
        })
      : Promise.resolve([]),
    warehouseIds.length
      ? prisma.warehouse.findMany({
          where: { id: { in: warehouseIds } },
          select: { id: true, name: true },
        })
      : Promise.resolve([]),
  ]);

  const userNameById = new Map(users.map((user) => [user.id, user.fullName]));
  const warehouseNameById = new Map(warehouses.map((warehouse) => [warehouse.id, warehouse.name]));

  return records.map((record) => ({
    id: record.id,
    stage: record.stage,
    planNumber: record.productionPlan?.planNumber ?? null,
    product: record.planItem?.bom?.finishedSku?.name ?? record.planItem?.bom?.productName ?? '—',
    unit: record.unitOfMeasure ?? record.planItem?.bom?.yieldUnit ?? '',
    receivedQuantity: record.receivedQuantity === null ? null : Number(record.receivedQuantity),
    achievedQuantity: Number(record.achievedQuantity),
    rejectedQuantity: Number(record.rejectedQuantity ?? 0),
    batchNumber: record.batchNumber,
    machineName: record.machine?.name ?? null,
    warehouseName: record.warehouseId ? warehouseNameById.get(record.warehouseId) ?? null : null,
    recordedByName: userNameById.get(record.recordedById) ?? null,
    recordedAt: record.recordedAt,
    productionDate: record.productionDate,
    status: record.status,
  }));
}

// ---------------------------------------------------------------------------
// Station 2 — Grinding supervisor records throughput + input remainders
// ---------------------------------------------------------------------------

export async function submitGrindingRecord(data: {
  planId: string;
  planItemId: string;
  inputQuantity: number;
  achievedQuantity: number;
  /** Actual quantity received from the Ingredient Station for this record. */
  receivedQuantity?: number;
  /** Number of formula batches processed in this record. */
  batchesProcessed?: number;
  remainderQuantity?: number;
  remainders?: Array<{ materialId: string; quantity: number; batchLotId?: string | null; warehouseId?: string | null }>;
  inputs?: Array<{ materialId: string; quantity: number; batchLotId?: string | null }>;
  machineId?: string | null;
  /** Every machine used for this record; the first becomes the primary. */
  machineIds?: string[] | null;
  batchNumber?: string | null;
  /** Serial grinding batch number. Omit to take the next block automatically. */
  grindingBatchNumber?: number | string | null;
  /** Units of mix produced at the grinding station. */
  mixUnits?: number;
  productionDate?: string;
  remarks?: string;
  recordedById: string;
}) {
  const item = await prisma.productionPlanItem.findUnique({
    where: { id: data.planItemId },
    include: {
      bom: {
        select: { productName: true, finishedSku: { select: { unitOfMeasure: true } } },
      },
      productionPlan: { select: { id: true, planNumber: true, status: true } },
    },
  });
  if (!item) throw new Error('Plan item not found');
  if (item.productionPlanId !== data.planId) throw new Error('Plan item does not belong to this plan');
  if (item.productionPlan.status === 'COMPLETED' || item.productionPlan.status === 'CANCELLED') {
    throw new Error(`This production plan is ${item.productionPlan.status.toLowerCase()} and cannot be processed`);
  }
  if (item.productionPlan.status !== 'IN_PROGRESS') {
    throw new Error('Ingredients must be released to grinding before this order can be processed');
  }

  // Grinding must be attributed to real, usable grinding machines so the machine
  // register is actually exercised by production. A record may span several
  // machines; the first selection is stored as the primary `machineId`.
  const requestedMachineIds = [
    ...new Set([...(data.machineIds ?? []), data.machineId].filter(Boolean) as string[]),
  ];
  if (requestedMachineIds.length === 0) {
    throw new Error('Select at least one grinding machine for this record');
  }
  const selectedMachines = await prisma.machine.findMany({
    where: { id: { in: requestedMachineIds } },
    include: { category: { select: { code: true, name: true } } },
  });
  if (selectedMachines.length !== requestedMachineIds.length) {
    throw new Error('One of the selected machines could not be found');
  }
  for (const machine of selectedMachines) {
    if (machine.category?.code !== 'GRINDING_MACHINE') {
      throw new Error(`${machine.name} is not a grinding machine`);
    }
    if (machine.status === 'UNDER_MAINTENANCE' || machine.status === 'OUT_OF_SERVICE') {
      throw new Error(
        `${machine.name} is ${machine.status.replace(/_/g, ' ').toLowerCase()} and cannot be used`
      );
    }
  }
  const primaryMachineId = requestedMachineIds[0];

  const input = Number(data.inputQuantity);
  const achieved = Number(data.achievedQuantity);
  const received = data.receivedQuantity === undefined ? input : Number(data.receivedQuantity);
  const batchesProcessed =
    data.batchesProcessed === undefined ? 0 : Number(data.batchesProcessed);
  const remainders = (data.remainders ?? []).filter((r) => Number(r.quantity) > 0);

  if (!Number.isFinite(input) || !Number.isFinite(achieved) || input <= 0 || achieved < 0) {
    throw new Error('Input quantity must be greater than zero and achieved quantity cannot be negative');
  }
  if (achieved > input) throw new Error('Achieved quantity cannot exceed the input quantity');
  if (!Number.isFinite(received) || received < 0) {
    throw new Error('Received quantity cannot be negative');
  }
  if (!Number.isFinite(batchesProcessed) || batchesProcessed < 0) {
    throw new Error('Batches processed cannot be negative');
  }

  const plan = await prisma.productionPlan.findUnique({
    where: { id: data.planId },
    include: { aggregatedIngredients: true },
  });
  if (!plan) throw new Error('Production plan not found');

  const aggregatedByMaterial = new Map(plan.aggregatedIngredients.map((a) => [a.materialId, a]));
  for (const r of remainders) {
    if (!aggregatedByMaterial.has(r.materialId)) {
      throw new Error('Remainder material is not part of this plan');
    }
  }

  const remainderTotal = remainders.length
    ? remainders.reduce((sum, r) => sum + Number(r.quantity), 0)
    : Number(data.remainderQuantity ?? 0);

  const record = await prisma.$transaction(async (tx) => {
    // One serial per batch actually ground: grinding 50 batches moves the
    // serial forward 50. Fall back to the achieved quantity when the batch
    // count was left blank.
    const blockSize = grindingBatchBlockSize(
      batchesProcessed > 0 ? batchesProcessed : achieved
    );
    const block = await claimGrindingBatchBlock(tx, data.grindingBatchNumber, blockSize);

    const created = await tx.productionStageRecord.create({
      data: {
        productionPlanId: data.planId,
        planItemId: data.planItemId,
        stage: 'GRINDING',
        inputQuantity: input,
        achievedQuantity: achieved,
        receivedQuantity: received,
        batchesProcessed,
        remainderQuantity: remainderTotal,
        unitOfMeasure: item.bom.finishedSku?.unitOfMeasure ?? 'kg',
        machineId: primaryMachineId,
        machineIds: requestedMachineIds,
        // Finished products carry no lot code: the grinding batch number is the
        // production identity for the ground material. It is the last number of
        // the block this record consumed.
        batchNumber: String(block.to),
        batchLotId: null,
        grindingBatchNumber: block.to,
        productionDate: data.productionDate ? new Date(data.productionDate) : new Date(),
        remarks: data.remarks,
        recordedById: data.recordedById,
      },
    });

    let firstTransactionId: string | null = null;

    // Record the exact batch lots ground for this batch (traceability lineage).
    const inputLines = (data.inputs ?? []).filter((line) => Number(line.quantity) > 0);
    for (const line of inputLines) {
      const agg = aggregatedByMaterial.get(line.materialId);
      if (!agg) throw new Error('Grinding input material is not part of this plan');
      await tx.productionGrindingInput.create({
        data: {
          stageRecordId: created.id,
          materialId: line.materialId,
          batchLotId: line.batchLotId ?? null,
          quantity: Number(line.quantity),
          unitOfMeasure: agg.unitOfMeasure,
        },
      });
    }

    // Return unused input ingredients to the store (per material).
    for (const r of remainders) {
      const agg = aggregatedByMaterial.get(r.materialId)!;
      const warehouseId = r.warehouseId ?? agg.issuedWarehouseId ?? plan.aggregatedIngredients[0]?.issuedWarehouseId;
      if (!warehouseId) {
        throw new Error('A warehouse is required to return unused material to stock');
      }

      const entry = await postLedgerEntry(tx, {
        eventType: LedgerEventType.ADJUSTMENT,
        materialId: r.materialId,
        batchLotId: r.batchLotId ?? agg.issuedBatchLotId ?? null,
        warehouseId,
        quantity: Number(r.quantity),
        unitOfMeasure: agg.unitOfMeasure,
        referenceType: 'PLAN_RETURN',
        referenceId: plan.id,
        createdById: data.recordedById,
        notes: `Grinding remainder returned from plan ${plan.planNumber}`,
      });
      if (!firstTransactionId) firstTransactionId = entry.id;

      await tx.productionStageRemainder.create({
        data: {
          stageRecordId: created.id,
          materialId: r.materialId,
          quantity: Number(r.quantity),
          unitOfMeasure: agg.unitOfMeasure,
          warehouseId,
          batchLotId: r.batchLotId ?? agg.issuedBatchLotId ?? null,
          inventoryTransactionId: entry.id,
        },
      });

      await tx.planAggregatedIngredient.update({
        where: { id: agg.id },
        data: { returnedQuantity: Number(agg.returnedQuantity ?? 0) + Number(r.quantity) },
      });
    }

    if (firstTransactionId) {
      await tx.productionStageRecord.update({
        where: { id: created.id },
        data: { returnedTransactionId: firstTransactionId },
      });
    }

    // Mix setup belongs to the grinding station: the ground mixture is stamped on
    // the order with a daily MIX- code.
    const mixUnits = Number(data.mixUnits ?? 0);
    if (mixUnits > 0) {
      const order = await tx.productionOrder.findUnique({
        where: { orderNumber: item.productionPlan.planNumber },
        select: { id: true },
      });
      if (order) {
        const today = new Date();
        const dateStr = today.toISOString().split('T')[0].replace(/-/g, '');
        const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        const count = await tx.productionOrder.count({
          where: { mixLogDate: { gte: dayStart } },
        });
        await tx.productionOrder.update({
          where: { id: order.id },
          data: {
            mixUnits,
            mixLogDate: today,
            mixCode: `MIX-${dateStr}-${String(count + 1).padStart(3, '0')}`,
            status: 'PROCESSING',
          },
        });
      }
    }

    return created;
  });

  await logActivity({
    userId: data.recordedById,
    activityType: 'CREATE',
    module: 'production',
    description: `Grinding recorded for plan ${plan.planNumber}: input ${input}, output ${achieved}, remainder ${remainderTotal}`,
    entityType: 'ProductionStageRecord',
    entityId: record.id,
  });

  // Ground output moves to the production station; leftovers stay in WIP.
  await syncWorkInProgress(plan.id).catch((error) =>
    console.error('syncWorkInProgress (grinding) failed:', error)
  );
  await refreshStationWorkOrders(plan.id).catch((error) =>
    console.error('refreshStationWorkOrders (grinding) failed:', error)
  );
  await notifyStationWorkOrders({
    planId: plan.id,
    stations: ['PRODUCTION'],
    action: 'Ground material is available. Receive it and record the finished output.',
  }).catch((error) => console.error('notifyStationWorkOrders (grinding) failed:', error));

  return getPlanStationView(plan.id);
}

// ---------------------------------------------------------------------------
// Station 3 — Production supervisor records finished output
// ---------------------------------------------------------------------------

export async function submitFinishingRecord(data: {
  planId: string;
  planItemId: string;
  /** Ground material actually received from the grinding station. */
  receivedQuantity?: number;
  /** Gross finished output produced by this record. */
  achievedQuantity: number;
  /** @deprecated — unused output now equals received − achieved − rejected. */
  remainderQuantity?: number;
  carryoverUsedQuantity?: number;
  /** Finished goods rejected/lost during this production record; subtracted from the achieved quantity. */
  rejectedQuantity?: number;
  warehouseId: string;
  /** Legacy field kept for API compatibility — the QA-approved lot code wins. */
  batchNumber?: string | null;
  expiryDate?: string;
  productionDate?: string;
  remarks?: string;
  recordedById: string;
}) {
  if (!data.warehouseId) throw new Error('A receiving warehouse is required');

  const item = await prisma.productionPlanItem.findUnique({
    where: { id: data.planItemId },
    include: {
      bom: {
        include: { finishedSku: { select: { id: true, name: true, unitOfMeasure: true, standardCost: true } } },
      },
      productionPlan: { select: { id: true, planNumber: true, status: true } },
    },
  });
  if (!item) throw new Error('Plan item not found');
  if (item.productionPlanId !== data.planId) throw new Error('Plan item does not belong to this plan');
  if (item.productionPlan.status === 'COMPLETED' || item.productionPlan.status === 'CANCELLED') {
    throw new Error(`This production plan is ${item.productionPlan.status.toLowerCase()} and cannot be processed`);
  }
  if (item.productionPlan.status !== 'IN_PROGRESS') {
    throw new Error('Ingredients must be released to grinding before this order can be finished');
  }

  const finishedSku = item.bom?.finishedSku;
  if (!finishedSku) throw new Error('This plan item\'s BOM has no finished SKU configured');

  // Finished products carry no lot code. The production identity is the grinding
  // batch number that produced this output.
  const lastGrinding = await prisma.productionStageRecord.findFirst({
    where: { planItemId: item.id, stage: 'GRINDING' },
    orderBy: { recordedAt: 'desc' },
    select: { grindingBatchNumber: true },
  });
  const productionBatchNumber =
    (data.batchNumber ?? '').toString().trim() ||
    (lastGrinding?.grindingBatchNumber ? String(lastGrinding.grindingBatchNumber) : null);

  const achieved = Number(data.achievedQuantity);
  if (!(achieved >= 0)) throw new Error('Achieved quantity must be zero or greater');
  const rejected = Number(data.rejectedQuantity ?? 0);
  if (!Number.isFinite(rejected) || rejected < 0) {
    throw new Error('Rejected quantity cannot be negative');
  }
  // Achieved is already net of rejects: the station deducts rejected/lost output
  // as it is entered, and only that net figure reaches finished-goods stock.
  const netFinished = achieved;

  // What the production station actually received from grinding. Defaults to the
  // grinding station's recorded output — which is in batches — converted to the
  // finished unit with the formulation's yield.
  const expectedYieldPerBatch = Number(item.bom?.expectedYield ?? 0);
  const received =
    data.receivedQuantity === undefined
      ? Number(
          (
            await prisma.productionStageRecord.aggregate({
              where: { planItemId: item.id, stage: 'GRINDING' },
              _sum: { achievedQuantity: true },
            })
          )._sum.achievedQuantity ?? 0
        ) * (expectedYieldPerBatch > 0 ? expectedYieldPerBatch : 1)
      : Number(data.receivedQuantity);
  if (!Number.isFinite(received) || received < 0) {
    throw new Error('Received quantity cannot be negative');
  }
  // Output can never exceed what the station actually received.
  if (achieved > received + 0.0001) {
    throw new Error(
      `Achieved quantity cannot exceed the received quantity (${Number(received.toFixed(4))})`
    );
  }

  const required = planExpectedOutput(item);
  const planId = item.productionPlanId;

  // WIP carryover: how much unused ground output from earlier batches this one draws on.
  const carryoverUsed = Number(data.carryoverUsedQuantity ?? 0);
  if (carryoverUsed < 0) throw new Error('Carryover used cannot be negative');
  const carryoverAvailable = (await computeCarryoverByBom([item.bomId])).get(item.bomId) ?? 0;
  if (carryoverUsed > carryoverAvailable + 0.0001) {
    throw new Error(
      `Only ${carryoverAvailable} unfinished quantity is available from previous batches`
    );
  }

  const record = await prisma.$transaction(async (tx) => {
    if (netFinished > 0) {
      await postLedgerEntry(tx, {
        eventType: LedgerEventType.PROD_OUTPUT,
        materialId: finishedSku.id,
        batchLotId: null,
        warehouseId: data.warehouseId,
        quantity: netFinished,
        unitOfMeasure: finishedSku.unitOfMeasure ?? 'kg',
        referenceType: 'PLAN_FINISHING',
        referenceId: planId,
        createdById: data.recordedById,
        notes: `Finished output for plan ${item.productionPlan.planNumber}`,
      });
    }

    const created = await tx.productionStageRecord.create({
      data: {
        productionPlanId: planId,
        planItemId: item.id,
        stage: 'FINISHING',
        inputQuantity: required,
        receivedQuantity: received,
        achievedQuantity: achieved,
        rejectedQuantity: rejected,
        remainderQuantity: Number(data.remainderQuantity ?? 0),
        carryoverUsedQuantity: carryoverUsed,
        unitOfMeasure: finishedSku.unitOfMeasure ?? 'kg',
        // Snapshot the output cost so the day's value never drifts.
        unitCost: Number(finishedSku.standardCost ?? 0),
        batchNumber: productionBatchNumber,
        batchLotId: null,
        warehouseId: data.warehouseId,
        finishedBatchLotId: null,
        productionDate: data.productionDate ? new Date(data.productionDate) : new Date(),
        remarks: data.remarks,
        recordedById: data.recordedById,
      },
    });

    // actualYield is the cumulative finished quantity for this batch, not just
    // the last partial record. Achieved is already net of rejects.
    const finishedTotals = await tx.productionStageRecord.aggregate({
      where: { planItemId: item.id, stage: 'FINISHING' },
      _sum: { achievedQuantity: true },
    });
    const finishedNet = Number(finishedTotals._sum.achievedQuantity ?? 0);
    await tx.productionPlanItem.update({
      where: { id: item.id },
      data: { actualYield: Number(finishedNet.toFixed(4)) },
    });

    // Complete only when every batch's required quantity is fully accounted
    // for. Outstanding quantities must be explicitly reconciled/closed first.
    const allItems = await tx.productionPlanItem.findMany({
      where: { productionPlanId: planId },
      include: {
        stageRecords: true,
        bom: { select: { expectedYield: true } },
      },
    });
    const allFinished = allItems.every((planItem) => {
      const target = planExpectedOutput(planItem);
      const finished = planItem.stageRecords
        .filter((record) => record.stage === 'FINISHING')
        .reduce((sum, record) => sum + Number(record.achievedQuantity), 0);
      return target > 0 && finished >= target - 0.0001;
    });
    if (allFinished) {
      await tx.productionPlan.update({
        where: { id: planId },
        data: { status: 'COMPLETED', completedAt: new Date() },
      });

      // The order and its plan share one identifier, so completing the plan
      // closes the order as well.
      await tx.productionOrder.updateMany({
        where: {
          orderNumber: item.productionPlan.planNumber,
          status: { in: ['SCHEDULED', 'RELEASED', 'PROCESSING'] as never },
        },
        data: { status: 'COMPLETED', actualEnd: new Date() },
      });
    }

    return created;
  });

  await logActivity({
    userId: data.recordedById,
    activityType: 'CREATE',
    module: 'production',
    description: `Finishing recorded for plan ${item.productionPlan.planNumber}: required ${required}, achieved ${achieved}`,
    entityType: 'ProductionStageRecord',
    entityId: record.id,
  });

  // Close out completed WIP and refresh the station balances.
  await syncWorkInProgress(planId).catch((error) =>
    console.error('syncWorkInProgress (finishing) failed:', error)
  );
  await refreshStationWorkOrders(planId).catch((error) =>
    console.error('refreshStationWorkOrders (finishing) failed:', error)
  );

  return getPlanStationView(planId);
}

/**
 * Explicitly reconcile and close outstanding production quantities.
 * A plan with a shortfall can only complete through this action — the WIP pool
 * is closed with the reason and the audit trail records it.
 */
export async function closePlanOutstanding(data: {
  planId: string;
  userId: string;
  reason: string;
}) {
  const reason = String(data.reason ?? '').trim();
  if (!reason) throw new Error('A reconciliation reason is required');

  const plan = await prisma.productionPlan.findUnique({
    where: { id: data.planId },
    select: {
      id: true,
      planNumber: true,
      status: true,
      items: {
        include: {
          stageRecords: true,
          bom: { select: { expectedYield: true } },
        },
      },
    },
  });
  if (!plan) throw new Error('Production plan not found');
  if (plan.status === 'COMPLETED') throw new Error('Production plan is already completed');
  if (plan.status === 'CANCELLED') throw new Error('Cancelled production plans cannot be reconciled');

  const outstanding = plan.items.map((item) => {
    const target = planExpectedOutput(item);
    const finished = item.stageRecords
      .filter((record) => record.stage === 'FINISHING')
      .reduce((sum, record) => sum + Number(record.achievedQuantity), 0);
    return {
      planItemId: item.id,
      target,
      finished,
      outstanding: Math.max(0, Number((target - finished).toFixed(4))),
    };
  });
  const totalOutstanding = Number(
    outstanding.reduce((sum, row) => sum + row.outstanding, 0).toFixed(4)
  );

  await prisma.$transaction(async (tx) => {
    await tx.workInProgress.updateMany({
      where: {
        productionPlanId: plan.id,
        status: { in: ['OPEN', 'PARTIAL'] as any },
      },
      data: {
        status: 'CLOSED' as any,
        closedAt: new Date(),
        notes: `Closed during production reconciliation: ${reason}`,
      },
    });

    await tx.productionPlan.update({
      where: { id: plan.id },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        outstandingClosedAt: new Date(),
        outstandingClosedById: data.userId,
        outstandingCloseReason: reason,
      },
    });
  });

  await logActivity({
    userId: data.userId,
    activityType: 'ADJUST',
    module: 'production',
    description: `Closed ${totalOutstanding} outstanding unit(s) on plan ${plan.planNumber}: ${reason}`,
    entityType: 'ProductionPlan',
    entityId: plan.id,
    details: { totalOutstanding, reason, items: outstanding },
  });

  await refreshStationWorkOrders(plan.id).catch((error) =>
    console.error('refreshStationWorkOrders (close outstanding) failed:', error)
  );

  return {
    plan: await getPlanStationView(plan.id),
    reconciliation: { totalOutstanding, reason, items: outstanding },
  };
}

// ---------------------------------------------------------------------------
// Station sign-off (manager)
// ---------------------------------------------------------------------------

const STAGE_REVIEW_STATUSES = ['SUBMITTED', 'VERIFIED', 'FLAGGED'];

/** Verify or flag a submitted grinding/finishing record. */
export async function setStageRecordStatus(
  recordId: string,
  status: string,
  userId: string,
  notes?: string
) {
  if (!STAGE_REVIEW_STATUSES.includes(status)) {
    throw new Error(`status must be one of: ${STAGE_REVIEW_STATUSES.join(', ')}`);
  }

  const record = await prisma.productionStageRecord.findUnique({ where: { id: recordId } });
  if (!record) throw new Error('Stage record not found');

  const updated = await prisma.productionStageRecord.update({
    where: { id: recordId },
    data: { status: status as never, ...(notes !== undefined ? { remarks: notes } : {}) },
  });

  await logActivity({
    userId,
    activityType: status === 'FLAGGED' ? 'REJECT' : 'APPROVE',
    module: 'production',
    description: `${record.stage} record ${status.toLowerCase()}`,
    entityType: 'ProductionStageRecord',
    entityId: recordId,
  });

  return updated;
}
