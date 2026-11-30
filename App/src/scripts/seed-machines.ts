/**
 * Seed the ERP machine register from the PulseTarget machine list.
 *
 * Source: Architecture/PulseTarget-backup-2026-10-20/records/json/machines.json
 * (copied into ./data so the seed is reproducible without the backup folder).
 *
 * Mapping rules:
 *  - GM-*  → category "Grinding Machine", department Grinding
 *  - WI-*  → category "Scale", department Grinding (raw-material weighing)
 *  - CTM-* → category "Cartoning Machine", department Packaging
 *  - BLM-* / bottle filling / bottle packing → "Bottling Line", Packaging
 *  - everything else → "Packaging Line", Packaging
 *
 * Idempotent: machines are matched by `code`, so re-running updates the ERP
 * record in place and never duplicates rows or overwrites an existing target.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { prisma } from "../lib/db.js";

interface PulseMachine {
  id: string;
  code: string;
  name: string;
  daily_output_target: number | string;
  target_unit: string;
  waste_cap_pct: number | string;
  accuracy_target_pct: number | string;
  operator_id: string | null;
  active: boolean;
  created_at: string;
}

const CATEGORY = {
  grinding: { name: "Grinding Machine", code: "GRINDING_MACHINE" },
  packaging: { name: "Packaging Line", code: "PACKAGING_LINE" },
  cartoning: { name: "Cartoning Machine", code: "CARTONING_MACHINE" },
  bottling: { name: "Bottling Line", code: "BOTTLING_LINE" },
  scale: { name: "Scale", code: "SCALE" },
} as const;

const DEPARTMENT = {
  grinding: { name: "Grinding", code: "GRINDING" },
  packaging: { name: "Packaging", code: "PACKAGING" },
} as const;

const SOURCE: PulseMachine[] = JSON.parse(
  readFileSync(new URL("./data/pulse-machines.json", import.meta.url), "utf8")
);

function classify(machine: PulseMachine) {
  const code = machine.code.toUpperCase();
  const name = machine.name.toLowerCase();

  if (code.startsWith("GM")) {
    return { category: CATEGORY.grinding, department: DEPARTMENT.grinding };
  }
  if (code.startsWith("WI")) {
    return { category: CATEGORY.scale, department: DEPARTMENT.grinding };
  }
  if (code.startsWith("CTM")) {
    return { category: CATEGORY.cartoning, department: DEPARTMENT.packaging };
  }
  if (
    code.startsWith("BLM") ||
    name.includes("bottle filling") ||
    name.includes("bottle packing")
  ) {
    return { category: CATEGORY.bottling, department: DEPARTMENT.packaging };
  }
  return { category: CATEGORY.packaging, department: DEPARTMENT.packaging };
}

/**
 * "Automatic Packaging Machine · Packaging Machine (QJ-260AF, 5g Sachet)"
 * → "Automatic Packaging Machine (QJ-260AF, 5g Sachet)"
 * Keeps the specific machine type and model, drops the repeated generic label.
 */
function displayName(raw: string): string {
  const [head, tail] = raw.split("·").map((part) => part.trim());
  const model = tail?.match(/\(([^)]+)\)/)?.[1];
  const base = (head || raw)
    .replace(/\bMacing\b/gi, "Machine")
    .replace(/\s+/g, " ")
    .trim();

  if (!model || base.toLowerCase().includes(model.toLowerCase())) return base;
  return `${base} (${model})`;
}

async function main() {
  if (!Array.isArray(SOURCE) || SOURCE.length === 0) {
    throw new Error("No PulseTarget machines found in scripts/data/pulse-machines.json");
  }

  // 1. Ensure the categories and departments the mapping needs exist.
  const categoryIds = new Map<string, string>();
  for (const category of Object.values(CATEGORY)) {
    const row = await prisma.machineCategory.upsert({
      where: { code: category.code },
      update: { name: category.name, isActive: true },
      create: { name: category.name, code: category.code },
    });
    categoryIds.set(category.code, row.id);
  }

  const departmentIds = new Map<string, string>();
  for (const department of Object.values(DEPARTMENT)) {
    const row = await prisma.machineDepartment.upsert({
      where: { code: department.code },
      update: { name: department.name, isActive: true },
      create: { name: department.name, code: department.code },
    });
    departmentIds.set(department.code, row.id);
  }

  // 2. Upsert machines by code, then add their first target snapshot.
  let created = 0;
  let updated = 0;
  let targetsCreated = 0;
  const byCategory: Record<string, number> = {};

  for (const source of SOURCE) {
    const { category, department } = classify(source);
    const code = source.code.trim();
    const name = displayName(source.name);
    const status = source.active ? "ACTIVE" : "OUT_OF_SERVICE";

    const existing = await prisma.machine.findUnique({ where: { code } });

    const machine = existing
      ? await prisma.machine.update({
          where: { id: existing.id },
          data: {
            name,
            categoryId: categoryIds.get(category.code)!,
            departmentId: departmentIds.get(department.code)!,
            status,
          },
        })
      : await prisma.machine.create({
          data: {
            name,
            code,
            serialNumber: `SN-${code}`,
            categoryId: categoryIds.get(category.code)!,
            departmentId: departmentIds.get(department.code)!,
            locationId: null,
            status,
            createdAt: source.created_at ? new Date(source.created_at) : undefined,
          },
        });

    if (existing) updated++;
    else created++;
    byCategory[category.code] = (byCategory[category.code] ?? 0) + 1;

    const existingTarget = await prisma.machineTarget.count({ where: { machineId: machine.id } });
    if (existingTarget === 0) {
      await prisma.machineTarget.create({
        data: {
          machineId: machine.id,
          outputTarget: Number(source.daily_output_target ?? 0),
          unit: source.target_unit || "units",
          wasteCapPct: Number(source.waste_cap_pct ?? 0),
          accuracyTargetPct: Number(source.accuracy_target_pct ?? 0),
          effectiveFrom: source.created_at ? new Date(source.created_at) : new Date(),
          note: "Imported from PulseTarget machine register",
        },
      });
      targetsCreated++;
    }
  }

  console.log("Machine seed complete");
  console.log(`  source rows : ${SOURCE.length}`);
  console.log(`  created     : ${created}`);
  console.log(`  updated     : ${updated}`);
  console.log(`  targets new : ${targetsCreated}`);
  console.log("  by category :", byCategory);
}

main()
  .catch((error) => {
    console.error("Machine seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    // The pg pool can keep the event loop alive; exit explicitly so CLI runs finish.
    process.exit(process.exitCode ?? 0);
  });
