import { Router } from "express";
import { createHash, randomBytes } from "node:crypto";
import { db, pool, accessKeysTable, notificationsTable, siteSettingsTable } from "@workspace/db";
import { eq, and, or, isNull, gt, desc } from "drizzle-orm";
import { invalidateOwnTokenCache, getOwnPwTokensStatus } from "../lib/ownStreamResolver";
import {
  DEFAULT_VIDEO_RESOLVERS,
  invalidateVideoResolversCache,
  testSingleResolver,
  getStreamCacheStats,
  clearStreamCache,
} from "../lib/dynamicStreamResolver";
import { DEFAULT_PDF_RESOLVER_URL, invalidatePdfResolverCache } from "../lib/pdfResolver";
import {
  adminAuthMiddleware,
  clearAdminSessionCookie,
  clearIpLockRecord,
  createAdminSession,
  extractSessionCookie,
  getActiveIpLockout,
  getClientIp,
  isInternalAdminSettingKey,
  recordIpFailure,
  revokeAdminSession,
  setAdminSessionCookie,
  validateAdminSession,
  verifyAdminCredentials,
  verifyCsrfProtection,
  withIpLock,
} from "../lib/adminAuth";
import { invalidatePwMarcoUrlCache } from "./proxy";
import { broadcastSettingsUpdate, registerSettingsStreamClient } from "../lib/settingsSync";

const router = Router();
const AROLINKS_SOURCE = "arolinks";
const AROLINKS_LABEL = "Arolinks generated key";
const ACCESS_KEY_LENGTH = 18;

const PUBLIC_SETTING_KEYS = new Set([
  "maintenance",
  "access_gate",
  "infinite_practice_enabled",
  "video_download_enabled",
  "site_config",
  "video_proxy_url",
  "pw_api_url",
  "arolinks_validity",
]);

const ALLOWED_NOTIFICATION_TYPES = new Set(["info", "warning", "success", "error"]);

function hashAccessKey(key: string) {
  return createHash("sha256").update(key.trim().toUpperCase()).digest("hex");
}

function hashClaimToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function createAccessKey() {
  const raw = randomBytes(ACCESS_KEY_LENGTH).toString("base64url").toUpperCase();
  return `YS-${raw.slice(0, 6)}-${raw.slice(6, 12)}-${raw.slice(12, 18)}`;
}

function createClaimToken() {
  return randomBytes(32).toString("base64url");
}

export async function cleanupExpiredArolinkKeys() {
  const result = await pool.query(
    `DELETE FROM access_keys
     WHERE source = $1
       AND expires_at IS NOT NULL
       AND expires_at <= NOW()
     RETURNING id`,
    [AROLINKS_SOURCE],
  );
  return result.rowCount ?? 0;
}

router.post("/access/prepare", async (_req, res) => {
  try {
    const token = createClaimToken();
    await pool.query(
      `INSERT INTO access_claims (token_hash, expires_at)
       VALUES ($1, NOW() + INTERVAL '15 minutes')`,
      [hashClaimToken(token)],
    );
    res.json({ ok: true, token });
  } catch {
    res.status(500).json({ ok: false, error: "Unable to start key generation" });
  }
});

router.post("/access/claim", async (req, res) => {
  const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
  if (!token) {
    res.status(400).json({ ok: false, error: "Generation session required" });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const pending = await client.query(
      `SELECT id
       FROM access_claims
       WHERE token_hash = $1
         AND claimed_at IS NULL
         AND expires_at > NOW()
       FOR UPDATE`,
      [hashClaimToken(token)],
    );

    if (pending.rowCount === 0) {
      await client.query("ROLLBACK");
      res.status(410).json({ ok: false, error: "Generation session expired" });
      return;
    }

    const plainKey = createAccessKey();
    let validityHours = 24;
    const [setting] = await client
      .query(`SELECT value FROM site_settings WHERE key = 'arolinks_validity'`)
      .then((r) => r.rows);
    if (
      setting &&
      setting.value &&
      typeof setting.value.hours === "number" &&
      Number.isInteger(setting.value.hours) &&
      setting.value.hours > 0 &&
      setting.value.hours <= 720
    ) {
      validityHours = setting.value.hours;
    }

    const inserted = await client.query(
      `INSERT INTO access_keys (key_hash, label, source, active, expires_at)
       VALUES ($1, $2, $3, true, NOW() + ($4 * INTERVAL '1 hour'))
       RETURNING id`,
      [hashAccessKey(plainKey), AROLINKS_LABEL, AROLINKS_SOURCE, validityHours],
    );
    await client.query(
      `UPDATE access_claims SET claimed_at = NOW() WHERE id = $1`,
      [pending.rows[0].id],
    );
    await client.query("COMMIT");
    res.json({ ok: true, key: plainKey, keyId: inserted.rows[0].id });
  } catch {
    await client.query("ROLLBACK").catch(() => undefined);
    res.status(500).json({ ok: false, error: "Unable to generate access key" });
  } finally {
    client.release();
  }
});

async function isAccessGateEnabled() {
  const [setting] = await db
    .select()
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, "access_gate"));
  return setting?.value && typeof setting.value === "object" && "enabled" in setting.value
    ? Boolean((setting.value as { enabled?: unknown }).enabled)
    : false;
}

// ─── Notifications ───────────────────────────────────────────────

router.get("/settings-stream", (req, res) => {
  registerSettingsStreamClient(req, res);
});

router.get("/notifications", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const now = new Date();
    const rows = await db
      .select()
      .from(notificationsTable)
      .where(
        and(
          eq(notificationsTable.active, true),
          or(isNull(notificationsTable.expiresAt), gt(notificationsTable.expiresAt, now)),
        ),
      )
      .orderBy(notificationsTable.createdAt);
    res.json(rows);
  } catch (err) {
    req.log?.warn?.({ err }, "Failed to fetch notifications; returning empty list");
    res.json([]);
  }
});

router.get("/admin/notifications", adminAuthMiddleware, async (_req, res) => {
  try {
    const rows = await db
      .select()
      .from(notificationsTable)
      .orderBy(notificationsTable.createdAt);
    res.json(rows);
  } catch {
    res.status(500).json({ error: "Failed to fetch notifications" });
  }
});

router.post("/admin/notifications", adminAuthMiddleware, async (req, res) => {
  try {
    const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 200) : "";
    const message = typeof req.body?.message === "string" ? req.body.message.trim().slice(0, 2000) : "";
    const rawType = typeof req.body?.type === "string" ? req.body.type.trim().toLowerCase() : "info";
    const type = ALLOWED_NOTIFICATION_TYPES.has(rawType) ? rawType : "info";
    const link = typeof req.body?.link === "string" && req.body.link.trim() ? req.body.link.trim().slice(0, 500) : null;
    const linkLabel =
      typeof req.body?.linkLabel === "string" && req.body.linkLabel.trim()
        ? req.body.linkLabel.trim().slice(0, 120)
        : null;
    const expiresAtRaw = typeof req.body?.expiresAt === "string" ? req.body.expiresAt.trim() : "";

    if (!title || !message) {
      res.status(400).json({ error: "title and message required" });
      return;
    }

    let expiresAt: Date | null = null;
    if (expiresAtRaw) {
      const parsed = new Date(expiresAtRaw);
      if (!Number.isNaN(parsed.getTime())) {
        expiresAt = parsed;
      }
    }

    const [row] = await db
      .insert(notificationsTable)
      .values({
        title,
        message,
        type,
        link,
        linkLabel,
        expiresAt,
        active: true,
      })
      .returning();
    broadcastSettingsUpdate({ scope: "notifications" });
    res.json(row);
  } catch {
    res.status(500).json({ error: "Failed to create notification" });
  }
});

router.patch("/admin/notifications/:id", adminAuthMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid notification ID" });
      return;
    }
    const active = Boolean(req.body?.active);
    const [row] = await db
      .update(notificationsTable)
      .set({ active })
      .where(eq(notificationsTable.id, id))
      .returning();
    if (!row) {
      res.status(404).json({ error: "Notification not found" });
      return;
    }
    broadcastSettingsUpdate({ scope: "notifications" });
    res.json(row);
  } catch {
    res.status(500).json({ error: "Failed to update notification" });
  }
});

router.delete("/admin/notifications/:id", adminAuthMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid notification ID" });
      return;
    }
    await db.delete(notificationsTable).where(eq(notificationsTable.id, id));
    broadcastSettingsUpdate({ scope: "notifications" });
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: "Failed to delete notification" });
  }
});

// ─── Site Settings ───────────────────────────────────────────────

router.get("/settings/:key", async (req, res) => {
  const key = String(req.params.key || "").trim();
  if (!PUBLIC_SETTING_KEYS.has(key)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  try {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const [row] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, key));
    res.json(row ?? null);
  } catch (err) {
    req.log?.warn?.({ err, key }, "Failed to fetch setting; returning null");
    res.json(null);
  }
});

router.post("/access/verify", async (req, res) => {
  try {
    await cleanupExpiredArolinkKeys();

    if (!(await isAccessGateEnabled())) {
      res.json({ ok: true, bypass: true });
      return;
    }

    const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    const claimToken = typeof req.body?.claimToken === "string" ? req.body.claimToken.trim() : "";
    if (!key) {
      res.status(400).json({ ok: false, error: "Access key required" });
      return;
    }

    const [row] = await db
      .select({ id: accessKeysTable.id })
      .from(accessKeysTable)
      .where(
        and(
          eq(accessKeysTable.keyHash, hashAccessKey(key)),
          eq(accessKeysTable.active, true),
          or(isNull(accessKeysTable.expiresAt), gt(accessKeysTable.expiresAt, new Date())),
        ),
      );

    if (!row) {
      res.status(401).json({ ok: false, error: "Invalid or revoked access key" });
      return;
    }

    const [fullRow] = await db
      .select({
        id: accessKeysTable.id,
        claimTokenHash: accessKeysTable.claimTokenHash,
      })
      .from(accessKeysTable)
      .where(and(eq(accessKeysTable.id, row.id), eq(accessKeysTable.active, true)));

    if (!fullRow) {
      res.status(401).json({ ok: false, error: "Invalid or revoked access key" });
      return;
    }

    if (fullRow.claimTokenHash) {
      if (!claimToken || hashClaimToken(claimToken) !== fullRow.claimTokenHash) {
        res.status(409).json({
          ok: false,
          error: "This key is already assigned to another browser or device",
        });
        return;
      }

      await db
        .update(accessKeysTable)
        .set({ lastUsedAt: new Date() })
        .where(eq(accessKeysTable.id, fullRow.id));
      res.json({ ok: true });
      return;
    }

    const newClaimToken = createClaimToken();
    const [claimed] = await db
      .update(accessKeysTable)
      .set({
        claimTokenHash: hashClaimToken(newClaimToken),
        claimedAt: new Date(),
        lastUsedAt: new Date(),
      })
      .where(
        and(
          eq(accessKeysTable.id, fullRow.id),
          eq(accessKeysTable.active, true),
          isNull(accessKeysTable.claimTokenHash),
        ),
      )
      .returning({ id: accessKeysTable.id });

    if (!claimed) {
      res.status(409).json({
        ok: false,
        error: "This key was just assigned to another browser or device",
      });
      return;
    }

    res.json({ ok: true, claimToken: newClaimToken });
  } catch {
    res.status(500).json({ ok: false, error: "Unable to verify access key" });
  }
});

router.get("/admin/settings", adminAuthMiddleware, async (_req, res) => {
  try {
    const rows = await db.select().from(siteSettingsTable);
    const filtered = rows.filter((r) => !isInternalAdminSettingKey(r.key));
    res.json(filtered);
  } catch {
    res.status(500).json({ error: "Failed to fetch settings" });
  }
});

router.get("/admin/access-keys", adminAuthMiddleware, async (_req, res) => {
  try {
    await cleanupExpiredArolinkKeys();
    const rows = await db
      .select({
        id: accessKeysTable.id,
        label: accessKeysTable.label,
        source: accessKeysTable.source,
        active: accessKeysTable.active,
        createdAt: accessKeysTable.createdAt,
        expiresAt: accessKeysTable.expiresAt,
        claimedAt: accessKeysTable.claimedAt,
        lastUsedAt: accessKeysTable.lastUsedAt,
      })
      .from(accessKeysTable)
      .orderBy(desc(accessKeysTable.createdAt));
    res.json(rows);
  } catch {
    res.status(500).json({ error: "Failed to fetch access keys" });
  }
});

router.post("/admin/access-keys", adminAuthMiddleware, async (req, res) => {
  try {
    const plainKey = createAccessKey();
    const label = typeof req.body?.label === "string" ? req.body.label.trim().slice(0, 80) : null;
    const [row] = await db
      .insert(accessKeysTable)
      .values({ keyHash: hashAccessKey(plainKey), label: label || null, active: true })
      .returning({
        id: accessKeysTable.id,
        label: accessKeysTable.label,
        source: accessKeysTable.source,
        active: accessKeysTable.active,
        createdAt: accessKeysTable.createdAt,
        expiresAt: accessKeysTable.expiresAt,
      });
    res.json({ ...row, key: plainKey });
  } catch {
    res.status(500).json({ error: "Failed to generate access key" });
  }
});

router.patch("/admin/access-keys/:id", adminAuthMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid access key ID" });
      return;
    }
    const active = Boolean(req.body?.active);
    const [row] = await db
      .update(accessKeysTable)
      .set({ active })
      .where(eq(accessKeysTable.id, id))
      .returning({ id: accessKeysTable.id, active: accessKeysTable.active });
    if (!row) {
      res.status(404).json({ error: "Access key not found" });
      return;
    }
    res.json(row);
  } catch {
    res.status(500).json({ error: "Failed to update access key" });
  }
});

router.delete("/admin/access-keys/:id", adminAuthMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid access key ID" });
      return;
    }
    const deleted = await db
      .delete(accessKeysTable)
      .where(eq(accessKeysTable.id, id))
      .returning({ id: accessKeysTable.id });
    if (!deleted.length) {
      res.status(404).json({ error: "Access key not found" });
      return;
    }
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: "Failed to permanently delete access key" });
  }
});

router.get("/admin/pw-tokens/status", adminAuthMiddleware, async (_req, res) => {
  try {
    const status = await getOwnPwTokensStatus();
    res.json({ tokens: status });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || "Failed to verify tokens" });
  }
});

router.put("/admin/settings/:key", adminAuthMiddleware, async (req, res) => {
  const key = String(req.params.key || "").trim();
  if (!key || key.length > 100 || isInternalAdminSettingKey(key) || key.startsWith("secret_")) {
    res.status(403).json({ error: "Forbidden setting key" });
    return;
  }
  if (!req.body || !("value" in req.body)) {
    res.status(400).json({ error: "Setting value is required" });
    return;
  }
  try {
    const { value } = req.body;
    const [row] = await db
      .insert(siteSettingsTable)
      .values({ key, value, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: siteSettingsTable.key,
        set: { value, updatedAt: new Date() },
      })
      .returning();
    if (key === "pw_auth_tokens") {
      invalidateOwnTokenCache();
    } else if (key === "video_resolvers") {
      invalidateVideoResolversCache();
    } else if (key === "pdf_resolver_url") {
      invalidatePdfResolverCache();
    } else if (key === "pwmarco_url") {
      invalidatePwMarcoUrlCache();
    }
    broadcastSettingsUpdate({ scope: "settings", key });
    res.json(row);
  } catch {
    res.status(500).json({ error: "Failed to update setting" });
  }
});

// ─── Dynamic Stream & PDF Resolvers (Admin) ───────────────────────

router.get("/admin/resolvers/defaults", adminAuthMiddleware, (_req, res) => {
  res.json({
    videoResolvers: DEFAULT_VIDEO_RESOLVERS,
    pdfResolverUrl: DEFAULT_PDF_RESOLVER_URL,
  });
});

router.post("/admin/resolvers/test", adminAuthMiddleware, async (req, res) => {
  try {
    const { urlTemplate, batchId, subjectId, childId, urlPath, keyIdPath, keyPath, name } =
      req.body ?? {};
    if (!urlTemplate || typeof urlTemplate !== "string") {
      res.status(400).json({ error: "urlTemplate is required" });
      return;
    }
    const result = await testSingleResolver(
      { urlTemplate, name: name || "Test API", urlPath, keyIdPath, keyPath },
      {
        batchId: String(batchId || "698ad3519549b300a5e1cc6a"),
        subjectId: String(subjectId || "69b5698ee506a608ee297ed1"),
        childId: String(childId || "6aeed100120614f234bc395a"),
      },
    );
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err?.message || "Test failed" });
  }
});

router.get("/admin/resolvers/cache", adminAuthMiddleware, (_req, res) => {
  res.json(getStreamCacheStats());
});

router.post("/admin/resolvers/cache/clear", adminAuthMiddleware, (_req, res) => {
  const cleared = clearStreamCache();
  res.json({ cleared });
});

// ─── Admin Session & Protected Login ──────────────────────────────

router.get("/admin/session", async (req, res) => {
  try {
    const clientIp = getClientIp(req);
    const activeLock = await getActiveIpLockout(clientIp);
    const sid = extractSessionCookie(req);
    const session = await validateAdminSession(sid);

    if (session && !activeLock) {
      res.json({
        authenticated: true,
        email: session.email,
        locked: false,
      });
      return;
    }

    if (activeLock) {
      res.setHeader("Retry-After", String(activeLock.retryAfterSeconds));
      res.status(401).json({
        authenticated: false,
        locked: true,
        lockDurationMinutes: activeLock.lockDurationMinutes,
        retryAfterSeconds: activeLock.retryAfterSeconds,
        lockedUntil: activeLock.lockedUntilMs,
      });
      return;
    }

    res.status(401).json({
      authenticated: false,
      locked: false,
    });
  } catch {
    res.status(401).json({ authenticated: false, locked: false });
  }
});

router.post("/admin/login", async (req, res) => {
  if (!verifyCsrfProtection(req, res)) {
    return;
  }

  const clientIp = getClientIp(req);

  try {
    const result = await withIpLock(clientIp, async () => {
      const activeLock = await getActiveIpLockout(clientIp);
      if (activeLock) {
        return { kind: "locked" as const, lock: activeLock };
      }

      const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";

      if (
        email &&
        password &&
        email.length <= 200 &&
        password.length <= 256 &&
        verifyAdminCredentials(email, password)
      ) {
        await clearIpLockRecord(clientIp);
        const normalizedEmail = email.toLowerCase();
        const sid = await createAdminSession(normalizedEmail);
        return { kind: "success" as const, email: normalizedEmail, sid };
      }

      const evaluation = await recordIpFailure(clientIp);
      return { kind: "failed" as const, evaluation };
    });

    if (result.kind === "locked") {
      res.setHeader("Retry-After", String(result.lock.retryAfterSeconds));
      res.status(429).json({
        ok: false,
        locked: true,
        lockDurationMinutes: result.lock.lockDurationMinutes,
        retryAfterSeconds: result.lock.retryAfterSeconds,
        lockedUntil: result.lock.lockedUntilMs,
        error: `Too many failed login attempts. Try again in ${result.lock.lockDurationMinutes} minute${result.lock.lockDurationMinutes === 1 ? "" : "s"}.`,
      });
      return;
    }

    if (result.kind === "success") {
      setAdminSessionCookie(res, result.sid, req);
      res.json({
        ok: true,
        email: result.email,
      });
      return;
    }

    if (result.evaluation.locked) {
      res.setHeader("Retry-After", String(result.evaluation.retryAfterSeconds));
      res.status(429).json({
        ok: false,
        locked: true,
        lockDurationMinutes: result.evaluation.lockDurationMinutes,
        retryAfterSeconds: result.evaluation.retryAfterSeconds,
        lockedUntil: result.evaluation.lockedUntilMs,
        error: `Too many failed login attempts. Login locked for ${result.evaluation.lockDurationMinutes} minutes.`,
      });
      return;
    }

    res.status(401).json({
      ok: false,
      locked: false,
      remainingAttempts: result.evaluation.remainingAttemptsBeforeLock,
      error: `Invalid Gmail or password. ${result.evaluation.remainingAttemptsBeforeLock} attempt remaining before temporary lockout.`,
    });
  } catch {
    res.status(500).json({ ok: false, error: "Authentication failed" });
  }
});

router.post("/admin/logout", async (req, res) => {
  if (!verifyCsrfProtection(req, res)) {
    return;
  }

  try {
    const sid = extractSessionCookie(req);
    await revokeAdminSession(sid);
    clearAdminSessionCookie(res, req);
    res.json({ ok: true });
  } catch {
    clearAdminSessionCookie(res, req);
    res.json({ ok: true });
  }
});

export default router;
