/**
 * Seed roles, the page (view) access list (`role_views`) and the RBAC
 * permission matrix (`role_permissions`).
 *
 * Run with: pnpm tsx src/scripts/seed-rbac.ts
 * Idempotent: safe to re-run after adding new views/roles.
 */
import "dotenv/config";
import { prisma } from "../lib/db.js";
import { ALL_VIEW_IDS, PERMISSION_MODULE_KEYS } from "../lib/accessCatalog.js";

type Matrix = Partial<Record<"create" | "read" | "update" | "delete" | "approve", boolean>>;

const MODULES = PERMISSION_MODULE_KEYS as unknown as readonly (
  | "master_data"
  | "procurement"
  | "inventory"
  | "production"
  | "qa"
  | "machines"
  | "reports"
  | "admin"
  | "audit"
)[];

interface RoleSeed {
  name: string;
  description: string;
  views: string[];
  matrix: Partial<Record<(typeof MODULES)[number], Matrix>>;
}

const ROLE_SEEDS: Record<string, RoleSeed> = {
  SUPER_ADMIN: {
    name: "Super Admin",
    description: "Full access, manages admins, roles & high-value approvals",
    views: [...ALL_VIEW_IDS],
    matrix: {
      master_data: { create: true, read: true, update: true, delete: true, approve: true },
      procurement: { create: true, read: true, update: true, delete: true, approve: true },
      inventory: { create: true, read: true, update: true, delete: true, approve: true },
      production: { create: true, read: true, update: true, delete: true, approve: true },
      qa: { create: true, read: true, update: true, delete: true, approve: true },
      machines: { create: true, read: true, update: true, delete: true, approve: true },
      reports: { create: false, read: true, update: false, delete: false, approve: false },
      admin: { create: true, read: true, update: true, delete: true, approve: true },
      audit: { read: true },
    },
  },
  EXECUTIVE_ADMIN: {
    name: "Executive Admin",
    description: "Dashboards, KPIs, approves high-value adjustments",
    views: [
      "executive",
      "md-warehouses", "md-materials", "md-products", "md-suppliers",
      "proc-requisitions", "proc-actions", "proc-procurements", "proc-consignments",
      "inv-stock", "inv-daily-prod", "inv-grn", "inv-finished",
      "prod-boms", "prod-orders", "prod-daily-records", "prod-wip", "prod-trace",
      "prod-supervisor", "prod-issue", "prod-grinding", "prod-finishing",
      "machines",
      "qa-inspections", "qa-weight-check", "qa-lab-tests",
      "alerts-notifications", "admin-audit",
      "reports", "reports-inspections", "reports-audit",
    ],
    matrix: {
      master_data: { read: true },
      procurement: { read: true },
      inventory: { read: true, approve: true },
      production: { read: true },
      qa: { read: true },
      machines: { read: true },
      reports: { read: true, create: true },
      admin: { read: true },
      audit: { read: true },
    },
  },
  STORE_OFFICER: {
    name: "Store Officer (Stock Manager)",
    description: "Requisitions, GRN receiving, issues to production, transfers",
    views: [
      "md-warehouses", "md-materials", "md-products", "md-suppliers",
      "proc-requisitions", "proc-consignments",
      "inv-stock", "inv-grn", "inv-finished",
      "prod-issue", "prod-daily-records", "prod-wip",
      "machines",
    ],
    matrix: {
      master_data: { read: true },
      procurement: { create: true, read: true, update: true, delete: true },
      inventory: { create: true, read: true, update: true, delete: false },
      production: { read: true },
      qa: {},
      machines: { read: true },
      reports: {},
      admin: {},
      audit: { read: true },
    },
  },
  PRODUCTION_MANAGER: {
    name: "Production Manager",
    description: "BOMs, production orders, machines/staff allocation",
    views: [
      "md-warehouses", "md-materials", "md-products", "md-suppliers",
      "proc-requisitions", "proc-actions",
      "inv-stock", "inv-grn", "inv-finished",
      "prod-boms", "prod-orders", "prod-daily-records", "prod-wip", "inv-daily-prod",
      "prod-trace", "prod-issue", "prod-grinding", "prod-finishing",
      "machines",
      "qa-inspections", "qa-weight-check", "qa-lab-tests",
      "alerts-notifications", "reports", "reports-audit",
    ],
    matrix: {
      master_data: { read: true },
      procurement: { read: true, update: true, approve: true },
      inventory: { read: true },
      production: { create: true, read: true, update: true, approve: true },
      qa: {},
      machines: { read: true, create: true, update: true },
      reports: { read: true },
      admin: {},
      audit: { read: true },
    },
  },
  PRODUCTION_SUPERVISOR: {
    name: "Production Supervisor",
    description: "Views plans, allocates batches to machines, reconciles daily output",
    views: [
      "md-warehouses", "md-materials", "md-products",
      "prod-supervisor", "prod-orders", "prod-daily-records", "prod-wip",
      "prod-trace", "prod-finishing",
      "machines", "alerts-notifications",
    ],
    matrix: {
      master_data: { read: true },
      procurement: { read: true },
      inventory: { read: true },
      production: { create: true, read: true, update: true },
      qa: { read: true },
      machines: { read: true, create: true },
      reports: { read: true },
      admin: {},
      audit: { read: true },
    },
  },
  GRINDING_SUPERVISOR: {
    name: "Grinding Supervisor",
    description: "Runs the grinding station: batch throughput, actual output, input remainders",
    views: [
      "md-materials", "md-products", "inv-stock",
      "prod-orders", "prod-daily-records", "prod-wip", "prod-trace", "prod-grinding",
      "machines", "alerts-notifications",
    ],
    matrix: {
      master_data: { read: true },
      procurement: { read: true },
      inventory: { read: true },
      production: { create: true, read: true, update: true },
      qa: { read: true },
      machines: { read: true, create: true },
      reports: { read: true },
      admin: {},
      audit: { read: true },
    },
  },
  PROCUREMENT_OFFICER: {
    name: "Procurement Officer",
    description: "Suppliers, requisition → purchase orders",
    views: [
      "md-warehouses", "md-materials", "md-products", "md-suppliers",
      "proc-requisitions", "proc-actions", "proc-procurements", "proc-consignments",
      "inv-stock", "inv-grn", "machines", "alerts-notifications",
    ],
    matrix: {
      master_data: { create: true, read: true, update: true },
      procurement: { create: true, read: true, update: true, delete: true, approve: true },
      inventory: { read: true },
      production: {},
      qa: {},
      machines: { read: true },
      reports: {},
      admin: {},
      audit: { read: true },
    },
  },
  QC: {
    name: "QC",
    description: "Quality checks on consignments/batches, proposes quantity changes",
    views: [
      "md-warehouses", "md-materials", "md-products", "md-suppliers",
      "inv-stock", "inv-grn", "inv-finished", "machines",
      "qa-inspections", "qa-weight-check", "qa-lab-tests",
      "prod-trace", "alerts-notifications",
    ],
    matrix: {
      master_data: { read: true },
      procurement: { read: true, delete: true },
      inventory: { read: true, update: true },
      production: { read: true },
      qa: { create: true, read: true, update: true, approve: true },
      machines: { read: true },
      reports: { read: true },
      admin: {},
      audit: { read: true },
    },
  },
  HEAD_OF_QC: {
    name: "Head of QC",
    description: "Approves QC quantity changes, owns the QA report",
    views: [
      "md-warehouses", "md-materials", "md-products", "md-suppliers",
      "inv-stock", "inv-grn", "inv-finished", "machines",
      "qa-inspections", "qa-weight-check", "qa-lab-tests", "qa-quantity-approvals",
      "reports-inspections", "prod-trace", "alerts-notifications",
    ],
    matrix: {
      master_data: { read: true },
      procurement: { read: true },
      inventory: { read: true },
      production: { read: true },
      qa: { read: true, approve: true },
      machines: { read: true },
      reports: { read: true },
      admin: {},
      audit: { read: true },
    },
  },
  OPERATOR: {
    name: "Operator",
    description: "Operates machines, logs breakdowns, records performance",
    views: ["machines", "alerts-notifications"],
    matrix: {
      master_data: {},
      procurement: {},
      inventory: {},
      production: { read: true },
      qa: {},
      machines: { read: true, create: true },
      reports: {},
      admin: {},
      audit: {},
    },
  },
  TECHNICIAN: {
    name: "Technician",
    description: "Maintains machines, manages spare parts, resolves breakdowns",
    views: ["machines", "alerts-notifications", "reports"],
    matrix: {
      master_data: {},
      procurement: {},
      inventory: {},
      production: { read: true },
      qa: {},
      machines: { read: true, create: true, update: true },
      reports: { read: true },
      admin: {},
      audit: {},
    },
  },
};

/** Seed defaults for the appraisal module per built-in role. */
const APPRAISAL_MATRIX: Record<string, Matrix> = {
  SUPER_ADMIN: { create: true, read: true, update: true, delete: true, approve: true },
  EXECUTIVE_ADMIN: { create: true, read: true, update: true, approve: true },
  PRODUCTION_MANAGER: { read: true, update: true },
};

async function main() {
  for (const [roleKey, seed] of Object.entries(ROLE_SEEDS)) {
    // Role record (built-in, cannot be deleted; permissions remain editable).
    await prisma.role.upsert({
      where: { key: roleKey },
      update: { name: seed.name, description: seed.description, isSystem: true },
      create: {
        key: roleKey,
        name: seed.name,
        description: seed.description,
        isSystem: true,
      },
    });

    // Page (view) visibility — replace with the seed list.
    const viewSet = new Set(seed.views);
    // Every role gets the self-service appraisal dashboard; setup is for admins.
    viewSet.add("appraisal-dashboard");
    if (roleKey === "SUPER_ADMIN" || roleKey === "EXECUTIVE_ADMIN") viewSet.add("appraisal-admin");
    const validViews = [...viewSet].filter((v) => ALL_VIEW_IDS.includes(v));
    await prisma.roleView.deleteMany({ where: { role: roleKey } });
    if (validViews.length) {
      await prisma.roleView.createMany({
        data: validViews.map((viewId) => ({ role: roleKey, viewId })),
      });
    }

    // Module action matrix.
    for (const module of MODULES) {
      const perms =
        module === ("appraisal" as (typeof MODULES)[number])
          ? APPRAISAL_MATRIX[roleKey] ?? { read: true }
          : seed.matrix[module] ?? {};
      await prisma.rolePermission.upsert({
        where: { role_module: { role: roleKey, module } },
        update: {
          canCreate: perms.create ?? false,
          canRead: perms.read ?? false,
          canUpdate: perms.update ?? false,
          canDelete: perms.delete ?? false,
          canApprove: perms.approve ?? false,
        },
        create: {
          role: roleKey,
          module,
          canCreate: perms.create ?? false,
          canRead: perms.read ?? false,
          canUpdate: perms.update ?? false,
          canDelete: perms.delete ?? false,
          canApprove: perms.approve ?? false,
        },
      });
    }
  }

  // Make sure every existing role has a row for every catalog module.
  const allRoles = await prisma.role.findMany({ select: { key: true } });
  for (const role of allRoles) {
    for (const module of MODULES) {
      await prisma.rolePermission.upsert({
        where: { role_module: { role: role.key, module } },
        update: {},
        create: { role: role.key, module, canRead: false },
      });
    }
  }

  console.log(`Seeded ${Object.keys(ROLE_SEEDS).length} roles with views and module permissions.`);
}

main()
  .then(async () => {
    await prisma.$disconnect();
    process.exit(0);
  })
  .catch(async (e) => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1);
  });
