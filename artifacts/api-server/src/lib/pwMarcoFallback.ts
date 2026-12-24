import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { decodePwMarcoV1Node, decryptPwMarcoV2Node } from "./dynamicStreamResolver";

const DEFAULT_PWMARCO_URL = "https://web.pwmarco.xyz";
let cachedBaseUrl = DEFAULT_PWMARCO_URL;
let cachedBaseUrlAt = 0;

let guestCookie = "";
let guestCookieAt = 0;
let inflightCookiePromise: Promise<string> | null = null;
const GUEST_COOKIE_TTL_MS = 20 * 60_000;

interface ProxyCacheEntry {
  status: number;
  body: any;
  expiresAt: number;
}
const PROXY_CACHE = new Map<string, ProxyCacheEntry>();

function setProxyCache(key: string, status: number, body: any, ttlMs: number) {
  if (PROXY_CACHE.size > 300) {
    const oldest = PROXY_CACHE.keys().next().value;
    if (oldest) PROXY_CACHE.delete(oldest);
  }
  PROXY_CACHE.set(key, { status, body, expiresAt: Date.now() + ttlMs });
}

export function extractCookieHeader(headers: Headers): string {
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

export async function getPwMarcoBaseUrl(): Promise<string> {
  const now = Date.now();
  if (now - cachedBaseUrlAt < 30_000) return cachedBaseUrl;
  try {
    const [setting] = await db
      .select()
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "pwmarco_url"));
    const raw = typeof setting?.value === "string" ? setting.value.trim() : "";
    cachedBaseUrl = /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, "") : DEFAULT_PWMARCO_URL;
    cachedBaseUrlAt = now;
  } catch {
    cachedBaseUrl = DEFAULT_PWMARCO_URL;
  }
  return cachedBaseUrl;
}

export function invalidatePwMarcoFallbackCache(): void {
  cachedBaseUrlAt = 0;
  guestCookie = "";
  guestCookieAt = 0;
  PROXY_CACHE.clear();
}

export async function getPwMarcoGuestCookie(forceRefresh = false): Promise<string> {
  const now = Date.now();
  if (!forceRefresh && guestCookie && now - guestCookieAt < GUEST_COOKIE_TTL_MS) {
    return guestCookie;
  }
  if (!forceRefresh && inflightCookiePromise) {
    return inflightCookiePromise;
  }

  inflightCookiePromise = (async () => {
    try {
      const base = await getPwMarcoBaseUrl();
      const res = await fetch(`${base}/api/auth/guest?next=/study`, {
        redirect: "manual",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Accept: "text/html,application/json,*/*",
        },
        signal: AbortSignal.timeout(7000),
      });
      const ck = extractCookieHeader(res.headers);
      if (ck) {
        guestCookie = ck;
        guestCookieAt = Date.now();
      }
      return guestCookie;
    } catch {
      return guestCookie;
    } finally {
      inflightCookiePromise = null;
    }
  })();

  return inflightCookiePromise;
}

// Pre-warm guest session cookie on startup so first video click saves ~1.2s
void getPwMarcoGuestCookie().catch(() => {});

export function decodePwMarcoPayload(raw: any): any {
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

export async function fetchPwMarcoJson(
  pathAndQuery: string,
  options?: {
    method?: string;
    body?: any;
    referer?: string;
    timeoutMs?: number;
    max5xxRetries?: number;
    retryOn403?: boolean;
  },
): Promise<{ status: number; data: any; cookie: string }> {
  const base = await getPwMarcoBaseUrl();
  const targetUrl = pathAndQuery.startsWith("http")
    ? pathAndQuery
    : `${base}${pathAndQuery.startsWith("/") ? "" : "/"}${pathAndQuery}`;

  const runAttempt = async (forceCookie: boolean): Promise<{ status: number; data: any; cookie: string }> => {
    const ck = await getPwMarcoGuestCookie(forceCookie);
    const headers: Record<string, string> = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      Accept: "application/json, text/plain, */*",
      Referer: options?.referer || `${base}/study`,
      Origin: base,
    };
    if (ck) headers.Cookie = ck;
    const init: RequestInit = {
      method: options?.method || "GET",
      headers,
      signal: AbortSignal.timeout(options?.timeoutMs ?? 6500),
    };
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    }
    try {
      const resp = await fetch(targetUrl, init);
      const newCk = extractCookieHeader(resp.headers);
      if (newCk && newCk.includes("accessToken")) {
        guestCookie = newCk;
        guestCookieAt = Date.now();
      }
      const rawText = await resp.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
      const decoded = decodePwMarcoPayload(parsed);
      return { status: resp.status, data: decoded, cookie: newCk || ck };
    } catch {
      return { status: 504, data: null, cookie: ck };
    }
  };

  let result = await runAttempt(false);
  if (result.status === 401 || (result.status === 403 && options?.retryOn403 !== false)) {
    result = await runAttempt(true);
    return result;
  }

  const maxRetries = options?.max5xxRetries ?? 1;
  const delays = [250, 500];
  for (let i = 0; i < maxRetries && result.status >= 500; i++) {
    await new Promise((r) => setTimeout(r, delays[i] ?? 400));
    result = await runAttempt(i === maxRetries - 1);
  }
  return result;
}

function wrapScheduleItems(rawList: any[]): any[] {
  return rawList.map((item) => {
    if (
      item &&
      typeof item === "object" &&
      item.data &&
      typeof item.data === "object" &&
      !Array.isArray(item.data) &&
      (item.type || item.data._id || item.data.startTime)
    ) {
      return item;
    }
    const ut = String(item?.urlType || "").toUpperCase();
    const lt = String(item?.lectureType || "").toLowerCase();
    let itemType = "LECTURE";
    if (item?.isVideoLecture === false) {
      itemType = ut.includes("DPP") ? "DPP_QUIZ" : "NOTES";
    } else if (lt.includes("exercise")) {
      itemType = "EXERCISE";
    }
    return {
      type: itemType,
      _id: item?._id || "",
      data: item,
    };
  });
}

function buildDppListFromTopicInfo(items: any[], batchSubjectId: string, chapterId: string): any[] {
  const out: any[] = [];
  for (const item of items) {
    const scheduleId = String(item?._id || "");
    const exList = Array.isArray(item?.exerciseIds) ? item.exerciseIds : [];
    for (let i = 0; i < exList.length; i++) {
      const ex = exList[i];
      const firstContent = Array.isArray(ex?.content) ? ex.content[0] : null;
      const exDetails = firstContent?.exerciseDetails || ex?.exerciseDetails || null;
      const testId = String(
        ex?._id || firstContent?.exerciseId || exDetails?._id || "",
      );
      if (!testId) continue;
      out.push({
        _id: `${scheduleId}_${testId}`,
        type: "DPP_QUIZ",
        dppQuizDetails: {
          test: {
            _id: testId,
            displayOrder: i + 1,
            name: ex?.name || ex?.title || item?.topic || "DPP Quiz",
            totalMarks: Number(ex?.totalMarks ?? exDetails?.totalMarks ?? 0),
            totalQuestions: Number(ex?.totalQuestions ?? exDetails?.totalQuestions ?? 0),
            maxDuration: Number(ex?.maxDuration ?? exDetails?.maxDuration ?? 30),
            createdAt: item?.date || item?.startTime || new Date().toISOString(),
            isSubjective: Boolean(ex?.isSubjective ?? exDetails?.isSubjective),
          },
          testStudentMapping: {
            _id: ex?.testStudentMappingId || undefined,
            testActivityStatus: ex?.testActivityStatus || "Not Started",
          },
          isPurchased: true,
          tag: "Start",
          isReattempted: false,
          isFree: Boolean(item?.isFree ?? false),
          scheduleId,
          contentId: String(firstContent?._id || testId),
          batchSubjectId,
          chapterId,
        },
      });
    }
  }
  return out;
}

export async function fetchPwMarcoProxyFallback(
  cleanPath: string,
  qs: string,
): Promise<{ status: number; body: any } | null> {
  const sp = new URLSearchParams(qs.startsWith("?") ? qs.slice(1) : qs);
  const cacheKey = `${cleanPath}${qs}`;
  const cached = PROXY_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { status: cached.status, body: cached.body };
  }

  try {
    // 0a. Batch Details & Subjects: v3/batches/:batchId/details
    const detailsMatch = cleanPath.match(/^v\d+\/batches\/([^/]+)\/details\/?$/i);
    if (detailsMatch) {
      const batchId = detailsMatch[1];
      const r = await fetchPwMarcoJson(
        `/api/BatchInfo?BatchId=${encodeURIComponent(batchId)}&Type=details`,
      );
      if (r.status === 200 && r.data?.data && typeof r.data.data === "object") {
        const body = { success: true, data: r.data.data };
        setProxyCache(cacheKey, 200, body, 120_000);
        return { status: 200, body };
      }
    }

    // 0b. Batch Announcements: v1/batches/:batchId/announcement
    const annMatch = cleanPath.match(/^v\d+\/batches\/([^/]+)\/announcement\/?$/i);
    if (annMatch) {
      const batchId = annMatch[1];
      const page = sp.get("page") || "1";
      const r = await fetchPwMarcoJson(
        `/api/BatchInfo?BatchId=${encodeURIComponent(batchId)}&Type=announcement&page=${encodeURIComponent(page)}`,
      );
      if (r.status === 200 && Array.isArray(r.data?.data)) {
        const body = { success: true, data: r.data.data };
        setProxyCache(cacheKey, 200, body, 60_000);
        return { status: 200, body };
      }
      if (r.status === 200 || r.status === 404) {
        return { status: 200, body: { success: true, data: [] } };
      }
    }

    // 1. Subject Topics / Chapters: v2/batches/:batchId/subject/:subjectId/topics
    const topicsMatch = cleanPath.match(/^v\d+\/batches\/([^/]+)\/subject\/([^/]+)\/topics$/i);
    if (topicsMatch) {
      const [, batchId, subjectId] = topicsMatch;
      const page = sp.get("page") || "1";
      const r = await fetchPwMarcoJson(
        `/api/SubjectInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&page=${encodeURIComponent(page)}`,
      );
      if (r.status === 200 && Array.isArray(r.data?.data)) {
        const list = r.data.data;
        const body = {
          success: true,
          data: list,
          paginate: r.data.paginate || {
            limit: Math.max(list.length, 20),
            totalCount: list.length >= 20 ? Number(page) * 20 + 1 : (Number(page) - 1) * 20 + list.length,
            videosCount: list.reduce((s: number, t: any) => s + Number(t?.videos || t?.lectureVideos || 0), 0),
          },
        };
        if (list.length > 0) {
          setProxyCache(cacheKey, 200, body, 60_000);
        }
        return { status: 200, body };
      }
      if (r.status === 200 || r.status === 404) {
        return { status: 200, body: { success: true, data: [] } };
      }
    }

    // 2. Topic Contents: v2/batches/:batchId/subject/:subjectId/contents
    const contentsMatch = cleanPath.match(/^v\d+\/batches\/([^/]+)\/subject\/([^/]+)\/contents$/i);
    if (contentsMatch) {
      const [, batchId, subjectId] = contentsMatch;
      const page = sp.get("page") || "1";
      const contentType = sp.get("contentType") || "videos";
      const tag = sp.get("tag") || "";
      const r = await fetchPwMarcoJson(
        `/api/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&TopicId=${encodeURIComponent(tag)}&ContentType=${encodeURIComponent(contentType)}&page=${encodeURIComponent(page)}`,
      );
      if (r.status === 200 && Array.isArray(r.data?.data)) {
        const list = r.data.data;
        const body = {
          success: true,
          data: list,
          paginate: r.data.paginate || {
            limit: 20,
            totalCount: list.length >= 20 ? Number(page) * 20 + 1 : (Number(page) - 1) * 20 + list.length,
          },
        };
        if (list.length > 0) {
          setProxyCache(cacheKey, 200, body, 60_000);
        }
        return { status: 200, body };
      }
      if (r.status === 200 || r.status === 404) {
        return { status: 200, body: { success: true, data: [] } };
      }
    }

    // 3. Today's Schedule (Live Classes): v1|v2/batches/:batchId/todays-schedule
    const schedMatch = cleanPath.match(/^v\d+\/batches\/([^/]+)\/todays-schedule\/?$/i);
    if (schedMatch) {
      const batchId = schedMatch[1];
      const r = await fetchPwMarcoJson("/api/todays-schedule", {
        method: "POST",
        body: { batchId },
      });
      if (r.status === 200 && Array.isArray(r.data?.data)) {
        const body = {
          success: true,
          data: wrapScheduleItems(r.data.data),
        };
        if (body.data.length > 0) {
          setProxyCache(cacheKey, 200, body, 30_000);
        }
        return { status: 200, body };
      }
      if (r.status === 200 || r.status === 404) {
        return { status: 200, body: { success: true, data: [] } };
      }
    }

    // 4. DPP Quiz List: v3/test-service/tests/new-dpp-list
    if (/^v\d+\/test-service\/tests\/new-dpp-list$/i.test(cleanPath)) {
      const batchId = sp.get("batchId") || "";
      const batchSubjectId = sp.get("batchSubjectId") || sp.get("subjectId") || "";
      const chapterId = sp.get("chapterId") || sp.get("topicId") || "";
      const page = sp.get("page") || "1";
      if (batchId && batchSubjectId && chapterId) {
        const [exRes, dppRes] = await Promise.all([
          fetchPwMarcoJson(
            `/api/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(batchSubjectId)}&TopicId=${encodeURIComponent(chapterId)}&ContentType=exercises&page=${encodeURIComponent(page)}`,
          ).catch(() => null),
          fetchPwMarcoJson(
            `/api/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(batchSubjectId)}&TopicId=${encodeURIComponent(chapterId)}&ContentType=DppQuiz&page=${encodeURIComponent(page)}`,
          ).catch(() => null),
        ]);
        const exItems = Array.isArray(exRes?.data?.data) ? exRes!.data.data : [];
        const dppItems = Array.isArray(dppRes?.data?.data) ? dppRes!.data.data : [];
        const combined = [...buildDppListFromTopicInfo(exItems, batchSubjectId, chapterId), ...buildDppListFromTopicInfo(dppItems, batchSubjectId, chapterId)];
        const deduped: any[] = [];
        const seen = new Set<string>();
        for (const row of combined) {
          const id = row.dppQuizDetails?.test?._id;
          if (id && !seen.has(id)) {
            seen.add(id);
            deduped.push(row);
          }
        }
        const body = { success: true, data: deduped };
        if (deduped.length > 0) {
          setProxyCache(cacheKey, 200, body, 60_000);
        }
        return { status: 200, body };
      }
      return { status: 200, body: { success: true, data: [] } };
    }

    // 5. Batch Tests List: v3/test-service/tests
    if (/^v\d+\/test-service\/tests\/?$/i.test(cleanPath)) {
      const batchId = sp.get("batchId") || "";
      if (batchId) {
        const r = await fetchPwMarcoJson(
          `/api/tests/list?batchId=${encodeURIComponent(batchId)}`,
        );
        if (r.status === 200 && Array.isArray(r.data?.data)) {
          const body = { success: true, data: r.data.data };
          if (r.data.data.length > 0) {
            setProxyCache(cacheKey, 200, body, 60_000);
          }
          return { status: 200, body };
        }
        if (r.status === 200 || r.status === 404) {
          return { status: 200, body: { success: true, data: [] } };
        }
      }
    }

    // 6. Test Instructions: v3/test-service/tests/:testId/instructions
    const insMatch = cleanPath.match(/^v\d+\/test-service\/tests\/([^/]+)\/instructions$/i);
    if (insMatch) {
      const testId = insMatch[1];
      const batchId = sp.get("batchId") || "";
      try {
        const r = await fetchPwMarcoJson(
          `/api/tests/instructions?testId=${encodeURIComponent(testId)}${batchId ? `&batchId=${encodeURIComponent(batchId)}` : ""}`,
          { timeoutMs: 4500 },
        );
        if (r.status === 200 && r.data?.data) {
          const body = { success: true, data: r.data.data };
          setProxyCache(cacheKey, 200, body, 120_000);
          return { status: 200, body };
        }
      } catch {
        // return safe fallback below
      }
      return {
        status: 200,
        body: {
          success: true,
          data: {
            _id: testId,
            name: "Test Instructions",
            syllabus: {},
            multiGeneralInstructions: {
              en: "<p>Select a question, mark your response, and click <strong>Submit Test</strong> to view your score and answer key.</p>",
            },
          },
        },
      };
    }

    // 7. DPP Quiz / Test GET start-test: v3/test-service/tests/:testId/start-test
    const startTestMatch = cleanPath.match(/^v\d+\/test-service\/tests\/([^/]+)\/start-test$/i);
    if (startTestMatch) {
      const testId = startTestMatch[1];
      const batchId = sp.get("batchId") || "";
      const scheduleId = sp.get("batchScheduleId") || sp.get("scheduleId") || "";
      if (batchId && testId) {
        const paper = await fetchPwMarcoTestPaper({
          batchId,
          testId,
          scheduleId: scheduleId || undefined,
        });
        if (paper) {
          const body = { success: true, data: paper.startData };
          setProxyCache(cacheKey, 200, body, 60_000);
          return { status: 200, body };
        }
      }
    }

    // 8. Schedule Details / Slides: v1/batches/:batchId/subject/:subjectId/schedule/:scheduleId/(schedule-details|slides)
    const schedDetailMatch = cleanPath.match(
      /^v\d+\/batches\/([^/]+)\/subject\/([^/]+)\/schedule\/([^/]+)\/(schedule-details|slides)$/i,
    );
    if (schedDetailMatch) {
      const [, batchId, subjectId, scheduleId, kind] = schedDetailMatch;
      try {
        const r = await fetchPwMarcoJson(
          `/api/lecture-stream?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId === "any" ? "" : subjectId)}&childId=${encodeURIComponent(scheduleId)}&title=Lecture`,
          { timeoutMs: 7000 },
        );
        if (r.status === 200 && r.data?.data) {
          const d = r.data.data;
          if (kind.toLowerCase() === "slides") {
            const slides = Array.isArray(d.slides) ? d.slides : [];
            const body = { success: true, data: { slides } };
            setProxyCache(cacheKey, 200, body, 120_000);
            return { status: 200, body };
          }
          const atts = Array.isArray(d.attachments) ? d.attachments : [];
          const body = {
            success: true,
            data: {
              _id: scheduleId,
              topic: d.topic || "Lecture",
              batchSubjectId: subjectId !== "any" ? subjectId : undefined,
              homeworkIds:
                atts.length > 0
                  ? [
                      {
                        _id: scheduleId,
                        topic: d.topic || "Lecture Notes",
                        attachmentIds: atts,
                      },
                    ]
                  : [],
            },
          };
          setProxyCache(cacheKey, 200, body, 120_000);
          return { status: 200, body };
        }
      } catch {
        // non-blocking metadata enrichment fallback below
      }

      if (kind.toLowerCase() === "slides") {
        return { status: 200, body: { success: true, data: { slides: [] } } };
      }
      return {
        status: 200,
        body: {
          success: true,
          data: {
            _id: scheduleId,
            topic: "Lecture",
            batchSubjectId: subjectId !== "any" ? subjectId : undefined,
            homeworkIds: [],
          },
        },
      };
    }

    // 9. Video details backup: v1/videos/:videoId (avoid 502 when pwsecure rejects)
    if (/^v\d+\/videos\/[^/]+$/i.test(cleanPath)) {
      return { status: 404, body: { success: false, message: "Video details unavailable" } };
    }
  } catch {
    return null;
  }

  return null;
}

function wrapPwRichText(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith("<") ? trimmed : `<p>${trimmed}</p>`;
}

function toPwImageAsset(url?: string | null) {
  if (!url || typeof url !== "string") return undefined;
  const clean = url.trim();
  if (!clean) return undefined;
  try {
    const parsed = new URL(clean);
    const key = `${parsed.pathname.replace(/^\/+/, "")}${parsed.search}`;
    if (key) {
      return { baseUrl: `${parsed.origin}/`, key };
    }
  } catch {
    // ignore malformed URL
  }
  return { baseUrl: clean, key: "" };
}

export interface PwMarcoTestResult {
  startData?: any;
  answers?: Record<
    string,
    {
      solutions: string[];
      solutionText?: string | null;
      solutionTextMax?: string | null;
      solutionDescription?: any[] | null;
    }
  >;
  errorStatus?: number;
  errorMessage?: string;
}

export async function fetchPwMarcoTestPaper(params: {
  batchId: string;
  testId: string;
  scheduleId?: string;
  mappingId?: string;
  subjectId?: string;
  cohortId?: string;
}): Promise<PwMarcoTestResult | null> {
  const { batchId, testId, scheduleId, mappingId, subjectId, cohortId } = params;
  const endpoint = scheduleId ? "start-dpp" : "start";
  const qs = new URLSearchParams({ testId, batchId });
  if (mappingId && /^[a-f0-9]{24}$/i.test(mappingId)) qs.set("mappingId", mappingId);
  if (subjectId) qs.set("subjectId", subjectId);
  if (cohortId) qs.set("cohortId", cohortId);
  if (scheduleId) {
    qs.set("testSource", "BATCH_QUIZ");
    qs.set("exerciseId", testId);
    qs.set("batchScheduleId", scheduleId);
  } else {
    qs.set("testSource", "BATCH_TEST_SERIES");
    qs.set("type", "Start");
  }

  let r = await fetchPwMarcoJson(`/api/tests/${endpoint}?${qs.toString()}`, {
    referer: `https://web.pwmarco.xyz/study/tests/${encodeURIComponent(testId)}`,
    timeoutMs: 4500,
    max5xxRetries: 0,
    retryOn403: false,
  });

  if (r.status !== 200 || !r.data?.success || !r.data?.data) {
    const upstreamMsg = String(
      r.data?.error?.message || r.data?.message || r.data?.error || "",
    ).trim();
    const isLocked =
      r.status === 401 ||
      r.status === 403 ||
      /locked|not purchased|token/i.test(upstreamMsg);
    return {
      errorStatus: isLocked ? 403 : r.status,
      errorMessage: isLocked
        ? "This DPP quiz requires an authenticated batch token in Admin Settings to load interactive questions."
        : upstreamMsg ||
          (r.status >= 500
            ? "Upstream test server temporarily timed out. Please retry."
            : undefined),
    };
  }

  const raw = r.data.data;

  // Already in sections format
  if (Array.isArray(raw.sections) && raw.sections.length > 0) {
    return { startData: raw, answers: {} };
  }

  const rawQuestions = Array.isArray(raw.questions) ? raw.questions : [];
  if (rawQuestions.length === 0) return null;

  const sectionMap = new Map<string, { _id: string; name: string; questions: any[] }>();
  const answers: Record<
    string,
    {
      solutions: string[];
      solutionText?: string | null;
      solutionTextMax?: string | null;
      solutionDescription?: any[] | null;
    }
  > = {};

  for (let idx = 0; idx < rawQuestions.length; idx++) {
    const q = rawQuestions[idx];
    const qId = String(q?._id || `q-${idx + 1}`);
    const secId = String(q?.sectionId || q?.subjectName || "default");
    const secName = String(q?.subjectName || "Questions");

    if (!sectionMap.has(secId)) {
      sectionMap.set(secId, { _id: secId, name: secName, questions: [] });
    }

    const qTexts: Record<string, string> = {};
    if (q?.questionTexts && typeof q.questionTexts === "object") {
      for (const [lang, txt] of Object.entries(q.questionTexts)) {
        const w = wrapPwRichText(txt as string);
        if (w) qTexts[lang] = w;
      }
    }
    const qImages: Record<string, { baseUrl: string; key: string }> = {};
    if (q?.questionImages && typeof q.questionImages === "object") {
      for (const [lang, url] of Object.entries(q.questionImages)) {
        const asset = toPwImageAsset(url as string);
        if (asset) qImages[lang] = asset;
      }
    }

    const rawOptsByLang = q?.optionsByLang && typeof q.optionsByLang === "object" ? q.optionsByLang : {};
    const primaryLangOpts: any[] = Array.isArray(rawOptsByLang.en)
      ? rawOptsByLang.en
      : (Object.values(rawOptsByLang).find((v) => Array.isArray(v)) as any[]) || [];

    const options = primaryLangOpts.map((opt: any, optIdx: number) => {
      const optId = String(opt?.id || opt?._id || `${qId}-opt-${optIdx}`);
      const texts: Record<string, string> = {};
      const imageIds: Record<string, { baseUrl: string; key: string }> = {};
      for (const [lang, arr] of Object.entries(rawOptsByLang)) {
        if (!Array.isArray(arr)) continue;
        const match = arr[optIdx];
        if (!match) continue;
        const w = wrapPwRichText(match.text);
        if (w) texts[lang] = w;
        const imgAsset = toPwImageAsset(match.image);
        if (imgAsset) imageIds[lang] = imgAsset;
      }
      return {
        _id: optId,
        texts,
        ...(Object.keys(imageIds).length > 0 ? { imageIds } : {}),
      };
    });

    const solList: string[] = Array.isArray(q?.correctOptionIds)
      ? q.correctOptionIds.filter((x: any) => typeof x === "string" && x)
      : q?.correctOptionId
        ? [String(q.correctOptionId)]
        : [];

    const solTexts: Record<string, string> = {};
    if (q?.solutionTexts && typeof q.solutionTexts === "object") {
      for (const [lang, txt] of Object.entries(q.solutionTexts)) {
        const w = wrapPwRichText(txt as string);
        if (w) solTexts[lang] = w;
      }
    }
    const solImages: Record<string, { baseUrl: string; key: string }> = {};
    if (q?.solutionImages && typeof q.solutionImages === "object") {
      for (const [lang, url] of Object.entries(q.solutionImages)) {
        const asset = toPwImageAsset(url as string);
        if (asset) solImages[lang] = asset;
      }
    }
    const solutionDescription =
      Object.keys(solTexts).length > 0 || Object.keys(solImages).length > 0
        ? [{ texts: solTexts, imageIds: solImages }]
        : null;

    if (solList.length > 0 || q?.correctText || solutionDescription) {
      answers[qId] = {
        solutions: solList,
        solutionText: q?.correctText ?? null,
        solutionTextMax: q?.correctTextMax ?? null,
        solutionDescription,
      };
    }

    sectionMap.get(secId)!.questions.push({
      _id: qId,
      questionNumber: Number(q?.questionNumber ?? idx + 1),
      type: String(q?.type || "Single"),
      positiveMarks: Number(q?.positiveMarks ?? 4),
      negativeMarks: Number(q?.negativeMarks ?? 1),
      ...(Object.keys(qTexts).length > 0 ? { texts: qTexts } : {}),
      ...(Object.keys(qImages).length > 0 ? { imageIds: qImages } : {}),
      options,
    });
  }

  const sections = Array.from(sectionMap.values()).filter((s) => s.questions.length > 0);
  if (sections.length === 0) return null;

  return {
    startData: {
      test: {
        _id: raw.TEST_ID || testId,
        name: raw.testName || "Test",
        totalMarks: raw.totalMarks,
        totalQuestions: raw.totalQuestions || rawQuestions.length,
        maxDuration: raw.maxDuration || 180,
      },
      sections,
      languageCodes: Array.isArray(raw.languages) ? raw.languages : [],
      testStudentMapping: mappingId ? { _id: mappingId } : null,
    },
    answers,
  };
}
