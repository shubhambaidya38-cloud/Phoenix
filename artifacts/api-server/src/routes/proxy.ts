import { Router, type Response as ExpressResponse } from "express";
import { Readable } from "node:stream";
import crypto from "node:crypto";
import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { resolvePdfKey, getResolverDiagnostics } from "../lib/pdfResolver";
import { resolveStreamWithVidcloud, resolveStreamWithAryavidya } from "../lib/streamResolver";
import {
  resolveWithOwnPwTokens,
  getActivePwTokensForBatch,
  buildPwHeaders,
} from "../lib/ownStreamResolver";
import {
  getKnownClearKeys,
  rememberClearKeys,
  resolveWithDynamicResolvers,
  decodePwMarcoV1Node,
  decryptPwMarcoV2Node,
} from "../lib/dynamicStreamResolver";
import {
  extractCookieHeader,
  fetchPwMarcoJson,
  fetchPwMarcoProxyFallback,
  fetchPwMarcoTestPaper,
  getPwMarcoBaseUrl,
  getPwMarcoGuestCookie,
  invalidatePwMarcoFallbackCache,
} from "../lib/pwMarcoFallback";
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

export async function getPwApiUrl() {
  try {
    const [setting] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "pw_api_url"));
    return (setting?.value as string) || "https://pwsecure.gourav23032009.workers.dev/api/pw";
  } catch (e) {
    return "https://pwsecure.gourav23032009.workers.dev/api/pw";
  }
}

const DEFAULT_PWMARCO_URL = "https://web.pwmarco.xyz";
let cachedPwMarcoUrl = DEFAULT_PWMARCO_URL;
let cachedPwMarcoAt = 0;
let latestPwMarcoCookie = "";

function rewriteM3u8Manifest(manifestText: string, baseHref: string, cookieStr?: string): string {
  const isPwMarco = baseHref.includes("pwmarco");
  const isPwGbStudy = baseHref.includes("pwgbstudy.ai.studio");
  const shouldProxy = isPwMarco || isPwGbStudy;
  const ckSuffix = isPwMarco && cookieStr ? `&ck=${encodeURIComponent(cookieStr)}` : "";
  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
          try {
            const abs = new URL(uri, baseHref).href;
            if (shouldProxy) {
              return `URI="/api/proxy?url=${encodeURIComponent(abs)}${ckSuffix}"`;
            }
            return `URI="${abs}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseHref).href;
        if (shouldProxy) {
          return `/api/proxy?url=${encodeURIComponent(abs)}${ckSuffix}`;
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
  invalidatePwMarcoFallbackCache();
}

export async function getPwMarcoUrl(): Promise<string> {
  const now = Date.now();
  if (now - cachedPwMarcoAt < 30_000) {
    return cachedPwMarcoUrl;
  }
  cachedPwMarcoUrl = await getPwMarcoBaseUrl();
  cachedPwMarcoAt = now;
  return cachedPwMarcoUrl;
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
  "de5.net",
  "samfygros.com",
  "s4-cdn.samfygros.com",
  "aryavidya.cc",
  "stream.aryavidya.cc",
  "vidcloud.eu.org",
  "pwgbstudy.ai.studio",
];
const PDF_HOSTS = [
  "static.pw.live",
  "pw.live",
  "cdn.pw.live",
  "d2bps9p1kiy4ka.cloudfront.net",
  "testwave.cc",
  "pwmarco.xyz",
  "web.pwmarco.xyz",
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
      try {
        const resp = await fetch(fullUrl, { headers, signal: AbortSignal.timeout(12000) });
        if (resp.status !== 403) { upstream = resp; break; }
      } catch {
        // try next header variant
      }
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
const STREAM_CACHE = new Map<string, { url: string; clearKeys: Record<string, string> }>();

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
    req.log.warn({ err }, "own-stream-url failed");
    res.status(404).json({ success: false, error: err?.message || "Own resolver unavailable" });
  }
});

const BATCH_SUBJECT_CACHE = new Map<string, { subjectIds: string[]; expiresAt: number }>();

type FastCandidateResult = {
  url: string;
  clearKeys: Record<string, string> | null;
  format: "dash" | "hls";
  title: string;
  source: string;
  sourceId?: string | null;
  expiresAt?: number | null;
  expiresInMs?: number | null;
  refreshInMs?: number | null;
  signatureExpireAt?: number | null;
  signatureRefreshAt?: number | null;
  serverNow?: number | null;
  sessionCookie?: string;
};

const FAST_STREAM_CACHE = new Map<string, { result: FastCandidateResult; cachedAt: number; expiresAt: number }>();
const FAST_STREAM_INFLIGHT = new Map<string, Promise<FastCandidateResult>>();

interface MediaCacheEntry {
  status: number;
  contentType: string;
  body: Buffer;
  expiresAt: number;
}
const MEDIA_CACHE = new Map<string, MediaCacheEntry>();
const MEDIA_INFLIGHT = new Map<string, Promise<MediaCacheEntry | null>>();
const MANIFEST_SEGMENTS_INDEX = new Map<string, { orderedSegments: string[]; cookie: string; expiresAt: number }>();
const SEGMENT_TO_MANIFEST = new Map<string, string>();
let mediaCacheBytes = 0;
const MAX_MEDIA_CACHE_BYTES = 72 * 1024 * 1024;
const MEDIA_CACHE_TTL_MS = 3 * 60_000;

function putMediaCache(url: string, entry: MediaCacheEntry) {
  if (entry.body.length > 20 * 1024 * 1024) return;
  const existing = MEDIA_CACHE.get(url);
  if (existing) {
    mediaCacheBytes -= existing.body.length;
    MEDIA_CACHE.delete(url);
  }
  while (mediaCacheBytes + entry.body.length > MAX_MEDIA_CACHE_BYTES && MEDIA_CACHE.size > 0) {
    const oldestKey = MEDIA_CACHE.keys().next().value;
    if (!oldestKey) break;
    const oldVal = MEDIA_CACHE.get(oldestKey);
    if (oldVal) mediaCacheBytes -= oldVal.body.length;
    MEDIA_CACHE.delete(oldestKey);
  }
  MEDIA_CACHE.set(url, entry);
  mediaCacheBytes += entry.body.length;
}

function getMediaCache(url: string): MediaCacheEntry | null {
  const hit = MEDIA_CACHE.get(url);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    mediaCacheBytes -= hit.body.length;
    MEDIA_CACHE.delete(url);
    return null;
  }
  return hit;
}

function extractM3u8Segments(manifestText: string, baseHref: string): string[] {
  const segs: string[] = [];
  for (const rawLine of manifestText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    try {
      segs.push(new URL(line, baseHref).href);
    } catch {
      // ignore invalid line
    }
  }
  return segs;
}

async function prefetchBinaryAsset(targetUrl: string, cookieStr?: string): Promise<MediaCacheEntry | null> {
  const cached = getMediaCache(targetUrl);
  if (cached) return cached;

  const existingInflight = MEDIA_INFLIGHT.get(targetUrl);
  if (existingInflight) return existingInflight;

  const promise = (async (): Promise<MediaCacheEntry | null> => {
    try {
      const parsed = new URL(targetUrl);
      const isPwMarco =
        parsed.hostname.includes("pwmarco") ||
        parsed.pathname.includes("/api/lm/") ||
        parsed.pathname.includes("/api/ls/");
      const ck = isPwMarco ? (cookieStr || latestPwMarcoCookie || (await getPwMarcoGuestCookie())) : "";
      const headers: Record<string, string> = isPwMarco
        ? {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            Origin: parsed.origin,
            Referer: `${parsed.origin}/watch`,
            Accept: "*/*",
            ...(ck ? { Cookie: ck } : {}),
          }
        : CDN_HEADER_VARIANTS[2];

      const resp = await fetch(targetUrl, { headers, signal: AbortSignal.timeout(45_000) });
      if (!resp.ok) return null;
      const arr = await resp.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length === 0) return null;
      const entry: MediaCacheEntry = {
        status: resp.status,
        contentType: resp.headers.get("content-type") || "video/mp2t",
        body: buf,
        expiresAt: Date.now() + MEDIA_CACHE_TTL_MS,
      };
      putMediaCache(targetUrl, entry);
      return entry;
    } catch {
      return null;
    } finally {
      MEDIA_INFLIGHT.delete(targetUrl);
    }
  })();

  MEDIA_INFLIGHT.set(targetUrl, promise);
  return promise;
}

function prewarmNextSegments(currentSegUrl: string, count = 1) {
  const manifestUrl = SEGMENT_TO_MANIFEST.get(currentSegUrl);
  if (!manifestUrl) return;
  const idxInfo = MANIFEST_SEGMENTS_INDEX.get(manifestUrl);
  if (!idxInfo || idxInfo.expiresAt <= Date.now()) return;
  const pos = idxInfo.orderedSegments.indexOf(currentSegUrl);
  if (pos < 0) return;
  for (let offset = 1; offset <= count; offset++) {
    const nextSeg = idxInfo.orderedSegments[pos + offset];
    if (nextSeg && !getMediaCache(nextSeg) && !MEDIA_INFLIGHT.has(nextSeg)) {
      void prefetchBinaryAsset(nextSeg, idxInfo.cookie);
    }
  }
}

function extractDashPrewarmUrls(mpdText: string, streamUrl: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addUrl = (relOrAbs: string, baseHref: string) => {
    try {
      const abs = new URL(relOrAbs.replace(/&amp;/g, "&"), baseHref).href;
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    } catch {
      // ignore invalid URL
    }
  };

  const baseMatch = mpdText.match(/<BaseURL>([^<]+)<\/BaseURL>/i);
  const rawBase = baseMatch?.[1]?.trim();
  let resolvedBase = streamUrl;
  if (rawBase) {
    try {
      resolvedBase = new URL(rawBase.replace(/&amp;/g, "&"), streamUrl).href;
    } catch {
      resolvedBase = streamUrl;
    }
  }

  // Extract SegmentTemplate pairs (prioritize audio + 480 + 360 + 720)
  const priorityPaths: string[] = [];
  const secondaryPaths: string[] = [];
  const tplMatches = mpdText.matchAll(/<SegmentTemplate\b([^>]+)>/gi);
  for (const m of tplMatches) {
    const attrs = m[1] || "";
    const initAttr = attrs.match(/\binitialization="([^"]+)"/i)?.[1];
    const mediaAttr = attrs.match(/\bmedia="([^"]+)"/i)?.[1];
    const repIdMatch = attrs.match(/\b(?:id)="([^"]+)"/i)?.[1] || "0";
    const startNumMatch = Number(attrs.match(/\bstartNumber="(\d+)"/i)?.[1] || "1");
    const firstNum = Number.isFinite(startNumMatch) && startNumMatch > 0 ? startNumMatch : 1;

    const bucket =
      (initAttr || mediaAttr || "").match(/\/(audio|480|360)\//i)
        ? priorityPaths
        : secondaryPaths;

    if (initAttr) {
      bucket.push(initAttr.replace(/\$RepresentationID\$/g, repIdMatch));
    }
    if (mediaAttr) {
      bucket.push(
        mediaAttr
          .replace(/\$RepresentationID\$/g, repIdMatch)
          .replace(/\$Number(?:%0\d+d)?\$/g, String(firstNum)),
      );
      if ((mediaAttr || "").includes("/audio/") || (mediaAttr || "").includes("/480/")) {
        bucket.push(
          mediaAttr
            .replace(/\$RepresentationID\$/g, repIdMatch)
            .replace(/\$Number(?:%0\d+d)?\$/g, String(firstNum + 1)),
        );
      }
    }
  }

  for (const rel of [...priorityPaths, ...secondaryPaths].slice(0, 10)) {
    addUrl(rel, resolvedBase);
  }
  return out;
}

function prewarmNextDashSegments(currentUrl: string, cookieStr?: string) {
  try {
    const m = currentUrl.match(/^(https?:\/\/[^/]+\/api\/ls\/[^?#]+\/)(\d+)(\.mp4.*)$/i);
    if (!m) return;
    const [, prefix, numStr, suffix] = m;
    const num = Number(numStr);
    if (!Number.isFinite(num) || num < 0) return;
    for (let offset = 1; offset <= 2; offset++) {
      const nextUrl = `${prefix}${num + offset}${suffix}`;
      if (!getMediaCache(nextUrl) && !MEDIA_INFLIGHT.has(nextUrl)) {
        void prefetchBinaryAsset(nextUrl, cookieStr);
      }
    }
  } catch {
    // ignore
  }
}

async function prewarmHlsPipeline(streamUrl: string, cookieStr?: string): Promise<void> {
  if (!streamUrl || !streamUrl.toLowerCase().includes(".m3u8")) return;
  try {
    const parsed = new URL(streamUrl);
    const isPwMarco =
      parsed.hostname.includes("pwmarco") ||
      parsed.pathname.includes("/api/lm/") ||
      parsed.pathname.includes("/api/ls/");
    const isLm = parsed.pathname.includes("/api/lm/");
    const ck = isPwMarco ? (cookieStr || latestPwMarcoCookie || (await getPwMarcoGuestCookie())) : "";
    const headers: Record<string, string> = isPwMarco
      ? {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Origin: parsed.origin,
          Referer: `${parsed.origin}/watch`,
          Accept: "*/*",
          ...(ck ? { Cookie: ck } : {}),
        }
      : CDN_HEADER_VARIANTS[2];

    const entry = getMediaCache(streamUrl);
    let m3u8Text = entry ? entry.body.toString("utf8") : "";
    if (!m3u8Text) {
      const resp = await fetch(streamUrl, { headers, signal: AbortSignal.timeout(15_000) });
      if (!resp.ok) return;
      m3u8Text = await resp.text();
      if (!m3u8Text.includes("#EXTM3U")) return;
      putMediaCache(streamUrl, {
        status: resp.status,
        contentType: "application/vnd.apple.mpegurl",
        body: Buffer.from(m3u8Text, "utf8"),
        expiresAt: Date.now() + 90_000,
      });
    }

    const segments = extractM3u8Segments(m3u8Text, parsed.href);
    if (segments.length > 0) {
      MANIFEST_SEGMENTS_INDEX.set(parsed.href, {
        orderedSegments: segments,
        cookie: ck,
        expiresAt: Date.now() + 10 * 60_000,
      });
      for (const seg of segments) {
        SEGMENT_TO_MANIFEST.set(seg, parsed.href);
      }
      // If this is a master playlist pointing to a child .m3u8, recursively prewarm first variant
      if (segments[0].toLowerCase().includes(".m3u8")) {
        await prewarmHlsPipeline(segments[0], ck);
      } else if (!isLm) {
        // Only buffer small HLS segments; huge /api/lm/ segments stream faster progressively
        void prefetchBinaryAsset(segments[0], ck);
        if (segments[1]) void prefetchBinaryAsset(segments[1], ck);
      }
    }
  } catch {
    // non-fatal warm-up
  }
}

async function prewarmDashManifest(streamUrl: string, cookieStr?: string) {
  try {
    if (!streamUrl) return;
    const ck = cookieStr || latestPwMarcoCookie || (await getPwMarcoGuestCookie());
    const cached = getMediaCache(streamUrl);
    let mpdText = cached ? cached.body.toString("utf8") : "";
    if (!mpdText) {
      const parsed = new URL(streamUrl);
      const headers: Record<string, string> = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "*/*",
        Referer: `${parsed.origin}/`,
        Origin: parsed.origin,
        ...(ck ? { Cookie: ck } : {}),
      };
      const resp = await fetch(streamUrl, { headers, signal: AbortSignal.timeout(12_000) });
      if (!resp.ok) return;
      mpdText = await resp.text();
      if (!mpdText.includes("<MPD")) return;
      putMediaCache(streamUrl, {
        status: resp.status,
        contentType: resp.headers.get("content-type") || "application/dash+xml",
        body: Buffer.from(mpdText, "utf8"),
        expiresAt: Date.now() + 90_000,
      });
    }
    const initAndFirstSegs = extractDashPrewarmUrls(mpdText, streamUrl);
    for (const segUrl of initAndFirstSegs) {
      if (!getMediaCache(segUrl) && !MEDIA_INFLIGHT.has(segUrl)) {
        void prefetchBinaryAsset(segUrl, ck);
      }
    }
  } catch {
    // non-fatal warm-up
  }
}

function normalizeEpochMs(rawVal: unknown): number | null {
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num <= 1_000_000_000) return null;
  return num < 1_000_000_000_000 ? num * 1000 : num;
}

async function resolveFastStreamCandidates(params: {
  batchId: string;
  subjectId: string;
  lectureId: string;
  scheduleId: string;
  title?: string;
  forceRefresh?: boolean;
  preferredSource?: string;
}) {
  const { batchId, subjectId, lectureId, scheduleId, title, forceRefresh, preferredSource } = params;
  const cacheKey = `${batchId}:${lectureId}`;
  const nowCheck = Date.now();
  if (!forceRefresh) {
    const hit = FAST_STREAM_CACHE.get(cacheKey);
    if (hit && hit.expiresAt > nowCheck) {
      if (hit.result.format === "hls") {
        void prewarmHlsPipeline(hit.result.url, hit.result.sessionCookie);
      } else if (hit.result.format === "dash") {
        void prewarmDashManifest(hit.result.url, hit.result.sessionCookie);
      }
      return hit.result;
    }
    const inflight = FAST_STREAM_INFLIGHT.get(cacheKey);
    if (inflight) return inflight;
  }

  const runResolution = async (): Promise<FastCandidateResult> => {
  const base = await getPwMarcoUrl();

  let effectiveSubjectId = subjectId;
  if (!effectiveSubjectId && batchId) {
    // 1. Try exact match from today's schedule first (critical for live classes)
    if (lectureId) {
      try {
        const sched = await fetchPwMarcoProxyFallback(
          `v2/batches/${encodeURIComponent(batchId)}/todays-schedule`,
          `?batchId=${encodeURIComponent(batchId)}`,
        );
        const list = Array.isArray(sched?.body?.data) ? sched!.body.data : [];
        const match = list.find(
          (item: any) =>
            String(item?._id || "") === lectureId ||
            String(item?.data?._id || "") === lectureId,
        );
        const rawSubj = match?.data?.subjectId;
        const matchedSubjId =
          (rawSubj && typeof rawSubj === "object" ? rawSubj._id : rawSubj) ||
          match?.data?.subject_id ||
          match?.data?.subject?._id ||
          "";
        if (matchedSubjId) {
          effectiveSubjectId = String(matchedSubjId);
        }
      } catch {
        // fall through to batch details lookup
      }
    }

    // 2. Fallback to batch details subjects list
    if (!effectiveSubjectId) {
      const cached = BATCH_SUBJECT_CACHE.get(batchId);
      if (cached && cached.expiresAt > Date.now() && cached.subjectIds.length > 0) {
        effectiveSubjectId = cached.subjectIds[0];
      } else {
        try {
          const pwApi = await getPwApiUrl();
          const bRes = await fetch(`${pwApi}/v3/batches/${encodeURIComponent(batchId)}/details`, {
            headers: { Origin: "https://pwx.pages.dev", Referer: "https://pwx.pages.dev/" },
            signal: AbortSignal.timeout(2500),
          });
          if (bRes.ok) {
            const bJson: any = await bRes.json();
            const ids = (Array.isArray(bJson?.data?.subjects) ? bJson.data.subjects : [])
              .filter((s: any) => s?._id && !String(s?.slug || "").includes("notices"))
              .map((s: any) => String(s._id));
            if (ids.length > 0) {
              BATCH_SUBJECT_CACHE.set(batchId, { subjectIds: ids, expiresAt: Date.now() + 5 * 60_000 });
              effectiveSubjectId = ids[0];
            }
          }
        } catch {
          // continue with empty subjectId
        }
      }
    }
  }

  type FastCandidate = FastCandidateResult;

  const racers: Promise<FastCandidate>[] = [];

  // Priority Racer 0: pwgbstudy.ai.studio dynamic HLS stream (per videoId, batchId, subjectId)
  const resolvePwGbStudy = async (): Promise<FastCandidate> => {
    const attemptFetch = async (subjId: string, timeoutMs: number) => {
      const qs = new URLSearchParams();
      if (batchId) qs.set("batchId", batchId);
      if (subjId) qs.set("subjectId", subjId);
      const gbUrl = `https://pwgbstudy.ai.studio/api/stream/${encodeURIComponent(lectureId)}/index.m3u8${qs.toString() ? `?${qs.toString()}` : ""}`;
      const resp = await fetch(gbUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Accept: "application/vnd.apple.mpegurl, text/plain, */*",
          Origin: "https://pwgbstudy.ai.studio",
          Referer: "https://pwgbstudy.ai.studio/",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        const err: any = new Error(`pwgbstudy HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      const body = await resp.text();
      if (!body.includes("#EXTM3U")) throw new Error("pwgbstudy non-HLS response");
      return { gbUrl, body };
    };

    const primarySubj = effectiveSubjectId || lectureId;
    let found: { gbUrl: string; body: string } | null = null;
    try {
      found = await attemptFetch(primarySubj, 18_000);
    } catch (err: any) {
      if (err?.status === 400) throw err;
      // Cold upstream warmup can return a transient 404 or timeout; retry once using lectureId as subjectId
      await new Promise((r) => setTimeout(r, 250));
      found = await attemptFetch(lectureId, 12_000);
    }

    const now = Date.now();
    putMediaCache(found.gbUrl, {
      status: 200,
      contentType: "application/vnd.apple.mpegurl",
      body: Buffer.from(found.body, "utf8"),
      expiresAt: now + 60_000,
    });
    return {
      url: found.gbUrl,
      clearKeys: null,
      format: "hls",
      title: title || "Lecture",
      source: "pwgbstudy",
      expiresAt: now + 2 * 60 * 60_000,
      expiresInMs: 2 * 60 * 60_000,
      refreshInMs: 30 * 60_000,
    };
  };

  // Racer 1: Configured Own PW Tokens (instant if enrolled)
  const ownTokenPromise: Promise<FastCandidate> | null =
    batchId && lectureId
      ? (async () => {
          const own = await resolveWithOwnPwTokens({
            batchId,
            childId: lectureId,
            videoId: lectureId,
            forceRefresh,
          });
          if (!own?.url) throw new Error("own-token unavailable");
          const now = Date.now();
          const expiresInMs = own.signatureExpireAt ? Math.max(0, own.signatureExpireAt - now) : null;
          return {
            url: own.url,
            clearKeys: null,
            format: own.container === "DASH" ? "dash" : "hls",
            title: title || "Lecture",
            source: own.source,
            expiresAt: own.signatureExpireAt ?? null,
            expiresInMs,
            refreshInMs: expiresInMs ? Math.max(15_000, Math.min(90_000, expiresInMs - 30_000)) : null,
            signatureExpireAt: own.signatureExpireAt ?? null,
          };
        })()
      : null;

  // Priority Racer 1: web.pwmarco.xyz /api/lecture-stream (main stream source)
  const resolvePwMarcoLectureStream = async (): Promise<FastCandidate> => {
    const qs = new URLSearchParams({
      batchId: batchId || "",
      subjectId: effectiveSubjectId || "",
      childId: lectureId,
      title: title || "Lecture",
    });
    const attemptFetch = (timeoutMs = 11_000) =>
      fetchPwMarcoJson(`/api/lecture-stream?${qs.toString()}`, {
        referer: `${base}/watch?batchId=${encodeURIComponent(batchId || "")}`,
        timeoutMs,
        max5xxRetries: 1,
      });
    let r = await attemptFetch(11_000).catch(() => null);
    let inner = r?.data?.data ?? r?.data;
    let rawSrc =
      inner?.url ||
      inner?.mpd_url ||
      inner?.m3u8_url ||
      inner?.hls_url ||
      inner?.videoUrl ||
      r?.data?.src ||
      "";
    if (!rawSrc || typeof rawSrc !== "string") {
      await getPwMarcoGuestCookie(true).catch(() => "");
      r = await attemptFetch(6_000).catch(() => null);
      inner = r?.data?.data ?? r?.data;
      rawSrc =
        inner?.url ||
        inner?.mpd_url ||
        inner?.m3u8_url ||
        inner?.hls_url ||
        inner?.videoUrl ||
        r?.data?.src ||
        "";
    }
    if (!r || !rawSrc || typeof rawSrc !== "string") {
      throw new Error("lecture-stream empty");
    }
    if (r.cookie) latestPwMarcoCookie = r.cookie;
    const fullSrc = rawSrc.startsWith("http")
      ? rawSrc
      : `${base}${rawSrc.startsWith("/") ? "" : "/"}${rawSrc}`;
    const isDash =
      String(inner?.video_container || inner?.videoContainer || inner?.format || "").toLowerCase() === "dash" ||
      fullSrc.toLowerCase().includes(".mpd");
    let clearKeys: Record<string, string> | null = inner?.clearKeys || r.data?.clearKeys || null;
    if (clearKeys && Object.keys(clearKeys).length > 0) {
      rememberClearKeys(lectureId, clearKeys);
    } else if (isDash) {
      const known = getKnownClearKeys(lectureId);
      if (known) {
        clearKeys = known;
      } else {
        throw new Error("lecture-stream DASH missing clearKeys");
      }
    }
    const sigExp = normalizeEpochMs(inner?.signatureExpireAt ?? inner?.expiresAt ?? r.data?.expiresAt);
    const sigRef = normalizeEpochMs(inner?.signatureRefreshAt ?? inner?.refreshAt ?? r.data?.refreshAt);
    const now = Date.now();
    return {
      url: fullSrc,
      clearKeys,
      format: isDash ? "dash" : "hls",
      title: inner?.topic || inner?.title || title || "Lecture",
      source: "pwmarco-lecture-stream",
      sourceId: inner?.sourceId || null,
      expiresAt: sigExp,
      expiresInMs: sigExp ? Math.max(0, sigExp - now) : null,
      refreshInMs: sigRef ? Math.max(15_000, sigRef - now) : null,
      signatureExpireAt: sigExp,
      signatureRefreshAt: sigRef,
      serverNow: normalizeEpochMs(inner?.serverNow) ?? null,
      sessionCookie: r.cookie || latestPwMarcoCookie,
    };
  };

  // Run web.pwmarco.xyz (+ own-token if configured) as the main player source first
  if (!preferredSource || preferredSource === "pwmarco-lecture-stream" || preferredSource === "own-token") {
    const primaryChecks: Promise<FastCandidate>[] = [resolvePwMarcoLectureStream()];
    if (ownTokenPromise) primaryChecks.push(ownTokenPromise);
    try {
      const primaryWinner = await Promise.any(primaryChecks);
      const nowDone = Date.now();
      FAST_STREAM_CACHE.set(cacheKey, {
        result: primaryWinner,
        cachedAt: nowDone,
        expiresAt: nowDone + 5 * 60_000,
      });
      return primaryWinner;
    } catch {
      // Fall through to pwgbstudy + remaining fallback resolvers
    }
  } else if (preferredSource === "pwgbstudy") {
    try {
      const gbWinner = await resolvePwGbStudy();
      const nowDone = Date.now();
      FAST_STREAM_CACHE.set(cacheKey, {
        result: gbWinner,
        cachedAt: nowDone,
        expiresAt: nowDone + 5 * 60_000,
      });
      return gbWinner;
    } catch {
      // Fall through to racers
    }
  }

  if (ownTokenPromise && preferredSource && preferredSource !== "pwmarco-lecture-stream" && preferredSource !== "own-token") {
    racers.push(ownTokenPromise);
  }
  if (preferredSource && preferredSource !== "pwmarco-lecture-stream" && preferredSource !== "own-token") {
    racers.push(resolvePwMarcoLectureStream());
  }
  // Fallback Racer: pwgbstudy.ai.studio dynamic HLS stream
  racers.push(resolvePwGbStudy());

  // Racer 3: Dynamic Stream Resolvers (peedablu / custom admin APIs, 6.5s timeout)
  if (batchId && lectureId) {
    racers.push(
      (async () => {
        const dyn = await resolveWithDynamicResolvers({
          batchId,
          subjectId: effectiveSubjectId,
          childId: lectureId,
          lectureId,
          scheduleId,
          forceRefresh,
        });
        if (!dyn?.url) throw new Error("dynamic resolver unavailable");
        let clearKeys = dyn.clearKeys;
        if (clearKeys && Object.keys(clearKeys).length > 0) {
          rememberClearKeys(lectureId, clearKeys);
        } else if (dyn.format === "dash") {
          const known = getKnownClearKeys(lectureId);
          if (known) {
            clearKeys = known;
          } else {
            throw new Error("dynamic resolver DASH missing clearKeys");
          }
        }
        const resolvedUrl = dyn.url.startsWith("/") ? `${base}${dyn.url}` : dyn.url;
        return {
          url: resolvedUrl,
          clearKeys,
          format: dyn.format,
          title: dyn.title,
          source: dyn.source,
          sourceId: dyn.raw?.vid || null,
          expiresAt: dyn.signatureExpireAt ?? null,
          expiresInMs: dyn.expiresInMs ?? null,
          refreshInMs: dyn.refreshInMs ?? null,
          signatureExpireAt:
            dyn.signatureExpireAt ??
            normalizeEpochMs(dyn.raw?.data?.signatureExpireAt ?? dyn.raw?.signatureExpireAt) ??
            null,
          signatureRefreshAt:
            normalizeEpochMs(dyn.raw?.data?.signatureRefreshAt ?? dyn.raw?.signatureRefreshAt) ??
            null,
          serverNow: normalizeEpochMs(dyn.raw?.data?.serverNow ?? dyn.raw?.serverNow) ?? null,
          sessionCookie: latestPwMarcoCookie || undefined,
        };
      })(),
    );
  }

  // Racer 4: learnbyakp fast video API (~250ms–3s when supported)
  if (batchId && lectureId) {
    racers.push(
      (async () => {
        const qs = new URLSearchParams({
          batchId,
          childId: lectureId,
          batch_id: batchId,
          video_id: lectureId,
          ...(effectiveSubjectId ? { subjectId: effectiveSubjectId, subject_id: effectiveSubjectId } : {}),
        });
        const resp = await fetch(`https://learnbyakp.onrender.com/api/video-url?${qs.toString()}`, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            Accept: "application/json, */*",
            Referer: "https://learnbyakp.online/",
            Origin: "https://learnbyakp.online",
          },
          signal: AbortSignal.timeout(4500),
        });
        if (!resp.ok) throw new Error(`akp HTTP ${resp.status}`);
        const d: any = await resp.json().catch(() => null);
        const url = d?.url || d?.directUrl || d?.streamUrl;
        if (!url || typeof url !== "string") throw new Error("akp empty");
        const isDash = url.toLowerCase().includes(".mpd");
        let clearKeys: Record<string, string> | null = d?.clearKeys || null;
        if (clearKeys && Object.keys(clearKeys).length > 0) {
          rememberClearKeys(lectureId, clearKeys);
        } else if (isDash) {
          const known = getKnownClearKeys(lectureId);
          if (known) {
            clearKeys = known;
          } else {
            throw new Error("akp DASH missing clearKeys");
          }
        }
        return {
          url,
          clearKeys,
          format: isDash ? "dash" : "hls",
          title: d?.topic || title || "Lecture",
          source: "learnbyakp",
        };
      })(),
    );
  }

  // Racer 5: stream.aryavidya.cc (fast challenge-solved stream extractor, incl. de5.net / samfygros)
  if (batchId && lectureId) {
    racers.push(
      (async () => {
        const av = await resolveStreamWithAryavidya(
          batchId,
          effectiveSubjectId,
          lectureId,
          title,
        );
        if (!av?.streamUrl) throw new Error("aryavidya unavailable");
        const isDash = av.streamUrl.toLowerCase().includes(".mpd");
        let clearKeys: Record<string, string> | null = av.clearKeys || null;
        if (clearKeys && Object.keys(clearKeys).length > 0) {
          rememberClearKeys(lectureId, clearKeys);
        } else if (isDash) {
          const known = getKnownClearKeys(lectureId);
          if (known) {
            clearKeys = known;
          } else {
            throw new Error("aryavidya DASH missing clearKeys");
          }
        }
        return {
          url: av.streamUrl,
          clearKeys,
          format: isDash ? "dash" : "hls",
          title: av.title || title || "Lecture",
          source: "aryavidya",
        };
      })(),
    );

    // Racer 6: vidcloud.eu.org extractor (returns fast on 403 or resolves when accessible)
    racers.push(
      (async () => {
        const vc = await resolveStreamWithVidcloud(
          batchId,
          effectiveSubjectId,
          lectureId,
        );
        if (!vc?.streamUrl) throw new Error("vidcloud unavailable");
        const isDash = vc.streamUrl.toLowerCase().includes(".mpd");
        let clearKeys: Record<string, string> | null = vc.clearKeys || null;
        if (clearKeys && Object.keys(clearKeys).length > 0) {
          rememberClearKeys(lectureId, clearKeys);
        } else if (isDash) {
          const known = getKnownClearKeys(lectureId);
          if (known) {
            clearKeys = known;
          } else {
            throw new Error("vidcloud DASH missing clearKeys");
          }
        }
        return {
          url: vc.streamUrl,
          clearKeys,
          format: isDash ? "dash" : "hls",
          title: vc.title || title || "Lecture",
          source: "vidcloud",
        };
      })(),
    );
  }

  const raceWinnerPromise = preferredSource
    ? (() => {
        let preferredDone = false;
        const markDone = () => {
          preferredDone = true;
        };
        const delayedRacers = racers.map((p) =>
          p
            .then((res) => {
              if (res.source === preferredSource) {
                markDone();
                return res;
              }
              return new Promise<FastCandidate>((resolve) => {
                const deadline = Date.now() + 1200;
                const check = () => {
                  if (preferredDone || Date.now() >= deadline) {
                    resolve(res);
                  } else {
                    setTimeout(check, 60);
                  }
                };
                check();
              });
            })
            .catch((err) => {
              throw err;
            }),
        );
        return Promise.any(delayedRacers);
      })()
    : Promise.any(racers);

  const winner = await Promise.race([
    raceWinnerPromise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Fast stream race timeout")), 12_000),
    ),
  ]);
  const nowDone = Date.now();
  const ttlMs = winner.expiresInMs && winner.expiresInMs > 15_000
    ? Math.min(90_000, winner.expiresInMs - 15_000)
    : 60_000;
  FAST_STREAM_CACHE.set(cacheKey, {
    result: winner,
    cachedAt: nowDone,
    expiresAt: nowDone + ttlMs,
  });
  if (winner.format === "hls") {
    void prewarmHlsPipeline(winner.url, winner.sessionCookie);
  } else if (winner.format === "dash") {
    void prewarmDashManifest(winner.url, winner.sessionCookie);
  }
  return winner;
  };

  if (forceRefresh) {
    FAST_STREAM_CACHE.delete(cacheKey);
    return runResolution();
  }
  const p = runResolution().finally(() => {
    FAST_STREAM_INFLIGHT.delete(cacheKey);
  });
  FAST_STREAM_INFLIGHT.set(cacheKey, p);
  return p;
}

proxyRouter.all("/prefetch-stream", async (req, res) => {
  const input = {
    ...(req.query as Record<string, string>),
    ...(req.body && typeof req.body === "object" ? req.body : {}),
  } as Record<string, string>;
  const bId = String(input.batchId || "").trim();
  const sId = String(input.subjectId || "").trim();
  const lId = String(input.lectureId || input.childId || input.videoId || "").trim();
  const title = String(input.title || "").trim();
  applySiteCors(req, res);
  if (!bId || !lId) {
    res.json({ ok: false });
    return;
  }
  void resolveFastStreamCandidates({
    batchId: bId,
    subjectId: sId,
    lectureId: lId,
    scheduleId: lId,
    title: title || "Lecture",
  }).catch(() => {});
  res.json({ ok: true, warming: true });
});

// ── pwmarco primary stream URL proxy (races all fast providers in parallel) ───
proxyRouter.get("/pwmarco-primary-stream", async (req, res) => {
  const { batchId, subjectId, lectureId, scheduleId, childId, videoId, title, refresh, preferredSource } = req.query as Record<string, string>;
  const forceRefresh = refresh === "1" || refresh === "true";

  const effectiveBatchId = batchId || "";
  let effectiveSubjectId = subjectId || "";
  if (effectiveSubjectId.includes("[object") || effectiveSubjectId.includes("%5Bobject")) {
    effectiveSubjectId = "";
  }
  const effectiveLectureId = lectureId || childId || videoId || "";
  const effectiveScheduleId = scheduleId || childId || lectureId || "";

  if (!effectiveLectureId) {
    res.status(400).json({ success: false, error: "Missing lectureId / childId" });
    return;
  }

  res.setHeader("Cache-Control", "no-store");
  try {
    const resolved = await resolveFastStreamCandidates({
      batchId: effectiveBatchId,
      subjectId: effectiveSubjectId,
      lectureId: effectiveLectureId,
      scheduleId: effectiveScheduleId,
      title,
      forceRefresh,
      preferredSource: preferredSource || undefined,
    });
    const ck =
      resolved.source === "pwgbstudy"
        ? ""
        : resolved.sessionCookie || latestPwMarcoCookie || (await getPwMarcoGuestCookie());
    res.json({
      success: true,
      data: {
        url: resolved.url,
        clearKeys: resolved.clearKeys,
        format: resolved.format,
        title: resolved.title,
        sourceId: resolved.sourceId ?? null,
        source: resolved.source,
        expiresAt: resolved.expiresAt ?? null,
        expiresInMs: resolved.expiresInMs ?? null,
        refreshInMs: resolved.refreshInMs ?? null,
        signatureExpireAt: resolved.signatureExpireAt ?? null,
        signatureRefreshAt: resolved.signatureRefreshAt ?? null,
        serverNow: resolved.serverNow ?? null,
      },
      ...(ck ? { sessionCookie: ck } : {}),
    });
  } catch {
    res.status(404).json({ success: false, error: "Stream unavailable across candidates" });
  }
});

// ── pwmarco video URL proxy ───────────────────────────────────────────────────
proxyRouter.get("/pwmarco-video-url", async (req, res) => {
  const { batchId, childId, subjectId, urlType, videoId, topicId, refresh } = req.query as Record<string, string>;
  const targetId = childId || videoId || "";

  // Check cached / known streams
  if (targetId && STREAM_CACHE.has(targetId)) {
    const cached = STREAM_CACHE.get(targetId)!;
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

  // Fast parallel race through active fast resolvers first (avoids 20s sequential 404 stalls)
  try {
    const fast = await resolveFastStreamCandidates({
      batchId: batchId || "",
      subjectId: subjectId || "",
      lectureId: targetId,
      scheduleId: targetId,
      forceRefresh: refresh === "1" || refresh === "true",
    });
    if (fast?.url) {
      res.json({
        success: true,
        data: {
          url: fast.url,
          clearKeys: fast.clearKeys,
          format: fast.format,
          title: fast.title,
          sourceId: fast.sourceId ?? null,
        },
        ...(fast.sessionCookie || latestPwMarcoCookie
          ? { sessionCookie: fast.sessionCookie || latestPwMarcoCookie }
          : {}),
      });
      return;
    }
  } catch {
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
      signal: AbortSignal.timeout(8000),
    });
    const cookieStr = extractCookieHeader(upstream.headers);
    if (cookieStr) {
      latestPwMarcoCookie = cookieStr;
    }
    const rawText = await upstream.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    if (!upstream.ok || !data || typeof data !== "object" || Array.isArray(data)) {
      res.status(404).json({ success: false, error: "Stream unavailable from provider" });
      return;
    }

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
        res.status(200).json({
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
    if (data?.data?.url) {
      res.status(200).json({
        ...data,
        ...(cookieStr ? { sessionCookie: cookieStr } : {}),
      });
      return;
    }
    res.status(404).json({ success: false, error: "Stream unavailable" });
  } catch (e: any) {
    res.status(404).json({ success: false, error: e?.message || "Stream unavailable" });
  }
});

// ── pwmarco stream URL proxy (live classes — fast parallel race with guest cookie) ──
proxyRouter.get("/pwmarco-stream-url", async (req, res) => {
  const { batchId, parentId, subjectId, childId, videoId, title, refresh } = req.query as Record<string, string>;
  const targetBatch = batchId || parentId || "";
  let effectiveSubjectId = subjectId || "";
  if (effectiveSubjectId.includes("[object") || effectiveSubjectId.includes("%5Bobject")) {
    effectiveSubjectId = "";
  }
  const targetChild = childId || videoId || "";
  const forceRefresh = refresh === "1" || refresh === "true";
  const base = await getPwMarcoUrl();

  if (!targetChild) {
    res.status(400).json({ success: false, error: "Missing childId / videoId" });
    return;
  }

  const queryParams = new URLSearchParams(req.query as any);
  if (targetBatch && !queryParams.get("parentId")) queryParams.set("parentId", targetBatch);
  if (effectiveSubjectId) queryParams.set("subjectId", effectiveSubjectId);
  const query = queryParams.toString();

  const racers: Promise<any>[] = [
    resolveFastStreamCandidates({
      batchId: targetBatch,
      subjectId: effectiveSubjectId,
      lectureId: targetChild,
      scheduleId: targetChild,
      title: title || undefined,
      forceRefresh,
    }).then((r) => ({
      success: true,
      data: {
        url: r.url,
        streamUrl: r.url,
        clearKeys: r.clearKeys,
        format: r.format,
        topic: r.title,
        source: r.source,
        sourceId: r.sourceId ?? null,
        expiresAt: r.expiresAt ?? null,
        expiresInMs: r.expiresInMs ?? null,
        refreshInMs: r.refreshInMs ?? null,
        signatureExpireAt: r.signatureExpireAt ?? null,
        signatureRefreshAt: r.signatureRefreshAt ?? null,
        serverNow: r.serverNow ?? null,
      },
      sessionCookie: r.sessionCookie || latestPwMarcoCookie,
    })),
    (async () => {
      const r = await fetchPwMarcoJson(`/api/stream-url?${query}`, {
        referer: `${base}/watch`,
        timeoutMs: 11_500,
      });
      if (r.cookie) latestPwMarcoCookie = r.cookie;
      const inner = r.data?.data ?? r.data;
      const rawSrc = inner?.url || inner?.videoUrl || r.data?.src || "";
      if (!rawSrc || typeof rawSrc !== "string") throw new Error("stream-url empty");
      const fullSrc = rawSrc.startsWith("http")
        ? rawSrc
        : `${base}${rawSrc.startsWith("/") ? "" : "/"}${rawSrc}`;
      const isDash =
        String(inner?.video_container || inner?.videoContainer || inner?.format || "").toLowerCase() === "dash" ||
        fullSrc.toLowerCase().includes(".mpd");
      let clearKeys: Record<string, string> | null = inner?.clearKeys || r.data?.clearKeys || null;
      if (clearKeys && Object.keys(clearKeys).length > 0) {
        rememberClearKeys(targetChild, clearKeys);
      } else if (isDash) {
        const known = getKnownClearKeys(targetChild);
        if (known) {
          clearKeys = known;
        } else {
          throw new Error("stream-url DASH missing clearKeys");
        }
      }
      const sigExp = normalizeEpochMs(inner?.signatureExpireAt ?? inner?.expiresAt ?? r.data?.expiresAt);
      const sigRef = normalizeEpochMs(inner?.signatureRefreshAt ?? inner?.refreshAt ?? r.data?.refreshAt);
      const now = Date.now();
      return {
        success: true,
        data: {
          ...(typeof inner === "object" && inner ? inner : {}),
          url: fullSrc,
          streamUrl: fullSrc,
          clearKeys,
          format: isDash ? "dash" : "hls",
          topic: inner?.topic || inner?.title || r.data?.title || title,
          source: "pwmarco-stream-url",
          expiresAt: sigExp,
          expiresInMs: sigExp ? Math.max(0, sigExp - now) : null,
          refreshInMs: sigRef ? Math.max(15_000, sigRef - now) : null,
          signatureExpireAt: sigExp,
          signatureRefreshAt: sigRef,
          serverNow: normalizeEpochMs(inner?.serverNow) ?? null,
        },
        sessionCookie: r.cookie || latestPwMarcoCookie,
      };
    })(),
  ];

  try {
    const winner = await Promise.any(racers);
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(winner);
  } catch (e: any) {
    res.status(404).json({ success: false, error: e?.message || "Live stream unavailable" });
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
      signal: AbortSignal.timeout(10000),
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
    req.log.warn({ err }, "vidcloud-stream fetch failed");
    applySiteCors(req, res);
    res.json({ urls: [], playUrl: vidcloudUrl, pageLength: 0 });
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

    // Rewrite static relative API calls to our backend proxy
    html = html.replace(/(["\x27`])(?:\.\/)?api\//g, "$1/api/aryavidya-proxy/api/");
    html = html.replace(/(["\x27`])(?:\.\/)?arshya\//g, "$1/api/aryavidya-proxy/arshya/");
    html = html.replace(/<script[^>]*rocket-loader[^>]*><\/script>/gi, '');

    // Remove third-party Telegram channel links
    html = html.replace(/https:\/\/t\.me\/\+7ZOFDDkVnTBjM2E1/g, "#");
    html = html.replace(/https:\/\/t\.me\/curropted_files/g, "#");

    // Inject runtime fetch/XHR interceptor (handles obfuscated runtime strings like api/video-url-details.php)
    // plus _pw_sec_chk cookie token when solved
    const tokenJs = token
      ? `try{document.cookie="_pw_sec_chk=${token}; path=/; max-age=86400;";window._pw_sec_token="${token}";}catch(e){}`
      : "";
    const headInterceptor = `<script>(function(){${tokenJs}
function rewriteAryaUrl(u){
  if(typeof u!=="string")return u;
  if(u.indexOf("/api/aryavidya-proxy/")!==-1)return u;
  if(u.indexOf("https://stream.aryavidya.cc/")===0)return "/api/aryavidya-proxy/"+u.slice("https://stream.aryavidya.cc/".length);
  if(u.indexOf("http://stream.aryavidya.cc/")===0)return "/api/aryavidya-proxy/"+u.slice("http://stream.aryavidya.cc/".length);
  var c=u.replace(/^\\.\\//,"");
  if(c.indexOf("/api/")===0)return "/api/aryavidya-proxy"+c;
  if(c.indexOf("api/")===0||c.indexOf("arshya/")===0)return "/api/aryavidya-proxy/"+c;
  return u;
}
if(typeof window.fetch==="function"){
  var origFetch=window.fetch.bind(window);
  window.fetch=function(input,init){
    try{
      if(typeof input==="string"){input=rewriteAryaUrl(input);}
      else if(input&&typeof input.url==="string"){
        var nu=rewriteAryaUrl(input.url);
        if(nu!==input.url)input=new Request(nu,input);
      }
    }catch(e){}
    return origFetch(input,init);
  };
}
if(typeof XMLHttpRequest!=="undefined"){
  var origOpen=XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open=function(method,url){
    try{if(typeof url==="string")arguments[1]=rewriteAryaUrl(url);}catch(e){}
    return origOpen.apply(this,arguments);
  };
}
})();</script>`;

    if (token) {
      html = html.replace(/getCookie\(['"]_pw_sec_chk['"]\)/g, `(getCookie('_pw_sec_chk') || '${token}')`);
    }
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}${headInterceptor}`);
    } else {
      html = `${headInterceptor}${html}`;
    }

    res.removeHeader("X-Frame-Options");
    res.removeHeader("Content-Security-Policy");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    applySiteCors(req, res);
    if (token) {
      const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
      res.setHeader(
        "Set-Cookie",
        isHttps
          ? `_pw_sec_chk=${token}; Path=/; SameSite=None; Secure`
          : `_pw_sec_chk=${token}; Path=/; SameSite=Lax`,
      );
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
    req.log.warn({ err }, "resolve-stream failed");
    res.status(404).json({ success: false, error: "Stream resolver unavailable" });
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
      data = null;
    }
    applySiteCors(req, res);
    if (!resp.ok || !data) {
      res.status(resp.status >= 500 || !resp.status ? 404 : resp.status).json({
        success: false,
        error: data?.message || data?.error || `Provider unavailable (HTTP ${resp.status})`,
      });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=300");
    res.status(200).json(data);
  } catch (err) {
    req.log.warn({ err }, "akp-video-url proxy fetch failed");
    res.status(404).json({ success: false, error: "Provider unavailable" });
  }
});

// ── PW lecture slides + attachments ─────────────────────────────────────────
// Keeps the browser independent of the upstream API's CORS and normalizes the
// two schedule endpoints into the small shape the video player needs.
const OBJECT_ID = /^[a-f\d]{24}$/i;

function pwAssetUrl(asset: any, fallback?: string): string {
  if (asset?.baseUrl && asset?.key) return `${asset.baseUrl}${asset.key}`;
  if (asset?.url && /^https?:\/\//i.test(asset.url)) return asset.url;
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
    const [slidesRes, detailsRes] = await Promise.allSettled([
      fetch(`${base}/slides`, { headers: pwHeaders, signal: AbortSignal.timeout(12000) }),
      fetch(`${base}/schedule-details`, { headers: pwHeaders, signal: AbortSignal.timeout(12000) }),
    ]);
    const slidesResponse = slidesRes.status === "fulfilled" ? slidesRes.value : null;
    const detailsResponse = detailsRes.status === "fulfilled" ? detailsRes.value : null;

    if (!slidesResponse?.ok && !detailsResponse?.ok) {
      const st = detailsResponse?.status ?? slidesResponse?.status ?? 404;
      const upstreamStatus = st >= 400 && st < 500 ? st : 404;
      res.status(upstreamStatus).json({ success: false, error: "Lecture resources are unavailable" });
      return;
    }

    const [slidesJson, detailsJson] = await Promise.all([
      slidesResponse?.ok ? (slidesResponse.json().catch(() => null) as Promise<any>) : Promise.resolve(null),
      detailsResponse?.ok ? (detailsResponse.json().catch(() => null) as Promise<any>) : Promise.resolve(null),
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
    req.log.warn({ err }, "PW schedule assets proxy failed");
    res.status(404).json({ success: false, error: "Failed to load lecture resources" });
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

    const safeName = (requestedName || "pwx-video.mp4")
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
      signal: AbortSignal.timeout(10000),
    });

    const rawText = await upstream.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    applySiteCors(req, res);
    if (!data || upstream.status >= 500) {
      res.status(404).json({ success: false, error: "Video details unavailable" });
      return;
    }
    if (upstream.ok) {
      res.setHeader("Cache-Control", "public, max-age=300");
    }
    res.status(upstream.status).json(data);
  } catch (err) {
    req.log.warn({ err }, "pw-video proxy fetch failed");
    res.status(404).json({ success: false, error: "Video details unavailable" });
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
    if (!resolved || !resolved.key) {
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
    req.log.warn({ err }, "GetPdf resolution error");
    res.status(404).json({ error: "Failed to resolve PDF key", details: err?.message });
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

  let fullUrl = rawUrl.trim();
  if (!fullUrl.startsWith("http")) {
    const firstSeg = fullUrl.replace(/^\/+/, "").split("/")[0] || "";
    if (!isAllowedPdfHost(firstSeg) && !firstSeg.includes(".")) {
      fullUrl = `https://static.pw.live/${fullUrl.replace(/^\/+/, "")}`;
    } else {
      fullUrl = `https://${fullUrl.replace(/^\/+/, "")}`;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(fullUrl);
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  if (!parsed.pathname || parsed.pathname === "/") {
    res.status(404).json({ error: "Missing PDF file path" });
    return;
  }

  if (!isAllowedPdfHost(parsed.hostname)) {
    res.status(403).json({ error: "Host not allowed" });
    return;
  }

  try {
    const fetchPdfCandidate = async (candidateUrl: string) => {
      let cUrl: URL;
      try {
        cUrl = new URL(candidateUrl);
      } catch {
        return null;
      }
      const isMarcoPdf = cUrl.hostname.includes("pwmarco");
      const pdfCookie = isMarcoPdf ? await getPwMarcoGuestCookie() : "";
      const upstream = await fetch(candidateUrl, {
        redirect: "follow",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Referer": isMarcoPdf ? `${cUrl.origin}/study` : "https://www.pw.live/",
          "Origin": isMarcoPdf ? cUrl.origin : "https://www.pw.live",
          ...(pdfCookie ? { Cookie: pdfCookie } : {}),
        },
        signal: AbortSignal.timeout(20000),
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      const upstreamCt = (upstream.headers.get("content-type") || "").toLowerCase();
      const headStr = buf.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
      const looksHtml =
        upstreamCt.includes("text/html") ||
        headStr.startsWith("<!doctype") ||
        headStr.startsWith("<html");
      return { upstream, buf, upstreamCt, looksHtml };
    };

    const mediaMatch = parsed.hostname.includes("pwmarco")
      ? parsed.pathname.match(/^\/api\/media\/[^/]+\/(.+)$/i)
      : null;
    const candidates = mediaMatch?.[1]
      ? [`https://static.pw.live/${mediaMatch[1].replace(/^\/+/, "")}`, fullUrl]
      : [fullUrl];

    let chosen: Awaited<ReturnType<typeof fetchPdfCandidate>> = null;
    for (const candidateUrl of candidates) {
      const attempt = await fetchPdfCandidate(candidateUrl).catch(() => null);
      if (attempt && attempt.upstream.ok && !attempt.looksHtml && attempt.buf.length > 0) {
        chosen = attempt;
        break;
      }
      if (!chosen && attempt) {
        chosen = attempt;
      }
    }

    if (!chosen || !chosen.upstream.ok || chosen.looksHtml || chosen.buf.length === 0) {
      applySiteCors(req, res);
      res.status(chosen && chosen.upstream.status >= 400 ? chosen.upstream.status : 404).json({
        error: "PDF file unavailable from upstream",
      });
      return;
    }

    const { buf, upstreamCt } = chosen;

    const safeFilename = (filename || "Document.pdf").replace(/[^a-zA-Z0-9_.\- ]/g, "_");

    applySiteCors(req, res);
    res.setHeader(
      "Content-Type",
      upstreamCt && !upstreamCt.includes("octet-stream") ? upstreamCt : "application/pdf",
    );
    res.setHeader("Cache-Control", "public, max-age=3600");
    if (download) {
      res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(safeFilename)}"`);
    } else {
      res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(safeFilename)}"`);
    }
    res.setHeader("Content-Length", String(buf.length));
    res.status(200).end(buf);
  } catch (err) {
    req.log.error({ err }, "pdf proxy fetch failed");
    res.status(502).json({ error: "Upstream fetch failed" });
  }
});

proxyRouter.get("/proxy", async (req, res) => {
  if (req.query.ping === "1") {
    applySiteCors(req, res);
    res.json({ ok: true, service: "pwx-video-proxy" });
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

  const isPwGbStudyTarget =
    parsed.hostname === "pwgbstudy.ai.studio" || parsed.hostname.endsWith(".pwgbstudy.ai.studio");
  const isPwMarcoTarget =
    !isPwGbStudyTarget &&
    ((pwMarcoHost && parsed.hostname === pwMarcoHost) ||
      parsed.hostname.includes("pwmarco") ||
      parsed.pathname.includes("/recorded-stream/") ||
      parsed.pathname.includes("/api/ls/") ||
      parsed.pathname.includes("/api/lm/") ||
      parsed.pathname.includes("/api/media/"));

  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");

  try {
    let effectiveCookie = cookieOverride || latestPwMarcoCookie;
    if (isPwMarcoTarget && !effectiveCookie) {
      effectiveCookie = await getPwMarcoGuestCookie();
      if (effectiveCookie) latestPwMarcoCookie = effectiveCookie;
    }

    const lowerPath = parsed.pathname.toLowerCase();
    const isLmResource = parsed.pathname.includes("/api/lm/") && !lowerPath.endsWith(".m3u8");
    const isDashManifestPath = lowerPath.endsWith(".mpd") || lowerPath.endsWith(".xml");
    const isDashSegPath = parsed.pathname.includes("/api/ls/") && lowerPath.endsWith(".mp4");
    const isHlsManifestPath = lowerPath.endsWith(".m3u8");

    // 1. Serve from prefetched/in-flight media cache for instant sub-10ms response
    const cachedMedia = getMediaCache(parsed.href);
    if (cachedMedia) {
      if (isDashManifestPath) {
        const mpdText = cachedMedia.body.toString("utf8");
        const rawNoQuery = rawUrl.split("?")[0];
        const basePath = rawNoQuery.substring(0, rawNoQuery.lastIndexOf("/") + 1);
        res.status(200);
        res.setHeader("Content-Type", "application/dash+xml");
        res.setHeader("Cache-Control", "no-store");
        res.end(injectBaseUrl(mpdText, basePath));
        return;
      }
      if (isHlsManifestPath) {
        const m3u8Text = cachedMedia.body.toString("utf8");
        res.status(200);
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-store");
        res.end(rewriteM3u8Manifest(m3u8Text, parsed.href, effectiveCookie));
        return;
      }
      if (isDashSegPath) {
        prewarmNextDashSegments(parsed.href, effectiveCookie);
      } else if (isLmResource) {
        prewarmNextSegments(parsed.href, 2);
      }
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const total = cachedMedia.body.length;
          const start = Math.min(Number(m[1]), total - 1);
          const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
          const slice = cachedMedia.body.subarray(start, end + 1);
          res.status(206);
          res.setHeader("Content-Type", cachedMedia.contentType || "video/mp2t");
          res.setHeader("Accept-Ranges", "bytes");
          res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
          res.setHeader("Content-Length", String(slice.length));
          res.end(slice);
          return;
        }
      }
      res.status(200);
      res.setHeader("Content-Type", cachedMedia.contentType || "video/mp2t");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Length", String(cachedMedia.body.length));
      res.end(cachedMedia.body);
      return;
    }

    // Coalesce onto an already in-flight segment prefetch instead of paying a second cold TTFB
    const inflightMedia = MEDIA_INFLIGHT.get(parsed.href);
    if (inflightMedia && !isHlsManifestPath && !isDashManifestPath) {
      const awaited = await inflightMedia;
      if (awaited) {
        if (isDashSegPath) {
          prewarmNextDashSegments(parsed.href, effectiveCookie);
        }
        res.status(200);
        res.setHeader("Content-Type", awaited.contentType || "video/mp2t");
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Length", String(awaited.body.length));
        res.end(awaited.body);
        return;
      }
    }

    const isSignedCf =
      rawUrl.includes("cloudfront.net") &&
      (rawUrl.includes("Signature=") || rawUrl.includes("Policy="));
    const variants: Record<string, string>[] = isPwGbStudyTarget
      ? [
        {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Origin": parsed.origin,
          "Referer": `${parsed.origin}/`,
          "Accept": "*/*",
        },
      ]
      : isPwMarcoTarget
      ? [
        {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Origin": parsed.origin,
          "Referer": `${parsed.origin}/watch`,
          "Accept": "*/*",
          ...(effectiveCookie ? { "Cookie": effectiveCookie } : {}),
        },
      ]
      : isSignedCf
        ? [CDN_HEADER_VARIANTS[2], CDN_HEADER_VARIANTS[3]]
        : rawUrl.includes("cloudfront.net")
          ? [CDN_HEADER_VARIANTS[2], CDN_HEADER_VARIANTS[0], CDN_HEADER_VARIANTS[1], CDN_HEADER_VARIANTS[3]]
          : CDN_HEADER_VARIANTS;

    const fetchTimeoutMs = isPwMarcoTarget ? 45_000 : isPwGbStudyTarget ? 30_000 : 25_000;
    const fetchWithVariant = async (baseHeaders: Record<string, string>) => {
      const headers: Record<string, string> = { ...baseHeaders };
      // Note: pwmarco /api/lm/ segments return 502 on Range requests — always fetch full segment cleanly
      if (req.headers.range && !isLmResource) {
        headers["Range"] = req.headers.range;
      }
      return fetch(rawUrl, { headers, signal: AbortSignal.timeout(fetchTimeoutMs) });
    };

    let upstream: Response | null = null;
    for (const baseHeaders of variants) {
      for (let attemptIdx = 0; attemptIdx < 2; attemptIdx++) {
        try {
          let resp = await fetchWithVariant(baseHeaders);
          if (isPwMarcoTarget && (resp.status === 401 || resp.status === 403)) {
            const freshCookie = await getPwMarcoGuestCookie(true);
            if (freshCookie && freshCookie !== effectiveCookie) {
              effectiveCookie = freshCookie;
              latestPwMarcoCookie = freshCookie;
              resp = await fetchWithVariant({ ...baseHeaders, Cookie: freshCookie });
            }
          }
          upstream = resp;
          if (resp.status >= 500 && attemptIdx === 0) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          break;
        } catch {
          if (attemptIdx === 0) {
            await new Promise((r) => setTimeout(r, 150));
          }
        }
      }
      if (upstream && upstream.status !== 403 && upstream.status < 500) break;
    }
    if (!upstream) {
      const headers: Record<string, string> = {};
      if (req.headers.range && !isLmResource) headers["Range"] = req.headers.range;
      upstream = await fetch(rawUrl, { headers, signal: AbortSignal.timeout(fetchTimeoutMs) });
    }

    const upstreamCookie = extractCookieHeader(upstream.headers);
    if (upstreamCookie) {
      latestPwMarcoCookie = upstreamCookie;
    }

    const contentType = upstream.headers.get("content-type") || "";
    const lowerCT = contentType.toLowerCase();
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
      res.setHeader("Cache-Control", "no-store");
      const rawNoQuery = rawUrl.split("?")[0];
      const basePath = rawNoQuery.substring(0, rawNoQuery.lastIndexOf("/") + 1);
      res.end(injectBaseUrl(mpdText, basePath));
      return;
    }

    if (upstream.status < 300 && isHlsManifest) {
      const m3u8Text = await upstream.text();
      if (!isPwGbStudyTarget) {
        const isLivePlaylist = !m3u8Text.includes("#EXT-X-ENDLIST");
        const segs = extractM3u8Segments(m3u8Text, parsed.href);
        if (segs.length > 0) {
          const indexedSegs = isLivePlaylist && segs.length > 60 ? segs.slice(-60) : segs;
          MANIFEST_SEGMENTS_INDEX.set(parsed.href, {
            orderedSegments: indexedSegs,
            cookie: effectiveCookie,
            expiresAt: Date.now() + 10 * 60_000,
          });
          for (const s of indexedSegs) SEGMENT_TO_MANIFEST.set(s, parsed.href);
          const warmTargets = isLivePlaylist ? segs.slice(-2) : segs.slice(0, 2);
          for (const target of warmTargets) {
            if (!target.toLowerCase().includes(".m3u8")) {
              if (!getMediaCache(target) && !MEDIA_INFLIGHT.has(target)) {
                void prefetchBinaryAsset(target, effectiveCookie);
              }
            }
          }
        }
      }
      res.status(upstream.status);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      res.end(rewriteM3u8Manifest(m3u8Text, parsed.href, isPwGbStudyTarget ? undefined : effectiveCookie));
      return;
    }

    if (upstream.status < 300 && isDashSegPath) {
      prewarmNextDashSegments(parsed.href, effectiveCookie);
    } else if (upstream.status < 300 && isHlsManifest && !isLmResource && parsed.pathname.includes("/api/lm/")) {
      // /api/lm/ streams progressively via pipeWebStreamToResponse without holding 88s segments in RAM
    }

    res.status(upstream.status);
    if (upstream.status >= 400) {
      res.setHeader("Cache-Control", "no-store");
    }
    res.setHeader("Content-Type", contentType || "video/mp4");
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
      const upstream = await fetch(cdnUrl, { headers, signal: AbortSignal.timeout(12000) });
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
      signal: AbortSignal.timeout(10000),
    });

    const rawText = await upstream.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    applySiteCors(req, res);
    if (!data || upstream.status >= 500) {
      res.status(404).json({ success: false, error: "PDF source unavailable" });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=1800");
    res.status(upstream.status).json(data);
  } catch (err) {
    req.log.warn({ err }, "rarestudy-pdf fetch failed");
    res.status(404).json({ success: false, error: "PDF source unavailable" });
  }
});

// ── Google Drive proxy (bypasses referrer restriction) ──────────────────────
const DRIVE_API_KEY = process.env.DRIVE_API_KEY ?? "";

proxyRouter.get("/drive/files", async (req, res) => {
  if (!DRIVE_API_KEY) {
    res.status(404).json({ error: "Drive API not configured", files: [] });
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
        "User-Agent": "Mozilla/5.0 (compatible; PWX/1.0)",
      },
      signal: AbortSignal.timeout(10000),
    });

    const rawText = await upstream.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    applySiteCors(req, res);
    if (!data || upstream.status >= 500) {
      res.status(404).json({ error: "Drive API unavailable", files: [] });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=300");
    res.status(upstream.status).json(data);
  } catch (err) {
    req.log.warn({ err }, "drive proxy fetch failed");
    res.status(404).json({ error: "Drive API fetch failed", files: [] });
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
      signal: AbortSignal.timeout(12000),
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
const BATCHES_SOURCE_URLS = [
  "https://rarestudy.github.io/rarestudy/batches.json?v=1780587098748",
  "https://semfy-gros.github.io/batches/batcha.json",
];
let cachedBatchesBody: Buffer | null = null;
let cachedBatchesAt = 0;
const BATCHES_CACHE_TTL_MS = 30 * 60 * 1000;
let inflightBatchesFetch: Promise<Buffer> | null = null;

async function fetchBatchesCatalog(): Promise<Buffer> {
  const now = Date.now();
  if (cachedBatchesBody && now - cachedBatchesAt < BATCHES_CACHE_TTL_MS) {
    return cachedBatchesBody;
  }
  if (inflightBatchesFetch) return inflightBatchesFetch;

  inflightBatchesFetch = (async () => {
    try {
      let lastErr: unknown = null;
      for (const sourceUrl of BATCHES_SOURCE_URLS) {
        try {
          const upstream = await fetch(sourceUrl, {
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
              "Accept": "application/json",
            },
            signal: AbortSignal.timeout(20000),
          });
          if (!upstream.ok) {
            throw new Error(`Batches upstream HTTP ${upstream.status}`);
          }
          const buf = Buffer.from(await upstream.arrayBuffer());
          cachedBatchesBody = buf;
          cachedBatchesAt = Date.now();
          return buf;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error("All batches upstream sources failed");
    } catch (err) {
      if (cachedBatchesBody) return cachedBatchesBody;
      throw err;
    } finally {
      inflightBatchesFetch = null;
    }
  })();

  return inflightBatchesFetch;
}

proxyRouter.get("/batches", async (req, res) => {
  try {
    const buf = await fetchBatchesCatalog();
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=1800");
    applySiteCors(req, res);
    res.send(buf);
  } catch (err) {
    res.status(502).json({ success: false, error: "Failed to fetch batches catalog" });
  }
});

// ── PW API proxy (forwards /api/pw-proxy/* with 401/403/5xx auto-recovery via pwMarco) ──
const DEFAULT_PW_PROXY_BASE = "https://pwsecure.gourav23032009.workers.dev/api/pw";
let pwSecureAuthDeadUntil = 0;

function isPwSecureAuthRoute(cleanPath: string): boolean {
  return (
    cleanPath.includes("/details") ||
    cleanPath.includes("/announcement") ||
    cleanPath.includes("/topics") ||
    cleanPath.includes("/contents") ||
    cleanPath.includes("/todays-schedule") ||
    cleanPath.includes("/schedule-details") ||
    cleanPath.includes("/slides") ||
    cleanPath.startsWith("v3/test-service/") ||
    cleanPath.startsWith("v1/test-service/") ||
    /^v\d+\/videos\/[^/]+$/i.test(cleanPath)
  );
}

proxyRouter.options("/pw-proxy/{*path}", (req, res) => {
  applySiteCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.status(204).end();
});

proxyRouter.all("/pw-proxy/{*path}", async (req, res) => {
  try {
    const configuredBase = (await getPwApiUrl()).replace(/\/+$/, "");
    const rawPath = Array.isArray(req.params.path)
      ? req.params.path.join("/")
      : (req.params.path ?? "");
    const qsIndex = req.originalUrl.indexOf("?");
    const qs = qsIndex !== -1 ? req.originalUrl.slice(qsIndex) : "";
    const cleanPath = rawPath.replace(/^\/+/, "");

    const headers: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Origin": "https://pwx.pages.dev",
      "Referer": "https://pwx.pages.dev/",
      "Accept": "application/json, text/plain, */*",
    };
    const contentTypeHeader = req.headers["content-type"];
    if (typeof contentTypeHeader === "string" && contentTypeHeader) {
      headers["Content-Type"] = contentTypeHeader;
    }

    const methodUpper = req.method.toUpperCase();
    const hasBody =
      !["GET", "HEAD", "OPTIONS"].includes(methodUpper) &&
      req.body !== undefined &&
      (typeof req.body === "string" ? req.body.length > 0 : Object.keys(req.body || {}).length > 0);

    const buildInit = (): RequestInit => {
      const init: RequestInit = {
        method: req.method,
        headers,
        signal: AbortSignal.timeout(15000),
      };
      if (hasBody) {
        init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
      }
      return init;
    };

    const candidateBases = [configuredBase];
    if (configuredBase !== DEFAULT_PW_PROXY_BASE) {
      candidateBases.push(DEFAULT_PW_PROXY_BASE);
    }

    let upstream: Response | null = null;
    let lastError: unknown = null;

    const queryCandidateBases = async (): Promise<Response | null> => {
      let found: Response | null = null;
      for (const base of candidateBases) {
        const targetUrl = `${base}/${cleanPath}${qs}`;
        const maxAttempts = methodUpper === "GET" || methodUpper === "HEAD" ? 2 : 1;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            const resp = await fetch(targetUrl, buildInit());
            found = resp;
            if (resp.status < 500) break;
          } catch (err) {
            lastError = err;
          }
        }
        if (found && found.status < 500) break;
      }
      return found;
    };

    const isAuthRoute = methodUpper === "GET" && isPwSecureAuthRoute(cleanPath);
    const shouldSkipDeadPwSecure = isAuthRoute && Date.now() < pwSecureAuthDeadUntil;

    if (!shouldSkipDeadPwSecure) {
      upstream = await queryCandidateBases();
    }

    // Check configured Own PW Tokens + pwMarco fallback if upstream 401/403/5xx/skipped
    if (!upstream || upstream.status === 401 || upstream.status === 403 || upstream.status >= 500) {
      if (upstream && (upstream.status === 401 || upstream.status === 403) && isAuthRoute) {
        pwSecureAuthDeadUntil = Date.now() + 5 * 60_000;
      }

      if (methodUpper === "GET") {
        // 1) Try configured own PW tokens directly if batchId is known
        const batchMatch = cleanPath.match(/batches\/([^/]+)/i);
        const sp = new URLSearchParams(qs.startsWith("?") ? qs.slice(1) : qs);
        const batchHint = batchMatch?.[1] || sp.get("batchId") || "";
        if (batchHint) {
          try {
            const tokens = await getActivePwTokensForBatch(batchHint);
            for (const token of tokens.slice(0, 2)) {
              const ownResp = await fetch(`https://api.penpencil.co/${cleanPath}${qs}`, {
                headers: buildPwHeaders(token),
                signal: AbortSignal.timeout(7000),
              });
              if (ownResp.ok) {
                const ct = ownResp.headers.get("content-type") || "application/json; charset=utf-8";
                applySiteCors(req, res);
                res.setHeader("Content-Type", ct);
                res.status(ownResp.status);
                res.end(Buffer.from(await ownResp.arrayBuffer()));
                return;
              }
            }
          } catch {
            // fall through to pwMarco
          }
        }

        // 2) Transparent fallback via web.pwmarco.xyz guest session + decoder
        const fallback = await fetchPwMarcoProxyFallback(cleanPath, qs);
        if (fallback) {
          applySiteCors(req, res);
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "public, max-age=30");
          res.status(fallback.status).json(fallback.body);
          return;
        }
      }

      // If we skipped candidateBases due to cached 401/403 and fallback didn't cover this path,
      // query candidateBases so we return the real upstream response instead of throwing 502.
      if (!upstream && shouldSkipDeadPwSecure) {
        upstream = await queryCandidateBases();
      }
    }

    if (!upstream) {
      throw lastError || new Error(`PW upstream unavailable for ${cleanPath}`);
    }

    const ct = upstream.headers.get("content-type") || "application/json; charset=utf-8";
    applySiteCors(req, res);
    res.setHeader("Content-Type", ct);
    res.status(upstream.status);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.end(buf);
  } catch (err) {
    req.log.error({ err }, "pw-proxy fetch failed");
    if (!res.headersSent) {
      res.status(502).json({ success: false, error: "PW upstream unavailable" });
    }
  }
});

// ── Native Test & DPP Quiz Start / Submit Resolver ───────────────────────────
interface TestBackend {
  kind: "own-token" | "pw-proxy";
  baseUrl: string;
  headers: () => Record<string, string>;
  label: string;
}

interface TestAnswerEntry {
  solutions: string[];
  solutionText?: string | null;
  solutionTextMax?: string | null;
  solutionDescription?: any[] | null;
}

interface CachedTestPaper {
  data: any;
  mappingId?: string;
  backendLabel: string;
  expiresAt: number;
}

const TEST_PAPER_CACHE = new Map<string, CachedTestPaper>();
const TEST_ANSWER_CACHE = new Map<string, { answers: Record<string, TestAnswerEntry>; expiresAt: number }>();
const TEST_PAPER_TTL_MS = 30 * 60 * 1000;
const TEST_ANSWER_TTL_MS = 6 * 60 * 60 * 1000;

async function getTestBackends(batchId: string): Promise<TestBackend[]> {
  const backends: TestBackend[] = [];

  try {
    const tokens = await getActivePwTokensForBatch(batchId);
    tokens.forEach((token, idx) => {
      backends.push({
        kind: "own-token",
        baseUrl: "https://api.penpencil.co",
        headers: () => buildPwHeaders(token),
        label: `own-token-${idx}`,
      });
    });
  } catch {
    // ignore token lookup errors
  }

  const configuredBase = (await getPwApiUrl()).replace(/\/+$/, "");
  const pwProxyHeaders = () => ({
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    Origin: "https://pwx.pages.dev",
    Referer: "https://pwx.pages.dev/",
    Accept: "application/json, text/plain, */*",
  });

  backends.push({
    kind: "pw-proxy",
    baseUrl: configuredBase,
    headers: pwProxyHeaders,
    label: "configured-pw-api",
  });

  if (configuredBase !== DEFAULT_PW_PROXY_BASE) {
    backends.push({
      kind: "pw-proxy",
      baseUrl: DEFAULT_PW_PROXY_BASE,
      headers: pwProxyHeaders,
      label: "default-pw-proxy",
    });
  }

  return backends;
}

function extractAnswersFromSections(sections: any[]): Record<string, TestAnswerEntry> {
  const out: Record<string, TestAnswerEntry> = {};
  if (!Array.isArray(sections)) return out;
  for (const sec of sections) {
    const qs = Array.isArray(sec?.questions) ? sec.questions : [];
    for (const q of qs) {
      if (!q?._id) continue;
      const hasSolutions = Array.isArray(q.solutions) && q.solutions.length > 0;
      const hasSolText =
        q.solutionText !== undefined && q.solutionText !== null && String(q.solutionText).trim() !== "";
      const hasSolDesc = Array.isArray(q.solutionDescription) && q.solutionDescription.length > 0;
      if (hasSolutions || hasSolText || hasSolDesc) {
        out[q._id] = {
          solutions: Array.isArray(q.solutions) ? q.solutions : [],
          solutionText: q.solutionText ?? null,
          solutionTextMax: q.solutionTextMax ?? null,
          solutionDescription: Array.isArray(q.solutionDescription) ? q.solutionDescription : null,
        };
      }
    }
  }
  return out;
}

function extractAnswersFromPreview(previewData: any): Record<string, TestAnswerEntry> {
  const out: Record<string, TestAnswerEntry> = {};
  const items = Array.isArray(previewData?.questions) ? previewData.questions : [];
  for (const item of items) {
    const q = item?.question ?? item;
    if (!q?._id) continue;
    out[q._id] = {
      solutions: Array.isArray(q.solutions) ? q.solutions : [],
      solutionText: q.solutionText ?? null,
      solutionTextMax: q.solutionTextMax ?? null,
      solutionDescription: Array.isArray(q.solutionDescription) ? q.solutionDescription : null,
    };
  }
  return out;
}

function normalizePreviewToStartData(previewData: any): any | null {
  const rawQuestions = Array.isArray(previewData?.questions) ? previewData.questions : [];
  if (rawQuestions.length === 0) return null;

  const sectionMeta = Array.isArray(previewData?.sections) ? previewData.sections : [];
  const sectionMap = new Map<string, { _id: string; name: string; questions: any[] }>();

  for (const s of sectionMeta) {
    const secObj = s?.sectionId ?? s;
    const sid = secObj?._id || s?._id || "default";
    const sname = secObj?.name || s?.name || "Questions";
    if (!sectionMap.has(sid)) {
      sectionMap.set(sid, { _id: sid, name: sname, questions: [] });
    }
  }

  for (const item of rawQuestions) {
    const q = item?.question ?? item;
    if (!q?._id) continue;
    const sid = q.sectionId || "default";
    if (!sectionMap.has(sid)) {
      sectionMap.set(sid, { _id: sid, name: "Questions", questions: [] });
    }
    sectionMap.get(sid)!.questions.push(q);
  }

  const sections = Array.from(sectionMap.values()).filter((s) => s.questions.length > 0);
  if (sections.length === 0) return null;

  return {
    test: previewData.test || {},
    sections,
    comprehensionData: previewData.comprehensionData || null,
    languageCodes: previewData.languageCodes || [],
    testStudentMapping: previewData.testStudentMapping || null,
  };
}

async function fetchJsonSafe(
  url: string,
  headers: Record<string, string>,
  init?: RequestInit,
  timeoutMs = 15000,
): Promise<{ status: number; json: any }> {
  const resp = await fetch(url, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: resp.status, json };
}

async function fetchAnswerKeyViaMyResult(
  backend: TestBackend,
  testId: string,
  batchId: string,
): Promise<{ answers: Record<string, TestAnswerEntry>; previewData?: any } | null> {
  try {
    const mrQs = new URLSearchParams({ batchId });
    const mr = await fetchJsonSafe(
      `${backend.baseUrl}/v3/test-service/tests/${encodeURIComponent(testId)}/my-result?${mrQs.toString()}`,
      backend.headers(),
      undefined,
      8000,
    );
    if (mr.status !== 200 || !mr.json?.success) return null;
    const mappingId =
      mr.json?.data?.testStudentMapping?._id ||
      mr.json?.data?.attemptFilter?.[0]?.testStudentMappingId;
    if (!mappingId) return null;

    const pv = await fetchJsonSafe(
      `${backend.baseUrl}/v3/test-service/tests/mapping/${encodeURIComponent(mappingId)}/preview-test`,
      backend.headers(),
      undefined,
      12000,
    );
    if (pv.status !== 200 || !pv.json?.success || !pv.json?.data) return null;
    const answers = extractAnswersFromPreview(pv.json.data);
    return { answers, previewData: pv.json.data };
  } catch {
    return null;
  }
}

proxyRouter.all("/test-start", async (req, res) => {
  try {
    const input = {
      ...(req.query as Record<string, string>),
      ...(req.body && typeof req.body === "object" ? req.body : {}),
    } as Record<string, string>;

    const batchId = String(input.batchId || "").trim();
    const testId = String(input.testId || "").trim();
    const scheduleId = String(input.scheduleId || "").trim();
    const subjectId = String(input.subjectId || "").trim();
    const cohortId = String(input.cohortId || "").trim();
    const topicId = String(input.topicId || "").trim();
    const quizTitle = String(input.title || "").trim();
    const mappingId = String(input.mappingId || "").trim();
    const requestedSource = String(input.testSource || "").trim();
    const requestedType = String(input.type || "").trim();
    const forceRefresh = input.forceRefresh === "1" || input.forceRefresh === "true";

    if (!batchId || !testId) {
      res.status(400).json({ success: false, error: "batchId and testId are required" });
      return;
    }

    const cacheKey = `${batchId}:${testId}:${scheduleId}`;
    const now = Date.now();
    if (!forceRefresh) {
      const cachedPaper = TEST_PAPER_CACHE.get(cacheKey);
      if (cachedPaper && cachedPaper.expiresAt > now) {
        const cachedAns = TEST_ANSWER_CACHE.get(testId);
        applySiteCors(req, res);
        res.setHeader("Cache-Control", "no-store");
        res.json({
          success: true,
          cached: true,
          hasAnswerKey: Boolean(cachedAns && cachedAns.expiresAt > now && Object.keys(cachedAns.answers).length > 0),
          data: cachedPaper.data,
        });
        return;
      }
    }

    const backends = await getTestBackends(batchId);
    const sourceCandidates = scheduleId
      ? ["BATCH_QUIZ", "BATCH_TEST_SERIES"]
      : Array.from(new Set([requestedSource || "BATCH_TEST_SERIES", "TEST_SERIES"]));
    const typeCandidates = Array.from(
      new Set([requestedType || "Start", "Start", "Resume", "Reattempt"]),
    );

    const safeMappingId = /^[a-f0-9]{24}$/i.test(mappingId) ? mappingId : "";

    // Start pwMarco lookup in parallel so DPP quizzes & unpurchased tests never stall waiting 20s+
    const marcoPaperPromise = fetchPwMarcoTestPaper({
      batchId,
      testId,
      scheduleId: scheduleId || undefined,
      mappingId: safeMappingId || undefined,
      subjectId: subjectId || undefined,
      cohortId: cohortId || undefined,
    }).catch(() => null);

    let lastErrorMessage = "Unable to start this test";
    let notPurchased = false;

    for (const backend of backends) {
      let authDenied = false;
      let backendNotPurchased = false;
      for (const testSource of sourceCandidates) {
        if (authDenied || backendNotPurchased) break;
        let stopThisSource = false;
        for (const attemptType of typeCandidates) {
          if (stopThisSource) break;

          const qs = new URLSearchParams({
            batchId,
            testSource,
            type: attemptType,
          });
          if (scheduleId) {
            qs.set("exerciseId", testId);
            qs.set("batchScheduleId", scheduleId);
          }

          try {
            const url = `${backend.baseUrl}/v3/test-service/tests/${encodeURIComponent(testId)}/start-test?${qs.toString()}`;
            const { status, json } = await fetchJsonSafe(url, backend.headers(), undefined, 8000);

            if (status === 200 && json?.success && Array.isArray(json?.data?.sections)) {
              const startData = json.data;
              const resolvedMappingId = startData?.testStudentMapping?._id || "";

              const inlineAnswers = extractAnswersFromSections(startData.sections);
              if (Object.keys(inlineAnswers).length > 0) {
                TEST_ANSWER_CACHE.set(testId, {
                  answers: inlineAnswers,
                  expiresAt: now + TEST_ANSWER_TTL_MS,
                });
              } else {
                void fetchAnswerKeyViaMyResult(backend, testId, batchId).then((mr) => {
                  if (mr && Object.keys(mr.answers).length > 0) {
                    TEST_ANSWER_CACHE.set(testId, {
                      answers: mr.answers,
                      expiresAt: Date.now() + TEST_ANSWER_TTL_MS,
                    });
                  }
                });
              }

              TEST_PAPER_CACHE.set(cacheKey, {
                data: startData,
                mappingId: resolvedMappingId,
                backendLabel: backend.label,
                expiresAt: now + TEST_PAPER_TTL_MS,
              });

              const cachedAns = TEST_ANSWER_CACHE.get(testId);
              applySiteCors(req, res);
              res.setHeader("Cache-Control", "no-store");
              res.json({
                success: true,
                hasAnswerKey: Boolean(cachedAns && Object.keys(cachedAns.answers).length > 0),
                data: startData,
              });
              return;
            }

            const msg = String(
              json?.error?.message || json?.fieldErrors?.[0] || json?.message || "",
            );
            if (msg) lastErrorMessage = msg;

            const lower = msg.toLowerCase();
            if (status === 401 || status === 403) {
              authDenied = true;
              stopThisSource = true;
            } else if (lower.includes("not purchased")) {
              notPurchased = true;
              backendNotPurchased = true;
              stopThisSource = true;
            } else if (
              lower.includes("start state") ||
              lower.includes("reattempt state") ||
              lower.includes("resume state")
            ) {
              // continue to next attemptType
            } else if (status >= 500) {
              stopThisSource = true;
            }
          } catch (err: any) {
            lastErrorMessage = err?.message || lastErrorMessage;
            stopThisSource = true;
          }
        }
      }

      if (!authDenied && !backendNotPurchased) {
        // Fallback: if start-test failed (e.g. reattempt limit reached), try my-result -> preview-test
        const mrFallback = await fetchAnswerKeyViaMyResult(backend, testId, batchId);
        if (mrFallback?.previewData) {
          const normalized = normalizePreviewToStartData(mrFallback.previewData);
          if (normalized) {
            if (Object.keys(mrFallback.answers).length > 0) {
              TEST_ANSWER_CACHE.set(testId, {
                answers: mrFallback.answers,
                expiresAt: now + TEST_ANSWER_TTL_MS,
              });
            }
            TEST_PAPER_CACHE.set(cacheKey, {
              data: normalized,
              backendLabel: backend.label,
              expiresAt: now + TEST_PAPER_TTL_MS,
            });
            applySiteCors(req, res);
            res.setHeader("Cache-Control", "no-store");
            res.json({
              success: true,
              hasAnswerKey: Object.keys(mrFallback.answers).length > 0,
              data: normalized,
            });
            return;
          }
        }
      }
    }

    // Fallback: web.pwmarco.xyz /api/tests/start & /api/tests/start-dpp (already started in parallel!)
    let marcoErrorStatus = 0;
    try {
      const marcoPaper = await marcoPaperPromise;
      if (marcoPaper?.startData) {
        const answers = marcoPaper.answers || {};
        if (Object.keys(answers).length > 0) {
          TEST_ANSWER_CACHE.set(testId, {
            answers,
            expiresAt: now + TEST_ANSWER_TTL_MS,
          });
        }
        TEST_PAPER_CACHE.set(cacheKey, {
          data: marcoPaper.startData,
          mappingId: marcoPaper.startData?.testStudentMapping?._id || "",
          backendLabel: "pwmarco",
          expiresAt: now + TEST_PAPER_TTL_MS,
        });
        applySiteCors(req, res);
        res.setHeader("Cache-Control", "no-store");
        res.json({
          success: true,
          hasAnswerKey: Object.keys(answers).length > 0,
          data: marcoPaper.startData,
        });
        return;
      }
      if (marcoPaper?.errorStatus) {
        marcoErrorStatus = marcoPaper.errorStatus;
        if (marcoPaper.errorStatus === 403) notPurchased = true;
      }
      if (marcoPaper?.errorMessage && (!notPurchased || marcoPaper.errorStatus === 403)) {
        lastErrorMessage = marcoPaper.errorMessage;
      }
    } catch {
      // fall through to unavailable info
    }

    // Run instructions/details AND matching DPP PDF lookup in parallel when test start is locked
    const resolveMatchingDppPdf = async (): Promise<{
      url: string;
      title: string;
      scheduleId: string;
      homeworkId: string;
      attachmentId: string;
    } | null> => {
      if (!batchId || !subjectId || !topicId) return null;
      try {
        const cleanTitle = String(quizTitle || "").trim();
        const labelPattern =
          /\b(dpp|assignment|practice\s*sheet|work\s*sheet|worksheet|sheet|exercise|quiz|set|part|test|module)\s*[-:#.]?\s*0*(\d+)\b/i;
        const targetLabelMatch = cleanTitle.match(labelPattern);
        const targetType = targetLabelMatch
          ? targetLabelMatch[1].toLowerCase().replace(/\s+/g, " ")
          : "";
        const targetNum = targetLabelMatch ? targetLabelMatch[2] : null;

        const STOP_WORDS = new Set([
          "mcq",
          "quiz",
          "pdf",
          "of",
          "the",
          "and",
          "for",
          "with",
          "only",
          "extra",
          "class",
          "notes",
          "note",
          "batch",
          "jee",
          "neet",
          "boards",
          "board",
          "foundation",
          "hindi",
          "english",
          "hinglish",
          "2024",
          "2025",
          "2026",
          "2027",
          "2028",
          "lec",
          "lecture",
          "by",
          "sir",
          "mam",
          "maam",
          "in",
          "to",
          "on",
          "at",
          "a",
          "an",
        ]);
        const tokenize = (s: string): string[] =>
          String(s || "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .split(/\s+/)
            .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

        const targetTokens = new Set(tokenize(cleanTitle));
        const keyTerms = [
          "replica",
          "practice sheet",
          "assignment",
          "worksheet",
          "pyq",
          "dpp",
          "exercise",
          "mind map",
          "module",
        ];
        const targetLower = cleanTitle.toLowerCase();

        const notesCleanPath = `v2/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(subjectId)}/contents`;

        const collectContentPages = async (
          contentType: "DppNotes" | "notes",
          maxPages = 3,
        ): Promise<any[]> => {
          const all: any[] = [];
          for (let page = 1; page <= maxPages; page++) {
            const r = await fetchPwMarcoProxyFallback(
              notesCleanPath,
              `?page=${page}&contentType=${contentType}&tag=${encodeURIComponent(topicId)}`,
            ).catch(() => null);
            const batch = Array.isArray(r?.body?.data) ? r!.body.data : [];
            if (batch.length === 0) break;
            all.push(...batch);
            if (batch.length < 10) break;
          }
          return all;
        };

        type Candidate = {
          noteItem: any;
          hw: any;
          att: any;
          source: "DppNotes" | "notes";
          score: number;
        };

        const scoreList = (list: any[], source: "DppNotes" | "notes"): Candidate[] => {
          const out: Candidate[] = [];
          for (const noteItem of list) {
            const hws = Array.isArray(noteItem?.homeworkIds) ? noteItem.homeworkIds : [];
            for (const hw of hws) {
              const atts = Array.isArray(hw?.attachmentIds) ? hw.attachmentIds : [];
              for (const att of atts) {
                const rawLabel = `${String(noteItem?.topic || "")} ${String(hw?.topic || "")} ${String(att?.name || "")}`.trim();
                const lower = rawLabel.toLowerCase();
                let score = source === "DppNotes" ? 40 : 0;

                // Exact scheduleId match is the strongest signal
                if (scheduleId && String(noteItem?._id || "") === String(scheduleId)) {
                  score += 1000;
                }

                // Numbered label matching (DPP 08, Assignment 01, Sheet 02, etc.)
                if (targetNum) {
                  const sameTypeExact =
                    targetType &&
                    new RegExp(
                      `\\b${targetType.replace(/\s+/g, "\\s*")}\\s*[-:#.]?\\s*0*${targetNum}(?!\\d)`,
                      "i",
                    ).test(rawLabel);
                  const genericExact = new RegExp(
                    `\\b(?:dpp|assignment|practice\\s*sheet|worksheet|sheet|exercise|quiz|set|part|test|module)\\s*[-:#.]?\\s*0*${targetNum}(?!\\d)`,
                    "i",
                  ).test(rawLabel);

                  if (sameTypeExact) {
                    score += 650;
                  } else if (genericExact) {
                    score += 320;
                  } else if (targetType) {
                    const candTypeMatch = rawLabel.match(
                      new RegExp(
                        `\\b${targetType.replace(/\s+/g, "\\s*")}\\s*[-:#.]?\\s*0*(\\d+)\\b`,
                        "i",
                      ),
                    );
                    if (candTypeMatch && candTypeMatch[1] !== targetNum) {
                      score -= 450;
                    }
                  }
                }

                // Special keywords like "replica", "practice sheet", "pyq", "assignment"
                for (const term of keyTerms) {
                  if (targetLower.includes(term) && lower.includes(term)) {
                    score += 140;
                  }
                }

                // Token overlap
                const candTokens = new Set(tokenize(rawLabel));
                let overlap = 0;
                for (const tk of targetTokens) {
                  if (candTokens.has(tk)) overlap++;
                }
                score += Math.min(200, overlap * 25);

                // Penalize plain class notes / lecture slides / standalone solutions when matching a quiz
                if (/\b(class\s*notes|lecture\s*notes|annotated|short\s*notes|handwritten|mind\s*map)\b/i.test(lower) && !/\b(class\s*notes|mind\s*map)\b/i.test(targetLower)) {
                  score -= 260;
                }
                if (/\b(solution|solutions|soln|answer\s*key\s*only)\b/i.test(lower) && !/\bsolution\b/i.test(targetLower)) {
                  score -= 180;
                }

                // Ensure it is a PDF (or unspecified extension)
                const attName = String(att?.name || "").toLowerCase();
                if (attName && /\.(jpg|jpeg|png|webp|mp4|zip)$/i.test(attName)) {
                  continue;
                }

                out.push({ noteItem, hw, att, source, score });
              }
            }
          }
          return out;
        };

        const dppItems = await collectContentPages("DppNotes", 3);
        let candidates = scoreList(dppItems, "DppNotes");
        candidates.sort((a, b) => b.score - a.score);

        // If DppNotes is empty or has no confident match, also check `notes` (e.g. Replica Practice Sheet / Assignments)
        if (candidates.length === 0 || candidates[0].score < 300) {
          const noteItems = await collectContentPages("notes", 3);
          if (noteItems.length > 0) {
            const noteCandidates = scoreList(noteItems, "notes");
            candidates = [...candidates, ...noteCandidates].sort((a, b) => b.score - a.score);
          }
        }

        if (candidates.length === 0) return null;

        let chosen = candidates[0];
        // Guard against returning a conflicting numbered DPP (score < 0)
        if (chosen.score < 0) return null;
        // If from `notes` fallback (not DppNotes) and no strong signal matched, skip unrelated lecture notes
        if (chosen.source === "notes" && chosen.score < 120) return null;

        const chosenNote = chosen.noteItem;
        const chosenHw = chosen.hw;
        const chosenAtt = chosen.att;

        const rawKey = typeof chosenAtt.key === "string" ? chosenAtt.key.trim() : "";
        const rawBase = typeof chosenAtt.baseUrl === "string" ? chosenAtt.baseUrl.trim() : "https://static.pw.live/";
        let pdfUrl = "";
        if (rawKey && rawKey !== "null" && rawKey !== "undefined") {
          pdfUrl = rawKey.startsWith("http")
            ? rawKey
            : `${rawBase.replace(/\/+$/, "")}/${rawKey.replace(/^\/+/, "")}`;
        }
        if (!pdfUrl) {
          const resolved = await resolvePdfKey(
            batchId,
            subjectId,
            chosenNote?._id || scheduleId || "",
            chosenHw?._id || "",
            chosenAtt._id || "",
          ).catch(() => null);
          if (resolved?.fullUrl) pdfUrl = resolved.fullUrl;
          else if (resolved?.key) {
            pdfUrl = `${(resolved.baseUrl || "https://static.pw.live/").replace(/\/+$/, "")}/${resolved.key.replace(/^\/+/, "")}`;
          }
        }
        if (!pdfUrl || !/^https?:\/\//i.test(pdfUrl)) return null;

        return {
          url: pdfUrl,
          title: String(chosenAtt.name || chosenHw?.topic || quizTitle || "DPP Quiz PDF"),
          scheduleId: String(chosenNote?._id || scheduleId || ""),
          homeworkId: String(chosenHw?._id || ""),
          attachmentId: String(chosenAtt._id || ""),
        };
      } catch {
        return null;
      }
    };

    const isDppContext = Boolean(topicId && subjectId && (scheduleId || requestedSource === "BATCH_QUIZ"));
    let details: any = null;
    let instructions: any = null;
    const primaryProxy = backends.find((b) => b.kind === "pw-proxy") || backends[0];
    const [detRes, insRes, dppPdf] = await Promise.all([
      primaryProxy
        ? fetchJsonSafe(
            `${primaryProxy.baseUrl}/v3/test-service/tests/${encodeURIComponent(testId)}/details?batchId=${encodeURIComponent(batchId)}`,
            primaryProxy.headers(),
            undefined,
            4000,
          ).catch(() => null)
        : Promise.resolve(null),
      primaryProxy
        ? fetchJsonSafe(
            `${primaryProxy.baseUrl}/v3/test-service/tests/${encodeURIComponent(testId)}/instructions?batchId=${encodeURIComponent(batchId)}`,
            primaryProxy.headers(),
            undefined,
            4000,
          ).catch(() => null)
        : Promise.resolve(null),
      isDppContext ? resolveMatchingDppPdf() : Promise.resolve(null),
    ]);
    if (detRes && detRes.status === 200) {
      details = detRes.json?.data || null;
    }
    if (insRes && insRes.status === 200) {
      instructions = insRes.json?.data || null;
    }

    const isUpstreamTransient = !notPurchased && marcoErrorStatus >= 500;
    const finalMessage = notPurchased
      ? "This DPP quiz requires an authenticated batch account token in Admin Settings to load native JSON questions."
      : lastErrorMessage;
    applySiteCors(req, res);
    res.status(isUpstreamTransient ? 502 : notPurchased ? 403 : 400).json({
      success: false,
      code: isUpstreamTransient ? "UPSTREAM_502" : notPurchased ? "NOT_PURCHASED" : "TEST_UNAVAILABLE",
      error: finalMessage,
      details,
      instructions,
      dppPdf,
    });
  } catch (err: any) {
    req.log.error({ err }, "test-start failed");
    if (!res.headersSent) {
      res.status(502).json({ success: false, error: "Failed to load test" });
    }
  }
});

proxyRouter.post("/test-submit", async (req, res) => {
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;
    const batchId = String(body.batchId || "").trim();
    const testId = String(body.testId || "").trim();
    const mappingId = String(body.mappingId || "").trim();
    const scheduleId = String(body.scheduleId || "").trim();
    const subjectId = String(body.subjectId || "").trim();
    const cohortId = String(body.cohortId || "").trim();

    if (!batchId || !testId) {
      res.status(400).json({ success: false, error: "batchId and testId are required" });
      return;
    }

    const now = Date.now();
    const cachedAns = TEST_ANSWER_CACHE.get(testId);
    if (cachedAns && cachedAns.expiresAt > now && Object.keys(cachedAns.answers).length > 0) {
      applySiteCors(req, res);
      res.json({ success: true, answerKey: cachedAns.answers });
      return;
    }

    const backends = await getTestBackends(batchId);

    // 1. Check my-result across backends first (non-destructive if already attempted)
    for (const backend of backends) {
      const mr = await fetchAnswerKeyViaMyResult(backend, testId, batchId);
      if (mr && Object.keys(mr.answers).length > 0) {
        TEST_ANSWER_CACHE.set(testId, {
          answers: mr.answers,
          expiresAt: Date.now() + TEST_ANSWER_TTL_MS,
        });
        applySiteCors(req, res);
        res.json({ success: true, answerKey: mr.answers });
        return;
      }
    }

    // 2. Submit active mappingId to unlock preview-test solutions
    if (mappingId) {
      for (const backend of backends) {
        try {
          const submitRes = await fetchJsonSafe(
            `${backend.baseUrl}/v3/test-service/tests/mapping/${encodeURIComponent(mappingId)}/submit-test`,
            backend.headers(),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ type: "Submit", questionsResponses: [] }),
            },
            12000,
          );
          if (submitRes.status >= 200 && submitRes.status < 300) {
            const pv = await fetchJsonSafe(
              `${backend.baseUrl}/v3/test-service/tests/mapping/${encodeURIComponent(mappingId)}/preview-test`,
              backend.headers(),
              undefined,
              12000,
            );
            if (pv.status === 200 && pv.json?.success && pv.json?.data) {
              const answers = extractAnswersFromPreview(pv.json.data);
              if (Object.keys(answers).length > 0) {
                TEST_ANSWER_CACHE.set(testId, {
                  answers,
                  expiresAt: Date.now() + TEST_ANSWER_TTL_MS,
                });
                applySiteCors(req, res);
                res.json({ success: true, answerKey: answers });
                return;
              }
            }
          }
        } catch {
          // try next backend
        }
      }
    }

    // 3. Fallback: extract answer key from pwMarco paper if cache expired
    try {
      const marcoPaper = await fetchPwMarcoTestPaper({
        batchId,
        testId,
        scheduleId: scheduleId || undefined,
        mappingId: mappingId || undefined,
        subjectId: subjectId || undefined,
        cohortId: cohortId || undefined,
      });
      if (marcoPaper?.answers && Object.keys(marcoPaper.answers).length > 0) {
        TEST_ANSWER_CACHE.set(testId, {
          answers: marcoPaper.answers,
          expiresAt: Date.now() + TEST_ANSWER_TTL_MS,
        });
        applySiteCors(req, res);
        res.json({ success: true, answerKey: marcoPaper.answers });
        return;
      }
    } catch {
      // ignore fallback error
    }

    applySiteCors(req, res);
    res.json({ success: true, answerKey: {} });
  } catch (err: any) {
    req.log.error({ err }, "test-submit failed");
    if (!res.headersSent) {
      res.status(502).json({ success: false, error: "Failed to submit test" });
    }
  }
});

export default proxyRouter;
