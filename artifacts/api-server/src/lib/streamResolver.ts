import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import CryptoJS from "crypto-js";
import { logger } from "./logger";

export interface ResolvedStream {
  streamUrl: string;
  clearKeys?: Record<string, string>;
  title?: string;
}

// In-memory cache for resolved streams (valid for 2 hours)
interface CacheEntry {
  data: ResolvedStream;
  expiresAt: number;
}
const cache = new Map<string, CacheEntry>();

const currentDir =
  typeof __dirname !== "undefined"
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));

let cachedScriptCode = "";
function getScriptCode(): string {
  if (cachedScriptCode) return cachedScriptCode;
  try {
    const candidates = [
      path.resolve(currentDir, "video-script.js"),
      path.resolve(process.cwd(), "artifacts/api-server/src/lib/video-script.js"),
      path.resolve(process.cwd(), "src/lib/video-script.js"),
      "/tmp/video-script.js",
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        cachedScriptCode = fs.readFileSync(p, "utf8");
        return cachedScriptCode;
      }
    }
  } catch (err) {
    logger.error({ err }, "Failed to read video-script.js");
  }
  return "";
}

export async function resolveStreamWithVidcloud(
  batchId: string,
  subjectId: string,
  videoId: string
): Promise<ResolvedStream | null> {
  const cacheKey = `${batchId}:${subjectId}:${videoId}`;
  const now = Date.now();
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return hit.data;
  }

  const scriptCode = getScriptCode();
  if (!scriptCode) {
    logger.warn("video-script.js code not found on server");
    return null;
  }

  const vidcloudUrl = `https://vidcloud.eu.org/play.php?batch_id=${encodeURIComponent(batchId)}&subject_id=${encodeURIComponent(subjectId || "")}&video_id=${encodeURIComponent(videoId)}&video_type=new`;

  try {
    const resp = await fetch(vidcloudUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Referer": "https://www.pw.live/",
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!resp.ok) {
      if (resp.status === 403 || resp.status === 503) {
        logger.debug({ status: resp.status, vidcloudUrl }, "vidcloud blocked by upstream WAF");
      } else {
        logger.info({ status: resp.status, vidcloudUrl }, "vidcloud upstream unavailable");
      }
      return null;
    }

    const html = await resp.text();
    if (!html.includes("enc_video_url")) {
      logger.debug("vidcloud HTML does not contain enc_video_url");
      return null;
    }

    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(html, {
      url: "https://vidcloud.eu.org/play.php",
      runScripts: "outside-only",
      resources: "usable",
    });

    const win = dom.window as any;
    win.CryptoJS = CryptoJS;

    let loadedUrl = "";
    let extractedClearKeys: Record<string, string> | undefined = undefined;

    class MockShakaPlayer {
      attach() {
        return Promise.resolve();
      }
      configure(cfg: any) {
        if (cfg?.drm?.clearKeys) {
          extractedClearKeys = cfg.drm.clearKeys;
        }
      }
      getNetworkingEngine() {
        return {
          registerRequestFilter: () => {},
        };
      }
      load(url: string) {
        loadedUrl = url;
        return Promise.resolve();
      }
      isLive() {
        return false;
      }
      seekRange() {
        return { start: 0, end: 100 };
      }
      getVariantTracks() {
        return [];
      }
      addEventListener() {}
      destroy() {
        return Promise.resolve();
      }
    }
    (MockShakaPlayer as any).isBrowserSupported = () => true;

    win.shaka = {
      Player: MockShakaPlayer,
      polyfill: { installAll: () => {} },
      net: {
        NetworkingEngine: {
          RequestType: { MANIFEST: 0, SEGMENT: 1, LICENSE: 2 },
        },
      },
      util: { Error: { Severity: { RECOVERABLE: 1 } } },
    };

    class MockHls {
      loadSource(src: string) {
        if (!loadedUrl) loadedUrl = src;
      }
      attachMedia() {}
      on() {}
      destroy() {}
    }
    (MockHls as any).isSupported = () => true;
    (MockHls as any).Events = { MANIFEST_PARSED: "m", LEVEL_LOADED: "l", ERROR: "e" };
    (MockHls as any).ErrorTypes = { NETWORK_ERROR: "n", MEDIA_ERROR: "m" };
    win.Hls = MockHls;

    try {
      win.eval(scriptCode);
    } catch (evalErr) {
      // Script may attempt DOM manipulation not supported by jsdom
    }

    // Wait for async execution of video-script to load the player
    for (let i = 0; i < 30; i++) {
      if (loadedUrl) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    logger.info({ loadedUrl, hasKeys: !!extractedClearKeys }, "resolveStreamWithVidcloud finished waiting");

    if (loadedUrl) {
      const result: ResolvedStream = {
        streamUrl: loadedUrl,
        clearKeys: extractedClearKeys,
      };
      // Cache for 2 hours
      cache.set(cacheKey, {
        data: result,
        expiresAt: now + 2 * 60 * 60 * 1000,
      });
      return result;
    }

    return null;
  } catch (err) {
    logger.error({ err, batchId, videoId }, "resolveStreamWithVidcloud error");
    return null;
  }
}

let cachedAryavidyaCookie: { cookie: string; token: string; expiresAt: number } | null = null;

function solveAryavidyaChallengeTokens(html: string): string {
  try {
    const spanMatches = [...html.matchAll(/<span id=['"]([^'"]+)['"](?: data-([a-z0-9]+)=['"]([^'"]*)['"])?>([^<]*)<\/span>/g)];
    const map: Record<string, { text: string; data?: string }> = {};
    for (const m of spanMatches) {
      map[m[1]] = { text: m[4], data: m[3] };
    }
    const lines =
      html.match(/_p(?:\[[^\]]*\]\s*=\s*|\.push\s*\()\s*document\.getElementById\(['"]([^'"]+)['"]\)\.(innerHTML|getAttribute\(['"][^'"]+['"]\))/g) || [];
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

export async function resolveStreamWithAryavidya(
  batchId: string,
  subjectId: string,
  videoId: string,
  title?: string
): Promise<ResolvedStream | null> {
  if (!batchId || !videoId) return null;

  const cacheKey = `aryavidya:${batchId}:${subjectId}:${videoId}`;
  const now = Date.now();
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return hit.data;
  }

  const ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
  const avUrl =
    `https://stream.aryavidya.cc/play.php?video_url=&title=${encodeURIComponent(title || "Lecture")}` +
    `&video_id=${encodeURIComponent(videoId)}&batch_id=${encodeURIComponent(batchId)}` +
    `&subject_id=${encodeURIComponent(subjectId || "")}&video_type=pw` +
    `&subject_id_original=${encodeURIComponent(subjectId || "")}&video_key=${encodeURIComponent(videoId)}&urlType=penpencilvdo`;

  let dom: any = null;
  try {
    let ck = cachedAryavidyaCookie && cachedAryavidyaCookie.expiresAt > Date.now()
      ? cachedAryavidyaCookie.cookie
      : "";
    let ckToken = cachedAryavidyaCookie && cachedAryavidyaCookie.expiresAt > Date.now()
      ? cachedAryavidyaCookie.token
      : "";

    const firstRes = await fetch(avUrl, {
      headers: {
        "User-Agent": ua,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Referer": "https://stream.aryavidya.cc/",
        ...(ck ? { Cookie: ck } : {}),
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!firstRes.ok) return null;

    let html = await firstRes.text();
    if (
      html.includes("Securing Player...") ||
      html.includes("Verifying secure connection...") ||
      html.includes("pw_chk_")
    ) {
      const setCookie = firstRes.headers.get("set-cookie") || "";
      const phpsessid = setCookie.match(/PHPSESSID=([^;]+)/)?.[1] || "";
      const solved = solveAryavidyaChallengeTokens(html);
      if (!solved) return null;
      ckToken = solved;
      ck = phpsessid ? `PHPSESSID=${phpsessid}; _pw_sec_chk=${solved}` : `_pw_sec_chk=${solved}`;
      cachedAryavidyaCookie = {
        cookie: ck,
        token: ckToken,
        expiresAt: Date.now() + 10 * 60_000,
      };

      const secondRes = await fetch(avUrl, {
        headers: {
          "User-Agent": ua,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Referer": "https://stream.aryavidya.cc/",
          "Cookie": ck,
        },
        signal: AbortSignal.timeout(4500),
      });
      if (!secondRes.ok) return null;
      html = await secondRes.text();
    }

    if (html.length < 50_000 || !html.includes("<script")) {
      return null;
    }

    const { JSDOM } = await import("jsdom");
    dom = new JSDOM(html, {
      url: avUrl,
      runScripts: "outside-only",
    });

    const win = dom.window as any;
    try {
      Object.defineProperty(win.navigator, "userAgent", { value: ua, configurable: true });
    } catch {}
    if (ckToken) {
      try {
        win.document.cookie = `_pw_sec_chk=${ckToken}`;
      } catch {}
    }
    if (!win.crypto?.subtle && globalThis.crypto?.subtle) {
      try {
        Object.defineProperty(win, "crypto", { value: globalThis.crypto });
      } catch {}
    }
    win.TextEncoder = globalThis.TextEncoder;
    win.TextDecoder = globalThis.TextDecoder;
    win.CryptoJS = CryptoJS;

    let loadedUrl = "";
    let extractedClearKeys: Record<string, string> | undefined = undefined;
    let capturedLogUrl = "";

    win.console.log = (...args: any[]) => {
      try {
        const line = args.map((a) => String(a ?? "")).join(" ");
        const m = line.match(/Video URL:\s*(https?:\/\/\S+)/i);
        if (m?.[1]) {
          capturedLogUrl = m[1].trim();
        }
      } catch {}
    };
    win.console.warn = () => {};
    win.console.error = () => {};

    win.fetch = async (u: any, opts: any) => {
      const full = String(u).startsWith("http")
        ? String(u)
        : new URL(String(u), "https://stream.aryavidya.cc/").href;
      if (!full.includes("video-url-details")) {
        return {
          ok: false,
          status: 404,
          json: async () => ({}),
          text: async () => "",
          headers: new Headers(),
        };
      }
      const real = await fetch(full, {
        ...opts,
        headers: {
          ...(opts?.headers || {}),
          ...(ck ? { Cookie: ck } : {}),
          "Referer": avUrl,
          "Origin": "https://stream.aryavidya.cc",
          "User-Agent": ua,
        },
        signal: AbortSignal.timeout(4500),
      });
      const txt = await real.text();
      return {
        ok: real.ok,
        status: real.status,
        json: async () => JSON.parse(txt),
        text: async () => txt,
        headers: real.headers,
      };
    };

    class MockShakaPlayer {
      attach() {
        return Promise.resolve();
      }
      configure(cfg: any) {
        if (cfg?.drm?.clearKeys && typeof cfg.drm.clearKeys === "object") {
          extractedClearKeys = cfg.drm.clearKeys;
        }
      }
      getNetworkingEngine() {
        return {
          registerRequestFilter: () => {},
        };
      }
      load(url: string) {
        if (url && /^https?:\/\//i.test(url)) loadedUrl = url;
        return Promise.resolve();
      }
      isLive() {
        return false;
      }
      seekRange() {
        return { start: 0, end: 100 };
      }
      getVariantTracks() {
        return [];
      }
      addEventListener() {}
      destroy() {
        return Promise.resolve();
      }
    }
    (MockShakaPlayer as any).isBrowserSupported = () => true;

    win.shaka = {
      Player: MockShakaPlayer,
      polyfill: { installAll: () => {} },
      net: {
        NetworkingEngine: {
          RequestType: { MANIFEST: 0, SEGMENT: 1, LICENSE: 2 },
        },
      },
      util: { Error: { Severity: { RECOVERABLE: 1 } } },
    };

    class MockHls {
      loadSource(src: string) {
        if (!loadedUrl && src && /^https?:\/\//i.test(src)) loadedUrl = src;
      }
      attachMedia() {}
      on() {}
      destroy() {}
    }
    (MockHls as any).isSupported = () => true;
    (MockHls as any).Events = { MANIFEST_PARSED: "m", LEVEL_LOADED: "l", ERROR: "e" };
    (MockHls as any).ErrorTypes = { NETWORK_ERROR: "n", MEDIA_ERROR: "m" };
    win.Hls = MockHls;

    const inlineScripts = [...dom.window.document.querySelectorAll("script")]
      .filter((s: any) => !s.src && (s.textContent || "").length > 100);
    for (const s of inlineScripts) {
      try {
        win.eval(s.textContent);
      } catch {}
    }
    try {
      dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
    } catch {}

    for (let i = 0; i < 45; i++) {
      const candidate = loadedUrl || capturedLogUrl;
      if (candidate) {
        const isDash = candidate.toLowerCase().includes(".mpd");
        if (!isDash || extractedClearKeys) break;
        // Wait briefly for Shaka configure(clearKeys) after MPD URL log
        if (i >= 5 && loadedUrl) break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    const finalUrl = loadedUrl || capturedLogUrl;
    if (finalUrl && /^https?:\/\//i.test(finalUrl)) {
      const isDash = finalUrl.toLowerCase().includes(".mpd");
      if (isDash && (!extractedClearKeys || Object.keys(extractedClearKeys).length === 0)) {
        return null;
      }
      const result: ResolvedStream = {
        streamUrl: finalUrl,
        clearKeys: extractedClearKeys,
        title: title || "Lecture",
      };
      cache.set(cacheKey, {
        data: result,
        expiresAt: Date.now() + 90_000,
      });
      return result;
    }

    return null;
  } catch (err) {
    logger.debug({ err, batchId, videoId }, "resolveStreamWithAryavidya unavailable");
    return null;
  } finally {
    try {
      dom?.window?.close?.();
    } catch {}
  }
}


