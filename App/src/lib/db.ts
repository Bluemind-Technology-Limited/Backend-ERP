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

let prismaInstance: PrismaClient;

if (process.env.DATABASE_URL) {
  const requiresSsl = !/sslmode=disable/i.test(process.env.DATABASE_URL);

  const pool =
    globalForPrisma.pgPool ??
    new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      // Enough connections for parallel page loads and multi-step transactions.
      max: numberFromEnv(process.env.PG_POOL_MAX, 10),
      // A cold connection to the pooler can take several seconds; never give up
      // before that or a normal page load turns into a 500.
      connectionTimeoutMillis: numberFromEnv(process.env.PG_CONNECT_TIMEOUT_MS, 45_000),
      // Recycle connections regularly so a dropped pooler socket is replaced
      // instead of hanging the next request.
      idleTimeoutMillis: numberFromEnv(process.env.PG_IDLE_TIMEOUT_MS, 60_000),
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      // Supabase always presents a certificate; verification is skipped because
      // the pooler uses a shared wildcard cert and `sslmode=prefer` (the default)
      // pays for a failed TLS attempt on every new connection.
      ...(requiresSsl ? { ssl: { rejectUnauthorized: false } } : {}),
      // Never let one wedged query hold a connection for the whole request.
      statement_timeout: numberFromEnv(process.env.PG_STATEMENT_TIMEOUT_MS, 60_000),
      query_timeout: numberFromEnv(process.env.PG_QUERY_TIMEOUT_MS, 60_000),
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
      // blow through Prisma's 5s interactive-transaction default.
      transactionOptions: { maxWait: 30_000, timeout: 90_000 },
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
