import crypto from "node:crypto";
import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

export interface VideoResolverConfig {
  id: string;
  name: string;
  urlTemplate: string;
  enabled: boolean;
  urlPath?: string;
  keyIdPath?: string;
  keyPath?: string;
}

export interface DynamicResolvedStream {
  url: string;
  clearKeys: Record<string, string> | null;
  format: "dash" | "hls";
  title: string;
  source: string;
  expiresAt: number;
  signatureExpireAt?: number;
  expiresInMs?: number;
  refreshInMs?: number;
  raw: any;
}

export const DEFAULT_VIDEO_RESOLVERS: VideoResolverConfig[] = [
  {
    id: "peedablu-video",
    name: "Peedablu Video (findKey)",
    urlTemplate:
      "https://peedablu.com/video.php?batchId={batchId}&subjectId={subjectId}&findKey={childId}",
    enabled: true,
  },
  {
    id: "peedablu-play",
    name: "Peedablu Play (Fallback)",
    urlTemplate:
      "https://peedablu.com/play.php?batchId={batchId}&subjectId={subjectId}&childId={childId}",
    enabled: true,
  },
];

let cachedResolvers: VideoResolverConfig[] = DEFAULT_VIDEO_RESOLVERS;
let cachedResolversAt = 0;
const RESOLVERS_TTL_MS = 30_000;

const RESOLVED_STREAM_CACHE = new Map<string, DynamicResolvedStream>();
const LAST_RESOLVER_BY_KEY = new Map<string, string>();
const KNOWN_CLEARKEY_CACHE = new Map<string, Record<string, string>>();
const SHORT_SIGNED_TTL_MS = 90_000;
const UNSIGNED_STREAM_TTL_MS = 10 * 60_000;

export function rememberClearKeys(
  id: string,
  clearKeys: Record<string, string> | null | undefined
): void {
  if (!id || !clearKeys || typeof clearKeys !== "object" || Object.keys(clearKeys).length === 0) {
    return;
  }
  if (KNOWN_CLEARKEY_CACHE.size > 500) {
    const oldest = KNOWN_CLEARKEY_CACHE.keys().next().value;
    if (oldest) KNOWN_CLEARKEY_CACHE.delete(oldest);
  }
  KNOWN_CLEARKEY_CACHE.set(id, clearKeys);
}

export function getKnownClearKeys(id: string): Record<string, string> | null {
  return id ? (KNOWN_CLEARKEY_CACHE.get(id) ?? null) : null;
}

export function invalidateVideoResolversCache(): void {
  cachedResolversAt = 0;
}

export function getStreamCacheStats(): {
  total: number;
  active: number;
  entries: Array<{ key: string; source: string; format: string; expiresInSec: number }>;
} {
  const now = Date.now();
  const entries: Array<{ key: string; source: string; format: string; expiresInSec: number }> = [];
  for (const [k, v] of RESOLVED_STREAM_CACHE.entries()) {
    if (v.expiresAt <= now) {
      RESOLVED_STREAM_CACHE.delete(k);
    } else {
      entries.push({
        key: k,
        source: v.source,
        format: v.format,
        expiresInSec: Math.round((v.expiresAt - now) / 1000),
      });
    }
  }
  return {
    total: entries.length,
    active: entries.length,
    entries: entries.slice(0, 50),
  };
}

export function clearStreamCache(): number {
  const count = RESOLVED_STREAM_CACHE.size;
  RESOLVED_STREAM_CACHE.clear();
  return count;
}

function normalizeResolverList(raw: unknown): VideoResolverConfig[] {
  if (!Array.isArray(raw)) return DEFAULT_VIDEO_RESOLVERS;
  const out: VideoResolverConfig[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as any;
    const urlTemplate = typeof item?.urlTemplate === "string" ? item.urlTemplate.trim() : "";
    if (!urlTemplate || !/^https?:\/\//i.test(urlTemplate)) continue;
    out.push({
      id: String(item?.id || `resolver-${i + 1}`),
      name: String(item?.name || `API ${i + 1}`).trim(),
      urlTemplate,
      enabled: item?.enabled !== false,
      ...(typeof item?.urlPath === "string" && item.urlPath.trim() ? { urlPath: item.urlPath.trim() } : {}),
      ...(typeof item?.keyIdPath === "string" && item.keyIdPath.trim() ? { keyIdPath: item.keyIdPath.trim() } : {}),
      ...(typeof item?.keyPath === "string" && item.keyPath.trim() ? { keyPath: item.keyPath.trim() } : {}),
    });
  }
  return out.length > 0 ? out : DEFAULT_VIDEO_RESOLVERS;
}

export async function getVideoResolvers(): Promise<VideoResolverConfig[]> {
  const now = Date.now();
  if (now - cachedResolversAt < RESOLVERS_TTL_MS) {
    return cachedResolvers;
  }
  try {
    const [row] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "video_resolvers"));
    cachedResolvers = normalizeResolverList(row?.value);
  } catch {
    cachedResolvers = DEFAULT_VIDEO_RESOLVERS;
  }
  cachedResolversAt = now;
  return cachedResolvers;
}

function decodeBase64UrlNode(e: string): Buffer {
  const normalized = e.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((e.length + 3) % 4);
  return Buffer.from(normalized, "base64");
}

export function decryptPwMarcoV2Node(e: { n?: string; i?: string; d?: string }): any {
  if (!e?.n || !e?.i || !e?.d) return null;
  const t = decodeBase64UrlNode(e.n);
  const salt = Buffer.from("pwm-env-7c1e", "utf-8");
  const arr = Buffer.concat([t, salt]);
  const hash = crypto.createHash("sha256").update(arr).digest();

  const iv = decodeBase64UrlNode(e.i);
  const cipherWithTag = decodeBase64UrlNode(e.d);
  const tagLength = 16;
  if (cipherWithTag.length < tagLength) return null;

  const cipherText = cipherWithTag.subarray(0, cipherWithTag.length - tagLength);
  const authTag = cipherWithTag.subarray(cipherWithTag.length - tagLength);

  const decipher = crypto.createDecipheriv("aes-256-gcm", hash, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(cipherText), decipher.final()]);
  return JSON.parse(decrypted.toString("utf-8"));
}

export function decodePwMarcoV1Node(e: string): any {
  if (!e || typeof e !== "string") return null;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const dotIdx = e.indexOf(".");
  if (dotIdx < 0) return null;
  const salt = e.slice(0, dotIdx);
  const b64 = e.slice(dotIdx + 1).replace(/[^A-Za-z0-9+/]/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < b64.length; i += 4) {
    const n = alphabet.indexOf(b64[i]);
    const o = alphabet.indexOf(b64[i + 1]);
    const a = alphabet.indexOf(b64[i + 2]);
    const c = alphabet.indexOf(b64[i + 3]);
    bytes.push((n << 2) | (o >> 4));
    if (a >= 0) bytes.push(((15 & o) << 4) | (a >> 2));
    if (c >= 0) bytes.push(((3 & a) << 6) | c);
  }
  bytes.reverse();
  let h = 0x811c9dc5;
  const keyStr = "p9Wm4rc0::sEaLv1" + salt;
  for (let i = 0; i < keyStr.length; i++) {
    h ^= keyStr.charCodeAt(i);
    h = Math.imul(h, 0x1000193) >>> 0;
  }
  let x = h || 0x9e3779b9;
  const out = Buffer.alloc(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = (bytes[i] ^ (255 & (x >>>= 0))) & 255;
  }
  return JSON.parse(out.toString("utf-8"));
}

function getByDotPath(obj: any, dotPath?: string): any {
  if (!obj || !dotPath) return undefined;
  const parts = dotPath.split(".").map((p) => p.trim()).filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

export function fillUrlTemplate(
  template: string,
  ctx: {
    batchId: string;
    subjectId: string;
    childId: string;
    lectureId?: string;
    scheduleId?: string;
    topicId?: string;
  }
): string {
  const vars: Record<string, string> = {
    batchId: ctx.batchId || "",
    subjectId: ctx.subjectId || "",
    childId: ctx.childId || "",
    lectureId: ctx.lectureId || ctx.childId || "",
    scheduleId: ctx.scheduleId || ctx.childId || "",
    topicId: ctx.topicId || ctx.childId || "",
    findKey: ctx.childId || "",
  };
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key) =>
    encodeURIComponent(vars[key] ?? "")
  );
}

export function parseUniversalStreamPayload(
  rawInput: any,
  originUrl: string,
  resolver?: Partial<VideoResolverConfig>
): DynamicResolvedStream | null {
  let decoded = rawInput;

  if (decoded && typeof decoded === "object" && decoded.n && decoded.i && decoded.d) {
    try {
      decoded = decryptPwMarcoV2Node(decoded);
    } catch {
      return null;
    }
  } else if (decoded && typeof decoded === "object" && decoded.v === "1" && typeof decoded.d === "string") {
    try {
      decoded = decodePwMarcoV1Node(decoded.d);
    } catch {
      return null;
    }
  }

  if (!decoded || typeof decoded !== "object" || decoded.success === false) {
    return null;
  }

  const inner = decoded.data ?? decoded;

  let streamUrl = "";
  if (resolver?.urlPath) {
    const customVal = getByDotPath(decoded, resolver.urlPath);
    if (typeof customVal === "string") streamUrl = customVal.trim();
  }

  if (!streamUrl) {
    const candidates = [
      inner?.directUrl,
      inner?.signedUrl,
      decoded?.directUrl,
      decoded?.signedUrl,
      inner?.video_url,
      decoded?.video_url,
      inner?.streamUrl,
      decoded?.streamUrl,
      inner?.mpd_url,
      inner?.m3u8_url,
      inner?.hls_url,
      inner?.url,
      decoded?.url,
      decoded?.src,
      inner?.src,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim().length > 4) {
        streamUrl = c.trim();
        break;
      }
    }
  }

  if (!streamUrl) return null;

  if (streamUrl.startsWith("/")) {
    try {
      streamUrl = `${new URL(originUrl).origin}${streamUrl}`;
    } catch {
      // keep as-is
    }
  }

  // Strip asmultiverse.site/cdn/ or studybeepro.site/ wrappers so CloudFront URLs are fetched directly
  const cdnMatch = streamUrl.match(
    /^https?:\/\/(?:[^/]*asmultiverse\.site\/cdn|[^/]*studybeepro\.site)\/((?:[^/]+\.)?(?:cloudfront\.net|pw\.live)\/.+)$/i
  );
  if (cdnMatch?.[1]) {
    streamUrl = `https://${cdnMatch[1]}`;
  }

  let clearKeys: Record<string, string> | null = null;
  if (resolver?.keyIdPath && resolver?.keyPath) {
    const kid = getByDotPath(decoded, resolver.keyIdPath);
    const key = getByDotPath(decoded, resolver.keyPath);
    if (typeof kid === "string" && typeof key === "string" && kid && key) {
      clearKeys = { [kid]: key };
    }
  }

  if (!clearKeys) {
    const rawCk = inner?.clearKeys || decoded?.clearKeys;
    if (rawCk && typeof rawCk === "object" && Object.keys(rawCk).length > 0) {
      clearKeys = rawCk;
    } else {
      const kid = inner?.key_id || decoded?.key_id || inner?.kid || decoded?.kid;
      const key = inner?.key || decoded?.key;
      if (typeof kid === "string" && typeof key === "string" && kid && key) {
        clearKeys = { [kid]: key };
      }
    }
  }

  const container = String(
    inner?.videoContainer || inner?.video_container || inner?.format || decoded?.videoContainer || decoded?.format || ""
  ).toLowerCase();
  const isDash = container === "dash" || streamUrl.toLowerCase().includes(".mpd");

  const now = Date.now();
  const serverNowRaw = Number(inner?.serverNow || decoded?.serverNow || 0);
  const clockSkewMs =
    Number.isFinite(serverNowRaw) && serverNowRaw > 1_000_000_000_000
      ? now - serverNowRaw
      : 0;

  let sigExpRaw = Number(inner?.signatureExpireAt || decoded?.signatureExpireAt || 0);
  if (Number.isFinite(sigExpRaw) && sigExpRaw > 1_000_000_000 && sigExpRaw < 1_000_000_000_000) {
    sigExpRaw *= 1000;
  }
  if (!Number.isFinite(sigExpRaw) || sigExpRaw <= 0) {
    const rawIso = inner?.expiresAt ?? decoded?.expiresAt;
    if (typeof rawIso === "number" && Number.isFinite(rawIso) && rawIso > 1_000_000_000) {
      sigExpRaw = rawIso < 1_000_000_000_000 ? rawIso * 1000 : rawIso;
    } else if (typeof rawIso === "string" && rawIso) {
      const asNum = Number(rawIso);
      if (Number.isFinite(asNum) && asNum > 1_000_000_000) {
        sigExpRaw = asNum < 1_000_000_000_000 ? asNum * 1000 : asNum;
      } else {
        const parsedMs = Date.parse(rawIso);
        if (Number.isFinite(parsedMs) && parsedMs > 0) sigExpRaw = parsedMs;
      }
    }
  }

  let cfExpireMs: number | null = null;
  try {
    const u = new URL(streamUrl);
    const expSec = Number(u.searchParams.get("Expires"));
    if (Number.isFinite(expSec) && expSec > 1_000_000_000) {
      cfExpireMs = expSec < 1e12 ? expSec * 1000 : expSec;
    } else {
      const policyRaw = u.searchParams.get("Policy");
      if (policyRaw) {
        const b64 = policyRaw.replace(/-/g, "+").replace(/~/g, "/").replace(/_/g, "=");
        const policyObj = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
        const epochSec = Number(policyObj?.Statement?.[0]?.Condition?.DateLessThan?.["AWS:EpochTime"]);
        if (Number.isFinite(epochSec) && epochSec > 1_000_000_000) {
          cfExpireMs = epochSec < 1e12 ? epochSec * 1000 : epochSec;
        }
      }
    }
  } catch {
    // Ignore malformed URL or Policy
  }

  const adjustedSigExp =
    Number.isFinite(sigExpRaw) && sigExpRaw > 1_000_000_000_000
      ? sigExpRaw + clockSkewMs
      : 0;
  const effectiveExpireAt =
    adjustedSigExp > 0 && cfExpireMs
      ? Math.min(adjustedSigExp, cfExpireMs)
      : adjustedSigExp || cfExpireMs || 0;

  const isSignedUrl =
    streamUrl.includes("Signature=") ||
    streamUrl.includes("Policy=") ||
    streamUrl.includes("Expires=") ||
    streamUrl.includes("pwmarco") ||
    streamUrl.includes("/recorded-stream/");

  const expiresInMs =
    effectiveExpireAt > now
      ? effectiveExpireAt - now
      : isSignedUrl
        ? SHORT_SIGNED_TTL_MS
        : UNSIGNED_STREAM_TTL_MS;

  let rawRefreshAt = Number(inner?.signatureRefreshAt || decoded?.signatureRefreshAt || inner?.refreshAt || decoded?.refreshAt || 0);
  if (Number.isFinite(rawRefreshAt) && rawRefreshAt > 1_000_000_000 && rawRefreshAt < 1_000_000_000_000) {
    rawRefreshAt *= 1000;
  }
  const adjustedRefreshAt =
    Number.isFinite(rawRefreshAt) && rawRefreshAt > 1_000_000_000_000
      ? rawRefreshAt + clockSkewMs
      : 0;

  let refreshInMs: number;
  if (adjustedRefreshAt > now + 5_000 && adjustedRefreshAt + 2_500 < now + expiresInMs - 10_000) {
    refreshInMs = (adjustedRefreshAt - now) + 2_500;
  } else if (expiresInMs <= 5 * 60_000) {
    refreshInMs = Math.max(8_000, Math.min(92_000, expiresInMs - 28_000));
  } else {
    refreshInMs = Math.max(60_000, expiresInMs - 60_000);
  }

  // Keep server-side cache strictly shorter than the CloudFront signature lifetime
  // so stale/expiring URLs are never re-served across retries.
  const cacheTtlMs =
    effectiveExpireAt > now
      ? Math.max(0, Math.min(refreshInMs, expiresInMs - 30_000))
      : isSignedUrl
        ? 45_000
        : UNSIGNED_STREAM_TTL_MS;

  return {
    url: streamUrl,
    clearKeys,
    format: isDash ? "dash" : "hls",
    title: String(inner?.topic || inner?.title || decoded?.topic || decoded?.title || "Lecture"),
    source: resolver?.name || "dynamic-resolver",
    expiresAt: now + cacheTtlMs,
    signatureExpireAt: now + expiresInMs,
    expiresInMs,
    refreshInMs,
    raw: decoded,
  };
}

export async function testSingleResolver(
  resolver: Partial<VideoResolverConfig> & { urlTemplate: string },
  ctx: { batchId: string; subjectId: string; childId: string }
): Promise<{
  ok: boolean;
  elapsedMs: number;
  targetUrl: string;
  httpStatus?: number;
  resolved?: Omit<DynamicResolvedStream, "raw">;
  error?: string;
  rawPreview?: string;
}> {
  const targetUrl = fillUrlTemplate(resolver.urlTemplate, ctx);
  const start = Date.now();
  try {
    const res = await fetch(targetUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        Accept: "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(26000),
    });
    const text = await res.text();
    const elapsedMs = Date.now() - start;
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      return {
        ok: false,
        elapsedMs,
        targetUrl,
        httpStatus: res.status,
        error: `Non-JSON response (HTTP ${res.status})`,
        rawPreview: text.slice(0, 300),
      };
    }

    const parsed = parseUniversalStreamPayload(json, targetUrl, resolver);
    if (parsed) {
      const { raw: _raw, ...rest } = parsed;
      return {
        ok: true,
        elapsedMs,
        targetUrl,
        httpStatus: res.status,
        resolved: rest,
      };
    }

    return {
      ok: false,
      elapsedMs,
      targetUrl,
      httpStatus: res.status,
      error: json?.error || json?.message || `Could not extract stream URL (HTTP ${res.status})`,
      rawPreview: text.slice(0, 300),
    };
  } catch (err: any) {
    return {
      ok: false,
      elapsedMs: Date.now() - start,
      targetUrl,
      error: err?.message || String(err),
    };
  }
}

export async function resolveWithDynamicResolvers(ctx: {
  batchId: string;
  subjectId: string;
  childId: string;
  lectureId?: string;
  scheduleId?: string;
  topicId?: string;
  forceRefresh?: boolean;
}): Promise<DynamicResolvedStream | null> {
  if (!ctx.batchId || !ctx.childId) return null;

  const cacheKey = `${ctx.batchId}:${ctx.childId}`;
  if (ctx.forceRefresh) {
    RESOLVED_STREAM_CACHE.delete(cacheKey);
  } else {
    const cached = RESOLVED_STREAM_CACHE.get(cacheKey);
    const hasValidCachedKeys =
      cached?.format !== "dash" ||
      Boolean(cached.clearKeys && Object.keys(cached.clearKeys).length > 0) ||
      Boolean(getKnownClearKeys(ctx.childId));
    const hasFreshSignature =
      !cached?.signatureExpireAt || cached.signatureExpireAt > Date.now() + 25_000;
    if (cached && cached.expiresAt > Date.now() + 5_000 && hasValidCachedKeys && hasFreshSignature) {
      const now = Date.now();
      const remainingMs = cached.signatureExpireAt ? Math.max(0, cached.signatureExpireAt - now) : cached.expiresInMs;
      const effectiveClearKeys =
        cached.clearKeys && Object.keys(cached.clearKeys).length > 0
          ? cached.clearKeys
          : getKnownClearKeys(ctx.childId);
      return {
        ...cached,
        clearKeys: effectiveClearKeys,
        expiresInMs: remainingMs,
        refreshInMs:
          remainingMs !== undefined
            ? Math.max(10_000, Math.min(90_000, remainingMs - 30_000))
            : cached.refreshInMs,
      };
    }
    if (cached) {
      RESOLVED_STREAM_CACHE.delete(cacheKey);
    }
  }

  const resolvers = (await getVideoResolvers()).filter((r) => r.enabled);
  if (resolvers.length === 0) return null;

  const perResolverTimeoutMs = ctx.forceRefresh ? 6_500 : 6_500;

  const verifyExternalProxyHost = async (streamUrl: string): Promise<void> => {
    const low = streamUrl.toLowerCase();
    if (!low.includes("streamvideo.co.in") && !low.includes("stream.testuk.org")) return;
    try {
      const probe = await fetch(streamUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
          Range: "bytes=0-63",
          Referer: "https://peedablu.com/",
          Origin: "https://peedablu.com",
          Accept: "*/*",
        },
        signal: AbortSignal.timeout(1800),
      });
      const ct = (probe.headers.get("content-type") || "").toLowerCase();
      if (!probe.ok || probe.status === 403 || ct.includes("text/html")) {
        throw new Error(`Blocked proxy stream (${probe.status})`);
      }
    } catch (err: any) {
      throw new Error(err?.message || "Blocked proxy stream");
    }
  };

  const tryResolver = async (resolver: VideoResolverConfig): Promise<DynamicResolvedStream> => {
    const targetUrl = fillUrlTemplate(resolver.urlTemplate, ctx);
    const res = await fetch(targetUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        Accept: "application/json, text/plain, */*",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(perResolverTimeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data: any = await res.json().catch(() => null);
    const parsed = parseUniversalStreamPayload(data, targetUrl, resolver);
    if (!parsed) throw new Error("Unparseable stream response");
    await verifyExternalProxyHost(parsed.url);
    if (parsed.clearKeys && Object.keys(parsed.clearKeys).length > 0) {
      rememberClearKeys(ctx.childId, parsed.clearKeys);
    } else if (parsed.format === "dash") {
      const known = getKnownClearKeys(ctx.childId);
      if (known) {
        parsed.clearKeys = known;
      } else {
        throw new Error(`DASH stream from ${resolver.name} missing clearKeys`);
      }
    }
    return parsed;
  };

  try {
    // Prefer the resolver that already succeeded for this video so background signature refreshes
    // keep the exact same CDN base path and never trigger a mid-playback player reload.
    const preferredId = LAST_RESOLVER_BY_KEY.get(cacheKey);
    const preferredResolver = preferredId ? resolvers.find((r) => r.id === preferredId) : undefined;
    if (preferredResolver) {
      try {
        const preferredResult = await tryResolver(preferredResolver);
        if ((preferredResult.expiresInMs ?? 0) > 10_000) {
          if (preferredResult.expiresAt > Date.now()) {
            RESOLVED_STREAM_CACHE.set(cacheKey, preferredResult);
          }
          return preferredResult;
        }
      } catch {
        // Fall through to parallel resolution across all enabled resolvers
      }
    }

    // Query each enabled resolver once in parallel; immediately accept one with >= 35s remaining lifetime,
    // or wait for all settled to pick the freshest signature (> 3s remaining) across providers.
    const resolverPromises = resolvers.map((r) =>
      tryResolver(r).then((parsed) => ({ resolverId: r.id, parsed }))
    );

    const winner = await Promise.race([
      Promise.any(
        resolverPromises.map(async (p) => {
          const item = await p;
          if ((item.parsed.expiresInMs ?? 0) < 35_000) {
            throw new Error("Short-TTL stream");
          }
          return item;
        })
      ),
      Promise.allSettled(resolverPromises).then((settled) => {
        const valid = settled
          .filter(
            (s): s is PromiseFulfilledResult<{ resolverId: string; parsed: DynamicResolvedStream }> =>
              s.status === "fulfilled"
          )
          .map((s) => s.value)
          .filter((v) => (v.parsed.expiresInMs ?? 0) > 3_000);
        if (valid.length === 0) throw new Error("No fresh streams resolved");
        valid.sort((a, b) => (b.parsed.expiresInMs ?? 0) - (a.parsed.expiresInMs ?? 0));
        return valid[0];
      }),
    ]);

    LAST_RESOLVER_BY_KEY.set(cacheKey, winner.resolverId);
    if (winner.parsed.expiresAt > Date.now()) {
      RESOLVED_STREAM_CACHE.set(cacheKey, winner.parsed);
    }
    return winner.parsed;
  } catch {
    return null;
  }
}
