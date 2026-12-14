import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export const SITE_SESSION_COOKIE = "__ys_site";
const SITE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const SITE_GUARD_SECRET =
  process.env.SESSION_SECRET?.trim() ||
  process.env.COOKIE_SECRET?.trim() ||
  crypto.randomBytes(32).toString("hex");

function signPayload(payload: string): string {
  return crypto
    .createHmac("sha256", SITE_GUARD_SECRET)
    .update(payload)
    .digest("base64url");
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  if (proto.split(",")[0]?.trim() === "https") return true;
  if (String(req.headers["x-forwarded-ssl"] || "").toLowerCase() === "on") return true;
  const forwarded = String(req.headers.forwarded || "").toLowerCase();
  if (forwarded.includes("proto=https")) return true;
  const originOrRef = String(req.headers.origin || req.headers.referer || "").toLowerCase();
  if (originOrRef.startsWith("https://")) return true;
  return false;
}

export function createSiteSessionToken(now = Date.now()): string {
  const exp = now + SITE_TOKEN_TTL_MS;
  const nonce = crypto.randomBytes(8).toString("base64url");
  const payload = `${exp}.${nonce}`;
  return `${payload}.${signPayload(payload)}`;
}

export function verifySiteSessionToken(token: string | undefined): boolean {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  if (!expStr || !nonce || !sig) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;

  const expected = signPayload(`${expStr}.${nonce}`);
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function extractSiteCookie(req: Request): string | undefined {
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (cookies && typeof cookies[SITE_SESSION_COOKIE] === "string") {
    return cookies[SITE_SESSION_COOKIE];
  }
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === SITE_SESSION_COOKIE) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return undefined;
}

export function issueSiteSessionCookie(req: Request, res: Response): void {
  const existing = extractSiteCookie(req);
  if (verifySiteSessionToken(existing)) return;

  const token = createSiteSessionToken();
  const maxAge = Math.floor(SITE_TOKEN_TTL_MS / 1000);
  const attrs = isHttpsRequest(req)
    ? `Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None; Partitioned`
    : `Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`;
  res.append("Set-Cookie", `${SITE_SESSION_COOKIE}=${encodeURIComponent(token)}; ${attrs}`);
}

export function sitePageSessionMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (
    req.method === "GET" &&
    !req.path.startsWith("/api") &&
    !req.path.startsWith("/src/") &&
    !req.path.startsWith("/@") &&
    !req.path.startsWith("/node_modules/") &&
    !/\.(css|js|ts|tsx|map|png|jpg|jpeg|svg|webp|ico|woff2?|json)$/i.test(req.path)
  ) {
    const accept = String(req.headers.accept || "");
    if (!accept || accept.includes("text/html") || accept.includes("*/*")) {
      issueSiteSessionCookie(req, res);
    }
  }
  next();
}

function normalizeEnvUrl(raw: string | undefined): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function getEnvSiteUrls(): string[] {
  return [
    process.env.FRONTEND_URL || "",
    process.env.APP_URL || "",
    process.env.API_PUBLIC_URL || "",
    process.env.VITE_API_URL || "",
    normalizeEnvUrl(process.env.VERCEL_PROJECT_PRODUCTION_URL),
    normalizeEnvUrl(process.env.VERCEL_BRANCH_URL),
    normalizeEnvUrl(process.env.VERCEL_URL),
  ]
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function getAllowedSiteHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const forwardedHost = req.headers["x-forwarded-host"];
  if (typeof forwardedHost === "string" && forwardedHost.trim()) {
    for (const part of forwardedHost.split(",")) {
      const h = part.trim().toLowerCase();
      if (h) hosts.add(h);
    }
  }
  const forwarded = req.headers.forwarded;
  if (typeof forwarded === "string" && forwarded.trim()) {
    for (const match of forwarded.matchAll(/host=([^;,\s]+)/gi)) {
      const h = match[1]?.replace(/^"|"$/g, "").trim().toLowerCase();
      if (h) hosts.add(h);
    }
  }
  if (typeof req.headers.host === "string" && req.headers.host.trim()) {
    hosts.add(req.headers.host.trim().toLowerCase());
  }
  for (const orig of getEnvSiteUrls()) {
    try {
      hosts.add(new URL(orig).host.toLowerCase());
    } catch {}
  }
  return hosts;
}

export function getConfiguredFrontendOrigins(): Set<string> {
  const set = new Set<string>();
  for (const orig of getEnvSiteUrls()) {
    try {
      set.add(new URL(orig).origin.toLowerCase());
    } catch {}
  }
  return set;
}

function isLoopbackHostHeader(req: Request): boolean {
  const h = String(req.headers.host || "").trim().toLowerCase();
  return (
    h.startsWith("localhost:") ||
    h === "localhost" ||
    h.startsWith("127.0.0.1:") ||
    h === "127.0.0.1"
  );
}

export function getMatchingRequestOrigin(req: Request): string | null {
  const allowedHosts = getAllowedSiteHosts(req);
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (originHeader && originHeader !== "null") {
    try {
      const u = new URL(originHeader);
      if (allowedHosts.has(u.host.toLowerCase())) {
        return u.origin;
      }
      return null;
    } catch {
      return null;
    }
  }
  const refererHeader = typeof req.headers.referer === "string" ? req.headers.referer.trim() : "";
  if (refererHeader) {
    try {
      const u = new URL(refererHeader);
      if (allowedHosts.has(u.host.toLowerCase())) {
        return u.origin;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

export function applySiteCors(req: Request, res: Response): void {
  const matchedOrigin = getMatchingRequestOrigin(req);
  res.setHeader("Vary", "Origin");
  if (matchedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", matchedOrigin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
}

const PUBLIC_UNPROTECTED_API_PATHS = new Set([
  "/health",
  "/healthz",
  "/api/health",
  "/api/healthz",
  "/og-image",
  "/api/og-image",
]);

export function requireSameSiteApiAccess(req: Request, res: Response, next: NextFunction): void {
  const cleanPath = req.path.replace(/\/+$/, "") || "/";
  if (PUBLIC_UNPROTECTED_API_PATHS.has(cleanPath)) {
    next();
    return;
  }

  const allowedHosts = getAllowedSiteHosts(req);
  const configuredOrigins = getConfiguredFrontendOrigins();
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  const refererHeader = typeof req.headers.referer === "string" ? req.headers.referer.trim() : "";
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  const secFetchMode = String(req.headers["sec-fetch-mode"] || "").toLowerCase();
  const hasValidSiteCookie = verifySiteSessionToken(extractSiteCookie(req));
  const hasSameOriginFetch =
    secFetchSite === "same-origin" || secFetchSite === "same-site";

  // When sitting behind a proxy (Cloud Run / Nginx / Cloudflare) that rewrites Host to localhost:3000
  // without forwarding X-Forwarded-Host, a real browser request on the site still carries both
  // Sec-Fetch-Site: same-origin and a valid __ys_site cookie (or Origin == Referer host).
  const allowProxiedSameOriginHost =
    isLoopbackHostHeader(req) && secFetchSite === "same-origin" && hasValidSiteCookie;

  let originValid = false;
  if (originHeader) {
    if (originHeader === "null") {
      res.status(403).json({ success: false, error: "Direct or null origin blocked" });
      return;
    }
    try {
      const u = new URL(originHeader);
      if (!allowedHosts.has(u.host.toLowerCase()) && !allowProxiedSameOriginHost) {
        res.status(403).json({ success: false, error: "External origin blocked" });
        return;
      }
      originValid = true;
    } catch {
      res.status(403).json({ success: false, error: "Invalid origin blocked" });
      return;
    }
  }

  let refererValid = false;
  if (refererHeader) {
    try {
      const u = new URL(refererHeader);
      if (!allowedHosts.has(u.host.toLowerCase()) && !allowProxiedSameOriginHost) {
        res.status(403).json({ success: false, error: "External referer blocked" });
        return;
      }
      refererValid = true;
    } catch {
      res.status(403).json({ success: false, error: "Invalid referer blocked" });
      return;
    }
  }

  // Block cross-site requests unless Origin is an explicitly configured site origin
  if (secFetchSite === "cross-site") {
    const explicitOriginOk = originHeader && configuredOrigins.has(originHeader.toLowerCase());
    if (!explicitOriginOk) {
      res.status(403).json({ success: false, error: "Cross-site API requests are blocked" });
      return;
    }
  }

  // Block directly typing/opening API URLs in a browser address bar
  if (secFetchMode === "navigate" && secFetchSite === "none" && !refererValid) {
    res.status(403).json({ success: false, error: "Direct API navigation is not allowed" });
    return;
  }

  // Handle CORS preflight strictly for allowed website origins
  if (req.method === "OPTIONS") {
    if (!originValid && !refererValid) {
      res.status(403).end();
      return;
    }
    applySiteCors(req, res);
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Requested-With, Range");
    res.status(204).end();
    return;
  }

  // Reject unauthenticated external tools (curl, scripts, external bots)
  const isBrowserSameOriginSubresource =
    secFetchSite === "same-origin" && secFetchMode !== "navigate";
  if (
    !originValid &&
    !refererValid &&
    !(hasSameOriginFetch && hasValidSiteCookie) &&
    !isBrowserSameOriginSubresource
  ) {
    res.status(403).json({ success: false, error: "Forbidden: website requests only" });
    return;
  }

  // If caller spoofed Referer/Origin from a non-browser script without either a real browser
  // Sec-Fetch-Site header or our issued site cookie, block it.
  if (!hasValidSiteCookie && !hasSameOriginFetch) {
    res.status(403).json({ success: false, error: "Forbidden: missing website session context" });
    return;
  }

  if (!hasValidSiteCookie) {
    issueSiteSessionCookie(req, res);
  }
  applySiteCors(req, res);
  next();
}
