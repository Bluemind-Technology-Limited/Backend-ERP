import "dotenv/config";
import dns from "node:dns";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg, { type Pool } from "pg";

// Prefer IPv4 when the resolver returns both families; the Supabase pooler is
// reachable over IPv4 and some networks fail slowly on IPv6 first.
dns.setDefaultResultOrder("ipv4first");

/**
 * Prisma client backed by a `pg` pool.
 *
 * The pool is cached on `globalThis` outside production so `tsx watch`
 * restarts don't leak connections to the Supabase pooler.
 *
 * Connection cost to the Supabase pooler is high (one TCP round-trip plus TLS,
 * often 1-4s from West Africa), so the pool keeps a healthy number of warm
 * connections instead of paying that cost per request. A tiny pool (`max: 2`)
 * used to starve the moment a page fired two queries at once, which surfaced as
 * `timeout exceeded when trying to connect`.
 */

type PrismaGlobal = {
  prisma?: PrismaClient;
  pgPool?: Pool;
};

const globalForPrisma = globalThis as unknown as PrismaGlobal;

const numberFromEnv = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** True when running inside a serverless function (Vercel / AWS Lambda). */
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

/**
 * Runtime connection string for the pool.
 *
 * Supabase exposes the same project through two pooler modes: session (:5432)
 * and transaction (:6543, with `pgbouncer=true`). Serverless functions are a
 * poor fit for session mode — every warm lambda keeps its own backend socket
 * open, and Supabase caps session-mode clients at 15, so a handful of warm
 * lambdas exhausts the pool and requests start failing with EMAXCONNSESSION.
 * If a serverless deployment's DATABASE_URL still points at the session port,
 * switch it to the transaction pooler automatically.
 */
function resolveRuntimeDatabaseUrl(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw || !isServerless) return raw;
  try {
    const url = new URL(raw);
    if (url.hostname.endsWith("pooler.supabase.com") && url.port === "5432") {
      url.port = "6543";
      url.searchParams.set("pgbouncer", "true");
      console.warn(
        "DATABASE_URL points at the Supabase session pooler (:5432) on serverless; using the transaction pooler (:6543) instead."
      );
      return url.toString();
    }
  } catch {
    // Not a parseable URL — use it as given.
  }
  return raw;
}

let prismaInstance: PrismaClient;

const runtimeDatabaseUrl = resolveRuntimeDatabaseUrl();

if (runtimeDatabaseUrl) {
  const requiresSsl = !/sslmode=disable/i.test(runtimeDatabaseUrl);

  const pool =
    globalForPrisma.pgPool ??
    new pg.Pool({
      connectionString: runtimeDatabaseUrl,
      // Local dev keeps a real pool for parallel page loads. Serverless keeps
      // one connection per lambda: each warm instance holds its sockets, and
      // the Supabase pooler rejects new clients once its cap (15) is reached.
      max: numberFromEnv(process.env.PG_POOL_MAX, isServerless ? 1 : 10),
      // A cold connection to the pooler can take several seconds; never give up
      // before that or a normal page load turns into a 500. On serverless, fail
      // fast enough to retry inside the function's 30s budget.
      connectionTimeoutMillis: numberFromEnv(process.env.PG_CONNECT_TIMEOUT_MS, isServerless ? 6_000 : 45_000),
      // Recycle connections regularly so a dropped pooler socket is replaced
      // instead of hanging the next request. Serverless releases idle sockets
      // quickly so frozen lambdas do not keep holding pooler clients.
      idleTimeoutMillis: numberFromEnv(process.env.PG_IDLE_TIMEOUT_MS, isServerless ? 5_000 : 60_000),
      // Let a finishing serverless invocation exit even if sockets are idle.
      allowExitOnIdle: isServerless,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      // Supabase always presents a certificate; verification is skipped because
      // the pooler uses a shared wildcard cert and `sslmode=prefer` (the default)
      // pays for a failed TLS attempt on every new connection.
      ...(requiresSsl ? { ssl: { rejectUnauthorized: false } } : {}),
      // Never let one wedged query hold a connection for the whole request.
      statement_timeout: numberFromEnv(process.env.PG_STATEMENT_TIMEOUT_MS, isServerless ? 20_000 : 60_000),
      query_timeout: numberFromEnv(process.env.PG_QUERY_TIMEOUT_MS, isServerless ? 20_000 : 60_000),
      application_name: "kib-erp",
    });

  // Without a handler, an idle client error can crash the process.
  pool.on("error", (error) => {
    console.error("Unexpected pg pool error:", error);
  });

  // Warm one connection at startup so the first page load is not the one paying
  // for TCP + TLS. Failures are logged and retried by the next request.
  void pool.query("select 1").catch((error) => {
    console.error("Database warm-up failed:", error instanceof Error ? error.message : error);
  });

  const adapter = new PrismaPg(pool);
  prismaInstance =
    globalForPrisma.prisma ??
    new PrismaClient({
      adapter,
      // Multi-step writes (a receipt creates lots, ledger rows and QA records)
      // take several round-trips; the Supabase pooler can be slow enough to
      // blow through Prisma's 5s interactive-transaction default. Serverless
      // keeps this inside the function timeout so a stuck tx fails cleanly.
      transactionOptions: isServerless
        ? { maxWait: 8_000, timeout: 20_000 }
        : { maxWait: 30_000, timeout: 90_000 },
    });

  if (process.env.NODE_ENV !== "production") {
    globalForPrisma.pgPool = pool;
  }

  // Close pooled sockets on restart so `tsx watch` never leaks connections (and
  // never exhausts the pooler's per-project client limit). Registering a signal
  // listener suppresses Node's default exit, so the process is exited explicitly.
  const closePool = () => {
    pool
      .end()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.once("SIGINT", closePool);
  process.once("SIGTERM", closePool);
} else {
  // Graceful fallback for build-time or configurations where DATABASE_URL is missing
  prismaInstance = globalForPrisma.prisma ?? new PrismaClient({} as any);
}

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prismaInstance;
}

export const prisma = prismaInstance;
