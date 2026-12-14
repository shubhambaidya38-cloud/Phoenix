import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";
import { createFallbackDb, createFallbackPool } from "./localFallback";

const { Pool } = pg;

const databaseUrl = process.env.DATABASE_URL?.trim();

let poolInstance: any;
let dbInstance: any;

if (databaseUrl) {
  poolInstance = new Pool({
    connectionString: databaseUrl,
    max: process.env.VERCEL ? 5 : 10,
    connectionTimeoutMillis: 5000,
    ssl:
      databaseUrl.includes("localhost") || databaseUrl.includes("127.0.0.1")
        ? false
        : { rejectUnauthorized: false },
  });
  dbInstance = drizzle(poolInstance, { schema });
} else {
  console.warn(
    "[pwx-db] PostgreSQL not connected — using local persisted fallback store (.pwx-local-db.json)",
  );
  poolInstance = createFallbackPool();
  dbInstance = createFallbackDb();
}

export const pool: pg.Pool = poolInstance;
export const db: ReturnType<typeof drizzle<typeof schema>> = dbInstance;

export * from "./schema";
