/**
 * Access catalog — the single source of truth for what admins can grant.
 *
 * Two independent layers, matching how the app enforces access:
 *  - `VIEW_MODULES` / `VIEW_CATALOG`: pages/options (sidebar items) a role may
 *    open. Drives the sidebar, routing and RoleGuard.
 *  - `PERMISSION_MODULES`: coarse modules with create/read/update/delete/approve
 *    actions, checked by `requirePermission()` on API routes.
 */

export const ACTIONS = ["create", "read", "update", "delete", "approve"] as const;
export type PermissionAction = (typeof ACTIONS)[number];

export const PERMISSION_MODULES = [
  { key: "master_data", label: "Master Data" },
  { key: "procurement", label: "Procurement" },
  { key: "inventory", label: "Inventory" },
  { key: "production", label: "Production" },
  { key: "qa", label: "Quality Assurance" },
  { key: "appraisal", label: "Appraisal" },
  { key: "machines", label: "Machines & Assets" },
  { key: "reports", label: "Reports" },
  { key: "admin", label: "Administration" },
  { key: "audit", label: "Audit Trail" },
] as const;

export const PERMISSION_MODULE_KEYS = PERMISSION_MODULES.map((m) => m.key);

export interface ViewOption {
  id: string;
  label: string;
}

export interface ViewModuleGroup {
  id: string;
  label: string;
  views: ViewOption[];
}

/** Sidebar modules and the page options (view ids) they contain. */
export const VIEW_MODULES: ViewModuleGroup[] = [
  {
    id: "dashboards",
    label: "Dashboards",
    views: [{ id: "executive", label: "Overview" }],
  },
  {
    id: "admin",
    label: "Administration",
    views: [
      { id: "admin-roles", label: "Manage Roles" },
      { id: "admin-users", label: "Manage Users" },
      { id: "admin-audit", label: "Audit Trail" },
    ],
  },
  {
    id: "masterdata",
    label: "Master Data",
    views: [
      { id: "md-warehouses", label: "Warehouses" },
      { id: "md-materials", label: "Materials" },
      { id: "md-products", label: "Products" },
      { id: "md-suppliers", label: "Suppliers" },
    ],
  },
  {
    id: "procurement",
    label: "Requisitions & PO",
    views: [
      { id: "proc-requisitions", label: "Requisitions" },
      { id: "proc-actions", label: "Requisition Actions" },
      { id: "proc-procurements", label: "Procurements" },
    ],
  },
  {
    id: "inventory",
    label: "Inventory",
    views: [
      { id: "inv-stock", label: "Stock Ledger" },
      { id: "inv-grn", label: "Goods Receipt" },
      { id: "proc-consignments", label: "Consignments" },
      { id: "inv-finished", label: "Finished Goods" },
    ],
  },
  {
    id: "production",
    label: "Production",
    views: [
      { id: "prod-supervisor", label: "Production Supervisor" },
      { id: "prod-issue", label: "Ingredients Station" },
      { id: "prod-grinding", label: "Grinding Station" },
      { id: "prod-finishing", label: "Production Station" },
      { id: "prod-boms", label: "Batch Formulation" },
      { id: "prod-orders", label: "Production Orders" },
      { id: "prod-daily-records", label: "Daily Records" },
      { id: "prod-wip", label: "Carryover / WIP" },
      { id: "inv-daily-prod", label: "Daily Production" },
      { id: "prod-trace", label: "Traceability" },
    ],
  },
  {
    id: "assets",
    label: "Assets",
    views: [{ id: "machines", label: "Machines & Assets" }],
  },
  {
    id: "qa",
    label: "Quality Assurance",
    views: [
      { id: "qa-inspections", label: "Inspections" },
      { id: "qa-weight-check", label: "Weight Check" },
      { id: "qa-lab-tests", label: "Lab Tests" },
      { id: "qa-quantity-approvals", label: "Quantity Approvals" },
    ],
  },
  {
    id: "appraisal",
    label: "Appraisal",
    views: [
      { id: "appraisal-dashboard", label: "Appraisals" },
      { id: "appraisal-admin", label: "Appraisal Setup" },
    ],
  },
  {
    id: "alerts",
    label: "Alerts & Reports",
    views: [
      { id: "alerts-notifications", label: "Notifications" },
      { id: "reports", label: "Reports" },
      { id: "reports-inspections", label: "Inspection Report" },
      { id: "reports-audit", label: "Audit & Report" },
    ],
  },
];

export const ALL_VIEW_IDS = VIEW_MODULES.flatMap((m) => m.views.map((v) => v.id));

export function isValidViewId(id: string): boolean {
  return ALL_VIEW_IDS.includes(id);
}
