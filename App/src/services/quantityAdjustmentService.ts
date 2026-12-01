/**
 * Quantity Adjustment Service
 *
 * QC inspects a consignment ingredient and may propose a corrected quantity
 * (shortage, damage, overage, recount...). The change is recorded as PENDING and
 * only HEAD_OF_QC can approve it. On approval the ingredient's quantity becomes
 * authoritative and — critically — only the portion *not already in the ledger*
 * is posted, so stock ends up reflecting the new number exactly once.
 */
import { prisma } from '../lib/db.js';
import { LedgerEventType } from '@prisma/client';
import { postLedgerEntry } from '../lib/ledger.js';
import { logActivity } from './userActivityLogger.js';
import { recomputePurchaseOrderStatus } from './purchaseOrderStatus.js';

// Adjustments are only meaningful before the consignment is signed off.
const EDITABLE_CONSIGNMENT_STATUSES = [
  'DRAFT',
  'READY_FOR_SHIPMENT',
  'IN_TRANSIT',
  'RECEIVED',
  'QUALITY_PENDING',
];

const REASON_CODES = ['SHORTAGE', 'DAMAGE', 'OVERAGE', 'QUALITY_REJECT', 'RECOUNT'];

/** Business-rule failure that maps directly to an HTTP status in the route. */
export class QuantityAdjustmentError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: 400 | 404 | 409 = 400) {
    super(message);
    this.name = 'QuantityAdjustmentError';
    this.statusCode = statusCode;
  }
}

// Roles that may approve (Head of QC owns this; Super Admin as break-glass).
export const QUANTITY_APPROVER_ROLES = ['HEAD_OF_QC', 'SUPER_ADMIN'];

async function notifyUser(
  userId: string,
  data: { title: string; body: string; referenceId?: string; notificationType?: string }
) {
  try {
    await prisma.notification.create({
      data: {
        userId,
        type: 'APPROVAL',
        notificationType: data.notificationType ?? 'APPROVAL_PENDING',
        title: data.title,
        body: data.body,
        referenceId: data.referenceId,
        isActionable: true,
      },
    });
  } catch (error) {
    // Notifications must never break the workflow.
    console.error('Failed to create notification:', error);
  }
}

async function notifyRole(role: string, data: { title: string; body: string; referenceId?: string }) {
  const users = await prisma.user.findMany({ where: { role: role as never, isActive: true }, select: { id: true } });
  await Promise.all(users.map((u) => notifyUser(u.id, data)));
}

// ============================================================================
// PROPOSE (QC)
// ============================================================================

export async function proposeQuantityAdjustment(data: {
  consignmentItemId: string;
  newQuantity: number;
  reasonCode?: string;
  reason?: string;
  requestedById: string;
}) {
  const item = await prisma.consignmentItem.findUnique({
    where: { id: data.consignmentItemId },
    include: {
      consignment: { include: { qualityApproval: { include: { checkItems: true } } } },
      material: { select: { name: true, sku: true, unitOfMeasure: true } },
    },
  });

  if (!item) {
    throw new QuantityAdjustmentError('Consignment item not found', 404);
  }

  if (!EDITABLE_CONSIGNMENT_STATUSES.includes(item.consignment.status)) {
    throw new QuantityAdjustmentError(
      `Cannot change quantities once the consignment is ${item.consignment.status}`
    );
  }

  const newQuantity = Number(data.newQuantity);
  const oldQuantity = Number(item.quantity);

  if (!Number.isFinite(newQuantity) || newQuantity <= 0) {
    throw new QuantityAdjustmentError('New quantity must be greater than zero');
  }
  if (newQuantity === oldQuantity) {
    throw new QuantityAdjustmentError('New quantity is the same as the current quantity');
  }
  if (newQuantity < Number(item.distributedQty)) {
    throw new QuantityAdjustmentError(
      `New quantity cannot be below the already distributed quantity (${item.distributedQty})`
    );
  }
  if (data.reasonCode && !REASON_CODES.includes(data.reasonCode)) {
    throw new QuantityAdjustmentError(`reasonCode must be one of: ${REASON_CODES.join(', ')}`);
  }

  // Do not allow back-to-back proposals for the same ingredient.
  const existingPending = await prisma.quantityAdjustment.findFirst({
    where: { consignmentItemId: data.consignmentItemId, status: 'PENDING' },
  });
  if (existingPending) {
    throw new QuantityAdjustmentError(
      'A quantity change for this ingredient is already awaiting approval',
      409
    );
  }

  // QC must have finished checking this ingredient before changing its quantity.
  const approval = item.consignment.qualityApproval;
  if (approval) {
    const checks = approval.checkItems.filter((c) => c.consignmentItemId === data.consignmentItemId);
    const outstanding = checks.filter((c) => c.status === 'PENDING' || !c.result);
    if (checks.length === 0 || outstanding.length > 0) {
      throw new QuantityAdjustmentError(
        `Complete all quality checks for ${item.material.name} before changing its quantity`
      );
    }
  }

  const adjustment = await prisma.quantityAdjustment.create({
    data: {
      consignmentId: item.consignmentId,
      consignmentItemId: item.id,
      materialId: item.materialId,
      oldQuantity,
      newQuantity,
      difference: newQuantity - oldQuantity,
      reasonCode: data.reasonCode,
      reason: data.reason,
      requestedById: data.requestedById,
    },
    include: {
      material: { select: { name: true, sku: true } },
      requestedBy: { select: { fullName: true } },
    },
  });

  await notifyRole('HEAD_OF_QC', {
    title: `Quantity change awaiting approval — ${item.material.name}`,
    body: `${item.consignment.consignmentNumber}: ${oldQuantity} → ${newQuantity} ${item.unitOfMeasure} (${data.reasonCode ?? 'adjustment'})`,
    referenceId: adjustment.id,
  });

  await logActivity({
    userId: data.requestedById,
    activityType: 'UPDATE',
    module: 'qa',
    description: `Quantity change proposed for ${item.material.name} on ${item.consignment.consignmentNumber}: ${oldQuantity} → ${newQuantity}`,
    entityType: 'QuantityAdjustment',
    entityId: adjustment.id,
  });

  return adjustment;
}

// ============================================================================
// PROPOSE FROM A QA INSPECTION
// The received-quantity edit inside an inspection is the proposal. Nothing moves
// in stock until the Head of QC approves it in the Quantity Approvals queue.
// ============================================================================

export async function proposeInspectionQuantityAdjustment(data: {
  inspectionId: string;
  newQuantity: number | string;
  reason?: string;
  reasonCode?: string;
  requestedById: string;
}) {
  const inspection = await prisma.inspectionRecord.findUnique({
    where: { id: data.inspectionId },
    select: {
      id: true,
      inspectionType: true,
      referenceId: true,
      materialId: true,
      batchLotId: true,
      result: true,
    },
  });
  if (!inspection) throw new QuantityAdjustmentError('Inspection not found', 404);
  if (inspection.inspectionType !== 'GRN') {
    throw new QuantityAdjustmentError('Received-quantity corrections only apply to GRN inspections');
  }
  if (inspection.result !== 'PENDING') {
    throw new QuantityAdjustmentError(
      'Quantity corrections can only be raised while the inspection is pending',
      409
    );
  }
  if (!inspection.referenceId) {
    throw new QuantityAdjustmentError('This inspection is not linked to a goods receipt');
  }

  const receipt = await prisma.goodsReceipt.findUnique({
    where: { id: inspection.referenceId },
    select: { id: true, number: true, consignmentId: true },
  });
  if (!receipt) throw new QuantityAdjustmentError('Goods receipt not found', 404);

  const grnItem = await prisma.goodsReceiptItem.findFirst({
    where: {
      grnId: receipt.id,
      materialId: inspection.materialId,
      ...(inspection.batchLotId ? { batchLotId: inspection.batchLotId } : {}),
    },
    select: { id: true, quantity: true, unitOfMeasure: true, batchLotId: true },
  });
  if (!grnItem) throw new QuantityAdjustmentError('GRN line not found for this inspection', 404);

  const newQuantity = Number(data.newQuantity);
  const oldQuantity = Number(grnItem.quantity);
  if (!Number.isFinite(newQuantity) || newQuantity <= 0) {
    throw new QuantityAdjustmentError('Received quantity must be greater than zero');
  }

  const consignmentItem = receipt.consignmentId
    ? await prisma.consignmentItem.findFirst({
        where: { consignmentId: receipt.consignmentId, materialId: inspection.materialId },
        select: { id: true, distributedQty: true },
      })
    : null;
  if (consignmentItem && newQuantity < Number(consignmentItem.distributedQty)) {
    throw new QuantityAdjustmentError(
      `New quantity cannot be below the already distributed quantity (${consignmentItem.distributedQty})`
    );
  }

  // Reverted to the received figure — drop any pending proposal for it.
  if (Math.abs(newQuantity - oldQuantity) < 0.0001) {
    await prisma.quantityAdjustment.deleteMany({
      where: { inspectionId: inspection.id, status: 'PENDING' },
    });
    return null;
  }

  const existing = await prisma.quantityAdjustment.findFirst({
    where: { inspectionId: inspection.id, status: 'PENDING' },
    select: { id: true },
  });

  const material = await prisma.material.findUnique({
    where: { id: inspection.materialId },
    select: { name: true, sku: true },
  });

  // Repeated "Save changes" while pending simply updates the proposal.
  if (existing) {
    return prisma.quantityAdjustment.update({
      where: { id: existing.id },
      data: {
        oldQuantity,
        newQuantity,
        difference: newQuantity - oldQuantity,
        reason: data.reason ?? undefined,
        reasonCode: data.reasonCode ?? undefined,
        grnItemId: grnItem.id,
        consignmentId: receipt.consignmentId ?? null,
        consignmentItemId: consignmentItem?.id ?? null,
      },
      include: {
        material: { select: { name: true, sku: true } },
        requestedBy: { select: { fullName: true } },
      },
    });
  }

  const adjustment = await prisma.quantityAdjustment.create({
    data: {
      source: 'INSPECTION',
      inspectionId: inspection.id,
      grnItemId: grnItem.id,
      consignmentId: receipt.consignmentId ?? null,
      consignmentItemId: consignmentItem?.id ?? null,
      materialId: inspection.materialId,
      oldQuantity,
      newQuantity,
      difference: newQuantity - oldQuantity,
      reasonCode: data.reasonCode ?? 'RECOUNT',
      reason: data.reason,
      requestedById: data.requestedById,
    },
    include: {
      material: { select: { name: true, sku: true } },
      requestedBy: { select: { fullName: true } },
    },
  });

  await notifyRole('HEAD_OF_QC', {
    title: `Quantity correction awaiting approval — ${material?.name ?? 'received item'}`,
    body: `${receipt.number}: ${oldQuantity} → ${newQuantity} ${grnItem.unitOfMeasure} (from QA inspection)`,
    referenceId: adjustment.id,
  });

  await logActivity({
    userId: data.requestedById,
    activityType: 'UPDATE',
    module: 'qa',
    description: `Quantity correction raised from inspection on ${receipt.number}: ${oldQuantity} → ${newQuantity}`,
    entityType: 'QuantityAdjustment',
    entityId: adjustment.id,
  });

  return adjustment;
}

/** Pending corrections for a set of inspections, keyed for the inspection list. */
export async function getPendingAdjustmentsForInspections(inspectionIds: string[]) {
  if (inspectionIds.length === 0) return [];
  return prisma.quantityAdjustment.findMany({
    where: { inspectionId: { in: inspectionIds }, status: 'PENDING' },
    select: {
      id: true,
      inspectionId: true,
      oldQuantity: true,
      newQuantity: true,
      reason: true,
      requestedAt: true,
    },
  });
}

// ============================================================================
// READ
// ============================================================================

export async function getPendingAdjustments(limit = 100) {
  return prisma.quantityAdjustment.findMany({
    where: { status: 'PENDING' },
    include: {
      material: { select: { id: true, name: true, sku: true, unitOfMeasure: true } },
      requestedBy: { select: { id: true, fullName: true, role: true } },
      consignment: { select: { id: true, consignmentNumber: true, status: true } },
      consignmentItem: { select: { id: true, distributedQty: true } },
      inspection: { select: { id: true, referenceId: true } },
      grnItem: { select: { id: true, grn: { select: { id: true, number: true } } } },
    },
    orderBy: { requestedAt: 'asc' },
    take: limit,
  });
}

/**
 * Decided corrections, newest decision first — the approval history panel.
 */
export async function getAdjustmentHistory(limit = 100) {
  return prisma.quantityAdjustment.findMany({
    where: { status: { in: ['APPROVED', 'REJECTED'] } },
    include: {
      material: { select: { id: true, name: true, sku: true, unitOfMeasure: true } },
      requestedBy: { select: { id: true, fullName: true, role: true } },
      approvedBy: { select: { id: true, fullName: true } },
      consignment: { select: { id: true, consignmentNumber: true, status: true } },
      inspection: { select: { id: true, referenceId: true } },
      grnItem: { select: { id: true, grn: { select: { id: true, number: true } } } },
    },
    orderBy: [{ decidedAt: 'desc' }, { requestedAt: 'desc' }],
    take: limit,
  });
}

export async function getConsignmentAdjustments(consignmentId: string) {
  return prisma.quantityAdjustment.findMany({
    where: { consignmentId },
    include: {
      material: { select: { id: true, name: true, sku: true, unitOfMeasure: true } },
      requestedBy: { select: { id: true, fullName: true } },
      approvedBy: { select: { id: true, fullName: true } },
    },
    orderBy: { requestedAt: 'desc' },
  });
}

export async function getAdjustmentSummary(days = 30) {
  const since = new Date();
  since.setDate(since.getDate() - days);

  const adjustments = await prisma.quantityAdjustment.findMany({
    where: { requestedAt: { gte: since } },
  });

  const pending = adjustments.filter((a) => a.status === 'PENDING').length;
  const approved = adjustments.filter((a) => a.status === 'APPROVED').length;
  const rejected = adjustments.filter((a) => a.status === 'REJECTED').length;

  const totalShortfall = adjustments
    .filter((a) => a.status === 'APPROVED')
    .reduce((sum, a) => sum + (Number(a.difference) < 0 ? Number(a.difference) : 0), 0);

  const byReason: Record<string, number> = {};
  for (const a of adjustments) {
    const key = a.reasonCode ?? 'UNSPECIFIED';
    byReason[key] = (byReason[key] ?? 0) + 1;
  }

  return {
    period: { days, since },
    total: adjustments.length,
    status: { pending, approved, rejected },
    netApprovedChange: totalShortfall,
    byReason,
    reasonCodes: REASON_CODES,
  };
}

// ============================================================================
// APPROVE (HEAD_OF_QC / SUPER_ADMIN)
// ============================================================================

export async function approveQuantityAdjustment(adjustmentId: string, approvedById: string) {
  const existing = await prisma.quantityAdjustment.findUnique({
    where: { id: adjustmentId },
  });
  if (!existing) throw new QuantityAdjustmentError('Quantity adjustment not found', 404);
  if (existing.status !== 'PENDING') {
    throw new QuantityAdjustmentError(
      `Cannot approve a quantity adjustment with status ${existing.status}`,
      409
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    const adjustment = await tx.quantityAdjustment.findUniqueOrThrow({
      where: { id: adjustmentId },
      include: {
        consignmentItem: true,
        consignment: { select: { id: true, consignmentNumber: true, warehouseId: true } },
        grnItem: {
          select: {
            id: true,
            grnId: true,
            quantity: true,
            unitOfMeasure: true,
            materialId: true,
            batchLotId: true,
          },
        },
        material: { select: { name: true } },
      },
    });

    // Claim the row inside the transaction. Two concurrent approvals block on
    // this update; the loser sees count 0 and rolls back before double-posting.
    const claim = await tx.quantityAdjustment.updateMany({
      where: { id: adjustmentId, status: 'PENDING' },
      data: {
        status: 'APPROVED',
        approvedById,
        decidedAt: new Date(),
        appliedAt: new Date(),
      },
    });
    if (claim.count === 0) {
      throw new QuantityAdjustmentError('This quantity change has already been processed', 409);
    }

    const newQuantity = Number(adjustment.newQuantity);
    let transactionId: string | null = null;
    let appliedDelta = 0;
    let alreadyPosted = 0;

    if (adjustment.grnItem) {
      // Correction raised from a QA inspection: the GRN line is the authority.
      const grnItem = adjustment.grnItem;
      const current = Number(grnItem.quantity);
      const delta = Number((newQuantity - current).toFixed(4));
      alreadyPosted = current;

      const movement = await tx.inventoryTransaction.findFirst({
        where: { referenceType: 'GRN', referenceId: grnItem.grnId, batchLotId: grnItem.batchLotId },
        select: { warehouseId: true },
      });
      const warehouseId = movement?.warehouseId ?? adjustment.consignment?.warehouseId ?? null;
      if (!warehouseId) {
        throw new QuantityAdjustmentError(
          'Cannot apply the correction: original receipt movement not found',
          409
        );
      }

      if (delta !== 0) {
        const entry = await postLedgerEntry(tx, {
          eventType: LedgerEventType.ADJUSTMENT,
          materialId: adjustment.materialId,
          batchLotId: grnItem.batchLotId,
          warehouseId,
          consignmentItemId: adjustment.consignmentItemId,
          quantity: delta,
          unitOfMeasure: grnItem.unitOfMeasure,
          referenceType: 'QUANTITY_ADJUSTMENT',
          referenceId: adjustment.id,
          createdById: adjustment.requestedById,
          approvedById,
          notes: `QA received-quantity correction approved: ${current} → ${newQuantity}`,
        });
        transactionId = entry.id;
        appliedDelta = delta;
      }

      await tx.goodsReceiptItem.update({
        where: { id: grnItem.id },
        data: { quantity: newQuantity },
      });

      // Keep the PO received balance and the consignment line in step.
      const receipt = await tx.goodsReceipt.findUnique({
        where: { id: grnItem.grnId },
        select: { poId: true },
      });
      if (receipt?.poId) {
        const poItem = await tx.purchaseOrderItem.findFirst({
          where: { poId: receipt.poId, materialId: grnItem.materialId },
          select: { id: true, receivedQty: true },
        });
        if (poItem) {
          await tx.purchaseOrderItem.update({
            where: { id: poItem.id },
            data: { receivedQty: Math.max(0, Number(poItem.receivedQty) + delta) },
          });
        }
        await recomputePurchaseOrderStatus(tx, receipt.poId);
      }

      if (adjustment.consignmentItemId && delta !== 0) {
        await tx.consignmentItem.update({
          where: { id: adjustment.consignmentItemId },
          data: { receivedQty: { increment: delta } },
        });
      }
    } else if (adjustment.consignmentItem) {
      const item = adjustment.consignmentItem;

      // How much of this ingredient is already reflected in the inventory ledger?
      const postedAgg = await tx.inventoryTransaction.aggregate({
        where: { consignmentItemId: item.id },
        _sum: { quantity: true },
      });
      alreadyPosted = Number(postedAgg._sum.quantity ?? 0);

      // Make the new quantity authoritative on the ingredient.
      await tx.consignmentItem.update({
        where: { id: item.id },
        data: { quantity: newQuantity },
      });

      // Post only the difference. If nothing has reached stock yet, the normal
      // receipt/distribution path will carry the new number, so we post nothing.
      const warehouseId = adjustment.consignment?.warehouseId ?? null;
      if (alreadyPosted !== 0 && warehouseId) {
        const delta = newQuantity - alreadyPosted;
        if (delta !== 0) {
          const priorPosting = await tx.inventoryTransaction.findFirst({
            where: { consignmentItemId: item.id, batchLotId: { not: null } },
            select: { batchLotId: true },
          });

          const entry = await postLedgerEntry(tx, {
            eventType: LedgerEventType.ADJUSTMENT,
            materialId: adjustment.materialId,
            batchLotId: priorPosting?.batchLotId ?? null,
            warehouseId,
            consignmentItemId: item.id,
            quantity: delta,
            unitOfMeasure: item.unitOfMeasure,
            referenceType: 'QUANTITY_ADJUSTMENT',
            referenceId: adjustment.id,
            createdById: adjustment.requestedById,
            approvedById,
            notes: `QC quantity adjustment approved (${adjustment.reasonCode ?? 'ADJUSTMENT'}): ${alreadyPosted} → ${newQuantity}`,
          });
          transactionId = entry.id;
          appliedDelta = delta;
        }
      }
    } else {
      throw new QuantityAdjustmentError(
        'This adjustment is not linked to a consignment item or GRN line',
        409
      );
    }

    const updated = await tx.quantityAdjustment.update({
      where: { id: adjustmentId },
      data: { inventoryTransactionId: transactionId },
      include: {
        material: { select: { name: true, sku: true } },
        consignment: { select: { consignmentNumber: true } },
      },
    });

    return { updated, alreadyPosted, appliedDelta };
  });

  const approvedReference = result.updated.consignment?.consignmentNumber ?? 'goods receipt';

  await notifyUser(existing.requestedById, {
    title: `Quantity change approved — ${result.updated.material.name}`,
    body: `${approvedReference}: new quantity ${Number(result.updated.newQuantity)} is now authoritative.`,
    referenceId: adjustmentId,
    notificationType: 'APPROVAL_DECISION',
  });

  await logActivity({
    userId: approvedById,
    activityType: 'APPROVE',
    module: 'qa',
    description: `Quantity change approved for ${result.updated.material.name} on ${approvedReference} (${result.updated.oldQuantity} → ${result.updated.newQuantity})`,
    entityType: 'QuantityAdjustment',
    entityId: adjustmentId,
  });

  return result;
}

// ============================================================================
// REJECT (HEAD_OF_QC / SUPER_ADMIN)
// ============================================================================

export async function rejectQuantityAdjustment(
  adjustmentId: string,
  approvedById: string,
  rejectionReason: string
) {
  const existing = await prisma.quantityAdjustment.findUnique({ where: { id: adjustmentId } });
  if (!existing) throw new QuantityAdjustmentError('Quantity adjustment not found', 404);
  if (existing.status !== 'PENDING') {
    throw new QuantityAdjustmentError(
      `Cannot reject a quantity adjustment with status ${existing.status}`,
      409
    );
  }
  if (!rejectionReason || !rejectionReason.trim()) {
    throw new QuantityAdjustmentError('A rejection reason is required');
  }

  const decided = await prisma.quantityAdjustment.updateMany({
    where: { id: adjustmentId, status: 'PENDING' },
    data: {
      status: 'REJECTED',
      approvedById,
      decidedAt: new Date(),
      rejectionReason: rejectionReason.trim(),
    },
  });
  if (decided.count === 0) {
    throw new QuantityAdjustmentError('This quantity change has already been processed', 409);
  }

  const updated = await prisma.quantityAdjustment.findUniqueOrThrow({
    where: { id: adjustmentId },
    include: {
      material: { select: { name: true } },
      consignment: { select: { consignmentNumber: true } },
    },
  });

  const rejectedReference = updated.consignment?.consignmentNumber ?? 'goods receipt';

  await notifyUser(existing.requestedById, {
    title: `Quantity change rejected — ${updated.material.name}`,
    body: `${rejectedReference}: ${rejectionReason.trim()}`,
    referenceId: adjustmentId,
    notificationType: 'APPROVAL_DECISION',
  });

  await logActivity({
    userId: approvedById,
    activityType: 'REJECT',
    module: 'qa',
    description: `Quantity change rejected for ${updated.material.name} on ${rejectedReference}: ${rejectionReason.trim()}`,
    entityType: 'QuantityAdjustment',
    entityId: adjustmentId,
  });

  return updated;
}

export { REASON_CODES };
