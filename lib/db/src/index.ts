import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";
import { createFallbackDb, createFallbackPool } from "./localFallback";

const { Pool } = pg;

async function isPostgresReachable(connectionString?: string): Promise<boolean> {
  if (!connectionString) return false;
  const testPool = new Pool({
    connectionString,
    connectionTimeoutMillis: 1500,
    ssl:
      connectionString.includes("localhost") || connectionString.includes("127.0.0.1")
        ? false
        : { rejectUnauthorized: false },
  });
  try {
    const client = await testPool.connect();
    client.release();
    await testPool.end();
    return true;
  } catch {
    await testPool.end().catch(() => undefined);
    return false;
  }
}

const databaseUrl = process.env.DATABASE_URL;
const pgReady = await isPostgresReachable(databaseUrl);

let poolInstance: any;
let dbInstance: any;

if (pgReady && databaseUrl) {
  poolInstance = new Pool({
    connectionString: databaseUrl,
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
