import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/rbac.js";
import { prisma } from "../lib/db.js";
import { logActivity } from "../services/userActivityLogger.js";
import {
  ACTIONS,
  PERMISSION_MODULES,
  PERMISSION_MODULE_KEYS,
  VIEW_MODULES,
  isValidViewId,
  type PermissionAction,
} from "../lib/accessCatalog.js";

const router: Router = Router();
router.use(requireAuth);

type ModulePermission = Record<PermissionAction, boolean>;

/** API/UI shape (matches GET /auth/me → permissions.modules). */
type ApiModulePermission = {
  canCreate: boolean;
  canRead: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canApprove: boolean;
};

/** All module actions default to false. */
function emptyPermission(): ModulePermission {
  return { create: false, read: false, update: false, delete: false, approve: false };
}

function emptyApiPermission(): ApiModulePermission {
  return { canCreate: false, canRead: false, canUpdate: false, canDelete: false, canApprove: false };
}

/** Validate + normalise the views list against the catalog. */
function cleanViews(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<string>();
  for (const v of input) {
    if (typeof v === "string" && isValidViewId(v)) out.add(v);
  }
  return [...out];
}

/** Validate + normalise a role's module action matrix. */
function cleanPermissions(input: unknown): Record<string, ModulePermission> {
  const out: Record<string, ModulePermission> = {};
  for (const moduleKey of PERMISSION_MODULE_KEYS) out[moduleKey] = emptyPermission();
  if (input && typeof input === "object") {
    for (const [moduleKey, value] of Object.entries(input as Record<string, unknown>)) {
      if (!PERMISSION_MODULE_KEYS.includes(moduleKey as never)) continue;
      const source = (value ?? {}) as Record<string, unknown>;
      // Accept both `canCreate` (API shape) and `create` (compact shape).
      const pick = (longKey: string, shortKey: string) =>
        Boolean(source[longKey] ?? source[shortKey]);
      out[moduleKey] = {
        create: pick("canCreate", "create"),
        read: pick("canRead", "read"),
        update: pick("canUpdate", "update"),
        delete: pick("canDelete", "delete"),
        approve: pick("canApprove", "approve"),
      };
    }
  }
  return out;
}

function slugifyRoleKey(value: string): string {
  return value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

/** Derive a unique role key from the role name (suffixes _2, _3 on clashes). */
async function uniqueRoleKey(base: string, excludeRoleId?: string): Promise<string> {
  let candidate = base;
  let n = 2;
  for (;;) {
    const existing = await prisma.role.findUnique({ where: { key: candidate }, select: { id: true } });
    if (!existing || existing.id === excludeRoleId) return candidate;
    candidate = `${base}_${n}`;
    n += 1;
  }
}

/** Shape a Role row with its views and module actions for the admin UI. */
async function serializeRole(role: {
  id: string;
  key: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  const [views, permissions, userCount] = await Promise.all([
    prisma.roleView.findMany({ where: { role: role.key }, select: { viewId: true } }),
    prisma.rolePermission.findMany({ where: { role: role.key } }),
    prisma.user.count({ where: { role: role.key } }),
  ]);

  const modules: Record<string, ApiModulePermission> = {};
  for (const moduleKey of PERMISSION_MODULE_KEYS) modules[moduleKey] = emptyApiPermission();
  for (const p of permissions) {
    if (!PERMISSION_MODULE_KEYS.includes(p.module as never)) continue;
    modules[p.module] = {
      canCreate: p.canCreate,
      canRead: p.canRead,
      canUpdate: p.canUpdate,
      canDelete: p.canDelete,
      canApprove: p.canApprove,
    };
  }

  return {
    id: role.id,
    key: role.key,
    name: role.name,
    description: role.description,
    isSystem: role.isSystem,
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
    userCount,
    views: views.map((v) => v.viewId),
    permissions: modules,
  };
}

/**
 * GET /roles — every role with its views + module action matrix, plus the
 * catalog of grantable modules/options/actions for the admin UI.
 */
router.get("/", requirePermission("admin", "read"), async (_req: Request, res: Response) => {
  try {
    const roles = await prisma.role.findMany({ orderBy: [{ isSystem: "desc" }, { name: "asc" }] });
    const serialized = await Promise.all(roles.map(serializeRole));

    // Make sure the catalog includes every sidebar view even if unseen by a role.
    res.json({
      roles: serialized,
      catalog: {
        actions: ACTIONS,
        modules: PERMISSION_MODULES,
        viewModules: VIEW_MODULES,
      },
    });
  } catch (error: any) {
    console.error("GET /roles error:", error);
    res.status(500).json({ error: error?.message || "Failed to load roles" });
  }
});

/**
 * POST /roles — create a new role with its page views and module actions.
 */
router.post("/", requirePermission("admin", "create"), async (req: Request, res: Response) => {
  try {
    const { name, description, views, permissions } = req.body ?? {};
    const label = typeof name === "string" ? name.trim() : "";
    if (!label) return res.status(400).json({ error: "Role name is required" });

    // The key always mirrors the role name so it stays dynamic.
    const keyBase = slugifyRoleKey(label);
    if (!keyBase) return res.status(400).json({ error: "Enter a valid role name" });
    const roleKey = await uniqueRoleKey(keyBase);

    const cleanPermissionMap = cleanPermissions(permissions);
    // A role must at least be able to read the modules it works in, but admins
    // explicitly choose — no implicit grants.
    const cleanViewList = cleanViews(views);

    const role = await prisma.$transaction(async (tx) => {
      const created = await tx.role.create({
        data: {
          key: roleKey,
          name: label,
          description: typeof description === "string" && description.trim() ? description.trim() : null,
          isSystem: false,
        },
      });

      if (cleanViewList.length) {
        await tx.roleView.createMany({
          data: cleanViewList.map((viewId) => ({ role: roleKey, viewId })),
          skipDuplicates: true,
        });
      }

      for (const moduleKey of PERMISSION_MODULE_KEYS) {
        const p = cleanPermissionMap[moduleKey];
        await tx.rolePermission.create({
          data: {
            role: roleKey,
            module: moduleKey,
            canCreate: p.create,
            canRead: p.read,
            canUpdate: p.update,
            canDelete: p.delete,
            canApprove: p.approve,
          },
        });
      }

      return created;
    });

    await logActivity({
      userId: req.user!.id,
      activityType: "CREATE",
      module: "admin",
      description: `Role created: ${role.name} (${role.key})`,
      entityType: "Role",
      entityId: role.id,
      details: { key: role.key, views: cleanViewList },
    });

    res.status(201).json({ role: await serializeRole(role) });
  } catch (error: any) {
    console.error("POST /roles error:", error);
    res.status(500).json({ error: error?.message || "Failed to create role" });
  }
});

/**
 * PATCH /roles/:id — rename a role and/or replace its views and permissions.
 */
router.patch("/:id", requirePermission("admin", "update"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, description, views, permissions } = req.body ?? {};

    const existing = await prisma.role.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "Role not found" });

    // Super Admin is protected: never renamed, never restricted.
    if (existing.key === "SUPER_ADMIN") {
      return res.status(400).json({ error: "Super Admin cannot be edited" });
    }

    const data: Record<string, unknown> = {};
    let finalKey = existing.key;

    if (typeof name === "string" && name.trim()) {
      const label = name.trim();
      data.name = label;
      // The role key follows the name — propagate the change to every
      // table that references the role by key (users, views, permissions).
      const keyBase = slugifyRoleKey(label);
      if (keyBase && keyBase !== existing.key) {
        finalKey = await uniqueRoleKey(keyBase, existing.id);
        data.key = finalKey;
      }
    }
    if (typeof description === "string") data.description = description.trim() || null;

    const cleanViewList = views !== undefined ? cleanViews(views) : null;
    const cleanPermissionMap = permissions !== undefined ? cleanPermissions(permissions) : null;

    const role = await prisma.$transaction(async (tx) => {
      const updated = await tx.role.update({ where: { id }, data: data as never });

      if (finalKey !== existing.key) {
        await tx.user.updateMany({ where: { role: existing.key }, data: { role: finalKey } });
        await tx.roleView.updateMany({ where: { role: existing.key }, data: { role: finalKey } });
        await tx.rolePermission.updateMany({ where: { role: existing.key }, data: { role: finalKey } });
      }

      if (cleanViewList) {
        await tx.roleView.deleteMany({ where: { role: finalKey } });
        if (cleanViewList.length) {
          await tx.roleView.createMany({
            data: cleanViewList.map((viewId) => ({ role: finalKey, viewId })),
          });
        }
      }

      if (cleanPermissionMap) {
        for (const moduleKey of PERMISSION_MODULE_KEYS) {
          const p = cleanPermissionMap[moduleKey];
          await tx.rolePermission.upsert({
            where: { role_module: { role: finalKey, module: moduleKey } },
            update: {
              canCreate: p.create,
              canRead: p.read,
              canUpdate: p.update,
              canDelete: p.delete,
              canApprove: p.approve,
            },
            create: {
              role: finalKey,
              module: moduleKey,
              canCreate: p.create,
              canRead: p.read,
              canUpdate: p.update,
              canDelete: p.delete,
              canApprove: p.approve,
            },
          });
        }
      }

      return updated;
    });

    await logActivity({
      userId: req.user!.id,
      activityType: "UPDATE",
      module: "admin",
      description: `Role updated: ${role.name} (${role.key})`,
      entityType: "Role",
      entityId: role.id,
      details: {
        key: role.key,
        ...(finalKey !== existing.key ? { previousKey: existing.key } : {}),
        ...(cleanViewList ? { views: cleanViewList } : {}),
      },
    });

    res.json({ role: await serializeRole(role) });
  } catch (error: any) {
    console.error("PATCH /roles/:id error:", error);
    res.status(500).json({ error: error?.message || "Failed to update role" });
  }
});

/**
 * DELETE /roles/:id — remove any role except Super Admin (and roles still in use).
 */
router.delete("/:id", requirePermission("admin", "delete"), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const role = await prisma.role.findUnique({ where: { id } });
    if (!role) return res.status(404).json({ error: "Role not found" });
    if (role.key === "SUPER_ADMIN") {
      return res.status(400).json({ error: "Super Admin cannot be deleted" });
    }

    const userCount = await prisma.user.count({ where: { role: role.key } });
    if (userCount > 0) {
      return res.status(400).json({
        error: `${role.name} is assigned to ${userCount} user${userCount === 1 ? "" : "s"} — reassign them first`,
      });
    }

    await prisma.$transaction([
      prisma.roleView.deleteMany({ where: { role: role.key } }),
      prisma.rolePermission.deleteMany({ where: { role: role.key } }),
      prisma.role.delete({ where: { id } }),
    ]);

    await logActivity({
      userId: req.user!.id,
      activityType: "DELETE",
      module: "admin",
      description: `Role deleted: ${role.name} (${role.key})`,
      entityType: "Role",
      entityId: role.id,
    });

    res.json({ ok: true });
  } catch (error: any) {
    console.error("DELETE /roles/:id error:", error);
    res.status(500).json({ error: error?.message || "Failed to delete role" });
  }
});

export default router;
