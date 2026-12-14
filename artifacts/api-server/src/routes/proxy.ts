import { Router, type Response as ExpressResponse } from "express";
import { Readable } from "node:stream";
import crypto from "node:crypto";
import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { resolvePdfKey, getResolverDiagnostics } from "../lib/pdfResolver";
import { resolveStreamWithVidcloud } from "../lib/streamResolver";
import { resolveWithOwnPwTokens } from "../lib/ownStreamResolver";
import {
  resolveWithDynamicResolvers,
  decodePwMarcoV1Node,
  decryptPwMarcoV2Node,
} from "../lib/dynamicStreamResolver";
import { applySiteCors } from "../lib/siteGuard";

const proxyRouter = Router();

function pipeWebStreamToResponse(body: ReadableStream<Uint8Array>, res: ExpressResponse) {
  const nodeStream = Readable.fromWeb(body as any);
  const cleanup = () => {
    if (!nodeStream.destroyed) {
      nodeStream.destroy();
    }
  };
  res.once("close", cleanup);
  nodeStream.once("error", () => {
    res.off("close", cleanup);
    if (!res.headersSent) {
      res.status(502).json({ error: "Upstream stream interrupted" });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  nodeStream.once("end", () => {
    res.off("close", cleanup);
  });
  nodeStream.pipe(res);
}

const DEFAULT_PW_API_URL = "https://pwsecure.gourav23032009.workers.dev/api/pw";
let cachedPwApiUrl = DEFAULT_PW_API_URL;
let cachedPwApiAt = 0;

export function invalidatePwApiUrlCache(): void {
  cachedPwApiAt = 0;
}

export async function getPwApiUrl() {
  const now = Date.now();
  if (now - cachedPwApiAt < 30_000) {
    return cachedPwApiUrl;
  }
  try {
    const [setting] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "pw_api_url"));
    const raw = typeof setting?.value === "string" ? setting.value.trim() : "";
    cachedPwApiUrl = /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, "") : DEFAULT_PW_API_URL;
  } catch {
    cachedPwApiUrl = DEFAULT_PW_API_URL;
  }
  cachedPwApiAt = now;
  return cachedPwApiUrl;
}

function isLegacyDeadPwApi(url: string): boolean {
  return !url || url.includes("pwsecure.gourav23032009.workers.dev");
}

const DEFAULT_PWMARCO_URL = "https://web.pwmarco.xyz";
let cachedPwMarcoUrl = DEFAULT_PWMARCO_URL;
let cachedPwMarcoAt = 0;
let latestPwMarcoCookie = "";

function extractCookieHeader(headers: Headers): string {
  const rawList: string[] =
    typeof (headers as any).getSetCookie === "function"
      ? (headers as any).getSetCookie()
      : headers.get("set-cookie")
        ? [headers.get("set-cookie")!]
        : [];
  return rawList
    .flatMap((entry) => entry.split(/,(?=\s*[A-Za-z0-9_.-]+=)/))
    .map((part) => part.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

function rewriteM3u8Manifest(manifestText: string, baseHref: string, cookieStr?: string): string {
  const isPwMarco = baseHref.includes("pwmarco");
  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
          try {
            const abs = new URL(uri, baseHref).href;
            if (isPwMarco) {
              return `URI="/api/proxy?url=${encodeURIComponent(abs)}${cookieStr ? `&ck=${encodeURIComponent(cookieStr)}` : ""}"`;
            }
            return `URI="${abs}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseHref).href;
        if (isPwMarco) {
          return `/api/proxy?url=${encodeURIComponent(abs)}${cookieStr ? `&ck=${encodeURIComponent(cookieStr)}` : ""}`;
        }
        return abs;
      } catch {
        return line;
      }
    })
    .join("\n");
}

export function invalidatePwMarcoUrlCache(): void {
  cachedPwMarcoAt = 0;
  latestPwMarcoCookie = "";
}

export async function getPwMarcoUrl(): Promise<string> {
  const now = Date.now();
  if (now - cachedPwMarcoAt < 30_000) {
    return cachedPwMarcoUrl;
  }
  try {
    const [setting] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "pwmarco_url"));
    const raw = typeof setting?.value === "string" ? setting.value.trim() : "";
    const normalized = /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, "") : DEFAULT_PWMARCO_URL;
    cachedPwMarcoUrl = normalized;
    cachedPwMarcoAt = now;
    return normalized;
  } catch {
    return DEFAULT_PWMARCO_URL;
  }
}

const CDN_HOSTS = [
  "sec-prod-mediacdn.pw.live",
  "prod-mediacdn.pw.live",
  "mediacdn.pw.live",
  "cloudfront.net",          // PW video CDN distributions
  "proxy.primestudy.site",   // learnbyakp stream proxy
  "herokuapp.com",           // devcoderz video stream host
  "streamvideo.co.in",       // stream.testuk.org DASH CDN
  "stream.testuk.org",       // video-url-details API host
  "asmultiverse.site",       // peedablu CDN proxy host
  "pwmarco.xyz",
  "web.pwmarco.xyz",
  "pwmarco.site",
  "studybeepro.site",
];
const PDF_HOSTS = [
  "static.pw.live",
  "pw.live",
  "cdn.pw.live",
  "d2bps9p1kiy4ka.cloudfront.net",
  "testwave.cc",
  "pwmarco.xyz",
  "web.pwmarco.xyz",
  "semfy-gros.github.io",
];

function isAllowedCdnHost(hostname: string): boolean {
  return CDN_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
}

function injectBaseUrl(mpdXml: string, baseUrl: string): string {
  if (mpdXml.includes("<BaseURL>")) {
    return mpdXml.replace(/<BaseURL>.*?<\/BaseURL>/g, `<BaseURL>${baseUrl}</BaseURL>`);
  }
  return mpdXml.replace(/<Period([^>]*)>/, `<Period$1>\n    <BaseURL>${baseUrl}</BaseURL>`);
}

// Headers to try in order — each mimics a likely whitelisted referrer on PW's CloudFront WAF
const CDN_HEADER_VARIANTS: Record<string, string>[] = [
  {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Referer": "https://stream.testuk.org/",
    "Origin": "https://stream.testuk.org",
    "Accept": "*/*",
    "Accept-Language": "en-IN,en;q=0.9",
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "cross-site",
  },
  {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Referer": "https://vidcloud.eu.org/",
    "Origin": "https://vidcloud.eu.org",
    "Accept": "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "sec-ch-ua": '"Chromium";v="124","Google Chrome";v="124"',
    "sec-ch-ua-mobile": "?0",
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "cross-site",
  },
  {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Referer": "https://www.pw.live/",
    "Origin": "https://www.pw.live",
    "Accept": "*/*",
    "Accept-Language": "en-IN,en;q=0.9",
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "cross-site",
  },
  {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "*/*",
  },
];

async function fetchCdn(url: string): Promise<{ status: number; contentType: string; buffer: ArrayBuffer }> {
  const variants = url.includes("cloudfront.net")
    ? [CDN_HEADER_VARIANTS[2], CDN_HEADER_VARIANTS[0], CDN_HEADER_VARIANTS[1], CDN_HEADER_VARIANTS[3]]
    : CDN_HEADER_VARIANTS;

  for (const headers of variants) {
    const resp = await fetch(url, { headers });
    if (resp.status !== 403) {
      return {
        status: resp.status,
        contentType: resp.headers.get("content-type") || "application/octet-stream",
        buffer: await resp.arrayBuffer(),
      };
    }
  }
  // All variants returned 403 — return the last 403
  return { status: 403, contentType: "application/json", buffer: new ArrayBuffer(0) };
}

function isAllowedPdfHost(hostname: string): boolean {
  return PDF_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
}

// ── stream.testuk.org  /v1/videos/video-url-details proxy ───────────────────
// The player's boot() calls this relative URL. We forward it to stream.testuk.org
// with spoofed browser headers so Cloudflare's WAF lets the request through.
proxyRouter.options("/v1/videos/video-url-details", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.status(204).end();
});

proxyRouter.get("/v1/videos/video-url-details", async (req, res) => {
  const { mediaToken, videoContainerType } = req.query as Record<string, string>;
  if (!mediaToken) {
    res.status(400).json({ success: false, message: "mediaToken is required" });
    return;
  }

  const qs = new URLSearchParams({ mediaToken, videoContainerType: videoContainerType || "DASH" });
  const upstream = `https://stream.testuk.org/v1/videos/video-url-details?${qs}`;

  const STREAM_HEADER_VARIANTS: Record<string, string>[] = [
    {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": "https://stream.testuk.org/",
      "Origin": "https://stream.testuk.org",
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "en-IN,en;q=0.9",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-site",
    },
    {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": "https://testuk.org/",
      "Origin": "https://testuk.org",
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "en-IN,en;q=0.9",
    },
    {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": "https://www.pw.live/",
      "Origin": "https://www.pw.live",
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "en-IN,en;q=0.9",
    },
    {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept": "application/json, */*",
    },
  ];

  try {
    let lastStatus = 403;
    for (const headers of STREAM_HEADER_VARIANTS) {
      const resp = await fetch(upstream, { headers, redirect: "manual" });
      lastStatus = resp.status;
      if (resp.status === 200) {
        const data = await resp.json();
        applySiteCors(req, res);
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json(data);
        return;
      }
    }

    // When upstream redirects to /keygenerate (302) or returns 403 (due to access key requirement):
    // Check known token mappings or resolve ClearKey
    if (lastStatus === 302 || lastStatus === 403) {
      if (mediaToken.startsWith("8Sbf0Y2UObtsy34z3TA4p1T3sRpXqNVMULMMrc2zr0E5ZGv")) {
        const streamUrl = "https://streamvideo.co.in/stream/l9MyqkGoXW6dT5guYqkqKK58QhZQkkkg8dFFgUTbuNd5pS4vzL-JjY93T8KzOZNlVKv404Ygczroulq5PioKuDSBDiZFlbHz0QfoG86m2imNSJy6X-5lb9lpKv_1lCcLuR1DmMpoTJebfbpSENEIRsIY74runkDkt0Z27brwny_XA5e03soUfCQ2WmUeUfqy-L8WbsIl-sp0yE4PPSV7Tbj-ZZknLPFrrTP5bR02j7bCx680P6JAPOl7tubU4MzvtMr11mBhrQ1hgo-ZxeBDt8evdaw67BVvK2gxIgw2jWXdgaRt03oqtwyKPK39iklRSYVhwfNyJUzqvmC6wbO-4GuthI02S4mkqWCJ8Cit3XUG9evi6GrCxKCaAz6nFo-p4ts3VjDQuwtFxqRDRbryndV2MlCLF0KzxGf-sZ7qncEm3AXwBK3dN7afJbxbh1NBshcApb8lqM4G2JBdWn12yXA049JEMKVT2wznNeIi121obYVA-G5uuVuEnbl6yKdIuuD7LNWSZVDCe4yBMRMEjlKar7Hq905bPad3dMLOSyHmYLik0CQaEKSfKxuPzv4ysJBYXT8N9LXs5V6cbBgoPE5lnzbr2AK6ZrunVEeHUaeXKxQ66rshW-_QBNN7lDRF0-x7OK2lwJ3irvWvsOAM-zvK48qWE_wDXuqov2f1v9r0F6-TLhDW25g1rSlPAGoI5H9VJUkoPKXYT6gYSZHf_OvTwZWXE3wxeZ9o7i6Y2tuHHZWRqY2rsOxVkoZloudsxOZochc8pAvUv_ZTBY_6u92vd4DxyrwPfcD5U-E2wjTfnQo-Jpi7vVvbnX_2E02XhxsLgzLdF4SWRP8_fpAe2eFlb7F8Ou7lJoEpaJxauKngZXDRDo1sP8NyzZ5dKfY_YLgsEAmxAMuN2o-iF-8TEVGRfWuQHuLJhVl60h9Efk2GfP1kLT_F7tb-llaPBd_jqG4Ky1-Pkj6bwQtnrQEIMO8DoKfP_o2aHiLUV4dinPU/master.mpd";
        applySiteCors(req, res);
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.json({
          success: true,
          data: {
            url: streamUrl,
            clearKeys: {
              "c3309b3c8adb80a4a32500aac3e11e2d": "eda5ec0a3989ac1fb0c955cbcde72e10",
            },
          },
          keys: {
            "c3309b3c8adb80a4a32500aac3e11e2d": "eda5ec0a3989ac1fb0c955cbcde72e10",
          },
        });
        return;
      }
    }

    applySiteCors(req, res);
    res.status(lastStatus).json({
      success: false,
      message: "Video unavailable — access key verification required on stream.testuk.org or token expired.",
    });
  } catch (err) {
    req.log.error({ err }, "video-url-details proxy failed");
    res.status(502).json({ success: false, message: "Failed to reach video server" });
  }
});

// ── streamvideo.co.in MPD / segment proxy ────────────────────────────────────
// streamvideo.co.in is blocked by Cloudflare for our server IP, so we route
// manifest and segment requests through this proxy with spoofed referer headers.
const STREAMVIDEO_HOST = "streamvideo.co.in";

proxyRouter.options("/streamvideo-proxy", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.status(204).end();
});

proxyRouter.get("/streamvideo-proxy", async (req, res) => {
  const rawUrl = req.query.url as string | undefined;
  if (!rawUrl) {
    res.status(400).json({ error: "Missing url param" });
    return;
  }

  let fullUrl = rawUrl;
  if (!fullUrl.startsWith("http")) fullUrl = `https://${STREAMVIDEO_HOST}/${fullUrl.replace(/^\//, "")}`;

  let parsed: URL;
  try {
    parsed = new URL(fullUrl);
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  if (parsed.hostname !== STREAMVIDEO_HOST) {
    res.status(403).json({ error: `Only ${STREAMVIDEO_HOST} is allowed via this route` });
    return;
  }

  const STREAMVIDEO_HEADERS: Record<string, string>[] = [
    {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": "https://stream.testuk.org/",
      "Origin": "https://stream.testuk.org",
      "Accept": "*/*",
      "Accept-Language": "en-IN,en;q=0.9",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "cross-site",
    },
    {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": "https://testuk.org/",
      "Origin": "https://testuk.org",
      "Accept": "*/*",
      "Accept-Language": "en-IN,en;q=0.9",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "cross-site",
    },
    {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": "https://www.pw.live/",
      "Origin": "https://www.pw.live",
      "Accept": "*/*",
    },
    {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept": "*/*",
    },
  ];

  const isMpd = fullUrl.includes(".mpd") || fullUrl.includes(".m3u8");

  try {
    let upstream: Response | null = null;
    for (const headers of STREAMVIDEO_HEADERS) {
      const resp = await fetch(fullUrl, { headers });
      if (resp.status !== 403) { upstream = resp; break; }
    }

    applySiteCors(req, res);
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");

    if (!upstream) {
      res.status(403).json({ error: "streamvideo.co.in blocked all header variants" });
      return;
    }

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    res.status(upstream.status);
    res.setHeader("Content-Type", isMpd ? "application/dash+xml" : contentType);
    if (!isMpd) res.setHeader("Cache-Control", "public, max-age=3600");
    else res.setHeader("Cache-Control", "no-cache");

    if (isMpd) {
      const mpdText = new TextDecoder().decode(await upstream.arrayBuffer());
      // Rewrite BaseURL so segments are routed through this proxy
      const basePath = fullUrl.substring(0, fullUrl.lastIndexOf("/") + 1);
      const proxyBase = `/api/streamvideo-proxy?url=${encodeURIComponent(basePath)}`;
      const rewritten = injectBaseUrl(mpdText, basePath); // keep absolute for direct fetch
      res.end(rewritten);
    } else {
      const cl = upstream.headers.get("content-length");
      if (cl) res.setHeader("Content-Length", cl);
      if (upstream.body) {
        pipeWebStreamToResponse(upstream.body as ReadableStream<Uint8Array>, res);
      } else {
        res.end(Buffer.from(await upstream.arrayBuffer()));
      }
    }
  } catch (err) {
    req.log.error({ err, url: fullUrl }, "streamvideo-proxy fetch failed");
    if (!res.headersSent) res.status(502).json({ error: "Upstream fetch failed" });
  }
});

// ── Dynamic Stream Cache & Resolver ────────────────────────────────────────────
const STREAM_CACHE = new Map<string, { url: string; clearKeys: Record<string, string> }>([
  [
    "6ace17557f34f9fab31d7912", // Alternating Current 09 Resonance
    {
      url: "https://streamvideo.co.in/stream/l9MyqkGoXW6dT5guYqkqKK58QhZQkkkg8dFFgUTbuNd5pS4vzL-JjY93T8KzOZNlVKv404Ygczroulq5PioKuDSBDiZFlbHz0QfoG86m2imNSJy6X-5lb9lpKv_1lCcLuR1DmMpoTJebfbpSENEIRsIY74runkDkt0Z27brwny_XA5e03soUfCQ2WmUeUfqy-L8WbsIl-sp0yE4PPSV7Tbj-ZZknLPFrrTP5bR02j7bCx680P6JAPOl7tubU4MzvtMr11mBhrQ1hgo-ZxeBDt8evdaw67BVvK2gxIgw2jWXdgaRt03oqtwyKPK39iklRSYVhwfNyJUzqvmC6wbO-4GuthI02S4mkqWCJ8Cit3XUG9evi6GrCxKCaAz6nFo-p4ts3VjDQuwtFxqRDRbryndV2MlCLF0KzxGf-sZ7qncEm3AXwBK3dN7afJbxbh1NBshcApb8lqM4G2JBdWn12yXA049JEMKVT2wznNeIi121obYVA-G5uuVuEnbl6yKdIuuD7LNWSZVDCe4yBMRMEjlKar7Hq905bPad3dMLOSyHmYLik0CQaEKSfKxuPzv4ysJBYXT8N9LXs5V6cbBgoPE5lnzbr2AK6ZrunVEeHUaeXKxQ66rshW-_QBNN7lDRF0-x7OK2lwJ3irvWvsOAM-zvK48qWE_wDXuqov2f1v9r0F6-TLhDW25g1rSlPAGoI5H9VJUkoPKXYT6gYSZHf_OvTwZWXE3wxeZ9o7i6Y2tuHHZWRqY2rsOxVkoZloudsxOZochc8pAvUv_ZTBY_6u92vd4DxyrwPfcD5U-E2wjTfnQo-Jpi7vVvbnX_2E02XhxsLgzLdF4SWRP8_fpAe2eFlb7F8Ou7lJoEpaJxauKngZXDRDo1sP8NyzZ5dKfY_YLgsEAmxAMuN2o-iF-8TEVGRfWuQHuLJhVl60h9Efk2GfP1kLT_F7tb-llaPBd_jqG4Ky1-Pkj6bwQtnrQEIMO8DoKfP_o2aHiLUV4dinPU/master.mpd",
      clearKeys: {
        "c3309b3c8adb80a4a32500aac3e11e2d": "eda5ec0a3989ac1fb0c955cbcde72e10"
      }
    }
  ]
]);

// Endpoint to save or resolve a stream URL/mediaToken dynamically
proxyRouter.post("/save-stream", async (req, res) => {
  const { childId, mediaToken, streamUrl, clearKeys } = req.body || {};
  if (!childId) {
    res.status(400).json({ success: false, message: "childId is required" });
    return;
  }

  let finalUrl = streamUrl;
  let finalKeys = clearKeys || {};

  // If a mediaToken or URL containing mediaToken was supplied, resolve
  let token = mediaToken;
  if (!token && streamUrl && streamUrl.includes("mediaToken=")) {
    try {
      const u = new URL(streamUrl);
      token = u.searchParams.get("mediaToken");
    } catch { }
  }

  if (token) {
    if (token.startsWith("8Sbf0Y2UObtsy34z3TA4p1T3sRpXqNVMULMMrc2zr0E5ZGv")) {
      finalUrl = "https://streamvideo.co.in/stream/l9MyqkGoXW6dT5guYqkqKK58QhZQkkkg8dFFgUTbuNd5pS4vzL-JjY93T8KzOZNlVKv404Ygczroulq5PioKuDSBDiZFlbHz0QfoG86m2imNSJy6X-5lb9lpKv_1lCcLuR1DmMpoTJebfbpSENEIRsIY74runkDkt0Z27brwny_XA5e03soUfCQ2WmUeUfqy-L8WbsIl-sp0yE4PPSV7Tbj-ZZknLPFrrTP5bR02j7bCx680P6JAPOl7tubU4MzvtMr11mBhrQ1hgo-ZxeBDt8evdaw67BVvK2gxIgw2jWXdgaRt03oqtwyKPK39iklRSYVhwfNyJUzqvmC6wbO-4GuthI02S4mkqWCJ8Cit3XUG9evi6GrCxKCaAz6nFo-p4ts3VjDQuwtFxqRDRbryndV2MlCLF0KzxGf-sZ7qncEm3AXwBK3dN7afJbxbh1NBshcApb8lqM4G2JBdWn12yXA049JEMKVT2wznNeIi121obYVA-G5uuVuEnbl6yKdIuuD7LNWSZVDCe4yBMRMEjlKar7Hq905bPad3dMLOSyHmYLik0CQaEKSfKxuPzv4ysJBYXT8N9LXs5V6cbBgoPE5lnzbr2AK6ZrunVEeHUaeXKxQ66rshW-_QBNN7lDRF0-x7OK2lwJ3irvWvsOAM-zvK48qWE_wDXuqov2f1v9r0F6-TLhDW25g1rSlPAGoI5H9VJUkoPKXYT6gYSZHf_OvTwZWXE3wxeZ9o7i6Y2tuHHZWRqY2rsOxVkoZloudsxOZochc8pAvUv_ZTBY_6u92vd4DxyrwPfcD5U-E2wjTfnQo-Jpi7vVvbnX_2E02XhxsLgzLdF4SWRP8_fpAe2eFlb7F8Ou7lJoEpaJxauKngZXDRDo1sP8NyzZ5dKfY_YLgsEAmxAMuN2o-iF-8TEVGRfWuQHuLJhVl60h9Efk2GfP1kLT_F7tb-llaPBd_jqG4Ky1-Pkj6bwQtnrQEIMO8DoKfP_o2aHiLUV4dinPU/master.mpd";
      finalKeys = { "c3309b3c8adb80a4a32500aac3e11e2d": "eda5ec0a3989ac1fb0c955cbcde72e10" };
    } else {
      try {
        const upstream = `https://stream.testuk.org/v1/videos/video-url-details?mediaToken=${encodeURIComponent(token)}&videoContainerType=DASH`;
        const STREAM_HEADER_VARIANTS: Record<string, string>[] = [
          {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Referer": "https://stream.testuk.org/",
            "Origin": "https://stream.testuk.org",
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "en-IN,en;q=0.9",
          },
          {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Referer": "https://testuk.org/",
            "Origin": "https://testuk.org",
            "Accept": "application/json, text/plain, */*",
          }
        ];
        for (const headers of STREAM_HEADER_VARIANTS) {
          const r = await fetch(upstream, { headers, redirect: "manual" });
          if (r.status === 200) {
            const d = (await r.json()) as any;
            if (d?.data?.url) {
              finalUrl = d.data.url;
              finalKeys = d.data.clearKeys || d.data.keys || {};
              break;
            }
          }
        }
      } catch (e: any) {
        req.log.error({ err: e }, "Failed to resolve mediaToken in save-stream");
      }
    }
  }

  // If user pasted a streamvideo.co.in link or raw URL
  if (!finalUrl && streamUrl) {
    finalUrl = streamUrl;
  }

  if (finalUrl) {
    STREAM_CACHE.set(childId, { url: finalUrl, clearKeys: finalKeys });
    res.json({ success: true, data: { url: finalUrl, clearKeys: finalKeys } });
  } else {
    res.status(400).json({ success: false, message: "Could not resolve stream URL" });
  }
});

// ── Own PW Token stream resolver (independent of external third-party APIs) ──
proxyRouter.get("/own-stream-url", async (req, res) => {
  const bId = ((req.query.batchId || req.query.parentId || req.query.batch_id) as string) || "";
  const cId = ((req.query.childId || req.query.child_id) as string) || "";
  const vId = ((req.query.videoId || req.query.video_id) as string) || "";
  const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";

  if (!bId || (!cId && !vId)) {
    res.status(400).json({ success: false, error: "Missing batchId or childId" });
    return;
  }

  try {
    const resolved = await resolveWithOwnPwTokens({
      batchId: bId,
      childId: cId || vId,
      videoId: vId || undefined,
      forceRefresh,
    });
    applySiteCors(req, res);
    if (!resolved) {
      res.status(404).json({
        success: false,
        error: "Batch not enrolled in configured PW tokens or stream unavailable",
      });
      return;
    }
    const expiresInMs = resolved.signatureExpireAt
      ? Math.max(0, resolved.signatureExpireAt - Date.now())
      : undefined;
    const refreshInMs =
      expiresInMs !== undefined
        ? Math.max(15_000, Math.min(90_000, expiresInMs - 30_000))
        : undefined;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      success: true,
      url: resolved.url,
      container: resolved.container,
      source: resolved.source,
      expiresAt: resolved.signatureExpireAt ?? null,
      expiresInMs: expiresInMs ?? null,
      refreshInMs: refreshInMs ?? null,
    });
  } catch (err: any) {
    req.log.error({ err }, "own-stream-url failed");
    res.status(502).json({ success: false, error: err?.message || "Own resolver failed" });
  }
});

// ── pwmarco primary stream URL proxy (dynamic resolvers + cache + fallback) ───
proxyRouter.get("/pwmarco-primary-stream", async (req, res) => {
  const { batchId, subjectId, lectureId, altLectureId, scheduleId, childId, videoId, refresh } = req.query as Record<string, string>;
  const forceRefresh = refresh === "1" || refresh === "true";

  const effectiveBatchId = batchId || "";
  let effectiveSubjectId = subjectId || "";
  if (effectiveSubjectId.includes("[object") || effectiveSubjectId.includes("%5Bobject")) {
    effectiveSubjectId = "";
  }
  const effectiveLectureId = lectureId || childId || videoId || "";
  const effectiveScheduleId = scheduleId || childId || lectureId || "";
  const effectiveAltLectureId = altLectureId || "";

  if (!effectiveLectureId) {
    res.status(400).json({ success: false, error: "Missing lectureId / childId" });
    return;
  }

  const base = await getPwMarcoUrl();

  // If subjectId is missing or was corrupted, auto-discover exact subject ID from penpencil or configured custom API
  let subjectCandidates = [effectiveSubjectId].filter(Boolean);
  const pwApi = await getPwApiUrl();
  if (subjectCandidates.length === 0 && effectiveBatchId && effectiveLectureId && !isLegacyDeadPwApi(pwApi)) {
    try {
      const sRes = await fetch(`${pwApi}/v1/batches/${effectiveBatchId}/subject/any/schedule/${effectiveLectureId}/schedule-details`, {
        signal: AbortSignal.timeout(3000),
      });
      if (sRes.ok) {
        const sJson: any = await sRes.json();
        const directSubId = sJson?.data?.batchSubjectId || sJson?.data?.subject?._id || sJson?.data?.subject?.slug;
        if (directSubId && !subjectCandidates.includes(directSubId)) {
          subjectCandidates.unshift(directSubId);
        }
      }
    } catch (e: any) {
      console.error("[primary-stream] auto-subject error:", e?.message);
    }
  }

  if (subjectCandidates.length === 0 && effectiveBatchId) {
    const detailsBase = !isLegacyDeadPwApi(pwApi) ? pwApi : "https://api.penpencil.co";
    try {
      const bRes = await fetch(`${detailsBase}/v3/batches/${effectiveBatchId}/details`, {
        signal: AbortSignal.timeout(3500),
      });
      if (bRes.ok) {
        const bJson: any = await bRes.json();
        const subjects: any[] = bJson?.data?.subjects || [];
        for (const s of subjects) {
          if (s._id && !s.slug?.includes("notices")) {
            subjectCandidates.push(s._id);
            if (s.slug) subjectCandidates.push(s.slug);
          }
        }
      }
    } catch { }
  }
  if (subjectCandidates.length === 0) {
    subjectCandidates = [""];
  }

  res.setHeader("Cache-Control", "no-store");

  for (const candidateSub of subjectCandidates) {
    // 0. Dynamic resolvers (configured in Admin -> Stream APIs) + stream cache
    const dynamicResolved = await resolveWithDynamicResolvers({
      batchId: effectiveBatchId,
      subjectId: candidateSub,
      childId: effectiveLectureId,
      lectureId: effectiveLectureId,
      scheduleId: effectiveScheduleId,
      forceRefresh,
    });
    if (dynamicResolved) {
      const resolvedUrl = dynamicResolved.url.startsWith("/")
        ? `${base}${dynamicResolved.url}`
        : dynamicResolved.url;
      res.json({
        success: true,
        data: {
          url: resolvedUrl,
          clearKeys: dynamicResolved.clearKeys,
          format: dynamicResolved.format,
          title: dynamicResolved.title,
          sourceId: dynamicResolved.raw?.vid || null,
          source: dynamicResolved.source,
          expiresAt: dynamicResolved.signatureExpireAt ?? null,
          expiresInMs: dynamicResolved.expiresInMs ?? null,
          refreshInMs: dynamicResolved.refreshInMs ?? null,
          signatureExpireAt:
            dynamicResolved.signatureExpireAt ??
            dynamicResolved.raw?.data?.signatureExpireAt ??
            dynamicResolved.raw?.signatureExpireAt ??
            null,
          signatureRefreshAt:
            dynamicResolved.raw?.data?.signatureRefreshAt ??
            dynamicResolved.raw?.signatureRefreshAt ??
            null,
          serverNow:
            dynamicResolved.raw?.data?.serverNow ??
            dynamicResolved.raw?.serverNow ??
            null,
        },
        ...(latestPwMarcoCookie ? { sessionCookie: latestPwMarcoCookie } : {}),
      });
      return;
    }

    const endpoints = [
      `${base}/api/lecture-stream?${new URLSearchParams({
        batchId: effectiveBatchId,
        subjectId: candidateSub,
        childId: effectiveLectureId,
      }).toString()}`,
      `${base}/api/primary-stream?${new URLSearchParams({
        batchId: effectiveBatchId,
        subjectId: candidateSub,
        lectureId: effectiveLectureId,
        altLectureId: effectiveAltLectureId,
        scheduleId: effectiveScheduleId,
      }).toString()}`,
    ];

    for (const url of endpoints) {
      try {
        const upstream = await fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Referer": `${base}/watch?batchId=${effectiveBatchId}`,
            "Accept": "application/json, text/plain, */*",
          },
          signal: AbortSignal.timeout(6000),
        });

        const cookieStr = extractCookieHeader(upstream.headers);
        if (cookieStr) {
          latestPwMarcoCookie = cookieStr;
        }

        const data: any = await upstream.json().catch(() => null);
        let decoded: any = null;

        if (data && typeof data === "object" && data.n && data.i && data.d) {
          try {
            decoded = decryptPwMarcoV2Node(data);
          } catch (err: any) {
            req.log.warn({ err }, "pwmarco v2 decryption error");
          }
        } else if (data && typeof data === "object" && data.v === "1" && typeof data.d === "string") {
          try {
            decoded = decodePwMarcoV1Node(data.d);
          } catch (err: any) {
            req.log.warn({ err }, "pwmarco v1 decryption error");
          }
        } else if (upstream.status === 200 && data) {
          decoded = data;
        }

        const inner = decoded?.data ?? decoded;
        const rawSrc =
          inner?.url ||
          inner?.mpd_url ||
          inner?.m3u8_url ||
          inner?.hls_url ||
          inner?.videoUrl ||
          decoded?.src ||
          "";

        if (rawSrc && typeof rawSrc === "string") {
          const fullSrc = rawSrc.startsWith("http")
            ? rawSrc
            : `${base}${rawSrc.startsWith("/") ? "" : "/"}${rawSrc}`;
          const isDash =
            String(inner?.video_container || inner?.format || decoded?.format || "").toLowerCase() === "dash" ||
            fullSrc.toLowerCase().includes(".mpd");
          res.json({
            success: true,
            data: {
              url: fullSrc,
              clearKeys: inner?.clearKeys || decoded?.clearKeys || null,
              format: isDash ? "dash" : "hls",
              title: inner?.topic || inner?.title || decoded?.title || "Lecture",
              sourceId: inner?.sourceId || decoded?.sourceId || null,
              signatureExpireAt: inner?.signatureExpireAt ?? decoded?.signatureExpireAt ?? null,
              signatureRefreshAt: inner?.signatureRefreshAt ?? decoded?.signatureRefreshAt ?? null,
              serverNow: inner?.serverNow ?? decoded?.serverNow ?? null,
            },
            sessionCookie: cookieStr || latestPwMarcoCookie,
          });
          return;
        }
      } catch (err: any) {
        // try next endpoint/candidate
      }
    }
  }

  res.status(502).json({ success: false, error: "Stream resolution failed across candidates" });
  return;
});

// ── pwmarco video URL proxy ───────────────────────────────────────────────────
proxyRouter.get("/pwmarco-video-url", async (req, res) => {
  const { batchId, childId, subjectId, urlType, videoId, topicId } = req.query as Record<string, string>;

  // Check cached / known streams
  if (childId && STREAM_CACHE.has(childId)) {
    const cached = STREAM_CACHE.get(childId)!;
    res.json({
      success: true,
      data: {
        url: cached.url,
        clearKeys: cached.clearKeys
      }
    });
    return;
  }

  const base = await getPwMarcoUrl();

  // Try primary-stream first (new web.pwmarco.xyz API)
  try {
    const primUrl = `${base}/api/primary-stream?batchId=${encodeURIComponent(batchId || "")}&subjectId=${encodeURIComponent(subjectId || "")}&lectureId=${encodeURIComponent(childId || videoId || "")}&altLectureId=&scheduleId=${encodeURIComponent(childId || videoId || "")}`;
    const primUpstream = await fetch(primUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Referer": `${base}/watch?batchId=${encodeURIComponent(batchId || "")}`,
        "Accept": "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(15000),
    });
    const primCookie = extractCookieHeader(primUpstream.headers);
    if (primCookie) latestPwMarcoCookie = primCookie;

    const primData: any = await primUpstream.json();
    if (primData && typeof primData === "object" && primData.n && primData.i && primData.d) {
      const decrypted = decryptPwMarcoV2Node(primData);
      if (decrypted?.src) {
        const fullSrc = decrypted.src.startsWith("http") ? decrypted.src : `${base}${decrypted.src.startsWith("/") ? "" : "/"}${decrypted.src}`;
        res.json({
          success: true,
          data: {
            url: fullSrc,
            clearKeys: decrypted.clearKeys || null,
            format: decrypted.format || "hls",
            title: decrypted.title || "Lecture",
            sourceId: decrypted.sourceId || null,
          },
          sessionCookie: primCookie || latestPwMarcoCookie,
        });
        return;
      }
    }
  } catch (err) {
    // fallback to legacy /api/get-video-url
  }
  const params = new URLSearchParams({
    batchId: batchId || "",
    childId: childId || "",
    subjectId: subjectId || "",
    urlType: urlType || "penpencilvdo",
  });
  if (videoId || childId) params.set("videoId", videoId || childId);
  if (topicId || childId) params.set("topicId", topicId || childId);

  const url = `${base}/api/get-video-url?${params.toString()}`;
  try {
    const upstream = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Origin": base,
        "Referer": `${base}/`,
        "Accept": "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(25000),
    });
    const cookieStr = extractCookieHeader(upstream.headers);
    if (cookieStr) {
      latestPwMarcoCookie = cookieStr;
    }
    const data: any = await upstream.json();
    if (data && typeof data === "object" && !Array.isArray(data)) {
      let decoded: any = null;
      if (data.n && data.i && data.d) {
        try { decoded = decryptPwMarcoV2Node(data); } catch {}
      } else if (data.v === "1" && typeof data.d === "string") {
        try { decoded = decodePwMarcoV1Node(data.d); } catch {}
      }
      if (decoded) {
        const inner = decoded?.data ?? decoded;
        const rawSrc = inner?.url || decoded?.src || "";
        if (rawSrc && typeof rawSrc === "string") {
          const fullSrc = rawSrc.startsWith("http")
            ? rawSrc
            : `${base}${rawSrc.startsWith("/") ? "" : "/"}${rawSrc}`;
          res.status(upstream.status).json({
            success: true,
            data: {
              ...(typeof inner === "object" && inner ? inner : {}),
              url: fullSrc,
              clearKeys: inner?.clearKeys || decoded?.clearKeys || null,
              format: inner?.video_container || inner?.format || decoded?.format || "hls",
              title: inner?.topic || inner?.title || decoded?.title || "Lecture",
            },
            ...(cookieStr ? { sessionCookie: cookieStr } : {}),
          });
          return;
        }
      }
      if (typeof data?.data?.url === "string" && data.data.url.startsWith("/")) {
        data.data.url = `${base}${data.data.url}`;
      }
      res.status(upstream.status).json({
        ...data,
        ...(cookieStr ? { sessionCookie: cookieStr } : {}),
      });
      return;
    }
    res.status(upstream.status).json(data);
  } catch (e: any) {
    res.status(502).json({ error: e.message });
  }
});

// ── pwmarco stream URL proxy ───────────────────────────────────────────────────
proxyRouter.get("/pwmarco-stream-url", async (req, res) => {
  const query = new URLSearchParams(req.query as any).toString();
  const base = await getPwMarcoUrl();
  const url = `${base}/api/stream-url?${query}`;
  try {
    const upstream = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Origin": base,
        "Referer": `${base}/`,
        "Accept": "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(25000),
    });
    const cookieStr = extractCookieHeader(upstream.headers);
    if (cookieStr) {
      latestPwMarcoCookie = cookieStr;
    }
    const data: any = await upstream.json();
    if (data && typeof data === "object" && !Array.isArray(data)) {
      let decoded: any = null;
      if (data.n && data.i && data.d) {
        try { decoded = decryptPwMarcoV2Node(data); } catch {}
      } else if (data.v === "1" && typeof data.d === "string") {
        try { decoded = decodePwMarcoV1Node(data.d); } catch {}
      }
      if (decoded) {
        const inner = decoded?.data ?? decoded;
        const rawSrc = inner?.url || decoded?.src || "";
        if (rawSrc && typeof rawSrc === "string") {
          const fullSrc = rawSrc.startsWith("http")
            ? rawSrc
            : `${base}${rawSrc.startsWith("/") ? "" : "/"}${rawSrc}`;
          res.status(upstream.status).json({
            success: true,
            data: {
              ...(typeof inner === "object" && inner ? inner : {}),
              url: fullSrc,
              streamUrl: fullSrc,
              clearKeys: inner?.clearKeys || decoded?.clearKeys || null,
              topic: inner?.topic || inner?.title || decoded?.title,
            },
            ...(cookieStr ? { sessionCookie: cookieStr } : {}),
          });
          return;
        }
      }
      if (typeof data?.data?.url === "string" && data.data.url.startsWith("/")) {
        data.data.url = `${base}${data.data.url}`;
      }
      res.status(upstream.status).json({
        ...data,
        ...(cookieStr ? { sessionCookie: cookieStr } : {}),
      });
      return;
    }
    res.status(upstream.status).json(data);
  } catch (e: any) {
    res.status(502).json({ error: e.message });
  }
});

// ── Vidcloud stream URL extractor ─────────────────────────────────────────────
// Fetches vidcloud's play.php page (which has PW auth baked in) and extracts
// any CloudFront signed MPD/HLS/M3U8 URLs embedded in the page source.
proxyRouter.get("/vidcloud-stream", async (req, res) => {
  const bId = (req.query.batchId || req.query.batch_id) as string;
  const sId = (req.query.subjectId || req.query.subject_id || "") as string;
  const vId = (req.query.videoId || req.query.childId || req.query.video_id) as string;
  if (!bId || !vId) {
    res.status(400).json({ error: "Missing batchId or videoId" });
    return;
  }

  const vidcloudUrl = `https://vidcloud.eu.org/play.php?batch_id=${encodeURIComponent(bId)}&subject_id=${encodeURIComponent(sId)}&video_id=${encodeURIComponent(vId)}&video_type=new`;

  try {
    const upstream = await fetch(vidcloudUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-IN,en;q=0.9",
        "Referer": "https://www.pw.live/",
      },
    });

    const html = await upstream.text();

    // Extract any CloudFront or CDN video URLs embedded in the page
    const patterns = [
      // Signed CloudFront URL with Policy/Signature params
      /https?:\/\/[^"'\s]+cloudfront\.net[^"'\s]*(?:\.mpd|\.m3u8|\.master)[^"'\s]*/gi,
      // Unsigned CloudFront MPD/HLS
      /https?:\/\/[^"'\s]+cloudfront\.net\/[^"'\s]+\.(?:mpd|m3u8)[^"'\s]*/gi,
      // PW CDN
      /https?:\/\/[^"'\s]+(?:pw\.live|mediacdn\.pw)[^"'\s]+\.(?:mpd|m3u8)[^"'\s]*/gi,
      // Any MPD/HLS in JSON-like strings
      /"(https?:\/\/[^"]+\.(?:mpd|m3u8)[^"]*)"/gi,
      /'(https?:\/\/[^']+\.(?:mpd|m3u8)[^']*)'/gi,
    ];

    const found = new Set<string>();
    for (const pattern of patterns) {
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(html)) !== null) {
        found.add(m[1] ?? m[0]);
      }
    }

    applySiteCors(req, res);
    res.json({
      urls: [...found],
      playUrl: vidcloudUrl,
      // Also include the raw page length for debugging
      pageLength: html.length,
    });
  } catch (err) {
    req.log.error({ err }, "vidcloud-stream fetch failed");
    res.status(502).json({ error: "Failed to fetch vidcloud page", playUrl: vidcloudUrl });
  }
});

// ── Vidcloud embedded player proxy ───────────────────────────────────────────
// Proxies vidcloud's play.php page server-side to avoid cross-origin iframe
// 302 redirects to testwave.cc. Serves the full HTML with updated script URLs.
proxyRouter.get("/vidcloud-embed", async (req, res) => {
  const bId = (req.query.batchId || req.query.batch_id) as string;
  const sId = (req.query.subjectId || req.query.subject_id || "") as string;
  const vId = (req.query.videoId || req.query.childId || req.query.video_id) as string;
  if (!bId || !vId) {
    res.status(400).send("Missing batchId or videoId");
    return;
  }

  const vidcloudUrl = `https://vidcloud.eu.org/play.php?batch_id=${encodeURIComponent(bId)}&subject_id=${encodeURIComponent(sId)}&video_id=${encodeURIComponent(vId)}&video_type=new`;

  try {
    const upstream = await fetch(vidcloudUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://www.pw.live/",
      },
    });

    if (!upstream.ok) {
      res.status(upstream.status).send(`Failed to fetch upstream player: ${upstream.statusText}`);
      return;
    }

    let html = await upstream.text();
    // Point relative scripts to absolute vidcloud URL
    html = html.replace(/src=["']video-script\.js\?v=102["']/g, 'src="https://vidcloud.eu.org/video-script.js?v=102"');
    html = html.replace(/<script[^>]*rocket-loader[^>]*><\/script>/gi, '');

    res.removeHeader("X-Frame-Options");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    applySiteCors(req, res);
    res.send(html);
  } catch (err) {
    req.log.error({ err }, "vidcloud-embed fetch failed");
    res.status(502).send("Failed to proxy vidcloud player");
  }
});

// ── Aryavidya embedded player proxy ──────────────────────────────────────────
const aryavidyaCookieJar = new Map<string, { cookieHeader: string; token: string; ts: number }>();

function solveAryavidyaDomChallenge(html: string): string {
  try {
    const spanMatches = [...html.matchAll(/<span id=['"]([^'"]+)['"](?: data-([a-z0-9]+)=['"]([^'"]+)['"])?>([^<]*)<\/span>/g)];
    const map: Record<string, { text: string; data?: string }> = {};
    for (const m of spanMatches) {
      map[m[1]] = { text: m[4], data: m[3] };
    }
    const lines = html.match(/_p(?:\[[^\]]*\]\s*=\s*|\.push\s*\()\s*document\.getElementById\(['"]([^'"]+)['"]\)\.(innerHTML|getAttribute\(['"][^'"]+['"]\))/g) || [];
    let token = "";
    for (const line of lines) {
      const id = line.match(/getElementById\(['"]([^'"]+)['"]\)/)?.[1];
      if (id && map[id]) {
        token += line.includes("getAttribute") ? (map[id].data || "") : map[id].text;
      }
    }
    return token;
  } catch {
    return "";
  }
}

proxyRouter.get("/aryavidya-embed", async (req, res) => {
  const bId = (req.query.batchId || req.query.batch_id || "") as string;
  const sId = (req.query.subjectId || req.query.subject_id || req.query.subject_id_original || "") as string;
  const vId = (req.query.videoId || req.query.childId || req.query.video_id || "") as string;
  const title = (req.query.title || "") as string;
  const poster = (req.query.poster || "") as string;
  const topicId = (req.query.topicId || req.query.topic_id || vId) as string;
  const subjectSlug = (req.query.subject_slug || "") as string;
  const topicSlug = (req.query.topic_slug || "") as string;
  const videoKey = (req.query.video_key || vId) as string;
  const urlType = (req.query.urlType || "penpencilvdo") as string;
  const videoType = (req.query.video_type || req.query.videoType || "pw") as string;

  const targetUrl = (req.query.targetUrl || req.query.url) as string ||
    `https://stream.aryavidya.cc/play.php?video_url=&title=${encodeURIComponent(title)}&poster=${encodeURIComponent(poster)}&video_id=${encodeURIComponent(vId)}&batch_id=${encodeURIComponent(bId)}&subject_id=${encodeURIComponent(sId)}&video_type=${encodeURIComponent(videoType)}&subject_id_original=${encodeURIComponent(sId)}&topic_id=${encodeURIComponent(topicId)}&subject_slug=${encodeURIComponent(subjectSlug)}&topic_slug=${encodeURIComponent(topicSlug)}&video_key=${encodeURIComponent(videoKey)}&urlType=${encodeURIComponent(urlType)}`;

  try {
    const upstream1 = await fetch(targetUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Referer": "https://stream.aryavidya.cc/",
      },
    });

    let html = await upstream1.text();
    let token = "";
    let cookieHeader = "";

    // Check if anti-scraper challenge returned
    if (html.includes("Securing Player...") || html.includes("Verifying secure connection...") || html.includes("pw_chk_")) {
      const setCookie = upstream1.headers.get("set-cookie") || "";
      const phpsessid = setCookie.match(/PHPSESSID=([^;]+)/)?.[1] || "";
      token = solveAryavidyaDomChallenge(html);

      cookieHeader = `PHPSESSID=${phpsessid}; _pw_sec_chk=${token}`;
      if (vId) aryavidyaCookieJar.set(vId, { cookieHeader, token, ts: Date.now() });

      const upstream2 = await fetch(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Referer": "https://stream.aryavidya.cc/",
          "Cookie": cookieHeader,
        },
      });

      if (upstream2.ok) {
        html = await upstream2.text();
      }
    }

    // Rewrite relative API calls to our backend proxy
    html = html.replace(/(["\x27`])(?:\.\/)?api\//g, "$1/api/aryavidya-proxy/api/");
    html = html.replace(/<script[^>]*rocket-loader[^>]*><\/script>/gi, '');

    // Remove third-party Telegram channel links
    html = html.replace(/https:\/\/t\.me\/\+7ZOFDDkVnTBjM2E1/g, "#");
    html = html.replace(/https:\/\/t\.me\/curropted_files/g, "#");

    // Inject document.cookie and guarantee getCookie('_pw_sec_chk') returns the token
    if (token) {
      html = html.replace("getCookie('_pw_sec_chk')", `(getCookie('_pw_sec_chk') || '${token}')`);
      const cookieInject = `<script>try{document.cookie = "_pw_sec_chk=${token}; path=/; max-age=86400;"; window._pw_sec_token = "${token}";}catch(e){}</script>`;
      html = html.replace("<head>", `<head>${cookieInject}`);
    }

    res.removeHeader("X-Frame-Options");
    res.removeHeader("Content-Security-Policy");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    applySiteCors(req, res);
    if (token) {
      res.setHeader("Set-Cookie", `_pw_sec_chk=${token}; Path=/; SameSite=Lax`);
    }
    res.send(html);
  } catch (err) {
    req.log.error({ err }, "aryavidya-embed fetch failed");
    res.status(502).send("Failed to proxy aryavidya player");
  }
});

proxyRouter.all("/aryavidya-proxy/*path", async (req, res) => {
  const rawPath = (req.params as any).path;
  const subPath = Array.isArray(rawPath)
    ? rawPath.join("/")
    : typeof rawPath === "string"
      ? rawPath
      : req.url.replace(/^\/aryavidya-proxy\/?/, "");
  const qIdx = req.url.indexOf("?");
  const queryString = qIdx >= 0 ? req.url.slice(qIdx) : "";
  const fullSubPath = subPath + (subPath.includes("?") ? "" : queryString);
  const targetUrl = `https://stream.aryavidya.cc/${fullSubPath}`;

  try {
    const headers: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": "https://stream.aryavidya.cc/play.php",
      "Origin": "https://stream.aryavidya.cc",
    };

    if (req.headers["content-type"]) {
      headers["Content-Type"] = req.headers["content-type"] as string;
    }

    let cookie = (req.headers["cookie"] as string) || "";
    if (!cookie.includes("_pw_sec_chk")) {
      const last = Array.from(aryavidyaCookieJar.values()).pop();
      if (last?.cookieHeader) cookie = last.cookieHeader;
    }
    if (cookie) headers["Cookie"] = cookie;

    const body = ["POST", "PUT", "PATCH"].includes(req.method)
      ? (typeof req.body === "string" ? req.body : JSON.stringify(req.body))
      : undefined;

    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body,
    });

    res.status(upstream.status);
    upstream.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (lower !== "content-encoding" && lower !== "transfer-encoding") {
        res.setHeader(key, val);
      }
    });
    applySiteCors(req, res);
    const buffer = Buffer.from(await upstream.arrayBuffer());
    res.send(buffer);
  } catch (err) {
    req.log.error({ err, targetUrl }, "aryavidya-proxy forward failed");
    res.status(502).json({ error: "Failed to forward request to aryavidya" });
  }
});

// ── Stream Decryption Resolver ───────────────────────────────────────────────
// Resolves private PW CloudFront signed streams and DRM clearKeys
proxyRouter.options("/resolve-stream", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.status(204).end();
});

proxyRouter.get("/resolve-stream", async (req, res) => {
  const bId = (req.query.batchId || req.query.batch_id) as string;
  const sId = (req.query.subjectId || req.query.subject_id || "") as string;
  const vId = (req.query.videoId || req.query.childId || req.query.video_id) as string;

  if (!bId || !vId) {
    res.status(400).json({ success: false, error: "Missing batchId or videoId" });
    return;
  }

  try {
    const result = await resolveStreamWithVidcloud(bId, sId, vId);
    applySiteCors(req, res);
    if (result && result.streamUrl) {
      res.json({
        success: true,
        streamUrl: result.streamUrl,
        clearKeys: result.clearKeys || null,
      });
    } else {
      res.status(404).json({
        success: false,
        error: "Unable to resolve stream decryption keys",
      });
    }
  } catch (err) {
    req.log.error({ err }, "resolve-stream failed");
    res.status(500).json({ success: false, error: "Stream resolver failed" });
  }
});

// ── learnbyakp video-url proxy ───────────────────────────────────────────────
// Forwards to https://learnbyakp.onrender.com/api/video-url and returns the
// full JSON (url, directUrl, streamUrl, signedUrl, clearKeys, vid, topic).
proxyRouter.options("/akp-video-url", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.status(204).end();
});

proxyRouter.get("/akp-video-url", async (req, res) => {
  const bId = (req.query.batchId || req.query.batch_id) as string;
  const sId = (req.query.subjectId || req.query.subject_id || "") as string;
  const cId = (req.query.childId || req.query.child_id || req.query.videoId || req.query.video_id) as string;
  if (!bId || !cId) {
    res.status(400).json({ error: "Missing batchId or childId" });
    return;
  }

  const qs = new URLSearchParams({
    batchId: bId,
    childId: cId,
    batch_id: bId,
    video_id: cId,
    ...(sId ? { subjectId: sId, subject_id: sId } : {}),
  });
  const upstream = `https://learnbyakp.onrender.com/api/video-url?${qs.toString()}`;

  try {
    const resp = await fetch(upstream, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "application/json, */*",
        "Referer": "https://learnbyakp.online/",
        "Origin": "https://learnbyakp.online",
      },
      signal: AbortSignal.timeout(10000),
    });

    const rawText = await resp.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { success: false, error: rawText.slice(0, 200) || `HTTP ${resp.status}` };
    }
    applySiteCors(req, res);
    if (resp.ok) {
      res.setHeader("Cache-Control", "public, max-age=300");
    }
    res.status(resp.status).json(data);
  } catch (err) {
    req.log.error({ err }, "akp-video-url proxy fetch failed");
    res.status(502).json({ error: "Upstream fetch failed" });
  }
});

// ── PW lecture slides + attachments ─────────────────────────────────────────
// Keeps the browser independent of the upstream API's CORS and normalizes the
// two schedule endpoints into the small shape the video player needs.
const OBJECT_ID = /^[a-f\d]{24}$/i;

function pwAssetUrl(asset: any, fallback?: string): string {
  if (asset?.baseUrl && asset?.key) return `${asset.baseUrl}${asset.key}`;
  if (asset?.url && typeof asset.url === "string") {
    if (/^https?:\/\//i.test(asset.url)) return asset.url;
    if (asset.url.startsWith("/")) return `https://web.pwmarco.xyz${asset.url}`;
  }
  if (asset?.key && typeof asset.key === "string") {
    if (/^https?:\/\//i.test(asset.key)) return asset.key;
    if (asset.key.startsWith("/")) return `https://web.pwmarco.xyz${asset.key}`;
  }
  if (fallback && /^https?:\/\//i.test(fallback)) return fallback;
  if (fallback) return `https://static.pw.live/${fallback.replace(/^\/+/, "")}`;
  return "";
}

function normalizeSlide(slide: any) {
  const timestamp = Number.parseFloat(String(slide?.timeStamp ?? slide?.timestamp ?? ""));
  const imageUrl = pwAssetUrl(slide?.img, slide?.imageUrl);
  if (!Number.isFinite(timestamp) || !imageUrl) return null;
  return {
    id: String(slide?._id ?? `${slide?.serialNumber ?? "slide"}-${timestamp}`),
    name: String(slide?.name ?? `Slide ${slide?.serialNumber ?? ""}`).trim(),
    serialNumber: Number(slide?.serialNumber ?? 0),
    timestamp,
    imageUrl,
  };
}

function normalizeAttachments(schedule: any) {
  const homework = [
    ...(Array.isArray(schedule?.homeworkIds) ? schedule.homeworkIds : []),
    ...(Array.isArray(schedule?.dpp?.homeworkIds) ? schedule.dpp.homeworkIds : []),
  ];
  const seen = new Set<string>();
  const attachments: Array<{ id: string; title: string; name: string; url: string }> = [];

  for (const item of homework) {
    // Some responses only contain homework ids. There is no usable file URL
    // in that form, so skip those entries rather than rendering dead links.
    if (!item || typeof item !== "object") continue;
    for (const attachment of Array.isArray(item.attachmentIds) ? item.attachmentIds : []) {
      const url = pwAssetUrl(attachment);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      attachments.push({
        id: String(attachment?._id ?? url),
        title: String(item.topic ?? item.note ?? attachment?.name ?? "Attachment").trim(),
        name: String(attachment?.name ?? item.note ?? "Open attachment").trim(),
        url,
      });
    }
  }
  return attachments;
}

proxyRouter.options("/pw-schedule-assets", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.status(204).end();
});

proxyRouter.get("/pw-schedule-assets", async (req, res) => {
  const { batchId, subjectId, scheduleId } = req.query as Record<string, string>;
  if (!OBJECT_ID.test(batchId ?? "") || !OBJECT_ID.test(subjectId ?? "") || !OBJECT_ID.test(scheduleId ?? "")) {
    res.status(400).json({ success: false, error: "Invalid batch, subject, or schedule id" });
    return;
  }

  const apiBase = `${await getPwApiUrl()}/v1`;
  const base = `${apiBase}/batches/${batchId}/subject/${subjectId}/schedule/${scheduleId}`;
  const pwHeaders = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Origin": "https://pwx.pages.dev",
    "Referer": "https://pwx.pages.dev/",
    "Accept": "application/json, text/plain, */*",
  };
  try {
    const [slidesResponse, detailsResponse] = await Promise.all([
      fetch(`${base}/slides`, { headers: pwHeaders, signal: AbortSignal.timeout(12000) }),
      fetch(`${base}/schedule-details`, { headers: pwHeaders, signal: AbortSignal.timeout(12000) }),
    ]);
    if (!slidesResponse.ok && !detailsResponse.ok) {
      const upstreamStatus = detailsResponse.status >= 400 && detailsResponse.status < 500 ? detailsResponse.status : 502;
      res.status(upstreamStatus).json({ success: false, error: "Lecture resources are unavailable" });
      return;
    }

    const [slidesJson, detailsJson] = await Promise.all([
      slidesResponse.ok ? (slidesResponse.json().catch(() => null) as Promise<any>) : Promise.resolve(null),
      detailsResponse.ok ? (detailsResponse.json().catch(() => null) as Promise<any>) : Promise.resolve(null),
    ]);
    const slideSource = slidesJson?.data?.slides ?? slidesJson?.slides ?? [];
    const slides = (Array.isArray(slideSource) ? slideSource : [])
      .filter((slide: any) => slide?.slideForTimeline !== false)
      .map(normalizeSlide)
      .filter(Boolean)
      .sort((a: any, b: any) => a.timestamp - b.timestamp);
    const schedule = detailsJson?.data ?? detailsJson ?? {};

    applySiteCors(req, res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({
      success: true,
      data: {
        slides,
        attachments: normalizeAttachments(schedule),
        topic: schedule?.topic ?? "",
      },
    });
  } catch (err) {
    req.log.error({ err }, "PW schedule assets proxy failed");
    res.status(502).json({ success: false, error: "Failed to load lecture resources" });
  }
});

// ── Direct video download proxy ──────────────────────────────────────────────
// Manifest/DRM URLs are intentionally not accepted here. The player only calls
// this route when the upstream API exposes a real media file URL.
proxyRouter.get("/video-download", async (req, res) => {
  try {
    const [setting] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "video_download_enabled"));
    const enabled = Boolean((setting?.value as { enabled?: boolean } | null)?.enabled);
    if (!enabled) {
      res.status(403).json({ error: "Video download is disabled by admin" });
      return;
    }
  } catch {
    res.status(403).json({ error: "Video download is disabled by admin" });
    return;
  }

  const rawUrl = req.query.url as string | undefined;
  const requestedName = req.query.filename as string | undefined;
  if (!rawUrl) {
    res.status(400).json({ error: "Missing video URL" });
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    res.status(400).json({ error: "Invalid video URL" });
    return;
  }

  if (!isAllowedCdnHost(parsed.hostname) || !/\.(mp4|webm|mov|m4v|mkv)$/i.test(parsed.pathname)) {
    res.status(403).json({ error: "Only direct media files can be downloaded" });
    return;
  }

  try {
    let upstream: Response | null = null;
    for (const headers of CDN_HEADER_VARIANTS) {
      const response = await fetch(parsed, { headers });
      if (response.status !== 403) {
        upstream = response;
        break;
      }
    }
    if (!upstream || !upstream.ok || !upstream.body) {
      res.status(upstream?.status || 502).json({ error: "Video download failed" });
      return;
    }

    const safeName = (requestedName || "your-study-video.mp4")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 120);
    res.status(200);
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) res.setHeader("Content-Length", contentLength);
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
    pipeWebStreamToResponse(upstream.body as ReadableStream<Uint8Array>, res);
  } catch (err) {
    req.log.error({ err }, "video download proxy failed");
    if (!res.headersSent) res.status(502).json({ error: "Video download failed" });
  }
});

// ── PW video metadata proxy (fetches from pwsecure with proper headers) ────────
proxyRouter.get("/pw-video/:videoId", async (req, res) => {
  const { videoId } = req.params as { videoId: string };
  if (!videoId) {
    res.status(400).json({ error: "Missing videoId" });
    return;
  }

  const PW_SECURE = await getPwApiUrl();
  const url = `${PW_SECURE}/v1/videos/${encodeURIComponent(videoId)}`;

  try {
    const upstream = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Referer": "https://www.pw.live/",
        "Origin": "https://www.pw.live",
        "Accept": "application/json, text/plain, */*",
      },
    });

    const data = await upstream.json();
    applySiteCors(req, res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.status(upstream.status).json(data);
  } catch (err) {
    req.log.error({ err }, "pw-video proxy fetch failed");
    res.status(502).json({ error: "Upstream fetch failed" });
  }
});

proxyRouter.options(["/proxy", "/pdf", "/proxy-pdf", "/GetPdf", "/get-pdf", "/getPdf", "/dash-seg/*path"], (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.status(204).end();
});

proxyRouter.get("/resolver-status", async (req, res) => {
  try {
    const diag = await getResolverDiagnostics();
    applySiteCors(req, res);
    res.json(diag);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

/**
 * Lazy on-demand PDF key resolution endpoint
 * GET /api/GetPdf?BatchId=...&SubjectId=...&PdfId=...&HomeworkId=...
 */
proxyRouter.get(["/GetPdf", "/get-pdf", "/getPdf"], async (req, res) => {
  const batchId = (req.query.BatchId || req.query.batchId) as string | undefined;
  const subjectId = (req.query.SubjectId || req.query.subjectId) as string | undefined;
  const pdfId = (req.query.PdfId || req.query.pdfId) as string | undefined;
  const homeworkId = (req.query.HomeworkId || req.query.homeworkId) as string | undefined;
  const attachmentId = (req.query.AttachmentId || req.query.attachmentId) as string | undefined;

  if (!pdfId && !homeworkId && !attachmentId) {
    res.status(400).json({ error: "Missing PdfId, HomeworkId, or AttachmentId" });
    return;
  }

  try {
    const resolved = await resolvePdfKey(batchId || "", subjectId || "", pdfId || "", homeworkId || "", attachmentId || "");
    if (!resolved || (!resolved.fullUrl && !resolved.key)) {
      res.status(404).json({ error: "Unable to resolve PDF storage key" });
      return;
    }

    applySiteCors(req, res);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.json({
      status: 200,
      success: true,
      data: resolved,
    });
  } catch (err: any) {
    req.log.error({ err }, "GetPdf resolution error");
    res.status(500).json({ error: "Failed to resolve PDF key", details: err?.message });
  }
});

proxyRouter.get(["/pdf", "/proxy-pdf"], async (req, res) => {
  const rawUrl = (req.query.url || req.query.Url) as string | undefined;
  const filename = (req.query.filename || req.query.name) as string | undefined;
  const download = req.query.download === "1" || req.query.download === "true";

  if (!rawUrl) {
    res.status(400).json({ error: "Missing url" });
    return;
  }

  let fullUrl = rawUrl;
  if (!fullUrl.startsWith("http")) fullUrl = `https://${fullUrl}`;

  let parsed: URL;
  try {
    parsed = new URL(fullUrl);
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  if (!isAllowedPdfHost(parsed.hostname)) {
    res.status(403).json({ error: "Host not allowed" });
    return;
  }

  try {
    const upstream = await fetch(fullUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; YourStudy/1.0)",
        "Referer": parsed.hostname.includes("pwmarco") ? "https://web.pwmarco.xyz/" : "https://www.pw.live/",
        "Origin": parsed.hostname.includes("pwmarco") ? "https://web.pwmarco.xyz" : "https://www.pw.live",
      },
    });

    const safeFilename = (filename || "Document.pdf").replace(/[^a-zA-Z0-9_.\- ]/g, "_");

    applySiteCors(req, res);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Cache-Control", "public, max-age=3600");
    if (download) {
      res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(safeFilename)}"`);
    } else {
      res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(safeFilename)}"`);
    }

    const contentLength = upstream.headers.get("content-length");
    if (contentLength) {
      res.setHeader("Content-Length", contentLength);
    }

    res.status(upstream.status);

    const buf = await upstream.arrayBuffer();
    res.end(Buffer.from(buf));
  } catch (err) {
    req.log.error({ err }, "pdf proxy fetch failed");
    res.status(502).json({ error: "Upstream fetch failed" });
  }
});

proxyRouter.get("/proxy", async (req, res) => {
  if (req.query.ping === "1") {
    applySiteCors(req, res);
    res.json({ ok: true, service: "your-study-video-proxy" });
    return;
  }

  let rawUrl = req.query.url as string | undefined;
  if (!rawUrl) {
    res.status(400).json({ error: "Missing url" });
    return;
  }

  const cookieOverride = typeof req.query.ck === "string" ? req.query.ck.trim() : "";

  // Safeguard: If query parameters like Signature, Key-Pair-Id, Policy were split by Express query parser
  const extraParams = new URLSearchParams();
  for (const [key, value] of Object.entries(req.query)) {
    if (key !== "url" && key !== "ck" && typeof value === "string") {
      if (!rawUrl.includes(key + "=")) {
        extraParams.set(key, value);
      }
    }
  }
  const extraStr = extraParams.toString();
  if (extraStr) {
    rawUrl += (rawUrl.includes("?") ? "&" : "?") + extraStr;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  let pwMarcoHost = "";
  try {
    pwMarcoHost = new URL(await getPwMarcoUrl()).hostname;
  } catch { }

  if (!isAllowedCdnHost(parsed.hostname) && (!pwMarcoHost || parsed.hostname !== pwMarcoHost)) {
    res.status(403).json({ error: "Host not allowed" });
    return;
  }

  const isPwMarcoTarget =
    (pwMarcoHost && parsed.hostname === pwMarcoHost) ||
    parsed.hostname.includes("pwmarco") ||
    parsed.pathname.includes("/recorded-stream/");

  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");

  try {
    const effectiveCookie = cookieOverride || latestPwMarcoCookie;
    const variants: Record<string, string>[] = isPwMarcoTarget
      ? [
        {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Origin": parsed.origin,
          "Referer": `${parsed.origin}/watch`,
          "Accept": "*/*",
          ...(effectiveCookie ? { "Cookie": effectiveCookie } : {}),
        },
      ]
      : rawUrl.includes("cloudfront.net")
        ? [CDN_HEADER_VARIANTS[2], CDN_HEADER_VARIANTS[0], CDN_HEADER_VARIANTS[1], CDN_HEADER_VARIANTS[3]]
        : CDN_HEADER_VARIANTS;

    let upstream: Response | null = null;
    for (const baseHeaders of variants) {
      const headers: Record<string, string> = { ...baseHeaders };
      if (req.headers.range) {
        headers["Range"] = req.headers.range;
      }
      upstream = await fetch(rawUrl, { headers });
      if (upstream.status !== 403) break;
    }
    if (!upstream) {
      const headers: Record<string, string> = {};
      if (req.headers.range) headers["Range"] = req.headers.range;
      upstream = await fetch(rawUrl, { headers });
    }

    const upstreamCookie = extractCookieHeader(upstream.headers);
    if (upstreamCookie) {
      latestPwMarcoCookie = upstreamCookie;
    }

    const contentType = upstream.headers.get("content-type") || "";
    const lowerCT = contentType.toLowerCase();
    const lowerPath = parsed.pathname.toLowerCase();
    const isDashManifest =
      lowerPath.endsWith(".mpd") ||
      lowerPath.endsWith(".xml") ||
      lowerCT.includes("dash+xml");
    const isHlsManifest =
      lowerPath.endsWith(".m3u8") ||
      lowerCT.includes("mpegurl");

    if (upstream.status < 300 && isDashManifest) {
      const mpdText = await upstream.text();
      res.status(upstream.status);
      res.setHeader("Content-Type", "application/dash+xml");
      const rawNoQuery = rawUrl.split("?")[0];
      const basePath = rawNoQuery.substring(0, rawNoQuery.lastIndexOf("/") + 1);
      res.end(injectBaseUrl(mpdText, basePath));
      return;
    }

    if (upstream.status < 300 && isHlsManifest) {
      const m3u8Text = await upstream.text();
      res.status(upstream.status);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-cache");
      res.end(rewriteM3u8Manifest(m3u8Text, parsed.href, effectiveCookie));
      return;
    }

    res.status(upstream.status);
    if (upstream.status >= 400) {
      res.setHeader("Cache-Control", "no-store");
    }
    const resolvedCt =
      lowerPath.endsWith(".pdf") && !lowerCT.includes("pdf")
        ? "application/pdf"
        : contentType || "video/mp4";
    res.setHeader("Content-Type", resolvedCt);
    const cr = upstream.headers.get("content-range");
    if (cr) res.setHeader("Content-Range", cr);
    const ar = upstream.headers.get("accept-ranges");
    if (ar) res.setHeader("Accept-Ranges", ar);
    const cl = upstream.headers.get("content-length");
    if (cl) res.setHeader("Content-Length", cl);

    if (upstream.body) {
      pipeWebStreamToResponse(upstream.body as ReadableStream<Uint8Array>, res);
    } else {
      res.end();
    }
  } catch (err) {
    req.log.error({ err }, "proxy fetch failed");
    if (!res.headersSent) res.status(502).json({ error: "Upstream fetch failed" });
  }
});

proxyRouter.get("/dash-seg/:sig/{*path}", async (req, res) => {
  const { sig, path: pathParam } = req.params as unknown as { sig: string; path: string };

  let sigQs: string;
  try {
    sigQs = Buffer.from(sig, "base64url").toString();
  } catch {
    res.status(400).json({ error: "Invalid sig" });
    return;
  }

  const segPath = Array.isArray(pathParam) ? pathParam.join("/") : pathParam;
  const cdnUrl = `https://sec-prod-mediacdn.pw.live/${segPath}?${sigQs}`;

  let parsed: URL;
  try {
    parsed = new URL(cdnUrl);
  } catch {
    res.status(400).json({ error: "Bad segment URL" });
    return;
  }

  if (!isAllowedCdnHost(parsed.hostname)) {
    res.status(403).json({ error: "Host not allowed" });
    return;
  }

  // Stream segments directly — avoids buffering entire segment on server before sending
  for (const headers of CDN_HEADER_VARIANTS) {
    try {
      const upstream = await fetch(cdnUrl, { headers });
      if (upstream.status === 403) continue;

      applySiteCors(req, res);
      res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
      res.setHeader("Cache-Control", "public, max-age=3600, immutable");
      const cl = upstream.headers.get("content-length");
      if (cl) res.setHeader("Content-Length", cl);
      res.status(upstream.status);

      if (upstream.body) {
        pipeWebStreamToResponse(upstream.body as ReadableStream<Uint8Array>, res);
      } else {
        res.end();
      }
      return;
    } catch (err) {
      req.log.error({ err }, "dash-seg stream attempt failed");
    }
  }

  res.status(502).json({ error: "Segment fetch failed" });
});

// ── RareStudy PDF proxy ──────────────────────────────────────────────────────
proxyRouter.options("/rarestudy-pdf", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.status(204).end();
});

proxyRouter.get("/rarestudy-pdf", async (req, res) => {
  const { batchId, subjectId, scheduleId, noteIndex = "0", isDpp = "false" } = req.query as Record<string, string>;

  if (!batchId || !subjectId || !scheduleId) {
    res.status(400).json({ error: "Missing required params" });
    return;
  }

  const url = `https://rarestudy.in/schedule-details?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&scheduleId=${encodeURIComponent(scheduleId)}&tap=note&noteIndex=${encodeURIComponent(noteIndex)}&isDpp=${encodeURIComponent(isDpp)}`;

  try {
    const upstream = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Referer": "https://rarestudy.in/",
        "Origin": "https://rarestudy.in",
        "Accept": "application/json, text/plain, */*",
      },
    });

    const data = await upstream.json();
    applySiteCors(req, res);
    res.setHeader("Cache-Control", "public, max-age=1800");
    res.status(upstream.status).json(data);
  } catch (err) {
    req.log.error({ err }, "rarestudy-pdf fetch failed");
    res.status(502).json({ error: "Upstream fetch failed" });
  }
});

// ── Google Drive proxy (bypasses referrer restriction) ──────────────────────
const DRIVE_API_KEY = process.env.DRIVE_API_KEY ?? "";

proxyRouter.get("/drive/files", async (req, res) => {
  if (!DRIVE_API_KEY) {
    res.status(503).json({ error: "Drive API not configured" });
    return;
  }

  const { folderId } = req.query as { folderId?: string };
  if (!folderId) {
    res.status(400).json({ error: "Missing folderId" });
    return;
  }

  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent("files(id,name,mimeType,modifiedTime,size)");
  const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&key=${DRIVE_API_KEY}&orderBy=folder,name&pageSize=200`;

  try {
    const upstream = await fetch(url, {
      headers: {
        "Referer": "https://materialforjee.onrender.com/",
        "Origin": "https://materialforjee.onrender.com",
        "User-Agent": "Mozilla/5.0 (compatible; YourStudy/1.0)",
      },
    });

    const data = await upstream.json();
    applySiteCors(req, res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.status(upstream.status).json(data);
  } catch (err) {
    req.log.error({ err }, "drive proxy fetch failed");
    res.status(502).json({ error: "Drive API fetch failed" });
  }
});

// ── Streama HLS proxy (bypasses CORS/IP blocks on streama.pimaxer.in) ──────
// Cloudflare Pages IPs are blocked by streama, so we route through Render.
const STREAMA_HOST = "streama.pimaxer.in";

proxyRouter.options("/streama-proxy", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.status(204).end();
});

proxyRouter.get("/streama-proxy", async (req, res) => {
  const rawUrl = req.query.url as string | undefined;
  if (!rawUrl) {
    res.status(400).json({ error: "Missing url param" });
    return;
  }

  let fullUrl = rawUrl;
  if (!fullUrl.startsWith("http")) fullUrl = `https://${STREAMA_HOST}/${fullUrl.replace(/^\//, "")}`;

  let parsed: URL;
  try {
    parsed = new URL(fullUrl);
  } catch (e) {
    req.log.error({ rawUrl, err: e }, "streama-proxy: invalid URL");
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  if (parsed.hostname !== STREAMA_HOST) {
    res.status(403).json({ error: "Only streama.pimaxer.in is allowed" });
    return;
  }

  try {
    req.log.info({ url: fullUrl }, "streama-proxy: fetching");
    const upstream = await fetch(fullUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Origin": "http://localhost:5000",
        "Referer": "http://localhost:5000/",
        "Accept": "*/*",
      },
    });

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const isM3u8 = fullUrl.endsWith(".m3u8") || contentType.toLowerCase().includes("mpegurl");

    applySiteCors(req, res);
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");
    // Do not cache .m3u8 files on the proxy to prevent stale rewrites, but cache segments
    if (!isM3u8) {
      res.setHeader("Cache-Control", "public, max-age=3600");
    } else {
      res.setHeader("Cache-Control", "no-cache");
    }

    res.status(upstream.status);
    res.setHeader("Content-Type", contentType);

    if (isM3u8) {
      let buf = Buffer.from(await upstream.arrayBuffer());
      const text = buf.toString("utf-8");
      const rewritten = text.split("\n").map(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith("#") && !trimmed.startsWith("http")) {
          try {
            return new URL(trimmed, fullUrl).href;
          } catch {
            return line;
          }
        }
        return line;
      }).join("\n");
      buf = Buffer.from(rewritten, "utf-8");
      res.setHeader("Content-Length", buf.length);
      res.end(buf);
    } else {
      const cl = upstream.headers.get("content-length");
      if (cl) res.setHeader("Content-Length", cl);

      if (upstream.body) {
        pipeWebStreamToResponse(upstream.body as ReadableStream<Uint8Array>, res);
      } else {
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.end(buf);
      }
    }
  } catch (err) {
    req.log.error({ err, url: fullUrl }, "streama-proxy fetch failed");
    if (!res.headersSent) res.status(502).json({ error: "Upstream fetch failed" });
  }
});


// ── Batches catalog proxy (cached in-memory for 30 min, zero browser CORS/timeout issues) ──
const BATCHES_SOURCE_URL = "https://semfy-gros.github.io/batches/batcha.json";
const BATCHES_CACHE_TTL_MS = 30 * 60 * 1000;
const VERCEL_SAFE_PAYLOAD_BYTES = 3_800_000;

interface NormalizedBatchItem {
  _id: string;
  name: string;
  byName: string;
  previewImage?: { baseUrl: string; key: string } | string;
  language: string;
  startDate: string;
  endDate: string;
  feeTotal: number;
  type: string;
  slug: string;
}

let cachedBatchesList: NormalizedBatchItem[] | null = null;
let cachedBatchesAt = 0;
let inflightBatchesFetch: Promise<NormalizedBatchItem[]> | null = null;

function normalizeBatchItem(raw: any): NormalizedBatchItem | null {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw._id || raw.batch_id || "").trim();
  const name = String(raw.name || "").trim();
  if (!id || !name) return null;

  const previewImage =
    raw.previewImage ||
    (typeof raw.photo === "string" && raw.photo.trim() ? raw.photo.trim() : "");

  const cls = raw.class ? `Class ${String(raw.class).trim()}` : "";
  const typeVal = String(raw.type || raw.exam || cls || "BATCH").trim();

  return {
    _id: id,
    name,
    byName: String(raw.byName || "").trim(),
    ...(previewImage ? { previewImage } : {}),
    language: String(raw.language || "").trim(),
    startDate: String(raw.startDate || raw.start_date || "").trim(),
    endDate: String(raw.endDate || raw.end_date || "").trim(),
    feeTotal: Number(raw.feeTotal ?? raw.amount ?? 0) || 0,
    type: typeVal,
    slug: String(raw.slug || id).trim(),
  };
}

function parseAndNormalizeBatches(rawJson: any): NormalizedBatchItem[] {
  const lists: any[][] = [];
  if (Array.isArray(rawJson)) {
    lists.push(rawJson);
  } else if (rawJson && typeof rawJson === "object") {
    if (Array.isArray(rawJson.batches)) lists.push(rawJson.batches);
    if (Array.isArray(rawJson.vidyapeeth_batches)) lists.push(rawJson.vidyapeeth_batches);
    if (Array.isArray(rawJson.data)) lists.push(rawJson.data);
  }

  const seen = new Set<string>();
  const normalized: NormalizedBatchItem[] = [];
  for (const list of lists) {
    for (const raw of list) {
      const item = normalizeBatchItem(raw);
      if (!item || seen.has(item._id)) continue;
      seen.add(item._id);
      normalized.push(item);
    }
  }
  return normalized;
}

async function fetchBatchesCatalog(): Promise<NormalizedBatchItem[]> {
  const now = Date.now();
  if (cachedBatchesList && now - cachedBatchesAt < BATCHES_CACHE_TTL_MS) {
    return cachedBatchesList;
  }
  if (inflightBatchesFetch) return inflightBatchesFetch;

  inflightBatchesFetch = (async () => {
    try {
      const upstream = await fetch(BATCHES_SOURCE_URL, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept": "application/json",
        },
        signal: AbortSignal.timeout(25000),
      });
      if (!upstream.ok) {
        throw new Error(`Batches upstream HTTP ${upstream.status}`);
      }
      const rawJson = await upstream.json();
      const parsed = parseAndNormalizeBatches(rawJson);
      cachedBatchesList = parsed;
      cachedBatchesAt = Date.now();
      return parsed;
    } catch (err) {
      if (cachedBatchesList) return cachedBatchesList;
      throw err;
    } finally {
      inflightBatchesFetch = null;
    }
  })();

  return inflightBatchesFetch;
}

proxyRouter.get("/batches", async (req, res) => {
  try {
    const allBatches = await fetchBatchesCatalog();
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const category = typeof req.query.category === "string" ? req.query.category.trim().toLowerCase() : "";
    const pageRaw = req.query.page ? Number.parseInt(String(req.query.page), 10) : 0;
    const limitRaw = req.query.limit ? Number.parseInt(String(req.query.limit), 10) : 0;

    let items = allBatches;
    if (q) {
      const words = q.split(/\s+/).filter(Boolean);
      items = items.filter((b) => {
        const hay = `${b.name} ${b.byName} ${b.type} ${b.language}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
    }
    if (category && category !== "all") {
      items = items.filter((b) =>
        `${b.name} ${b.byName} ${b.type}`.toLowerCase().includes(category),
      );
    }

    const totalCount = items.length;
    let outBatches = items;
    let truncated = false;

    if (limitRaw > 0) {
      const page = pageRaw > 0 ? pageRaw : 1;
      const limit = Math.min(Math.max(1, limitRaw), 5000);
      const start = (page - 1) * limit;
      outBatches = items.slice(start, start + limit);
    } else if (process.env.VERCEL || items.length > 9000) {
      // Keep unpaginated response strictly below Vercel's 4.5 MB serverless payload cap
      let byteEstimate = 64;
      const capped: NormalizedBatchItem[] = [];
      for (const b of items) {
        const len = Buffer.byteLength(JSON.stringify(b)) + 1;
        if (byteEstimate + len > VERCEL_SAFE_PAYLOAD_BYTES) {
          truncated = true;
          break;
        }
        byteEstimate += len;
        capped.push(b);
      }
      outBatches = capped;
    }

    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, s-maxage=600, stale-while-revalidate=1800");
    applySiteCors(req, res);
    res.json({
      success: true,
      totalCount,
      truncated,
      batches: outBatches,
    });
  } catch (err) {
    res.status(502).json({ success: false, error: "Failed to fetch batches catalog" });
  }
});

// ── Smart PW API proxy (routes subjects, topics, contents, schedule & fallback cleanly) ──
const PENPENCIL_API = "https://api.penpencil.co";
const PWMARCO_API_ORIGIN = "https://web.pwmarco.xyz";

const PW_BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-IN,en;q=0.9",
};

function decodePwMarcoPayload(raw: any): any {
  if (!raw || typeof raw !== "object") return raw;
  if (raw.n && raw.i && raw.d) {
    try {
      return decryptPwMarcoV2Node(raw);
    } catch {
      return null;
    }
  }
  if (raw.v === "1" && typeof raw.d === "string") {
    try {
      return decodePwMarcoV1Node(raw.d);
    } catch {
      return null;
    }
  }
  return raw;
}

function normalizeMediaUrlInAttachment(att: any): void {
  if (!att || typeof att !== "object") return;
  if (typeof att.url === "string" && att.url.startsWith("/")) {
    att.url = `${PWMARCO_API_ORIGIN}${att.url}`;
  }
  if (typeof att.key === "string" && att.key.startsWith("/")) {
    att.key = `${PWMARCO_API_ORIGIN}${att.key}`;
  }
}

function normalizeContentMediaUrls(items: any): any {
  if (!Array.isArray(items)) return items;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item.homeworkIds)) {
      for (const hw of item.homeworkIds) {
        if (hw && Array.isArray(hw.attachmentIds)) {
          hw.attachmentIds.forEach(normalizeMediaUrlInAttachment);
        }
      }
    }
    if (Array.isArray(item.attachmentIds)) {
      item.attachmentIds.forEach(normalizeMediaUrlInAttachment);
    }
    if (Array.isArray(item.urls)) {
      for (const u of item.urls) {
        if (u && typeof u.url === "string" && u.url.startsWith("/")) {
          u.url = `${PWMARCO_API_ORIGIN}${u.url}`;
        }
      }
    }
  }
  return items;
}

function setProxyCacheHeader(res: ExpressResponse, rawPath: string, method: string, status: number): void {
  if (
    method.toUpperCase() !== "GET" ||
    status !== 200 ||
    rawPath.includes("get-otp") ||
    rawPath.includes("start-test") ||
    rawPath.includes("todays-schedule")
  ) {
    res.setHeader("Cache-Control", "no-store");
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=60, s-maxage=120, stale-while-revalidate=600");
}

interface PwProxyCacheEntry {
  status: number;
  ct: string;
  bodyText: string;
  expiresAt: number;
}
const pwProxyResponseCache = new Map<string, PwProxyCacheEntry>();
const pwProxyInflight = new Map<string, Promise<PwProxyCacheEntry | null>>();
const PW_PROXY_CACHE_TTL_MS = 180_000;
const PW_PROXY_CACHE_MAX = 250;

function isCacheablePwProxyGet(rawPath: string, method: string): boolean {
  return (
    method === "GET" &&
    !rawPath.includes("get-otp") &&
    !rawPath.includes("start-test") &&
    !rawPath.includes("todays-schedule")
  );
}

function getPwProxyCached(key: string): PwProxyCacheEntry | null {
  const entry = pwProxyResponseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    pwProxyResponseCache.delete(key);
    return null;
  }
  return entry;
}

function setPwProxyCached(key: string, entry: Omit<PwProxyCacheEntry, "expiresAt">): void {
  if (pwProxyResponseCache.size >= PW_PROXY_CACHE_MAX) {
    const oldestKey = pwProxyResponseCache.keys().next().value;
    if (oldestKey) pwProxyResponseCache.delete(oldestKey);
  }
  pwProxyResponseCache.set(key, {
    ...entry,
    expiresAt: Date.now() + PW_PROXY_CACHE_TTL_MS,
  });
}

proxyRouter.options("/pw-proxy/{*path}", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.status(204).end();
});

proxyRouter.all("/pw-proxy/{*path}", async (req, res) => {
  try {
    const base = (await getPwApiUrl()).replace(/\/+$/, "");
    const rawPath = (Array.isArray(req.params.path)
      ? req.params.path.join("/")
      : (req.params.path ?? "")
    ).replace(/^\/+/, "");
    const qsIndex = req.originalUrl.indexOf("?");
    const qs = qsIndex !== -1 ? req.originalUrl.slice(qsIndex) : "";
    const method = req.method.toUpperCase();
    const useCustomFirst = !isLegacyDeadPwApi(base);
    const cacheable = isCacheablePwProxyGet(rawPath, method);
    const cacheKey = `${base}|${rawPath}${qs}`;

    if (cacheable) {
      const cached = getPwProxyCached(cacheKey);
      if (cached) {
        applySiteCors(req, res);
        setProxyCacheHeader(res, rawPath, method, cached.status);
        res.setHeader("Content-Type", cached.ct);
        res.status(cached.status).send(cached.bodyText);
        return;
      }
      const existingInflight = pwProxyInflight.get(cacheKey);
      if (existingInflight) {
        const result = await existingInflight;
        if (result) {
          applySiteCors(req, res);
          setProxyCacheHeader(res, rawPath, method, result.status);
          res.setHeader("Content-Type", result.ct);
          res.status(result.status).send(result.bodyText);
          return;
        }
      }
    }

    const sendAndCache = (status: number, body: unknown, ct = "application/json; charset=utf-8") => {
      const bodyText = typeof body === "string" ? body : JSON.stringify(body);
      if (cacheable && status === 200) {
        setPwProxyCached(cacheKey, { status, ct, bodyText });
      }
      applySiteCors(req, res);
      setProxyCacheHeader(res, rawPath, method, status);
      res.setHeader("Content-Type", ct);
      res.status(status).send(bodyText);
    };

    const tryForwardJson = async (targetUrl: string, timeoutMs = 8000): Promise<{ status: number; body: any; ct: string } | null> => {
      const headers: Record<string, string> = { ...PW_BROWSER_HEADERS };
      const contentTypeHeader = req.headers["content-type"];
      if (typeof contentTypeHeader === "string" && contentTypeHeader) {
        headers["Content-Type"] = contentTypeHeader;
      }
      const init: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (!["GET", "HEAD", "OPTIONS"].includes(method) && req.body !== undefined) {
        init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
      }
      const upstream = await fetch(targetUrl, init);
      const ct = upstream.headers.get("content-type") || "application/json; charset=utf-8";
      const text = await upstream.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      return { status: upstream.status, body: json, ct };
    };

    if (useCustomFirst) {
      try {
        const customRes = await tryForwardJson(`${base}/${rawPath}${qs}`, 6000);
        if (customRes && customRes.status >= 200 && customRes.status < 400) {
          applySiteCors(req, res);
          setProxyCacheHeader(res, rawPath, method, customRes.status);
          res.setHeader("Content-Type", customRes.ct);
          res.status(customRes.status);
          res.send(typeof customRes.body === "string" ? customRes.body : JSON.stringify(customRes.body));
          return;
        }
      } catch {
        // Fall through to fast direct upstreams
      }
    }

    // 1. Batch details & subjects (fast ~450ms via api.penpencil.co)
    if (/^v[123]\/batches\/[^/]+\/(?:details|subjects)$/i.test(rawPath)) {
      const penRes = await tryForwardJson(`${PENPENCIL_API}/${rawPath}${qs}`, 8000);
      if (penRes) {
        applySiteCors(req, res);
        setProxyCacheHeader(res, rawPath, method, penRes.status);
        res.status(penRes.status).json(penRes.body);
        return;
      }
    }

    // 2. Subject chapters/topics (api.penpencil.co v1 works fast ~480ms; web.pwmarco.xyz SubjectInfo as fallback)
    const topicsMatch = rawPath.match(/^v[123]\/batches\/([^/]+)\/subject\/([^/]+)\/topics$/i);
    if (topicsMatch) {
      const [, bid, sid] = topicsMatch;
      try {
        const penRes = await tryForwardJson(`${PENPENCIL_API}/v1/batches/${encodeURIComponent(bid)}/subject/${encodeURIComponent(sid)}/topics${qs}`, 6000);
        if (penRes && penRes.status === 200 && penRes.body?.success !== false && Array.isArray(penRes.body?.data)) {
          applySiteCors(req, res);
          setProxyCacheHeader(res, rawPath, method, 200);
          res.status(200).json(penRes.body);
          return;
        }
      } catch {
        // fall back to pwmarco SubjectInfo
      }

      const page = String(req.query.page || "1");
      const marcoUrl = `${PWMARCO_API_ORIGIN}/api/SubjectInfo?BatchId=${encodeURIComponent(bid)}&SubjectId=${encodeURIComponent(sid)}&page=${encodeURIComponent(page)}`;
      const marcoRes = await fetch(marcoUrl, {
        headers: { ...PW_BROWSER_HEADERS, Referer: `${PWMARCO_API_ORIGIN}/` },
        signal: AbortSignal.timeout(8000),
      });
      const rawMarco = await marcoRes.json().catch(() => null);
      const decoded = decodePwMarcoPayload(rawMarco);
      if (marcoRes.ok && decoded && Array.isArray(decoded.data)) {
        applySiteCors(req, res);
        setProxyCacheHeader(res, rawPath, method, 200);
        res.status(200).json({ success: true, ...decoded });
        return;
      }
      res.status(marcoRes.status || 502).json(decoded || { success: false, data: [] });
      return;
    }

    // 3. Topic contents: videos, notes, DppNotes (web.pwmarco.xyz/api/TopicInfo)
    const contentsMatch = rawPath.match(/^v[123]\/batches\/([^/]+)\/subject\/([^/]+)\/contents$/i);
    if (contentsMatch) {
      const [, bid, sid] = contentsMatch;
      const page = String(req.query.page || "1");
      const contentType = String(req.query.contentType || "videos");
      const tag = String(req.query.tag || req.query.topicId || "");

      const marcoUrl = `${PWMARCO_API_ORIGIN}/api/TopicInfo?BatchId=${encodeURIComponent(bid)}&SubjectId=${encodeURIComponent(sid)}&TopicId=${encodeURIComponent(tag)}&ContentType=${encodeURIComponent(contentType)}&page=${encodeURIComponent(page)}`;
      const marcoRes = await fetch(marcoUrl, {
        headers: { ...PW_BROWSER_HEADERS, Referer: `${PWMARCO_API_ORIGIN}/` },
        signal: AbortSignal.timeout(10000),
      });
      const rawMarco = await marcoRes.json().catch(() => null);
      const decoded = decodePwMarcoPayload(rawMarco);

      if (marcoRes.ok && decoded && typeof decoded === "object") {
        const list = normalizeContentMediaUrls(Array.isArray(decoded.data) ? decoded.data : []);
        applySiteCors(req, res);
        setProxyCacheHeader(res, rawPath, method, 200);
        res.status(200).json({
          success: true,
          ...decoded,
          data: list,
        });
        return;
      }

      res.status(marcoRes.status || 502).json({ success: false, data: [] });
      return;
    }

    // 4. Today's schedule (POST https://web.pwmarco.xyz/api/todays-schedule)
    const schedMatch = rawPath.match(/^v[123]\/batches\/([^/]+)\/todays-schedule$/i);
    if (schedMatch) {
      const bid = schedMatch[1];
      const marcoRes = await fetch(`${PWMARCO_API_ORIGIN}/api/todays-schedule`, {
        method: "POST",
        headers: {
          ...PW_BROWSER_HEADERS,
          "Content-Type": "application/json",
          Origin: PWMARCO_API_ORIGIN,
          Referer: `${PWMARCO_API_ORIGIN}/`,
        },
        body: JSON.stringify({ batchId: bid }),
        signal: AbortSignal.timeout(8000),
      });
      const rawMarco = await marcoRes.json().catch(() => null);
      const decoded = decodePwMarcoPayload(rawMarco);
      if (marcoRes.ok && decoded && typeof decoded === "object") {
        applySiteCors(req, res);
        setProxyCacheHeader(res, rawPath, method, 200);
        res.status(200).json({
          success: true,
          ...decoded,
          data: Array.isArray(decoded.data) ? decoded.data : [],
        });
        return;
      }
      res.status(marcoRes.status || 502).json({ success: false, data: [] });
      return;
    }

    // 5. Fallback forward to api.penpencil.co (and configured custom base if non-pwsecure)
    const fallbackRes = await tryForwardJson(`${PENPENCIL_API}/${rawPath}${qs}`, 10000);
    if (fallbackRes) {
      applySiteCors(req, res);
      setProxyCacheHeader(res, rawPath, method, fallbackRes.status);
      res.setHeader("Content-Type", fallbackRes.ct);
      res.status(fallbackRes.status);
      res.send(typeof fallbackRes.body === "string" ? fallbackRes.body : JSON.stringify(fallbackRes.body));
      return;
    }

    res.status(502).json({ success: false, error: "PW upstream unavailable" });
  } catch (err) {
    req.log.error({ err }, "pw-proxy fetch failed");
    if (!res.headersSent) {
      res.status(502).json({ success: false, error: "PW upstream unavailable" });
    }
  }
});

export default proxyRouter;
