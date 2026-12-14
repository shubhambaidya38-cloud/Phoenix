import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

export const ADMIN_SESSION_COOKIE = "__ys_adm";
export const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const LOCK_BASE_MINUTES = 3;
export const MAX_LOCK_MINUTES = 3 * 2 ** 14;

const LOCKOUT_KEY_PREFIX = "admin_lockout:";
const SESSION_KEY_PREFIX = "admin_session:";

const DEFAULT_ADMIN_EMAIL = "abcdandhu@gmail.com";
const DEFAULT_ADMIN_PASSWORD_HASH =
  "60e130a3dd8e54b4e3ebc6a5c22ef985:9fe7390cf855f699852790ea02c7bcde425ddf4028f8d8d52fcaeb56216b3670a8a8ecd563441177d6354acd29d042c0d1f34d2fa7fe35cdc3d65c76ced80274";

function getAuthorizedEmail(): string {
  return (process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
}

function getAuthorizedPasswordHash(): string {
  return (process.env.ADMIN_PASSWORD_HASH || DEFAULT_ADMIN_PASSWORD_HASH).trim();
}

export interface IpLockRecord {
  failedAttempts: number;
  lockLevel: number;
  lockedUntilMs: number;
  lastAttemptAt: number;
}

export interface LockoutEvaluation {
  locked: boolean;
  lockLevel: number;
  lockDurationMinutes: number;
  lockedUntilMs: number;
  retryAfterSeconds: number;
  remainingAttemptsBeforeLock: number;
}

interface StoredAdminSession {
  email: string;
  createdAt: number;
  expiresAt: number;
}

const lockoutCache = new Map<string, IpLockRecord>();
const sessionCache = new Map<string, StoredAdminSession>();
const ipLocks = new Map<string, Promise<unknown>>();

export function isInternalAdminSettingKey(key: string): boolean {
  return (
    key === "admin_credentials" ||
    key.startsWith(LOCKOUT_KEY_PREFIX) ||
    key.startsWith(SESSION_KEY_PREFIX)
  );
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function safeCompareStrings(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const expected = Buffer.from(expectedHex, "hex");
    const actual = scryptSync(password, salt, 64);
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function verifyAdminCredentials(email: string, password: string): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  const expectedEmail = getAuthorizedEmail();
  const expectedHash = getAuthorizedPasswordHash();

  const emailMatches = safeCompareStrings(normalizedEmail, expectedEmail);
  const passwordMatches = verifyPassword(password, expectedHash);
  return emailMatches && passwordMatches;
}

export function getClientIp(req: Request): string {
  let candidate = req.ip || "";
  if (!candidate) {
    candidate = req.socket?.remoteAddress || "unknown";
  }
  if (candidate.startsWith("::ffff:")) {
    candidate = candidate.slice(7);
  }
  if (candidate === "::1") {
    candidate = "127.0.0.1";
  }
  return candidate || "unknown";
}

export function computeLockDurationMinutes(lockLevel: number): number {
  if (lockLevel <= 0) return 0;
  const exponent = Math.max(0, lockLevel - 1);
  return Math.min(LOCK_BASE_MINUTES * 2 ** exponent, MAX_LOCK_MINUTES);
}

export function applyFailedAttempt(
  current: IpLockRecord | null,
  now = Date.now(),
): { nextRecord: IpLockRecord; evaluation: LockoutEvaluation } {
  const record: IpLockRecord = current ?? {
    failedAttempts: 0,
    lockLevel: 0,
    lockedUntilMs: 0,
    lastAttemptAt: 0,
  };

  if (record.lockedUntilMs > now) {
    return {
      nextRecord: record,
      evaluation: {
        locked: true,
        lockLevel: record.lockLevel,
        lockDurationMinutes: computeLockDurationMinutes(record.lockLevel),
        lockedUntilMs: record.lockedUntilMs,
        retryAfterSeconds: Math.max(1, Math.ceil((record.lockedUntilMs - now) / 1000)),
        remainingAttemptsBeforeLock: 0,
      },
    };
  }

  if (record.lockLevel === 0) {
    const nextFails = record.failedAttempts + 1;
    if (nextFails < 2) {
      const nextRecord: IpLockRecord = {
        failedAttempts: nextFails,
        lockLevel: 0,
        lockedUntilMs: 0,
        lastAttemptAt: now,
      };
      return {
        nextRecord,
        evaluation: {
          locked: false,
          lockLevel: 0,
          lockDurationMinutes: 0,
          lockedUntilMs: 0,
          retryAfterSeconds: 0,
          remainingAttemptsBeforeLock: 2 - nextFails,
        },
      };
    }

    const durationMin = computeLockDurationMinutes(1);
    const lockedUntilMs = now + durationMin * 60 * 1000;
    const nextRecord: IpLockRecord = {
      failedAttempts: nextFails,
      lockLevel: 1,
      lockedUntilMs,
      lastAttemptAt: now,
    };
    return {
      nextRecord,
      evaluation: {
        locked: true,
        lockLevel: 1,
        lockDurationMinutes: durationMin,
        lockedUntilMs,
        retryAfterSeconds: durationMin * 60,
        remainingAttemptsBeforeLock: 0,
      },
    };
  }

  const nextLevel = record.lockLevel + 1;
  const durationMin = computeLockDurationMinutes(nextLevel);
  const lockedUntilMs = now + durationMin * 60 * 1000;
  const nextRecord: IpLockRecord = {
    failedAttempts: record.failedAttempts + 1,
    lockLevel: nextLevel,
    lockedUntilMs,
    lastAttemptAt: now,
  };
  return {
    nextRecord,
    evaluation: {
      locked: true,
      lockLevel: nextLevel,
      lockDurationMinutes: durationMin,
      lockedUntilMs,
      retryAfterSeconds: durationMin * 60,
      remainingAttemptsBeforeLock: 0,
    },
  };
}

export async function withIpLock<T>(ip: string, task: () => Promise<T>): Promise<T> {
  const ipKey = sha256Hex(ip);
  const prev = ipLocks.get(ipKey) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(task);
  ipLocks.set(ipKey, run);
  try {
    return await run;
  } finally {
    if (ipLocks.get(ipKey) === run) {
      ipLocks.delete(ipKey);
    }
  }
}

async function readLockRecord(ip: string): Promise<IpLockRecord | null> {
  const ipHash = sha256Hex(ip);
  const cached = lockoutCache.get(ipHash);
  if (cached) return cached;

  const key = `${LOCKOUT_KEY_PREFIX}${ipHash}`;
  const [row] = await db
    .select()
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, key));
  const val = row?.value as Partial<IpLockRecord> | undefined;
  if (
    val &&
    typeof val.failedAttempts === "number" &&
    typeof val.lockLevel === "number" &&
    typeof val.lockedUntilMs === "number"
  ) {
    const rec: IpLockRecord = {
      failedAttempts: val.failedAttempts,
      lockLevel: val.lockLevel,
      lockedUntilMs: val.lockedUntilMs,
      lastAttemptAt: typeof val.lastAttemptAt === "number" ? val.lastAttemptAt : 0,
    };
    lockoutCache.set(ipHash, rec);
    return rec;
  }
  return null;
}

async function writeLockRecord(ip: string, record: IpLockRecord): Promise<void> {
  const ipHash = sha256Hex(ip);
  const key = `${LOCKOUT_KEY_PREFIX}${ipHash}`;
  lockoutCache.set(ipHash, record);
  await db
    .insert(siteSettingsTable)
    .values({ key, value: record, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: siteSettingsTable.key,
      set: { value: record, updatedAt: new Date() },
    });
}

export async function clearIpLockRecord(ip: string): Promise<void> {
  const ipHash = sha256Hex(ip);
  const key = `${LOCKOUT_KEY_PREFIX}${ipHash}`;
  lockoutCache.delete(ipHash);
  await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, key));
}

export async function getActiveIpLockout(
  ip: string,
  now = Date.now(),
): Promise<LockoutEvaluation | null> {
  const record = await readLockRecord(ip);
  if (!record || record.lockedUntilMs <= now) {
    return null;
  }
  return {
    locked: true,
    lockLevel: record.lockLevel,
    lockDurationMinutes: computeLockDurationMinutes(record.lockLevel),
    lockedUntilMs: record.lockedUntilMs,
    retryAfterSeconds: Math.max(1, Math.ceil((record.lockedUntilMs - now) / 1000)),
    remainingAttemptsBeforeLock: 0,
  };
}

export async function recordIpFailure(
  ip: string,
  now = Date.now(),
): Promise<LockoutEvaluation> {
  const existing = await readLockRecord(ip);
  const { nextRecord, evaluation } = applyFailedAttempt(existing, now);
  await writeLockRecord(ip, nextRecord);
  return evaluation;
}

export async function createAdminSession(email: string): Promise<string> {
  const sid = randomBytes(32).toString("base64url");
  const sidHash = sha256Hex(sid);
  const now = Date.now();
  const session: StoredAdminSession = {
    email,
    createdAt: now,
    expiresAt: now + ADMIN_SESSION_TTL_MS,
  };
  sessionCache.set(sidHash, session);
  await db
    .insert(siteSettingsTable)
    .values({
      key: `${SESSION_KEY_PREFIX}${sidHash}`,
      value: session,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: siteSettingsTable.key,
      set: { value: session, updatedAt: new Date() },
    });
  return sid;
}

export async function validateAdminSession(
  sid: string | undefined,
): Promise<{ email: string } | null> {
  if (!sid || typeof sid !== "string" || sid.length < 20) return null;
  const sidHash = sha256Hex(sid);
  const now = Date.now();

  let session = sessionCache.get(sidHash);
  if (!session) {
    const [row] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, `${SESSION_KEY_PREFIX}${sidHash}`));
    const val = row?.value as Partial<StoredAdminSession> | undefined;
    if (
      val &&
      typeof val.email === "string" &&
      typeof val.expiresAt === "number"
    ) {
      session = {
        email: val.email,
        createdAt: typeof val.createdAt === "number" ? val.createdAt : now,
        expiresAt: val.expiresAt,
      };
      sessionCache.set(sidHash, session);
    }
  }

  if (!session) return null;
  if (session.expiresAt <= now) {
    await revokeAdminSession(sid);
    return null;
  }

  return { email: session.email };
}

export async function revokeAdminSession(sid: string | undefined): Promise<void> {
  if (!sid || typeof sid !== "string") return;
  const sidHash = sha256Hex(sid);
  sessionCache.delete(sidHash);
  await db
    .delete(siteSettingsTable)
    .where(eq(siteSettingsTable.key, `${SESSION_KEY_PREFIX}${sidHash}`));
}

export function extractSessionCookie(req: Request): string | undefined {
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (cookies && typeof cookies[ADMIN_SESSION_COOKIE] === "string") {
    return cookies[ADMIN_SESSION_COOKIE];
  }
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name === ADMIN_SESSION_COOKIE) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return undefined;
}

function isHttpsAdminRequest(req?: Request): boolean {
  if (!req) return true;
  if (req.secure) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  if (proto.split(",")[0]?.trim() === "https") return true;
  if (String(req.headers["x-forwarded-ssl"] || "").toLowerCase() === "on") return true;
  const originOrRef = String(req.headers.origin || req.headers.referer || "").toLowerCase();
  if (originOrRef.startsWith("https://")) return true;
  return Boolean(process.env.VERCEL);
}

export function setAdminSessionCookie(res: Response, sid: string, req?: Request): void {
  const maxAgeSec = Math.floor(ADMIN_SESSION_TTL_MS / 1000);
  const attrs = isHttpsAdminRequest(req)
    ? `Path=/api; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=None; Partitioned`
    : `Path=/api; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax`;
  res.append("Set-Cookie", `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(sid)}; ${attrs}`);
}

export function clearAdminSessionCookie(res: Response, req?: Request): void {
  const attrs = isHttpsAdminRequest(req)
    ? `Path=/api; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None; Partitioned`
    : `Path=/api; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax`;
  res.append("Set-Cookie", `${ADMIN_SESSION_COOKIE}=; ${attrs}`);
}

export function verifyCsrfProtection(req: Request, res: Response): boolean {
  const xrw = String(req.headers["x-requested-with"] || "").trim().toLowerCase();
  if (xrw !== "xmlhttprequest") {
    res.status(403).json({ error: "Forbidden" });
    return false;
  }

  const expectedHosts = new Set<string>();
  const forwardedHost = req.headers["x-forwarded-host"];
  if (typeof forwardedHost === "string" && forwardedHost.trim()) {
    for (const h of forwardedHost.split(",")) {
      const cleaned = h.trim().toLowerCase();
      if (cleaned) expectedHosts.add(cleaned);
    }
  }
  const host = req.headers.host;
  if (typeof host === "string" && host.trim()) {
    expectedHosts.add(host.trim().toLowerCase());
  }
  const rawOrigins = [
    process.env.FRONTEND_URL || "",
    process.env.APP_URL || "",
    process.env.API_PUBLIC_URL || "",
    process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "",
    process.env.VERCEL_BRANCH_URL ? `https://${process.env.VERCEL_BRANCH_URL}` : "",
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "",
  ]
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  for (const orig of rawOrigins) {
    try {
      expectedHosts.add(new URL(orig).host.toLowerCase());
    } catch {}
  }

  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.trim() && origin !== "null") {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (expectedHosts.size > 0 && !expectedHosts.has(originHost)) {
        res.status(403).json({ error: "Forbidden" });
        return false;
      }
    } catch {
      res.status(403).json({ error: "Forbidden" });
      return false;
    }
  } else if (origin === "null") {
    res.status(403).json({ error: "Forbidden" });
    return false;
  }

  return true;
}

export async function adminAuthMiddleware(
  req: Request & { adminEmail?: string },
  res: Response,
  next: NextFunction,
) {
  if (
    req.method === "POST" ||
    req.method === "PUT" ||
    req.method === "PATCH" ||
    req.method === "DELETE"
  ) {
    if (!verifyCsrfProtection(req, res)) {
      return;
    }
  }

  try {
    const sid = extractSessionCookie(req);
    const session = await validateAdminSession(sid);
    if (!session) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    req.adminEmail = session.email;
    next();
  } catch {
    res.status(401).json({ error: "Unauthorized" });
  }
}
