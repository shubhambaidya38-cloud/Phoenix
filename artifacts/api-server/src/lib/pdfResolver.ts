import fs from "fs";
import path from "path";
import { fileURLToPath } from "node:url";
import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { fetchPwMarcoJson, getPwMarcoBaseUrl } from "./pwMarcoFallback";

const currentDir =
  typeof __dirname !== "undefined"
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));

import seedCacheJson from "./seedNotesCache.json";

const DEFAULT_PW_API_URL = "https://pwsecure.gourav23032009.workers.dev/api/pw";
let cachedPwApiUrl = DEFAULT_PW_API_URL;
let cachedPwApiAt = 0;

export const DEFAULT_PDF_RESOLVER_URL =
  "https://studyforall-pw.ai.studio/api/GetPdf?BatchId={batchId}&SubjectId={subjectId}&PdfId={pdfId}&HomeworkId={homeworkId}&AttachmentId={attachmentId}";
let cachedPdfResolverUrl = DEFAULT_PDF_RESOLVER_URL;
let cachedPdfResolverAt = 0;

export function invalidatePdfResolverCache(): void {
  cachedPdfResolverAt = 0;
}

async function getPdfResolverUrlTemplate(): Promise<string> {
  const now = Date.now();
  if (now - cachedPdfResolverAt < 30_000) return cachedPdfResolverUrl;
  try {
    const [setting] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "pdf_resolver_url"));
    const val = typeof setting?.value === "string" ? setting.value.trim() : "";
    cachedPdfResolverUrl = /^https?:\/\//i.test(val) ? val : DEFAULT_PDF_RESOLVER_URL;
  } catch {
    cachedPdfResolverUrl = DEFAULT_PDF_RESOLVER_URL;
  }
  cachedPdfResolverAt = now;
  return cachedPdfResolverUrl;
}

async function getPwApiBaseUrl(): Promise<string> {
  const now = Date.now();
  if (now - cachedPwApiAt < 30_000) return cachedPwApiUrl;
  try {
    const [setting] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "pw_api_url"));
    const val = typeof setting?.value === "string" ? setting.value.trim().replace(/\/+$/, "") : "";
    if (/^https?:\/\//i.test(val)) {
      cachedPwApiUrl = val;
    }
  } catch {
    // keep cached/default
  }
  cachedPwApiAt = now;
  return cachedPwApiUrl;
}

export interface ResolvedPdf {
  _id?: string;
  baseUrl: string;
  key: string;
  name?: string;
  fullUrl: string;
  status?: string;
  type?: string;
}

export function normalizePdfEntry(entry: ResolvedPdf): ResolvedPdf {
  const rawKey = typeof entry.key === "string" ? entry.key.trim() : "";
  const rawFull = typeof entry.fullUrl === "string" ? entry.fullUrl.trim() : "";
  const rawBase = typeof entry.baseUrl === "string" && entry.baseUrl.trim()
    ? entry.baseUrl.trim()
    : "https://static.pw.live/";

  const candidate = rawFull || (rawKey.startsWith("http") ? rawKey : `${rawBase.replace(/\/+$/, "")}/${rawKey.replace(/^\/+/, "")}`);
  const mediaMatch = candidate.match(/(?:^|\/)api\/media\/[^/]+\/(.+)$/i) || rawKey.match(/(?:^|\/)api\/media\/[^/]+\/(.+)$/i);
  if (mediaMatch && mediaMatch[1]) {
    const cleanPwKey = mediaMatch[1].replace(/^\/+/, "");
    return {
      ...entry,
      baseUrl: "https://static.pw.live/",
      key: cleanPwKey,
      fullUrl: `https://static.pw.live/${cleanPwKey}`,
    };
  }

  const cleanKey = rawKey.replace(/^\/+/, "");
  const fullUrl = cleanKey.startsWith("http")
    ? cleanKey
    : `${rawBase.replace(/\/+$/, "")}/${cleanKey}`;
  return {
    ...entry,
    baseUrl: rawBase,
    key: cleanKey || rawKey,
    fullUrl,
  };
}

const memoryCache = new Map<string, ResolvedPdf>();

// Cache file setup (use writable /tmp directory on Vercel serverless)
const CACHE_DIR = process.env.VERCEL
  ? "/tmp/pwx-data"
  : path.resolve(currentDir, "../../data");
const CACHE_FILE = path.join(CACHE_DIR, "resolved_notes_cache.json");

// Helper to save cache to disk
function savePersistentCache() {
  try {
    if (!fs.existsSync(CACHE_DIR)) {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
    }
    const serialized: Record<string, ResolvedPdf> = {};
    for (const [k, v] of memoryCache.entries()) {
      serialized[k] = v;
    }
    fs.writeFileSync(CACHE_FILE, JSON.stringify(serialized, null, 2), "utf-8");
  } catch (err) {
    console.warn("[PdfResolver] Failed to write persistent cache:", err);
  }
}

// Known common subject ID to slug map
const SUBJECT_ID_TO_SLUG: Record<string, string> = {
  "69b5698ee506a608ee297ed1": "physics-by-rajwant-singh-sir-964222",
  "69b569aeeffdf9567d75f816": "physical-chemistry-by-rahul-dudi-sir-814758",
  "69b569cab32b3601588a690b": "inorganic-chemistry-by-kunwar-om-pandey-sir-618931",
  "69b569e8cd9eea58b9fe60da": "maths-by-sachin-jakhar-sir-095452",
  "69b56a34e90793e4f312def2": "inorganic-chemistry-by-amitabh-sharma-sir-612450",
  "69b57278504f6b8cced25f84": "organic-chemistry-by-ashutosh-gautam-sir-294061",
  "69b5729d45cca26612727f1a": "maths-by-amarnath-anand-sir--anna-sir--438005",
  "69b572d3c9a2b804fd67bbc5": "physical-chemistry-by-vijay-kumar-tripathi-sir--vkt-sir--164171",
  "69b572f65582e24e8c2c361e": "physics-by-varun-chauhan-sir-420204",
  "69b5746d613c5163ab7a709e": "organic-chemistry-by-pankaj-sijariya-sir-348754",
  "6a6b44faf834f38ed6f9120d": "physics-by-saleem-ahmad-sir-886822",
};

// Helper to load cache on boot
function loadCache() {
  // 1. Load bundled seed cache (bundled directly into build, always available)
  try {
    if (seedCacheJson && typeof seedCacheJson === "object") {
      for (const [k, v] of Object.entries(seedCacheJson)) {
        if (v && (v as any).key) {
          memoryCache.set(k, normalizePdfEntry(v as ResolvedPdf));
        }
      }
    }
  } catch (err) {
    console.warn("[PdfResolver] Failed loading bundled seed cache:", err);
  }

  // 2. Load persistent runtime disk cache if present
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = fs.readFileSync(CACHE_FILE, "utf-8");
      const obj = JSON.parse(raw);
      for (const [k, v] of Object.entries(obj)) {
        if (v && typeof v === "object") {
          memoryCache.set(k, normalizePdfEntry(v as ResolvedPdf));
        }
      }
    }
  } catch (err) {
    console.warn("[PdfResolver] Failed loading persistent cache:", err);
  }

  // 3. Also check if external REATEST seed data exists in parent directory
  try {
    const seedPath = path.resolve(currentDir, "../../../../REATEST/all_notes_resolved.json");
    if (fs.existsSync(seedPath)) {
      const rawSeed = fs.readFileSync(seedPath, "utf-8");
      const seedItems = JSON.parse(rawSeed);
      for (const item of seedItems) {
        if (item.pdfData && item.pdfData.key) {
          const resObj: ResolvedPdf = {
            _id: item.pdfData._id || item.contentId,
            baseUrl: item.pdfData.baseUrl || "https://static.pw.live/",
            key: item.pdfData.key,
            name: item.pdfData.name || item.topic,
            status: item.pdfData.status || "Active",
            type: item.pdfData.type || "ADMIN",
            fullUrl: (item.pdfData.baseUrl || "https://static.pw.live/") + item.pdfData.key,
          };
          if (item.contentId) memoryCache.set(item.contentId, resObj);
          if (item.homeworkId) memoryCache.set(item.homeworkId, resObj);
        }
      }
    }
  } catch {
    // ignore
  }
}

loadCache();

const PWTHOR_TOKEN =
  process.env.PWTHOR_AUTH_TOKEN ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJtb2JpbGUiOiI3OTM0MDUwMDEwNjgiLCJuYW1lIjoiUFdUaG9yIFVzZXIgZjAwMDcxMDUiLCJyYW5kb21JZCI6ImYwMDA3MTA1LTRmZjgtNDJmOC1hZDY5LWQ1ZjNiMGJiZmEzOCIsImF1dGhUeXBlIjoiZGlyZWN0X2xvZ2luIiwiZGlyZWN0TG9naW4iOnRydWUsImlhdCI6MTc5MjMyMzc5MywiZXhwIjoxODAwMDk5NzkzfQ.GXgzTgGvm-D3uvJEjIRgFnYzS5PmM64gUebTd7Iny5I";

/**
 * Cloud-compatible Direct HTTP Resolver
 * Resolves PDF keys on Render, Railway, VPS, Docker, or localhost without requiring Chrome.
 */
async function resolveViaPwThorHttp(
  batchId: string,
  subjectId: string,
  pdfId: string,
  homeworkId?: string
): Promise<ResolvedPdf | null> {
  // Determine slugs to attempt (both original and mapped if ID provided)
  const candidateSubjects = [subjectId];
  if (SUBJECT_ID_TO_SLUG[subjectId] && !candidateSubjects.includes(SUBJECT_ID_TO_SLUG[subjectId])) {
    candidateSubjects.push(SUBJECT_ID_TO_SLUG[subjectId]);
  }

  for (const subj of candidateSubjects) {
    try {
      const url = `https://pwthor.live/api/GetPdf?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subj)}&PdfId=${encodeURIComponent(pdfId)}&HomeworkId=${encodeURIComponent(homeworkId || "")}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
          "Referer": "https://pwthor.live/",
          "Accept": "application/json, text/plain, */*",
          "Cookie": `auth_token=${PWTHOR_TOKEN}`,
        },
        signal: AbortSignal.timeout(6000),
      });

      if (!res.ok) {
        continue;
      }

      const json = (await res.json()) as any;
      const d = json.data;
      if (d && d.key) {
        const baseUrl = d.baseUrl || "https://static.pw.live/";
        return {
          _id: d._id || homeworkId || pdfId,
          baseUrl,
          key: d.key,
          name: d.name || "Class Notes.pdf",
          status: d.status || "Active",
          type: d.type || "ADMIN",
          fullUrl: baseUrl + d.key,
        };
      }
    } catch (err) {
      console.warn("[PdfResolver] pwthor HTTP exception:", err);
    }
  }
  return null;
}

export async function getResolverDiagnostics() {
  let pwthorPing: any = null;
  try {
    const testUrl = "https://pwthor.live/api/GetPdf?BatchId=698ad3519549b300a5e1cc6a&SubjectId=maths-by-sachin-jakhar-sir-095452&PdfId=6a940abcea1638c3a6570d6c&HomeworkId=6ad0c72e5b2a8b12b7877ee6";
    const res = await fetch(testUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": "https://pwthor.live/",
        "Cookie": `auth_token=${PWTHOR_TOKEN}`,
      },
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    pwthorPing = {
      status: res.status,
      statusText: res.statusText,
      ok: res.ok,
      preview: text.slice(0, 300),
    };
  } catch (err: any) {
    pwthorPing = { error: err?.message || String(err) };
  }

  return {
    version: "2026-10-18T19:15-v3",
    cacheSize: memoryCache.size,
    hasToken: Boolean(PWTHOR_TOKEN),
    pwthorPing,
  };
}

/**
 * Resolve via Chrome CDP bridge (connects to running Chrome session on port 9222 if present)
 */
async function resolveViaCdp(
  batchId: string,
  subjectId: string,
  pdfId: string,
  homeworkId?: string
): Promise<ResolvedPdf | null> {
  try {
    const listRes = await fetch("http://127.0.0.1:9222/json", { signal: AbortSignal.timeout(250) });
    if (!listRes.ok) return null;
    const tabs = (await listRes.json()) as any[];
    const page = tabs.find((t: any) => t.type === "page" && t.url && t.url.includes("pwthor"));

    if (!page || !page.webSocketDebuggerUrl) return null;

    return await new Promise<ResolvedPdf | null>((resolve) => {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        resolve(null);
      }, 4000);

      ws.onopen = () => {
        const targetSubj = SUBJECT_ID_TO_SLUG[subjectId] || subjectId;
        const expr = `(async () => {
          try {
            const url = "/api/GetPdf?BatchId=" + encodeURIComponent("${batchId}") +
                        "&SubjectId=" + encodeURIComponent("${targetSubj}") +
                        "&PdfId=" + encodeURIComponent("${pdfId}") +
                        "&HomeworkId=" + encodeURIComponent("${homeworkId || ""}");
            const r = await fetch(url);
            return await r.json();
          } catch (e) {
            return { error: e.message };
          }
        })()`;
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression: expr, awaitPromise: true, returnByValue: true },
          })
        );
      };

      ws.onmessage = (e) => {
        clearTimeout(timer);
        try {
          const msg = JSON.parse(e.data as string);
          ws.close();
          const val = msg.result?.result?.value;
          if (val?.data?.key) {
            const d = val.data;
            const baseUrl = d.baseUrl || "https://static.pw.live/";
            resolve({
              _id: d._id || homeworkId || pdfId,
              baseUrl,
              key: d.key,
              name: d.name || "Class Notes.pdf",
              status: d.status || "Active",
              type: d.type || "ADMIN",
              fullUrl: baseUrl + d.key,
            });
          } else {
            resolve(null);
          }
        } catch {
          resolve(null);
        }
      };

      ws.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
    });
  } catch {
    return null;
  }
}

/**
 * Resolve via schedule-details from upstream worker API
 */
function extractAttachmentFromSchedule(
  sched: any,
  pdfId: string,
  homeworkId?: string,
  attachmentId?: string
): ResolvedPdf | null {
  if (!sched) return null;

  const allHomeworks: any[] = [
    ...(Array.isArray(sched.homeworkIds) ? sched.homeworkIds : []),
    ...(Array.isArray(sched.dpp?.homeworkIds) ? sched.dpp.homeworkIds : []),
  ];

  const isValidPdfUrl = (u: string): boolean => {
    try {
      const p = new URL(u);
      return Boolean(p.pathname && p.pathname !== "/");
    } catch {
      return false;
    }
  };

  const toResolved = (att: any, fallbackName?: string, fallbackId?: string): ResolvedPdf | null => {
    const rawKey = typeof att?.key === "string" ? att.key.trim() : "";
    const rawUrl = typeof att?.url === "string" ? att.url.trim() : "";
    if ((!rawKey || rawKey === "undefined" || rawKey === "null") && !/^https?:\/\//i.test(rawUrl)) return null;

    const baseUrl = att?.baseUrl || "https://static.pw.live/";
    const key = rawKey && rawKey !== "undefined" && rawKey !== "null" ? rawKey : rawUrl;
    const fullUrl = rawKey && rawKey !== "undefined" && rawKey !== "null"
      ? rawKey.startsWith("http")
        ? rawKey
        : baseUrl + rawKey
      : rawUrl;
    if (!isValidPdfUrl(fullUrl)) return null;

    return {
      _id: att?._id || fallbackId || pdfId,
      baseUrl,
      key,
      name: att?.name || fallbackName || "Class Notes.pdf",
      status: att?.status || "Active",
      type: att?.type || "ADMIN",
      fullUrl,
    };
  };

  let fallbackCandidate: ResolvedPdf | null = null;

  for (const hw of allHomeworks) {
    const atts = Array.isArray(hw?.attachmentIds) ? hw.attachmentIds : [];
    for (const att of atts) {
      const candidate = toResolved(att, hw?.topic, hw?._id);
      if (!candidate) continue;
      if (attachmentId && att?._id === attachmentId) {
        return candidate;
      }
      if (homeworkId && (hw?._id === homeworkId || att?._id === homeworkId)) {
        return candidate;
      }
      if (!fallbackCandidate) {
        fallbackCandidate = candidate;
      }
    }
  }

  const directAtts = Array.isArray(sched.attachmentIds) ? sched.attachmentIds : [];
  for (const att of directAtts) {
    const candidate = toResolved(att, sched?.topic, sched?._id);
    if (!candidate) continue;
    if (attachmentId && att?._id === attachmentId) {
      return candidate;
    }
    if (homeworkId && att?._id === homeworkId) {
      return candidate;
    }
    if (!fallbackCandidate) {
      fallbackCandidate = candidate;
    }
  }

  return fallbackCandidate;
}

/**
 * Direct upstream schedule-details resolution (handles Notes, DPPs, and direct attachments)
 */
async function resolveViaScheduleDetails(
  batchId: string,
  subjectId: string,
  pdfId: string,
  homeworkId?: string,
  attachmentId?: string
): Promise<ResolvedPdf | null> {
  if (!batchId || !pdfId) return null;

  const pwApiBase = await getPwApiBaseUrl();
  const candidateSubjects: string[] = [];
  if (subjectId) candidateSubjects.push(subjectId);
  if (SUBJECT_ID_TO_SLUG[subjectId] && !candidateSubjects.includes(SUBJECT_ID_TO_SLUG[subjectId])) {
    candidateSubjects.push(SUBJECT_ID_TO_SLUG[subjectId]);
  }
  if (candidateSubjects.length === 0) candidateSubjects.push("any");

  for (const subj of candidateSubjects) {
    try {
      const url = `${pwApiBase}/v1/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(subj)}/schedule/${encodeURIComponent(pdfId)}/schedule-details`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
          "Origin": "https://pwx.pages.dev",
          "Referer": "https://pwx.pages.dev/",
          "Accept": "application/json, text/plain, */*",
        },
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as any;
      const resolved = extractAttachmentFromSchedule(json?.data, pdfId, homeworkId, attachmentId);
      if (resolved) return resolved;
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Primary Live PDF Resolver: studyforall-pw.ai.studio/api/GetPdf
 * Supports BatchId, SubjectId, PdfId, and HomeworkId / AttachmentId.
 */
async function resolveViaStudyForAll(
  batchId: string,
  subjectId: string,
  pdfId: string,
  homeworkId?: string,
  attachmentId?: string
): Promise<ResolvedPdf | null> {
  if (!batchId || !pdfId) return null;

  const candidateSubjects: string[] = [];
  if (subjectId) candidateSubjects.push(subjectId);
  if (SUBJECT_ID_TO_SLUG[subjectId] && !candidateSubjects.includes(SUBJECT_ID_TO_SLUG[subjectId])) {
    candidateSubjects.push(SUBJECT_ID_TO_SLUG[subjectId]);
  }
  if (candidateSubjects.length === 0) candidateSubjects.push("");

  const template = await getPdfResolverUrlTemplate();
  for (const subj of candidateSubjects) {
    try {
      const url = template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key) => {
        const map: Record<string, string> = {
          batchId,
          BatchId: batchId,
          subjectId: subj,
          SubjectId: subj,
          pdfId,
          PdfId: pdfId,
          homeworkId: homeworkId || "",
          HomeworkId: homeworkId || "",
          attachmentId: attachmentId || "",
          AttachmentId: attachmentId || "",
        };
        return encodeURIComponent(map[key] ?? "");
      });
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
          "Accept": "application/json, text/plain, */*",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;

      const json = (await res.json()) as any;
      const d = json?.data;
      if (d && d.key) {
        const baseUrl = d.baseUrl || "https://static.pw.live/";
        const cleanKey = String(d.key).replace(/^\/+/, "");
        const fullUrl = d.key.startsWith("http")
          ? d.key
          : `${baseUrl.replace(/\/+$/, "")}/${cleanKey}`;
        return {
          _id: d._id || attachmentId || homeworkId || pdfId,
          baseUrl,
          key: d.key,
          name: d.name || "Class Notes.pdf",
          status: d.status || "Active",
          type: d.type || "ADMIN",
          fullUrl,
        };
      }
    } catch (err) {
      console.warn("[PdfResolver] studyforall HTTP exception:", err);
    }
  }
  return null;
}

async function resolveViaPwMarco(
  batchId: string,
  subjectId: string,
  pdfId: string,
  attachmentId?: string
): Promise<ResolvedPdf | null> {
  if (!batchId || !pdfId) return null;
  try {
    const qs = new URLSearchParams({
      BatchId: batchId,
      SubjectId: subjectId || "",
      PdfId: pdfId,
    });
    if (attachmentId) qs.set("AttachmentId", attachmentId);
    const r = await fetchPwMarcoJson(`/api/GetPdf?${qs.toString()}`, { timeoutMs: 6500 });
    const d = r.data?.data;
    if (!d) return null;

    if (typeof d.key === "string" && d.key.trim()) {
      const baseUrl = d.baseUrl || "https://static.pw.live/";
      const cleanKey = d.key.trim().replace(/^\/+/, "");
      const fullUrl = d.key.startsWith("http")
        ? d.key
        : `${baseUrl.replace(/\/+$/, "")}/${cleanKey}`;
      return normalizePdfEntry({
        _id: d._id || attachmentId || pdfId,
        baseUrl,
        key: d.key,
        name: d.name || "Class Notes.pdf",
        status: d.status || "Active",
        type: d.type || "ADMIN",
        fullUrl,
      });
    }

    if (typeof d.url === "string" && d.url.trim()) {
      const base = await getPwMarcoBaseUrl();
      const fullUrl = d.url.startsWith("http")
        ? d.url
        : `${base}${d.url.startsWith("/") ? "" : "/"}${d.url}`;
      return normalizePdfEntry({
        _id: d._id || attachmentId || pdfId,
        baseUrl: `${base}/`,
        key: d.url.replace(/^\/+/, ""),
        name: d.name || "Class Notes.pdf",
        status: d.status || "Active",
        type: d.type || "ADMIN",
        fullUrl,
      });
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Master PDF key resolver:
 * 1. Checks memory & persistent disk cache
 * 2. Checks direct upstream schedule-details and pwMarco GetPdf in parallel
 * 3. Checks studyforall /api/GetPdf fallback
 */
export async function resolvePdfKey(
  batchId: string,
  subjectId: string,
  pdfId: string,
  homeworkId?: string,
  attachmentId?: string
): Promise<ResolvedPdf | null> {
  const cacheKey = `${batchId}_${subjectId}_${pdfId}_${homeworkId || ""}_${attachmentId || ""}`;

  // 1. Memory / persistent cache lookup
  if (memoryCache.has(cacheKey)) {
    return normalizePdfEntry(memoryCache.get(cacheKey)!);
  }
  if (attachmentId && memoryCache.has(attachmentId)) {
    return normalizePdfEntry(memoryCache.get(attachmentId)!);
  }
  if (homeworkId && memoryCache.has(homeworkId)) {
    return normalizePdfEntry(memoryCache.get(homeworkId)!);
  }
  if (pdfId && memoryCache.has(pdfId)) {
    return normalizePdfEntry(memoryCache.get(pdfId)!);
  }

  const cacheAndReturn = (rawResolved: ResolvedPdf): ResolvedPdf => {
    const resolved = normalizePdfEntry(rawResolved);
    memoryCache.set(cacheKey, resolved);
    if (pdfId) memoryCache.set(pdfId, resolved);
    if (homeworkId) memoryCache.set(homeworkId, resolved);
    if (attachmentId) memoryCache.set(attachmentId, resolved);
    savePersistentCache();
    return resolved;
  };

  const pickFirstValid = async (
    tasks: Array<Promise<ResolvedPdf | null>>,
  ): Promise<ResolvedPdf | null> => {
    return new Promise((resolve) => {
      let remaining = tasks.length;
      if (remaining === 0) {
        resolve(null);
        return;
      }
      let settled = false;
      for (const task of tasks) {
        task
          .then((val) => {
            if (!settled && val && (val.key || val.fullUrl)) {
              settled = true;
              resolve(val);
            }
          })
          .catch(() => {})
          .finally(() => {
            remaining -= 1;
            if (!settled && remaining <= 0) {
              resolve(null);
            }
          });
      }
    });
  };

  // 2. Direct upstream schedule-details vs pwMarco GetPdf (returns immediately on first hit)
  const primaryResolved = await pickFirstValid([
    resolveViaScheduleDetails(batchId, subjectId, pdfId, homeworkId, attachmentId),
    resolveViaPwMarco(batchId, subjectId, pdfId, attachmentId),
  ]);
  if (primaryResolved) {
    return cacheAndReturn(primaryResolved);
  }

  // 3. Secondary fallback (studyforall GetPdf)
  const secondaryResolved = await resolveViaStudyForAll(
    batchId,
    subjectId,
    pdfId,
    homeworkId,
    attachmentId,
  );
  if (secondaryResolved) {
    return cacheAndReturn(secondaryResolved);
  }

  return null;
}
