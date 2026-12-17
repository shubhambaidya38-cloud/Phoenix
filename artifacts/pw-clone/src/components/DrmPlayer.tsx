import { useEffect, useRef, useState, useCallback, useImperativeHandle, forwardRef, useMemo } from "react";
import { RefreshCw, Play, Tv } from "lucide-react";
import { apiUrl } from "@/lib/apiUrl";
import { TelegramVideoPlayer } from "@/components/TelegramVideoPlayer";
import { SnakeEntryOverlay, type SnakeOverlayPhase } from "@/components/SnakeEntryOverlay";
import { useSiteConfig } from "@/hooks/useSiteConfig";

import { PW_API } from "@/lib/pwApiStore";
import { decodePwMarco, decryptPwMarcoV2 } from "@/lib/pwmarco";
import {
  buildVideoProxyUrl,
  isAlreadyProxiedUrl,
  refreshVideoProxyUrl,
} from "@/lib/videoProxyStore";

// Backend API base (points to https://apipwx.pwxstudy.site/api in production)
const PROXY_BASE = apiUrl("/api");

function unwrapVideoProxyUrl(u: string): string {
  if (!u || !isAlreadyProxiedUrl(u)) return u;
  try {
    const parsed = new URL(u, typeof window !== "undefined" ? window.location.origin : "http://localhost");
    const rawTarget = parsed.searchParams.get("url");
    if (rawTarget) return rawTarget;
  } catch {
    // fallback to returning as-is
  }
  return u;
}

const SIGNED_AUTH_PARAM_KEYS = new Set(["Signature", "Key-Pair-Id", "Policy", "Expires"]);

function replaceAuthQueryParams(rawUrl: string, queryParams: string): string {
  if (!queryParams) return rawUrl;
  try {
    const u = new URL(rawUrl, typeof window !== "undefined" ? window.location.origin : "http://localhost");
    const qp = new URLSearchParams(queryParams.startsWith("?") ? queryParams.slice(1) : queryParams);
    for (const k of SIGNED_AUTH_PARAM_KEYS) {
      if (qp.has(k)) {
        u.searchParams.delete(k);
      }
    }
    qp.forEach((val, key) => {
      if (SIGNED_AUTH_PARAM_KEYS.has(key) || !u.searchParams.has(key)) {
        u.searchParams.set(key, val);
      }
    });
    return /^https?:\/\//i.test(rawUrl) ? u.toString() : `${u.pathname}${u.search}${u.hash}`;
  } catch {
    if (rawUrl.includes("Signature=") || rawUrl.includes("Policy=")) return rawUrl;
    const qpStr = queryParams.replace(/^\?/, "");
    if (!qpStr) return rawUrl;
    return `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}${qpStr}`;
  }
}

function getStreamBasePrefix(rawUrl: string): string {
  const clean = rawUrl.split("?")[0];
  const lastSlash = clean.lastIndexOf("/");
  return lastSlash > 0 ? clean.slice(0, lastSlash + 1) : clean;
}

function areDashPathsCompatible(loadedPrefix: string, activePrefix: string): boolean {
  if (!loadedPrefix || !activePrefix) return false;
  if (loadedPrefix === activePrefix) return true;
  if (loadedPrefix.includes("/api/ls/") && activePrefix.includes("/api/ls/")) return true;
  const uuidA = loadedPrefix.match(/\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\//)?.[1];
  const uuidB = activePrefix.match(/\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\//)?.[1];
  return Boolean(uuidA && uuidB && uuidA === uuidB);
}

function rewriteStreamBasePrefix(rawUrl: string, loadedPrefix: string, activePrefix: string): string {
  if (!loadedPrefix || !activePrefix || loadedPrefix === activePrefix) return rawUrl;
  if (rawUrl.startsWith(loadedPrefix)) {
    return activePrefix + rawUrl.slice(loadedPrefix.length);
  }
  if (rawUrl.includes("/api/ls/") && activePrefix.includes("/api/ls/")) {
    return rawUrl.replace(/https?:\/\/[^/]+\/api\/ls\/[^/]+\/|\/api\/ls\/[^/]+\//, activePrefix);
  }
  return rawUrl;
}

function extractCloudFrontExpiryMsClient(rawUrl: string): number | null {
  try {
    const u = new URL(rawUrl);
    const expSec = Number(u.searchParams.get("Expires"));
    if (Number.isFinite(expSec) && expSec > 1_000_000_000) {
      return expSec < 1e12 ? expSec * 1000 : expSec;
    }
    const policyRaw = u.searchParams.get("Policy");
    if (policyRaw) {
      const b64 = policyRaw.replace(/-/g, "+").replace(/~/g, "/").replace(/_/g, "=").replace(/=+$/, "");
      const padded = b64 + "===".slice((b64.length + 3) % 4);
      const parsed = JSON.parse(atob(padded));
      const epochSec = Number(parsed?.Statement?.[0]?.Condition?.DateLessThan?.["AWS:EpochTime"]);
      if (Number.isFinite(epochSec) && epochSec > 1_000_000_000) {
        return epochSec < 1e12 ? epochSec * 1000 : epochSec;
      }
    }
  } catch {
    // ignore malformed Policy/URL
  }
  return null;
}

function normalizeEpochMs(raw: unknown): number | null {
  const n = Number(raw || 0);
  if (!Number.isFinite(n) || n <= 1_000_000_000) return null;
  return n < 1_000_000_000_000 ? n * 1000 : n;
}

function computeStreamTiming(
  rawUrl: string,
  meta?: { expiresInMs?: number | null; refreshInMs?: number | null; signatureExpireAt?: number | null; signatureRefreshAt?: number | null; serverNow?: number | null }
): { expiresAt: number; refreshAt: number; isExpiring: boolean } {
  const now = Date.now();
  const isExpiring =
    rawUrl.includes("Signature=") ||
    rawUrl.includes("Policy=") ||
    rawUrl.includes("Expires=") ||
    rawUrl.includes("pwmarco") ||
    rawUrl.includes("/api/ls/") ||
    rawUrl.includes("/recorded-stream/");

  let expiresInMs: number | null =
    typeof meta?.expiresInMs === "number" && Number.isFinite(meta.expiresInMs) && meta.expiresInMs > 0
      ? meta.expiresInMs
      : null;

  if (expiresInMs === null) {
    const serverNow = normalizeEpochMs(meta?.serverNow);
    const skew = serverNow ? now - serverNow : 0;
    const rawExp = normalizeEpochMs(meta?.signatureExpireAt);
    if (rawExp) {
      expiresInMs = Math.max(0, rawExp + skew - now);
    }
  }

  if (expiresInMs === null) {
    const cfExp = extractCloudFrontExpiryMsClient(rawUrl);
    if (cfExp && cfExp > now - 60_000) {
      expiresInMs = Math.max(0, cfExp - now);
    }
  }

  if (expiresInMs === null) {
    expiresInMs = rawUrl.includes("/api/ls/") ? 60_000 : isExpiring ? 90_000 : 30 * 60_000;
  }

  let refreshInMs: number | null =
    typeof meta?.refreshInMs === "number" && Number.isFinite(meta.refreshInMs) && meta.refreshInMs > 0
      ? meta.refreshInMs
      : null;

  if (refreshInMs === null) {
    const serverNow = normalizeEpochMs(meta?.serverNow);
    const skew = serverNow ? now - serverNow : 0;
    const rawRef = normalizeEpochMs(meta?.signatureRefreshAt);
    if (rawRef) {
      const candidate = rawRef + skew - now + 2_500;
      if (candidate > 5_000 && candidate < expiresInMs - 10_000) {
        refreshInMs = candidate;
      }
    }
  }

  if (refreshInMs === null) {
    refreshInMs =
      expiresInMs <= 5 * 60_000
        ? Math.max(6_000, Math.min(92_000, expiresInMs - 28_000))
        : Math.max(60_000, expiresInMs - 60_000);
  }

  return {
    expiresAt: now + expiresInMs,
    refreshAt: now + Math.min(refreshInMs, Math.max(6_000, expiresInMs - 22_000)),
    isExpiring: isExpiring || expiresInMs < 20 * 60_000,
  };
}

function proxyUrl(
  u: string,
  opts?: { sessionCookie?: string; pwMarcoOrigin?: string },
): string {
  if (!u || isAlreadyProxiedUrl(u)) return u;
  if (u.includes("streamvideo.co.in")) {
    return `${PROXY_BASE}/streamvideo-proxy?url=${encodeURIComponent(u)}`;
  }
  if (u.includes("cloudfront.net")) {
    return buildVideoProxyUrl(u);
  }
  const isMarco =
    u.includes("/recorded-stream/") ||
    u.includes("/api/ls/") ||
    u.includes("pwmarco") ||
    Boolean(opts?.pwMarcoOrigin && u.startsWith(opts.pwMarcoOrigin));
  if (isMarco) {
    const base = buildVideoProxyUrl(u);
    return opts?.sessionCookie
      ? `${base}${base.includes("?") ? "&" : "?"}ck=${encodeURIComponent(opts.sessionCookie)}`
      : base;
  }
  if (u.includes("testwave.cc")) {
    return `${PROXY_BASE}/pdf?url=${encodeURIComponent(u)}`;
  }
  return u;
}

function extractYouTubeEmbedUrl(rawUrl: string): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    let videoId = "";
    if (host === "youtu.be" || host.endsWith(".youtu.be")) {
      videoId = u.pathname.replace(/^\/+/, "").split("/")[0] || "";
    } else if (host.includes("youtube.com") || host.includes("youtube-nocookie.com")) {
      const embedMatch = u.pathname.match(/\/(?:embed|live|shorts|v)\/([A-Za-z0-9_-]{6,})/);
      if (embedMatch?.[1]) {
        videoId = embedMatch[1];
      } else {
        videoId = u.searchParams.get("v") || "";
      }
    }
    if (videoId && /^[A-Za-z0-9_-]{6,}$/.test(videoId)) {
      return `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?autoplay=1&rel=0`;
    }
  } catch {
    // not a valid URL
  }
  return null;
}

function extractYouTubeFromPoster(posterUrl?: string): string | null {
  if (!posterUrl) return null;
  const m = posterUrl.match(/i\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{6,})\//i);
  return m?.[1]
    ? `https://www.youtube.com/embed/${encodeURIComponent(m[1])}?autoplay=1&rel=0`
    : null;
}

interface DrmCache {
  hlsUrl: string;
  clearKeys?: Record<string, string>;
  licenseUrl?: string;
  licenseToken?: string;
  sessionCookie?: string;
  pwMarcoOrigin?: string;
  container?: string;
  source?: string;
  expiresAt?: number;
  refreshAt?: number;
  isExpiring?: boolean;
  isCustom?: boolean;
}
const drmCache = new Map<string, DrmCache>();

function formatVpTime(secs: number): string {
  if (!isFinite(secs) || secs < 0) return "00:00";
  const total = Math.floor(secs);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const RESUME_KEY = (id: string) => `pw-resume-${id}`;
function readSavedResumeTime(id: string): number {
  try {
    const raw = localStorage.getItem(RESUME_KEY(id));
    if (!raw) return 0;
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw);
      return Number(parsed?.time) || 0;
    }
    return parseFloat(raw) || 0;
  } catch {
    return 0;
  }
}
function saveResumeProgress(id: string, time: number, dur: number) {
  try {
    localStorage.setItem(RESUME_KEY(id), JSON.stringify({ time, duration: dur || 0 }));
  } catch { }
}
interface QualityTrack { height: number; bandwidth: number; raw: any; }
type Status = "loading" | "decrypting" | "ready" | "error";
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

export interface DrmPlayerProps {
  batchId: string;
  subjectId: string;
  childId: string;
  poster?: string;
  title?: string;
  videoType?: string;
  topicId?: string;
  onOpenTimeline?: () => void;
  onOpenSlides?: () => void;
  attachments?: { name: string; url: string }[];
  slides?: any[];
  onBack?: () => void;
}

export interface DrmPlayerRef {
  seekTo: (time: number) => void;
}

export const DrmPlayer = forwardRef<DrmPlayerRef, DrmPlayerProps>(({
  batchId, subjectId, childId, poster, title, videoType, topicId,
  onOpenTimeline, onOpenSlides, attachments, slides, onBack
}, ref) => {
  const { config: siteConfig } = useSiteConfig();
  const telegramChannelUrl = (siteConfig?.community?.telegramUrl || "").trim();
  const titleRef = useRef(title || "");
  const posterRef = useRef(poster || "");
  useEffect(() => {
    titleRef.current = title || "";
  }, [title]);
  useEffect(() => {
    posterRef.current = poster || "";
  }, [poster]);

  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<any>(null);
  const hlsRef = useRef<any>(null);
  const currentVideoUrlRef = useRef<string>("");
  const containerRef = useRef<HTMLDivElement>(null);
  const seekBarRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lockIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resumeSaveRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastTapRef = useRef<{ time: number; x: number } | null>(null);
  const gestureStartRef = useRef<{ y: number; x: number; volume: number; brightness: number; side: "left" | "right"; moved: boolean } | null>(null);
  const scrubbingRef = useRef(false);
  const scrubTargetRef = useRef<number | null>(null);
  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const proactiveRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryAttemptsRef = useRef(0);
  const forceNextRefreshRef = useRef(false);
  const pendingResumeTimeRef = useRef(0);
  const refreshInFlightRef = useRef<Promise<boolean> | null>(null);
  const lastRefreshSuccessAtRef = useRef(0);
  const hlsNetErrCountRef = useRef<{ count: number; since: number }>({ count: 0, since: 0 });
  const pendingSwitchStreamRef = useRef<{
    hlsUrl: string;
    clearKeys?: Record<string, string>;
    licenseUrl?: string;
    licenseToken?: string;
    sessionCookie?: string;
    pwMarcoOrigin?: string;
    container?: string;
    source?: string;
    expiresAt: number;
    refreshAt: number;
    isExpiring: boolean;
  } | null>(null);
  const activeStreamRef = useRef<{
    hlsUrl: string;
    queryParams: string;
    clearKeys?: Record<string, string>;
    licenseUrl?: string;
    licenseToken?: string;
    sessionCookie?: string;
    pwMarcoOrigin?: string;
    container?: string;
    source?: string;
    loadedBasePrefix: string;
    basePrefix: string;
    expiresAt: number;
    refreshAt: number;
    isExpiring: boolean;
    isCustom?: boolean;
  } | null>(null);
  const disturbDelayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disturbTextTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gestureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const levelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTouchStartTimeRef = useRef(0);
  const lastTouchEndTimeRef = useRef(0);
  const touchStartedHiddenRef = useRef(false);
  const hold2xTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hold2xActiveRef = useRef(false);
  const preHoldSpeedRef = useRef(1);
  const holdStartPosRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const lastHold2xEndTimeRef = useRef(0);
  const hasStartedOnceRef = useRef(false);
  const isEntryGameRef = useRef(false);
  const snakeTriggeredForVideoRef = useRef("");
  const lectureKey = `${batchId}:${subjectId}:${childId}`;

  const [status, setStatus] = useState<Status>("loading");
  const [, setStatusMsg] = useState("Initializing…");
  const [, setLoadProgress] = useState(0);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [useEmbedPlayer, setUseEmbedPlayer] = useState(() => {
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      return sp.get("player") === "embed" || sp.get("embed") === "1" || !!sp.get("embedUrl");
    }
    return false;
  });
  const [useTelegramPlayer, setUseTelegramPlayer] = useState<boolean>(() => {
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      return sp.get("player") === "telegram" || sp.get("tg") === "1";
    }
    return false;
  });
  const [customTelegramUrl, setCustomTelegramUrl] = useState<string>("");
  const [youtubeEmbedUrl, setYoutubeEmbedUrl] = useState<string>("");

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [brightness, setBrightness] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [qualities, setQualities] = useState<QualityTrack[]>([]);
  const [activeQuality, setActiveQuality] = useState<number | "auto">("auto");
  const [seekTooltip, setSeekTooltip] = useState<{ time: number; pct: number } | null>(null);
  const [scrubPreviewTime, setScrubPreviewTime] = useState<number | null>(null);

  // v10 Interface State
  const [snakePhase, setSnakePhase] = useState<SnakeOverlayPhase>("hidden");
  const [dotStep, setDotStep] = useState(1);
  const [disturbState, setDisturbState] = useState<null | "Loading Lectutes" | "Buffering Lectutes">(null);
  const [playerLocked, setPlayerLocked] = useState(false);
  const [lockAnimClass, setLockAnimClass] = useState<"" | "is-locked" | "is-unlocked">("");
  const [lockIdle, setLockIdle] = useState(false);
  const [audioOnly, setAudioOnly] = useState(false);
  const [isHold2xActive, setIsHold2xActive] = useState(false);
  const [vpToastMsg, setVpToastMsg] = useState("");
  const [vpToastVisible, setVpToastVisible] = useState(false);
  const [gestureMsg, setGestureMsg] = useState("");
  const [gestureVisible, setGestureVisible] = useState(false);
  const [levelState, setLevelState] = useState<{ visible: boolean; type: "volume" | "brightness"; value: number }>({
    visible: false,
    type: "volume",
    value: 1,
  });

  const [menuOpen, setMenuOpen] = useState(false);
  const [topMenuPanel, setTopMenuPanel] = useState<"main" | "attachments">("main");
  const [customLinkInput, setCustomLinkInput] = useState("");
  const [isSavingCustomLink, setIsSavingCustomLink] = useState(false);
  const [customLinkError, setCustomLinkError] = useState("");

  const showVpToast = useCallback((msg: string) => {
    setVpToastMsg(msg);
    setVpToastVisible(true);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setVpToastVisible(false), 1900);
  }, []);

  const hideDisturbanceLoader = useCallback(() => {
    if (disturbDelayTimerRef.current) clearTimeout(disturbDelayTimerRef.current);
    if (disturbTextTimerRef.current) clearTimeout(disturbTextTimerRef.current);
    disturbDelayTimerRef.current = null;
    disturbTextTimerRef.current = null;
    setDisturbState(null);
  }, []);

  const triggerDisturbanceLoaderIfDelayed = useCallback(() => {
    if (isEntryGameRef.current || !hasStartedOnceRef.current) return;
    if (disturbDelayTimerRef.current) clearTimeout(disturbDelayTimerRef.current);
    if (disturbTextTimerRef.current) clearTimeout(disturbTextTimerRef.current);

    disturbDelayTimerRef.current = setTimeout(() => {
      if (isEntryGameRef.current) return;
      setDisturbState("Loading Lectutes");
      disturbTextTimerRef.current = setTimeout(() => {
        setDisturbState((cur) => (cur ? "Buffering Lectutes" : cur));
      }, 2500);
    }, 450);
  }, []);

  const enterWithGameFirst = useCallback(() => {
    hideDisturbanceLoader();
    if (zoomExitTimerRef.current) clearTimeout(zoomExitTimerRef.current);
    isEntryGameRef.current = true;
    setSnakePhase("active");
  }, [hideDisturbanceLoader]);

  const forceStopSnake = useCallback(() => {
    if (zoomExitTimerRef.current) clearTimeout(zoomExitTimerRef.current);
    isEntryGameRef.current = false;
    setSnakePhase("hidden");
  }, []);

  const onVideoReadyToPlay = useCallback(() => {
    if (!isEntryGameRef.current) return;
    isEntryGameRef.current = false;
    setSnakePhase("zoom-out");
    if (zoomExitTimerRef.current) clearTimeout(zoomExitTimerRef.current);
    zoomExitTimerRef.current = setTimeout(() => {
      setSnakePhase("hidden");
    }, 450);
    const v = videoRef.current;
    if (v && v.paused && (v.src || v.currentSrc)) {
      v.play().catch(() => { });
    }
  }, []);

  const menuOpenRef = useRef(false);
  const showSettingsRef = useRef(false);
  const showControlsRef = useRef(true);
  const controlsShownAtRef = useRef(Date.now());
  const speedRef = useRef(1);
  const playerLockedRef = useRef(false);
  const statusRef = useRef<Status>("loading");
  useEffect(() => { menuOpenRef.current = menuOpen; }, [menuOpen]);
  useEffect(() => { showSettingsRef.current = showSettings; }, [showSettings]);
  useEffect(() => { showControlsRef.current = showControls; }, [showControls]);
  useEffect(() => { speedRef.current = speed; }, [speed]);
  useEffect(() => { playerLockedRef.current = playerLocked; }, [playerLocked]);
  useEffect(() => { statusRef.current = status; }, [status]);

  const cancelPendingTap = useCallback(() => {
    if (singleTapTimerRef.current) {
      clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
    lastTapRef.current = null;
  }, []);

  const endHold2x = useCallback(() => {
    if (hold2xTimerRef.current) {
      clearTimeout(hold2xTimerRef.current);
      hold2xTimerRef.current = null;
    }
    holdStartPosRef.current = null;
    if (hold2xActiveRef.current) {
      hold2xActiveRef.current = false;
      lastHold2xEndTimeRef.current = Date.now();
      setIsHold2xActive(false);
      const v = videoRef.current;
      if (v) {
        v.playbackRate = preHoldSpeedRef.current || speedRef.current || 1;
      }
    }
  }, []);

  useEffect(() => {
    if (!isHold2xActive) return;
    const handleGlobalRelease = () => {
      endHold2x();
    };
    const handleVisibility = () => {
      if (document.visibilityState !== "visible") {
        endHold2x();
      }
    };
    window.addEventListener("pointerup", handleGlobalRelease, true);
    window.addEventListener("pointercancel", handleGlobalRelease, true);
    window.addEventListener("touchend", handleGlobalRelease, true);
    window.addEventListener("touchcancel", handleGlobalRelease, true);
    window.addEventListener("blur", handleGlobalRelease);
    document.addEventListener("visibilitychange", handleVisibility);
    document.addEventListener("fullscreenchange", handleGlobalRelease);
    return () => {
      window.removeEventListener("pointerup", handleGlobalRelease, true);
      window.removeEventListener("pointercancel", handleGlobalRelease, true);
      window.removeEventListener("touchend", handleGlobalRelease, true);
      window.removeEventListener("touchcancel", handleGlobalRelease, true);
      window.removeEventListener("blur", handleGlobalRelease);
      document.removeEventListener("visibilitychange", handleVisibility);
      document.removeEventListener("fullscreenchange", handleGlobalRelease);
    };
  }, [isHold2xActive, endHold2x]);

  useEffect(() => {
    if (playerLocked || menuOpen || showSettings || status !== "ready") {
      endHold2x();
    }
  }, [playerLocked, menuOpen, showSettings, status, endHold2x]);

  const scheduleLockedUiHide = useCallback(() => {
    if (lockIdleTimerRef.current) clearTimeout(lockIdleTimerRef.current);
    lockIdleTimerRef.current = setTimeout(() => {
      setLockIdle(true);
    }, 5000);
  }, []);

  useEffect(() => {
    scheduleLockedUiHide();
    return () => {
      if (lockIdleTimerRef.current) clearTimeout(lockIdleTimerRef.current);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      if (hold2xTimerRef.current) clearTimeout(hold2xTimerRef.current);
    };
  }, [scheduleLockedUiHide]);

  const resetHideTimer = useCallback(() => {
    if (!showControlsRef.current) {
      controlsShownAtRef.current = Date.now();
    }
    showControlsRef.current = true;
    setShowControls(true);
    setLockIdle(false);
    scheduleLockedUiHide();
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (scrubbingRef.current) return;
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      if (
        !scrubbingRef.current &&
        !menuOpenRef.current &&
        !showSettingsRef.current &&
        videoRef.current &&
        !videoRef.current.paused
      ) {
        showControlsRef.current = false;
        setShowControls(false);
      }
    }, 5000);
  }, [scheduleLockedUiHide]);

  useEffect(() => {
    if (status === "ready") {
      resetHideTimer();
    }
  }, [status, resetHideTimer]);

  useImperativeHandle(ref, () => ({
    seekTo: (t: number) => {
      if (videoRef.current) {
        const dur = Number.isFinite(videoRef.current.duration) ? videoRef.current.duration : Infinity;
        videoRef.current.currentTime = Math.max(0, Math.min(dur, Number(t) || 0));
        if (hasStartedOnceRef.current && !isEntryGameRef.current) {
          triggerDisturbanceLoaderIfDelayed();
        }
        if (videoRef.current.paused) videoRef.current.play().catch(() => { });
        resetHideTimer();
      }
    }
  }), [triggerDisturbanceLoaderIfDelayed, resetHideTimer]);

  const handleSaveCustomStream = async (e: React.FormEvent) => {
    e.preventDefault();
    const rawInput = customLinkInput.trim();
    if (!rawInput) return;

    // Detect Telegram bot link or start_param
    if (
      rawInput.includes("t.me/") ||
      rawInput.includes("AS_MultiverseRoBot") ||
      rawInput.includes("pwxstudy.site") ||
      (rawInput.includes("_") && !rawInput.includes("http") && !rawInput.includes("eyJ"))
    ) {
      setCustomTelegramUrl(rawInput);
      setUseTelegramPlayer(true);
      return;
    }

    setIsSavingCustomLink(true);
    setCustomLinkError("");
    try {
      const res = await fetch(`${PROXY_BASE}/save-stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          childId,
          streamUrl: customLinkInput.trim(),
          mediaToken: customLinkInput.trim()
        })
      });
      const data = await res.json();
      if (data?.success && data?.data?.url) {
        localStorage.setItem(`pw_custom_stream_${childId}`, JSON.stringify({
          hlsUrl: data.data.url,
          clearKeys: data.data.clearKeys
        }));
        drmCache.set(`${batchId}:${subjectId}:${childId}`, {
          hlsUrl: data.data.url,
          clearKeys: data.data.clearKeys
        });
        recoveryAttemptsRef.current = 0;
        setAttempt(a => a + 1);
      } else {
        setCustomLinkError(data?.message || "Invalid link or could not resolve stream.");
      }
    } catch (err: any) {
      setCustomLinkError(err.message || "Network error while saving stream.");
    } finally {
      setIsSavingCustomLink(false);
    }
  };

  // Animated dots for Snake entry overlay & mid-playback loader
  useEffect(() => {
    const id = setInterval(() => {
      setDotStep((prev) => (prev >= 4 ? 1 : prev + 1));
    }, 320);
    return () => clearInterval(id);
  }, []);

  // Start Snake entry game once per lecture while video loads in the background;
  // never re-trigger on reconnect attempts, buffering, or player interactions
  useEffect(() => {
    if (useEmbedPlayer || useTelegramPlayer) {
      forceStopSnake();
      return;
    }
    if (!batchId || !childId) {
      forceStopSnake();
      return;
    }
    if (snakeTriggeredForVideoRef.current !== lectureKey) {
      snakeTriggeredForVideoRef.current = lectureKey;
      hasStartedOnceRef.current = false;
      enterWithGameFirst();
    }
    return () => {
      if (zoomExitTimerRef.current) clearTimeout(zoomExitTimerRef.current);
      if (disturbDelayTimerRef.current) clearTimeout(disturbDelayTimerRef.current);
      if (disturbTextTimerRef.current) clearTimeout(disturbTextTimerRef.current);
    };
  }, [lectureKey, batchId, childId, useEmbedPlayer, useTelegramPlayer, enterWithGameFirst, forceStopSnake]);

  useEffect(() => {
    if (status === "error") {
      forceStopSnake();
      hideDisturbanceLoader();
    }
  }, [status, forceStopSnake, hideDisturbanceLoader]);

  // Simulate loading progress (kept for setup lifecycle compatibility)
  useEffect(() => {
    if (status === "loading" || status === "decrypting") {
      setLoadProgress(0);
      const interval = setInterval(() => {
        setLoadProgress(prev => {
          if (prev < 40) return prev + Math.floor(Math.random() * 15) + 5;
          if (prev < 80) return prev + Math.floor(Math.random() * 5) + 2;
          if (prev < 99) return prev + 1;
          return prev;
        });
      }, 300);
      return () => clearInterval(interval);
    } else if (status === "ready") {
      setLoadProgress(100);
    }
    return undefined;
  }, [status, attempt]);

  const getBufferedRunwaySec = useCallback((video: HTMLVideoElement | null): number => {
    if (!video || !video.buffered || video.buffered.length === 0) return 0;
    const t = video.currentTime || 0;
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      if (t >= start - 0.5 && t <= end) {
        return Math.max(0, end - t);
      }
    }
    return Math.max(0, video.buffered.end(video.buffered.length - 1) - t);
  }, []);

  const scheduleRecovery = useCallback((message: string, opts?: { forceRefresh?: boolean; bypassRunwayCheck?: boolean }) => {
    const v = videoRef.current;
    const runway = getBufferedRunwaySec(v);
    if (!opts?.bypassRunwayCheck && v && !v.paused && runway > 4 && hasStartedOnceRef.current) {
      // Video still has buffered runway and is playing smoothly — do not interrupt playback
      return;
    }

    if (v && Number.isFinite(v.currentTime) && v.currentTime > 1) {
      pendingResumeTimeRef.current = v.currentTime;
      saveResumeProgress(childId, v.currentTime, v.duration);
    }

    const shouldBustCache =
      Boolean(opts?.forceRefresh) ||
      /1001|1002|403|401|expired|network|timeout|fetch|load|buffer|connection/i.test(message);

    if (shouldBustCache) {
      drmCache.delete(`${batchId}:${subjectId}:${childId}`);
      forceNextRefreshRef.current = true;
    }

    if (reconnectTimerRef.current || recoveryAttemptsRef.current >= 4 || !navigator.onLine) {
      setStatus("error");
      setError(message);
      return;
    }
    const delay = Math.min(1000 * (recoveryAttemptsRef.current + 1), 4000);
    recoveryAttemptsRef.current += 1;
    if (!hasStartedOnceRef.current) {
      setStatusMsg(`Refreshing stream signature…`);
      setStatus("loading");
    }
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      setAttempt((current) => current + 1);
    }, delay);
  }, [batchId, subjectId, childId, getBufferedRunwaySec]);

  const resolveStreamSource = useCallback(async (forceRefresh: boolean, preferredSource?: string): Promise<DrmCache> => {
    type ResolvedStreamCandidate = {
      videoUrl: string;
      sessionCookie?: string;
      pwMarcoOrigin?: string;
      streamContainer?: string;
      source?: string;
      clearKeys?: Record<string, string>;
      timingMeta?: {
        expiresInMs?: number | null;
        refreshInMs?: number | null;
        signatureExpireAt?: number | null;
        signatureRefreshAt?: number | null;
        serverNow?: number | null;
      };
    };

    const normalizeMarcoUrl = (rawUrl: string) =>
      rawUrl.startsWith("/") ? `https://web.pwmarco.xyz${rawUrl}` : rawUrl;

    // Fast path for explicit YouTube lectures with a YouTube poster thumbnail
    if (videoType?.toLowerCase() === "youtube") {
      const ytFromPoster = extractYouTubeFromPoster(posterRef.current);
      if (ytFromPoster) {
        const timing = computeStreamTiming(ytFromPoster);
        return { hlsUrl: ytFromPoster, ...timing };
      }
    }

    const fetchWithTimeout = async (url: string, ms: number) => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), ms);
      try {
        return await fetch(url, { signal: controller.signal, cache: "no-store" });
      } finally {
        clearTimeout(timeoutId);
      }
    };

    let resolved: ResolvedStreamCandidate | null = null;
    const refreshQs = forceRefresh ? "&refresh=1" : "";
    const prefQs = preferredSource ? `&preferredSource=${encodeURIComponent(preferredSource)}` : "";
    const encodedTitle = titleRef.current ? `&title=${encodeURIComponent(titleRef.current)}` : "";

    // 1. Primary fast parallel endpoint (backend races own-tokens + lecture-stream + dynamic resolvers + learnbyakp)
    try {
      const primQs = `?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&childId=${encodeURIComponent(childId)}&lectureId=${encodeURIComponent(childId)}&scheduleId=${encodeURIComponent(childId)}${encodedTitle}${refreshQs}${prefQs}`;
      const primRes = await fetchWithTimeout(`${PROXY_BASE}/pwmarco-primary-stream${primQs}`, 16_000);
      if (primRes.ok) {
        const primData = await primRes.json();
        const sessionCookie = typeof primData?.sessionCookie === "string" ? primData.sessionCookie : undefined;
        if (primData?.data?.url) {
          const rawInner = primData?.raw?.data ?? primData?.raw;
          resolved = {
            videoUrl: normalizeMarcoUrl(primData.data.url),
            sessionCookie,
            streamContainer: primData.data.format || "hls",
            source: typeof primData.data.source === "string" ? primData.data.source : undefined,
            clearKeys: primData.data.clearKeys,
            timingMeta: {
              expiresInMs: primData.data.expiresInMs ?? null,
              refreshInMs: primData.data.refreshInMs ?? null,
              signatureExpireAt:
                primData.data.signatureExpireAt ??
                primData.data.expiresAt ??
                rawInner?.signatureExpireAt ??
                null,
              signatureRefreshAt:
                primData.data.signatureRefreshAt ?? rawInner?.signatureRefreshAt ?? null,
              serverNow: primData.data.serverNow ?? rawInner?.serverNow ?? null,
            },
          };
        } else if (primData?.n && primData?.i && primData?.d) {
          const decrypted = await decryptPwMarcoV2(primData);
          if (decrypted?.src) {
            resolved = {
              videoUrl: normalizeMarcoUrl(decrypted.src),
              sessionCookie,
              streamContainer: decrypted.format || "hls",
              clearKeys: decrypted.clearKeys,
            };
          }
        }
      }
    } catch (e) {
      console.warn("pwmarco-primary-stream failed, racing fallbacks", e);
    }

    // 2. Fast parallel backup race (6.5s max) if primary failed
    if (!resolved) {
      const raceFallback = async (
        fn: () => Promise<ResolvedStreamCandidate | null>,
      ): Promise<ResolvedStreamCandidate> => {
        const out = await fn();
        if (!out?.videoUrl) throw new Error("No stream candidate");
        const isDashCandidate =
          String(out.streamContainer || "").toLowerCase() === "dash" ||
          out.videoUrl.toLowerCase().includes(".mpd");
        if (
          isDashCandidate &&
          (!out.clearKeys || Object.keys(out.clearKeys).length === 0)
        ) {
          throw new Error("DASH candidate missing clearKeys");
        }
        return out;
      };

      const apiEndpoint = videoType === "live" ? "/pwmarco-stream-url" : "/pwmarco-video-url";
      const legacyQs = videoType === "live"
        ? `?parentId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&childId=${encodeURIComponent(childId)}&urlType=penpencilvdo&videoId=${encodeURIComponent(childId)}&topicId=${encodeURIComponent(topicId || childId)}${encodedTitle}${refreshQs}`
        : `?batchId=${encodeURIComponent(batchId)}&childId=${encodeURIComponent(childId)}&subjectId=${encodeURIComponent(subjectId)}&urlType=penpencilvdo&videoId=${encodeURIComponent(childId)}&topicId=${encodeURIComponent(topicId || childId)}${encodedTitle}${refreshQs}`;

      try {
        resolved = await Promise.any([
          raceFallback(async () => {
            const pwMarcoRes = await fetchWithTimeout(`${PROXY_BASE}${apiEndpoint}${legacyQs}`, 6_500);
            if (!pwMarcoRes.ok) return null;
            const data = await pwMarcoRes.json();
            const sessionCookie = typeof data?.sessionCookie === "string" ? data.sessionCookie : undefined;
            if (data?.data?.url) {
              return {
                videoUrl: normalizeMarcoUrl(data.data.url),
                sessionCookie,
                streamContainer: data.data.video_container || data.data.format,
                clearKeys: data.data.clearKeys,
                timingMeta: {
                  expiresInMs: data.data.expiresInMs ?? null,
                  refreshInMs: data.data.refreshInMs ?? null,
                  signatureExpireAt: data.data.signatureExpireAt ?? data.data.expiresAt ?? null,
                  signatureRefreshAt: data.data.signatureRefreshAt ?? null,
                },
              };
            }
            if (data?.v === "1" && data?.d) {
              const decoded = decodePwMarco(data.d);
              if (decoded?.success && decoded?.data?.url && !decoded.data.url.includes("ForBiggerBlazes") && !decoded.data.url.includes("sample")) {
                return {
                  videoUrl: normalizeMarcoUrl(decoded.data.url),
                  sessionCookie,
                  streamContainer: decoded.data.video_container,
                  clearKeys: decoded.data.clearKeys,
                };
              }
            }
            if (data?.n && data?.i && data?.d) {
              const decrypted = await decryptPwMarcoV2(data);
              if (decrypted?.src) {
                return {
                  videoUrl: normalizeMarcoUrl(decrypted.src),
                  sessionCookie,
                  streamContainer: decrypted.format || "hls",
                  clearKeys: decrypted.clearKeys,
                };
              }
            }
            return null;
          }),
          raceFallback(async () => {
            const pvRes = await fetchWithTimeout(`${PROXY_BASE}/pw-video/${encodeURIComponent(childId)}`, 5_500);
            if (!pvRes.ok) return null;
            const pvData = await pvRes.json();
            const url = pvData?.data?.videoUrl || pvData?.data?.url;
            return url ? { videoUrl: url, clearKeys: pvData?.data?.clearKeys } : null;
          }),
          raceFallback(async () => {
            const slidesRes = await fetchWithTimeout(
              `${PW_API}/v1/batches/${batchId}/subject/${subjectId}/schedule/${childId}/slides`,
              4_500,
            );
            if (!slidesRes.ok) return null;
            const slidesData = await slidesRes.json();
            const url = slidesData?.data?.url;
            return url ? { videoUrl: url } : null;
          }),
          raceFallback(async () => {
            const videoRes = await fetchWithTimeout(
              `${PW_API}/v1/videos/${encodeURIComponent(childId)}`,
              4_500,
            );
            if (!videoRes.ok) return null;
            const videoData = await videoRes.json();
            const url = videoData?.data?.videoUrl;
            return url ? { videoUrl: url } : null;
          }),
        ]);
      } catch {
        resolved = null;
      }
    }

    // 3. Fallback to YouTube embed if poster identifies a YouTube video ID
    if (!resolved) {
      const ytFallback = extractYouTubeFromPoster(posterRef.current);
      if (ytFallback) {
        resolved = { videoUrl: ytFallback };
      }
    }

    if (!resolved?.videoUrl) throw new Error("No video URL available in video details");

    const uuidMatch = resolved.videoUrl.match(/\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\//);
    let hlsUrl = resolved.videoUrl;
    if (uuidMatch && resolved.videoUrl.includes("pimaxer")) {
      const uuid = uuidMatch[1];
      hlsUrl = `https://stream.srv-1.pimaxer.in/${uuid}/master.m3u8`;
    }

    const timing = computeStreamTiming(hlsUrl, resolved.timingMeta || {});

    return {
      hlsUrl,
      clearKeys: resolved.clearKeys,
      sessionCookie: resolved.sessionCookie,
      pwMarcoOrigin: resolved.pwMarcoOrigin,
      container: resolved.streamContainer,
      source: resolved.source,
      expiresAt: timing.expiresAt,
      refreshAt: timing.refreshAt,
      isExpiring: timing.isExpiring,
    };
  }, [batchId, subjectId, childId, videoType, topicId]);

  const scheduleProactiveRefreshRef = useRef<() => void>(() => {});

  const refreshActiveStream = useCallback(async (force = false, bypassThrottle = false): Promise<boolean> => {
    const current = activeStreamRef.current;
    if (!current || current.isCustom) return false;
    if (refreshInFlightRef.current) return refreshInFlightRef.current;

    const now = Date.now();
    if (!force && now < current.refreshAt) return true;
    if (force && !bypassThrottle && now - lastRefreshSuccessAtRef.current < 8_000 && now < current.expiresAt - 25_000) {
      return true;
    }

    const promise = (async (): Promise<boolean> => {
      try {
        const fresh = await resolveStreamSource(true, current.source);
        if (!fresh?.hlsUrl) return false;

        const prev = activeStreamRef.current;
        if (!prev) return false;

        const newQueryParams = fresh.hlsUrl.includes("?")
          ? fresh.hlsUrl.substring(fresh.hlsUrl.indexOf("?"))
          : "";
        const newBasePrefix = getStreamBasePrefix(fresh.hlsUrl);
        const canHotSwap = areDashPathsCompatible(prev.loadedBasePrefix, newBasePrefix);

        // If upstream briefly fell back to a non-compatible proxy while our CloudFront stream
        // still has valid lifetime OR >6s of already-buffered runway, keep playing smoothly and retry calmly.
        const vNow = videoRef.current;
        const bufferedRunwaySec = getBufferedRunwaySec(vNow);
        const switchedAwayFromCloudFront =
          !canHotSwap &&
          prev.hlsUrl.includes("cloudfront.net") &&
          !fresh.hlsUrl.includes("cloudfront.net") &&
          (prev.expiresAt > Date.now() + 6_000 || bufferedRunwaySec > 6);
        if (switchedAwayFromCloudFront) {
          if (proactiveRefreshTimerRef.current) clearTimeout(proactiveRefreshTimerRef.current);
          proactiveRefreshTimerRef.current = setTimeout(() => {
            refreshActiveStream(true).catch(() => {});
          }, 8_000);
          return false;
        }

        const nextTiming = computeStreamTiming(fresh.hlsUrl, {
          expiresInMs: fresh.expiresAt ? fresh.expiresAt - Date.now() : undefined,
          refreshInMs: fresh.refreshAt ? fresh.refreshAt - Date.now() : undefined,
        });
        const cacheKey = `${batchId}:${subjectId}:${childId}`;
        drmCache.set(cacheKey, fresh);

        const nextExpiresAt = fresh.expiresAt ?? nextTiming.expiresAt;
        const nextRefreshAt = fresh.refreshAt ?? nextTiming.refreshAt;

        if (!canHotSwap) {
          // Incompatible CDN host or container path: store as standby fallback so current
          // buffer keeps playing uninterrupted, and switch cleanly if current stream fails.
          pendingSwitchStreamRef.current = {
            hlsUrl: fresh.hlsUrl,
            clearKeys: fresh.clearKeys ?? prev.clearKeys,
            licenseUrl: fresh.licenseUrl ?? prev.licenseUrl,
            licenseToken: fresh.licenseToken ?? prev.licenseToken,
            sessionCookie: fresh.sessionCookie ?? prev.sessionCookie,
            pwMarcoOrigin: fresh.pwMarcoOrigin ?? prev.pwMarcoOrigin,
            container: fresh.container ?? prev.container,
            source: fresh.source ?? prev.source,
            expiresAt: nextExpiresAt,
            refreshAt: nextRefreshAt,
            isExpiring: fresh.isExpiring ?? nextTiming.isExpiring,
          };
          activeStreamRef.current = {
            ...prev,
            refreshAt:
              prev.expiresAt <= Date.now() + 5_000
                ? Date.now() + 10_000
                : Math.max(nextRefreshAt, Date.now() + 20_000),
          };
          scheduleProactiveRefreshRef.current();
          return true;
        }

        pendingSwitchStreamRef.current = null;
        const signatureDidRotate =
          newBasePrefix !== prev.basePrefix ||
          (Boolean(newQueryParams) && newQueryParams !== prev.queryParams) ||
          nextExpiresAt > prev.expiresAt + 5_000;

        activeStreamRef.current = {
          ...prev,
          hlsUrl: fresh.hlsUrl,
          queryParams: newQueryParams,
          clearKeys: fresh.clearKeys ?? prev.clearKeys,
          sessionCookie: fresh.sessionCookie ?? prev.sessionCookie,
          pwMarcoOrigin: fresh.pwMarcoOrigin ?? prev.pwMarcoOrigin,
          container: fresh.container ?? prev.container,
          source: fresh.source ?? prev.source,
          // loadedBasePrefix stays bound to the initially-loaded manifest BaseURL
          basePrefix: newBasePrefix,
          expiresAt: nextExpiresAt,
          refreshAt: signatureDidRotate
            ? nextRefreshAt
            : Math.max(nextRefreshAt, Date.now() + 20_000),
          isExpiring: fresh.isExpiring ?? nextTiming.isExpiring,
        };
        currentVideoUrlRef.current = fresh.hlsUrl;
        if (signatureDidRotate) {
          lastRefreshSuccessAtRef.current = Date.now();
          hlsNetErrCountRef.current = { count: 0, since: 0 };
        } else {
          lastRefreshSuccessAtRef.current = 0;
        }

        scheduleProactiveRefreshRef.current();
        return true;
      } catch (err) {
        console.warn("Silent background stream refresh failed:", err);
        const curAfter = activeStreamRef.current;
        if (curAfter && Date.now() < curAfter.expiresAt - 5_000) {
          if (proactiveRefreshTimerRef.current) clearTimeout(proactiveRefreshTimerRef.current);
          proactiveRefreshTimerRef.current = setTimeout(() => {
            refreshActiveStream(true).catch(() => {});
          }, 5_000);
        }
        return false;
      } finally {
        refreshInFlightRef.current = null;
      }
    })();

    refreshInFlightRef.current = promise;
    return promise;
  }, [batchId, subjectId, childId, resolveStreamSource, getBufferedRunwaySec]);

  const scheduleProactiveRefresh = useCallback(() => {
    if (proactiveRefreshTimerRef.current) {
      clearTimeout(proactiveRefreshTimerRef.current);
      proactiveRefreshTimerRef.current = null;
    }
    const cur = activeStreamRef.current;
    if (!cur || cur.isCustom || !cur.isExpiring) return;
    const delay = Math.max(2_500, cur.refreshAt - Date.now());
    proactiveRefreshTimerRef.current = setTimeout(() => {
      refreshActiveStream(true).catch(() => {});
    }, delay);
  }, [refreshActiveStream]);

  useEffect(() => {
    scheduleProactiveRefreshRef.current = scheduleProactiveRefresh;
  }, [scheduleProactiveRefresh]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        const cur = activeStreamRef.current;
        if (cur?.isExpiring && Date.now() >= cur.expiresAt - 25_000) {
          refreshActiveStream(true).catch(() => {});
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [refreshActiveStream]);

  useEffect(() => {
    if (!batchId || !childId) return;
    let cancelled = false;

    async function setup() {
      const isMidPlaybackRecovery = pendingResumeTimeRef.current > 0;
      setYoutubeEmbedUrl("");
      setStatus("loading");
      setError("");
      setPlaying(false);
      if (!isMidPlaybackRecovery) {
        setCurrentTime(0);
        setDuration(0);
      }
      setQualities([]);
      setActiveQuality("auto");

      try {
        await refreshVideoProxyUrl();
        const cacheKey = `${batchId}:${subjectId}:${childId}`;
        const shouldForceRefresh = forceNextRefreshRef.current;
        forceNextRefreshRef.current = false;

        if (shouldForceRefresh) {
          drmCache.delete(cacheKey);
        }

        let cached = shouldForceRefresh ? undefined : drmCache.get(cacheKey);

        if (cached && cached.hlsUrl.includes("herokuapp.com") && !cached.clearKeys) {
          cached = undefined;
        }
        if (
          cached &&
          (cached.container?.toUpperCase() === "DASH" || cached.hlsUrl.toLowerCase().includes(".mpd")) &&
          (!cached.clearKeys || Object.keys(cached.clearKeys).length === 0) &&
          !cached.licenseToken &&
          !cached.licenseUrl
        ) {
          drmCache.delete(cacheKey);
          cached = undefined;
        }
        if (cached?.expiresAt && cached.expiresAt <= Date.now() + 25_000) {
          drmCache.delete(cacheKey);
          cached = undefined;
        }

        // Check localStorage for saved stream/clearKeys
        if (!cached && !shouldForceRefresh) {
          try {
            const localStored = localStorage.getItem(`pw_custom_stream_${childId}`);
            if (localStored) {
              const parsed = JSON.parse(localStored);
              if (parsed?.hlsUrl) {
                const t = computeStreamTiming(parsed.hlsUrl);
                if (t.expiresAt > Date.now() + 20_000) {
                  cached = {
                    hlsUrl: parsed.hlsUrl,
                    clearKeys: parsed.clearKeys,
                    expiresAt: t.expiresAt,
                    refreshAt: t.refreshAt,
                    isExpiring: t.isExpiring,
                    isCustom: true,
                  };
                }
              }
            }
          } catch { }
        }

        // Check URL search parameters for direct stream link or mediaToken
        if (!cached && !shouldForceRefresh) {
          try {
            const urlParams = new URLSearchParams(window.location.search);
            const directUrl = urlParams.get("vUrl") || urlParams.get("streamUrl");
            const tokenParam = urlParams.get("mediaToken");
            if (directUrl) {
              const t = computeStreamTiming(directUrl);
              cached = { hlsUrl: directUrl, ...t, isCustom: true };
            } else if (tokenParam) {
              const res = await fetch(`${PROXY_BASE}/save-stream`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ childId, mediaToken: tokenParam })
              });
              if (res.ok) {
                const d = await res.json();
                if (d?.data?.url) {
                  const t = computeStreamTiming(d.data.url);
                  cached = { hlsUrl: d.data.url, clearKeys: d.data.clearKeys, ...t };
                }
              }
            }
          } catch { }
        }

        if (!cached) {
          setStatusMsg("Loading video stream…");
          cached = await resolveStreamSource(shouldForceRefresh);
          if (cancelled) return;
          drmCache.set(cacheKey, cached);
        } else {
          setStatusMsg("Loading from cache…");
        }

        const { hlsUrl, clearKeys, licenseUrl, licenseToken, sessionCookie, pwMarcoOrigin, container } = cached;
        const timing =
          cached.expiresAt && cached.refreshAt
            ? {
                expiresAt: cached.expiresAt,
                refreshAt: cached.refreshAt,
                isExpiring: Boolean(cached.isExpiring),
              }
            : computeStreamTiming(hlsUrl);

        const initialQueryParams = hlsUrl.includes("?") ? hlsUrl.substring(hlsUrl.indexOf("?")) : "";
        const initialBasePrefix = getStreamBasePrefix(hlsUrl);
        activeStreamRef.current = {
          hlsUrl,
          queryParams: initialQueryParams,
          clearKeys,
          licenseUrl,
          licenseToken,
          sessionCookie,
          pwMarcoOrigin,
          container,
          source: cached.source,
          loadedBasePrefix: initialBasePrefix,
          basePrefix: initialBasePrefix,
          expiresAt: timing.expiresAt,
          refreshAt: timing.refreshAt,
          isExpiring: timing.isExpiring,
          isCustom: cached.isCustom,
        };
        lastRefreshSuccessAtRef.current = Date.now();
        hlsNetErrCountRef.current = { count: 0, since: 0 };

        const proxyOpts = { sessionCookie, pwMarcoOrigin };
        currentVideoUrlRef.current = hlsUrl;
        if (cancelled) return;
        setStatus("loading");
        setStatusMsg("Initializing player…");

        const video = videoRef.current;
        if (!video || cancelled) return;

        // Cleanup any previous player instances
        if (hlsRef.current) {
          try { hlsRef.current.destroy(); } catch { }
          hlsRef.current = null;
        }
        if (playerRef.current) {
          try { await playerRef.current.destroy(); } catch { }
          playerRef.current = null;
        }

        const ytEmbed = extractYouTubeEmbedUrl(hlsUrl);
        if (ytEmbed) {
          activeStreamRef.current = null;
          recoveryAttemptsRef.current = 0;
          setYoutubeEmbedUrl(ytEmbed);
          setStatus("ready");
          onVideoReadyToPlay();
          return;
        }

        const loUrl = hlsUrl.toLowerCase().split("?")[0];
        const isDashUrl =
          container?.toUpperCase() === "DASH" ||
          loUrl.endsWith(".mpd") ||
          loUrl.includes(".mpd");
        const isHlsStream =
          !isDashUrl &&
          (container?.toUpperCase() === "HLS" ||
            loUrl.endsWith(".m3u8") ||
            loUrl.includes("m3u8") ||
            loUrl.includes("/hls/") ||
            loUrl.includes("/recorded-stream/") ||
            loUrl.endsWith(".pdf") ||
            loUrl.endsWith(".docx"));

        const savedResume = Math.max(pendingResumeTimeRef.current || 0, readSavedResumeTime(childId));
        const resumeStartSec = savedResume > 2 ? savedResume : 0;

        /* ── Path A: HLS Stream (Hls.js) ───────────────────────────── */
        if (isHlsStream) {
          const HlsModule = await import("hls.js");
          const Hls = (HlsModule as any).default ?? HlsModule;
          if (cancelled) return;

          if (Hls.isSupported()) {
            const isDisguisedChunk = loUrl.endsWith(".pdf") || loUrl.endsWith(".docx");
            const hlsConfig: any = {
              enableWorker: true,
              lowLatencyMode: false,
              startFragPrefetch: true,
              startPosition: resumeStartSec > 0 ? resumeStartSec : -1,
              maxBufferLength: isDisguisedChunk ? 330 : 30,
              maxMaxBufferLength: isDisguisedChunk ? 600 : 120,
              maxBufferSize: 60 * 1024 * 1024,
              xhrSetup: (xhr: XMLHttpRequest, reqUrl: string) => {
                const live = activeStreamRef.current;
                const liveHlsUrl = live?.hlsUrl || hlsUrl;
                const liveQp = live?.queryParams ?? initialQueryParams;
                const liveOpts = {
                  sessionCookie: live?.sessionCookie ?? sessionCookie,
                  pwMarcoOrigin: live?.pwMarcoOrigin ?? pwMarcoOrigin,
                };
                let finalUrl = unwrapVideoProxyUrl(reqUrl);
                if (
                  live?.loadedBasePrefix &&
                  live?.basePrefix &&
                  live.loadedBasePrefix !== live.basePrefix &&
                  areDashPathsCompatible(live.loadedBasePrefix, live.basePrefix)
                ) {
                  finalUrl = rewriteStreamBasePrefix(finalUrl, live.loadedBasePrefix, live.basePrefix);
                }
                // Rewrite PenPencil HLS key request directly to CDN
                if (finalUrl.includes("/v1/videos/get-hls-key") || (finalUrl.includes(".key") && !finalUrl.includes("pimaxer"))) {
                  const hlsIndex = liveHlsUrl.indexOf("/hls/");
                  const cleanMaster = liveHlsUrl.split("?")[0];
                  const cdnBase = hlsIndex !== -1
                    ? liveHlsUrl.substring(0, hlsIndex)
                    : cleanMaster.substring(0, cleanMaster.lastIndexOf("/"));
                  if (cdnBase) {
                    finalUrl = `${cdnBase}/hls/enc.key${liveQp}`;
                  }
                } else if (liveQp && !finalUrl.includes(".key") && !finalUrl.includes("/recorded-stream/")) {
                  finalUrl = replaceAuthQueryParams(finalUrl, liveQp);
                }
                xhr.open("GET", proxyUrl(finalUrl, liveOpts), true);
              },
            };

            const hls = new Hls(hlsConfig);
            hlsRef.current = hls;

            hls.on(Hls.Events.MANIFEST_PARSED, (_: any, data: any) => {
              if (cancelled) return;
              const seen = new Set<number>();
              const tracks: QualityTrack[] = [];
              if (data.levels && Array.isArray(data.levels)) {
                data.levels.forEach((l: any, i: number) => {
                  const h = l.height || parseInt(l.attrs?.RESOLUTION?.split("x")[1]) || 0;
                  if (h && !seen.has(h)) {
                    seen.add(h);
                    tracks.push({ height: h, bandwidth: l.bitrate || 0, raw: { ...l, levelIndex: i } });
                  }
                });
                tracks.sort((a, b) => b.height - a.height);
                setQualities(tracks);
              }
            });

            hls.on(Hls.Events.ERROR, (_: any, data: any) => {
              if (cancelled || !data.fatal) return;
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                const httpCode = Number(data?.response?.code || 0);
                const now = Date.now();
                const tracker = hlsNetErrCountRef.current;
                if (now - tracker.since > 15_000) {
                  tracker.count = 1;
                  tracker.since = now;
                } else {
                  tracker.count += 1;
                }

                const vCur = videoRef.current;
                const runway = getBufferedRunwaySec(vCur);
                if (httpCode === 401 || httpCode === 403 || httpCode === 410 || tracker.count >= 2) {
                  if (vCur && vCur.currentTime > 1) {
                    pendingResumeTimeRef.current = vCur.currentTime;
                    saveResumeProgress(childId, vCur.currentTime, vCur.duration);
                  }
                  refreshActiveStream(true, true).then((ok) => {
                    if (cancelled || hlsRef.current !== hls) return;
                    const standby = pendingSwitchStreamRef.current;
                    if (standby && runway < 3) {
                      pendingSwitchStreamRef.current = null;
                      const resumeAt = vCur && Number.isFinite(vCur.currentTime) && vCur.currentTime > 1 ? vCur.currentTime : 0;
                      const wasPlaying = vCur ? !vCur.paused : true;
                      const standbyIsDash =
                        standby.container?.toUpperCase() === "DASH" ||
                        standby.hlsUrl.toLowerCase().split("?")[0].includes(".mpd");
                      if (standbyIsDash) {
                        if (resumeAt > 1) {
                          pendingResumeTimeRef.current = resumeAt;
                          saveResumeProgress(childId, resumeAt, vCur?.duration || 0);
                        }
                        drmCache.set(`${batchId}:${subjectId}:${childId}`, {
                          hlsUrl: standby.hlsUrl,
                          clearKeys: standby.clearKeys,
                          licenseUrl: standby.licenseUrl,
                          licenseToken: standby.licenseToken,
                          sessionCookie: standby.sessionCookie,
                          pwMarcoOrigin: standby.pwMarcoOrigin,
                          container: standby.container,
                          source: standby.source,
                          expiresAt: standby.expiresAt,
                          refreshAt: standby.refreshAt,
                          isExpiring: standby.isExpiring,
                        });
                        scheduleRecovery("Switching player format…", { forceRefresh: false, bypassRunwayCheck: true });
                        return;
                      }
                      const standbyQp = standby.hlsUrl.includes("?") ? standby.hlsUrl.substring(standby.hlsUrl.indexOf("?")) : "";
                      const standbyPrefix = getStreamBasePrefix(standby.hlsUrl);
                      activeStreamRef.current = {
                        hlsUrl: standby.hlsUrl,
                        queryParams: standbyQp,
                        clearKeys: standby.clearKeys,
                        licenseUrl: standby.licenseUrl,
                        licenseToken: standby.licenseToken,
                        sessionCookie: standby.sessionCookie,
                        pwMarcoOrigin: standby.pwMarcoOrigin,
                        container: standby.container,
                        source: standby.source,
                        loadedBasePrefix: standbyPrefix,
                        basePrefix: standbyPrefix,
                        expiresAt: standby.expiresAt,
                        refreshAt: standby.refreshAt,
                        isExpiring: standby.isExpiring,
                      };
                      hls.loadSource(proxyUrl(standby.hlsUrl, { sessionCookie: standby.sessionCookie, pwMarcoOrigin: standby.pwMarcoOrigin }));
                      hls.startLoad(resumeAt > 1 ? resumeAt : -1);
                      if (wasPlaying) vCur?.play().catch(() => {});
                      return;
                    }
                    if (ok || runway > 3) {
                      hls.startLoad();
                    } else {
                      scheduleRecovery("Stream signature expired. Reconnecting…", { forceRefresh: true });
                    }
                  });
                } else {
                  hls.startLoad();
                }
              } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                hls.recoverMediaError();
              } else {
                scheduleRecovery("HLS stream playback failed.", { forceRefresh: true });
              }
            });

            hls.loadSource(proxyUrl(hlsUrl, proxyOpts));
            hls.attachMedia(video);

            if (!cancelled) {
              recoveryAttemptsRef.current = 0;
              setStatus("ready");
              scheduleProactiveRefresh();
              try {
                if (resumeStartSec > 0 && resumeStartSec < (video.duration || Infinity) - 5) {
                  video.currentTime = resumeStartSec;
                }
              } catch { }
              pendingResumeTimeRef.current = 0;
              video.play().catch(() => { });
            }
            return;
          } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
            video.src = proxyUrl(hlsUrl, proxyOpts);
            video.load();
            if (!cancelled) {
              recoveryAttemptsRef.current = 0;
              setStatus("ready");
              scheduleProactiveRefresh();
              try {
                if (resumeStartSec > 0 && resumeStartSec < (video.duration || Infinity) - 5) {
                  video.currentTime = resumeStartSec;
                }
              } catch { }
              pendingResumeTimeRef.current = 0;
              video.play().catch(() => { });
            }
            return;
          }
        }

        /* ── Path B: DASH / DRM Stream (Shaka Player) ───────────────── */
        const shakaModule = await import("shaka-player");
        const shaka = (shakaModule as any).default ?? shakaModule;
        if (cancelled) return;

        shaka.polyfill.installAll();
        if (cancelled) return;

        const player = new shaka.Player();
        await player.attach(video);
        playerRef.current = player;
        const config: any = {
          streaming: {
            bufferingGoal: 30,
            rebufferingGoal: 2,
            bufferBehind: 30,
            safeSeekOffset: 3,
            stallEnabled: false,
            retryParameters: {
              maxAttempts: 4,
              baseDelay: 500,
              backoffFactor: 1.5,
              fuzzFactor: 0.3,
              timeout: 12000,
            },
          },
        };

        if (licenseToken || licenseUrl) {
          config.drm = {
            servers: {
              "com.widevine.alpha": licenseUrl || "https://license-global.pallycon.com/ri/licenseManager.do"
            },
            advanced: {
              "com.widevine.alpha": {
                videoRobustness: "SW_SECURE_CRYPTO",
                audioRobustness: "SW_SECURE_CRYPTO"
              }
            }
          };
        } else if (clearKeys && Object.keys(clearKeys).length > 0) {
          config.drm = { clearKeys };
        }

        player.configure(config);

        // Intercept and rewrite requests in Shaka (async so expired signatures hot-swap BEFORE 403s)
        const netEngine = player.getNetworkingEngine();
        if (netEngine) {
          const requestType = shaka.net.NetworkingEngine.RequestType;

          netEngine.registerRequestFilter(async (type: number, request: any) => {
            if (!request.uris || request.uris.length === 0) return;

            const isMediaReq =
              type === requestType.SEGMENT ||
              type === requestType.MANIFEST ||
              type === requestType.KEY;

            if (isMediaReq) {
              const cur = activeStreamRef.current;
              const isRetry = Number(request.attempt || 0) > 0;
              const msLeft = cur ? cur.expiresAt - Date.now() : Infinity;
              if (cur && !cur.isCustom && (isRetry || msLeft <= 15_000)) {
                await Promise.race([
                  refreshActiveStream(true, isRetry),
                  new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 12_000)),
                ]);
              } else if (cur && !cur.isCustom && cur.isExpiring && Date.now() >= cur.refreshAt) {
                refreshActiveStream(false).catch(() => {});
              }
            }

            const live = activeStreamRef.current;
            const liveHlsUrl = live?.hlsUrl || hlsUrl;
            const liveQp = live?.queryParams ?? initialQueryParams;
            const liveOpts = {
              sessionCookie: live?.sessionCookie ?? sessionCookie,
              pwMarcoOrigin: live?.pwMarcoOrigin ?? pwMarcoOrigin,
            };

            // Unwrap proxy from previous attempt before rewriting prefix / query params
            request.uris = request.uris.map((u: string) => unwrapVideoProxyUrl(u));

            // 0. Rewrite rotating /api/ls/<TOKEN>/ or compatible base prefix in place
            if (
              (type === requestType.SEGMENT || type === requestType.MANIFEST) &&
              live?.loadedBasePrefix &&
              live?.basePrefix &&
              live.loadedBasePrefix !== live.basePrefix &&
              areDashPathsCompatible(live.loadedBasePrefix, live.basePrefix)
            ) {
              request.uris = request.uris.map((u: string) =>
                rewriteStreamBasePrefix(u, live.loadedBasePrefix, live.basePrefix)
              );
            }

            // 1. Apply latest query params (Signature, Key-Pair-Id, Policy) to segments & manifests
            if ((type === requestType.SEGMENT || type === requestType.MANIFEST) && liveQp) {
              request.uris = request.uris.map((u: string) => replaceAuthQueryParams(u, liveQp));
            }

            // 2. Intercept PenPencil HLS Key requests and redirect directly to CDN
            if (type === requestType.KEY) {
              const uri = request.uris[0];
              if (uri && (uri.includes("/v1/videos/get-hls-key") || uri.includes("penpencil.co") || uri.includes("penpencil.xyz"))) {
                try {
                  const u = new URL(uri);
                  const videoKey = u.searchParams.get("videoKey");
                  if (videoKey && liveHlsUrl) {
                    const hlsIndex = liveHlsUrl.indexOf("/hls/");
                    let cdnBase = "";
                    if (hlsIndex !== -1) {
                      cdnBase = liveHlsUrl.substring(0, hlsIndex);
                    } else {
                      cdnBase = new URL(liveHlsUrl).origin + "/" + videoKey;
                    }
                    const newParams = new URLSearchParams();
                    u.searchParams.forEach((val, key) => {
                      if (key !== "videoKey" && key !== "key" && key !== "URLPrefix") {
                        newParams.set(key, val);
                      }
                    });
                    if (!newParams.has("Signature") && liveQp) {
                      try {
                        const vUrlObj = new URL(liveHlsUrl);
                        vUrlObj.searchParams.forEach((val, key) => newParams.set(key, val));
                      } catch { }
                    }
                    const searchStr = newParams.toString() ? "?" + newParams.toString() : "";
                    const keyBaseUrl = `${cdnBase}/hls/enc.key${searchStr}`;
                    request.uris[0] = liveQp ? replaceAuthQueryParams(keyBaseUrl, liveQp) : keyBaseUrl;
                    return;
                  }
                } catch (e) {
                  console.error("Failed to parse key URI:", e);
                }
              }

              // 3. Pimaxer key requests
              if (uri && uri.includes(".key") && uri.includes("pimaxer.in")) {
                const match = uri.match(/pimaxer\.in\/([0-9a-fA-F\-]+)\//);
                if (match) {
                  const uuid = match[1];
                  request.uris[0] = `https://stream.srv-1.pimaxer.in/${uuid}/hls-key?videoKey=${uuid}&key=enc.key`;
                  return;
                }
              }
            }

            // 4. Widevine / PallyCon License request
            if (type === requestType.LICENSE && (licenseToken || licenseUrl)) {
              if (licenseToken) {
                request.headers["pallycon-customdata-v2"] = licenseToken;
              }
              request.headers["Content-Type"] = "application/octet-stream";
              request.headers["Origin"] = "https://pw.live";
              request.headers["Referer"] = "https://pw.live/";
              return;
            }

            // 5. Origin and Referer for PW Live requests
            const primaryUri = request.uris[0] || "";
            if (primaryUri.includes("pw.live") || primaryUri.includes("sec-prod-mediacdn")) {
              request.headers["Origin"] = "https://pw.live";
              request.headers["Referer"] = "https://pw.live/";
            }

            // 6. Route through backend proxies (proxyUrl handles streamvideo, cloudfront, pwmarco, testwave)
            request.uris = request.uris.map((u: string) => proxyUrl(u, liveOpts));
          });
        }

        player.addEventListener("error", (event: Event) => {
          if (cancelled) return;
          const detail = (event as any).detail ?? event;
          const code = Number(detail?.code ?? 0);
          const isFatal = Number(detail?.severity ?? 2) === 2;
          const message = detail?.message || `Playback error (code ${code || "?"})`;
          const transient =
            (code >= 7000 && code < 8000) ||
            code === 1001 ||
            code === 1002 ||
            code === 1003 ||
            /network|timeout|fetch|load|connection|403|401/i.test(message);
          if (transient) {
            const vCur = videoRef.current;
            const standby = pendingSwitchStreamRef.current;
            if (standby && (isFatal || getBufferedRunwaySec(vCur) < 3)) {
              pendingSwitchStreamRef.current = null;
              const resumeAt = vCur && Number.isFinite(vCur.currentTime) && vCur.currentTime > 1 ? vCur.currentTime : 0;
              const wasPlaying = vCur ? !vCur.paused : true;
              const standbyLo = standby.hlsUrl.toLowerCase().split("?")[0];
              const standbyIsDash =
                standby.container?.toUpperCase() === "DASH" ||
                standbyLo.endsWith(".mpd") ||
                standbyLo.includes(".mpd");
              if (!standbyIsDash) {
                if (resumeAt > 1) {
                  pendingResumeTimeRef.current = resumeAt;
                  saveResumeProgress(childId, resumeAt, vCur?.duration || 0);
                }
                drmCache.set(`${batchId}:${subjectId}:${childId}`, {
                  hlsUrl: standby.hlsUrl,
                  clearKeys: standby.clearKeys,
                  licenseUrl: standby.licenseUrl,
                  licenseToken: standby.licenseToken,
                  sessionCookie: standby.sessionCookie,
                  pwMarcoOrigin: standby.pwMarcoOrigin,
                  container: standby.container,
                  source: standby.source,
                  expiresAt: standby.expiresAt,
                  refreshAt: standby.refreshAt,
                  isExpiring: standby.isExpiring,
                });
                scheduleRecovery("Switching player format…", { forceRefresh: false, bypassRunwayCheck: true });
                return;
              }
              const standbyQp = standby.hlsUrl.includes("?") ? standby.hlsUrl.substring(standby.hlsUrl.indexOf("?")) : "";
              const standbyPrefix = getStreamBasePrefix(standby.hlsUrl);
              activeStreamRef.current = {
                hlsUrl: standby.hlsUrl,
                queryParams: standbyQp,
                clearKeys: standby.clearKeys,
                licenseUrl: standby.licenseUrl,
                licenseToken: standby.licenseToken,
                sessionCookie: standby.sessionCookie,
                pwMarcoOrigin: standby.pwMarcoOrigin,
                container: standby.container,
                source: standby.source,
                loadedBasePrefix: standbyPrefix,
                basePrefix: standbyPrefix,
                expiresAt: standby.expiresAt,
                refreshAt: standby.refreshAt,
                isExpiring: standby.isExpiring,
              };
              if (standby.clearKeys && Object.keys(standby.clearKeys).length > 0) {
                try { player.configure({ drm: { clearKeys: standby.clearKeys } }); } catch { }
              }
              player
                .load(proxyUrl(standby.hlsUrl, { sessionCookie: standby.sessionCookie, pwMarcoOrigin: standby.pwMarcoOrigin }), resumeAt > 1 ? resumeAt : undefined)
                .then(() => {
                  if (wasPlaying) videoRef.current?.play().catch(() => { });
                })
                .catch(() => {
                  scheduleRecovery(message, { forceRefresh: true, bypassRunwayCheck: isFatal });
                });
              return;
            }
            scheduleRecovery(message, {
              forceRefresh: code === 1001 || code === 1002 || /403|401|network|load/i.test(message),
              bypassRunwayCheck: isFatal,
            });
          } else {
            setStatus("error");
            setError(message);
          }
        });

        player.addEventListener("streaming", () => {
          if (cancelled) return;
          const tracks: QualityTrack[] = [];
          const seen = new Set<number>();
          (player.getVariantTracks() as any[])
            .filter((t) => t.type === "variant")
            .sort((a: any, b: any) => b.height - a.height)
            .forEach((t: any) => {
              if (!seen.has(t.height) && t.height) {
                seen.add(t.height);
                tracks.push({ height: t.height, bandwidth: t.bandwidth, raw: t });
              }
            });
          setQualities(tracks);
        });

        await player.load(
          proxyUrl(hlsUrl, proxyOpts),
          resumeStartSec > 2 ? resumeStartSec : undefined
        );

        if (!cancelled) {
          recoveryAttemptsRef.current = 0;
          setStatus("ready");
          scheduleProactiveRefresh();
          try {
            if (resumeStartSec > 2 && resumeStartSec < (video.duration || Infinity) - 5 && Math.abs((video.currentTime || 0) - resumeStartSec) > 3) {
              video.currentTime = resumeStartSec;
            }
          } catch { }
          pendingResumeTimeRef.current = 0;
          video.play().catch(() => { });
        }
      } catch (err: unknown) {
        if (!cancelled) {
          const e = err as any;
          const message = e instanceof Error ? e.message : e?.message ? String(e.message) : "Unknown error";
          if (/network|timeout|fetch|load|connection|failed|1001|1002|403/i.test(message)) {
            scheduleRecovery(message, { forceRefresh: true });
          } else {
            setStatus("error");
            setError(message);
          }
        }
      }
    }

    setup();
    return () => {
      cancelled = true;
      if (stallTimerRef.current) clearTimeout(stallTimerRef.current);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (proactiveRefreshTimerRef.current) clearTimeout(proactiveRefreshTimerRef.current);
      if (hlsRef.current) {
        try { hlsRef.current.destroy(); } catch { }
        hlsRef.current = null;
      }
      if (playerRef.current) {
        playerRef.current.destroy().catch(() => { });
        playerRef.current = null;
      }
    };
  }, [batchId, subjectId, childId, attempt, resolveStreamSource, refreshActiveStream, scheduleProactiveRefresh, scheduleRecovery, onVideoReadyToPlay]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onTime = () => {
      if (!scrubbingRef.current) setCurrentTime(video.currentTime || 0);
    };
    const onDur = () => setDuration(video.duration || 0);
    const onLoadedData = () => {
      if (isEntryGameRef.current) onVideoReadyToPlay();
    };
    const onPlay = () => {
      setPlaying(true);
      resetHideTimer();
      const cur = activeStreamRef.current;
      if (cur?.isExpiring && Date.now() >= cur.expiresAt - 22_000) {
        refreshActiveStream(true).catch(() => {});
      }
    };
    const onPlaying = () => {
      hasStartedOnceRef.current = true;
      setPlaying(true);
      onVideoReadyToPlay();
      hideDisturbanceLoader();
      resetHideTimer();
    };
    const onPause = () => {
      setPlaying(false);
      hideDisturbanceLoader();
      setShowControls(true);
    };
    const onVol = () => {
      setVolume(video.volume);
      setMuted(video.muted);
    };
    const onProgress = () => {
      if (video.buffered.length > 0) setBuffered(video.buffered.end(video.buffered.length - 1));
    };
    const onSeeking = () => {
      resetHideTimer();
      const cur = activeStreamRef.current;
      if (cur?.isExpiring && Date.now() >= cur.expiresAt - 22_000) {
        refreshActiveStream(true).catch(() => {});
      }
      if (hasStartedOnceRef.current && !isEntryGameRef.current) {
        triggerDisturbanceLoaderIfDelayed();
      }
    };
    const onSeeked = () => {
      hideDisturbanceLoader();
      resetHideTimer();
    };
    const onWait = () => {
      const cur = activeStreamRef.current;
      if (cur?.isExpiring && Date.now() >= cur.expiresAt - 25_000) {
        refreshActiveStream(true).catch(() => {});
      }
      if (!isEntryGameRef.current) {
        triggerDisturbanceLoaderIfDelayed();
      }
      if (stallTimerRef.current) clearTimeout(stallTimerRef.current);
      const wasPlaying = !video.paused;
      stallTimerRef.current = setTimeout(() => {
        stallTimerRef.current = null;
        if (wasPlaying && !video.paused && video.readyState < 3 && getBufferedRunwaySec(video) < 1.5) {
          saveResumeProgress(childId, video.currentTime, video.duration);
          scheduleRecovery("Video is taking too long to buffer.", { forceRefresh: true });
        }
      }, 30000);
    };
    const onStalled = () => {
      const cur = activeStreamRef.current;
      if (cur?.isExpiring && Date.now() >= cur.expiresAt - 25_000) {
        refreshActiveStream(true).catch(() => {});
      }
      if (!isEntryGameRef.current) {
        triggerDisturbanceLoaderIfDelayed();
      }
    };
    const onCanPlay = () => {
      if (isEntryGameRef.current) onVideoReadyToPlay();
      hideDisturbanceLoader();
      if (stallTimerRef.current) clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    };
    video.addEventListener("timeupdate", onTime);
    video.addEventListener("durationchange", onDur);
    video.addEventListener("loadedmetadata", onDur);
    video.addEventListener("loadeddata", onLoadedData);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("pause", onPause);
    video.addEventListener("volumechange", onVol);
    video.addEventListener("progress", onProgress);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("waiting", onWait);
    video.addEventListener("stalled", onStalled);
    video.addEventListener("canplay", onCanPlay);
    return () => {
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("durationchange", onDur);
      video.removeEventListener("loadedmetadata", onDur);
      video.removeEventListener("loadeddata", onLoadedData);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("volumechange", onVol);
      video.removeEventListener("progress", onProgress);
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("waiting", onWait);
      video.removeEventListener("stalled", onStalled);
      video.removeEventListener("canplay", onCanPlay);
    };
  }, [status, childId, scheduleRecovery, refreshActiveStream, onVideoReadyToPlay, hideDisturbanceLoader, triggerDisturbanceLoaderIfDelayed, resetHideTimer]);

  useEffect(() => {
    if (status !== "ready") return;
    resumeSaveRef.current = setInterval(() => {
      const v = videoRef.current;
      if (v && v.currentTime > 2) {
        saveResumeProgress(childId, v.currentTime, v.duration);
      }
    }, 5000);
    return () => { if (resumeSaveRef.current) clearInterval(resumeSaveRef.current); };
  }, [status, childId]);

  useEffect(() => {
    if (status !== "ready" || typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title || "Lecture Video",
        artist: "YOUR STUDY",
        ...(poster ? { artwork: [{ src: poster, sizes: "512x512", type: "image/jpeg" }] } : {}),
      });
      navigator.mediaSession.setActionHandler("play", () => videoRef.current?.play().catch(() => { }));
      navigator.mediaSession.setActionHandler("pause", () => videoRef.current?.pause());
      navigator.mediaSession.setActionHandler("seekbackward", () => {
        if (videoRef.current) videoRef.current.currentTime = Math.max(0, videoRef.current.currentTime - 10);
      });
      navigator.mediaSession.setActionHandler("seekforward", () => {
        if (videoRef.current) videoRef.current.currentTime = Math.min(videoRef.current.duration || Infinity, videoRef.current.currentTime + 10);
      });
    } catch { }
  }, [status, title, poster]);

  useEffect(() => {
    const onFS = () => setFullscreen(!!(
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      (document as any).mozFullScreenElement
    ));
    document.addEventListener("fullscreenchange", onFS);
    document.addEventListener("webkitfullscreenchange", onFS);
    document.addEventListener("mozfullscreenchange", onFS);
    const video = videoRef.current;
    const onVideoFS = () => setFullscreen(true);
    const onVideoExitFS = () => setFullscreen(false);
    video?.addEventListener("webkitbeginfullscreen", onVideoFS);
    video?.addEventListener("webkitendfullscreen", onVideoExitFS);
    return () => {
      document.removeEventListener("fullscreenchange", onFS);
      document.removeEventListener("webkitfullscreenchange", onFS);
      document.removeEventListener("mozfullscreenchange", onFS);
      video?.removeEventListener("webkitbeginfullscreen", onVideoFS);
      video?.removeEventListener("webkitendfullscreen", onVideoExitFS);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    const video = videoRef.current;
    if (!el || !video) return;
    const isFS = !!(
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      (document as any).mozFullScreenElement
    );
    try {
      if (!isFS) {
        if (el.requestFullscreen) {
          await el.requestFullscreen();
          try { await (screen.orientation as any)?.lock?.("landscape"); } catch { }
        } else if ((video as any).webkitEnterFullscreen) {
          (video as any).webkitEnterFullscreen();
          try { await (screen.orientation as any)?.lock?.("landscape"); } catch { }
        } else if ((el as any).webkitRequestFullscreen) {
          (el as any).webkitRequestFullscreen();
        } else if ((el as any).mozRequestFullScreen) {
          (el as any).mozRequestFullScreen();
        } else {
          showVpToast("Fullscreen unavailable");
        }
      } else {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if ((document as any).webkitExitFullscreen) {
          (document as any).webkitExitFullscreen();
        } else if ((document as any).mozCancelFullScreen) {
          (document as any).mozCancelFullScreen();
        }
        try { (screen.orientation as any)?.unlock?.(); } catch { }
      }
    } catch {
      showVpToast("Fullscreen unavailable");
    }
  }, [showVpToast]);

  useEffect(() => {
    if (status !== "ready") return;
    const onKey = (e: KeyboardEvent) => {
      if (isEntryGameRef.current || playerLocked) return;
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      const v = videoRef.current;
      if (!v) return;
      switch (e.key) {
        case " ": case "k":
          e.preventDefault(); v.paused ? v.play().catch(() => { }) : v.pause(); resetHideTimer(); break;
        case "ArrowRight": case "l":
          e.preventDefault(); seekToSec((v.currentTime || 0) + 10); resetHideTimer(); break;
        case "ArrowLeft": case "j":
          e.preventDefault(); seekToSec((v.currentTime || 0) - 10); resetHideTimer(); break;
        case "ArrowUp":
          e.preventDefault(); v.volume = Math.min(v.volume + 0.1, 1); resetHideTimer(); break;
        case "ArrowDown":
          e.preventDefault(); v.volume = Math.max(v.volume - 0.1, 0); resetHideTimer(); break;
        case "m": v.muted = !v.muted; showVpToast(v.muted ? "Muted" : "Unmuted"); resetHideTimer(); break;
        case "f": toggleFullscreen(); resetHideTimer(); break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function closeMenus() {
    setMenuOpen(false);
    setShowSettings(false);
    setTopMenuPanel("main");
    resetHideTimer();
  }

  function seekToSec(sec: number) {
    const v = videoRef.current;
    if (!v) return;
    const cur = activeStreamRef.current;
    if (cur && !cur.isCustom && cur.isExpiring && Date.now() >= cur.expiresAt - 22_000) {
      refreshActiveStream(true).catch(() => {});
    }
    const dur = Number.isFinite(v.duration) ? v.duration : Infinity;
    const target = Math.max(0, Math.min(dur, Number(sec) || 0));
    try {
      v.currentTime = target;
      setCurrentTime(target);
      if (hasStartedOnceRef.current && !isEntryGameRef.current) {
        triggerDisturbanceLoaderIfDelayed();
      }
    } catch { }
  }

  function togglePlay() {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) v.play().catch(() => { });
    else v.pause();
    resetHideTimer();
  }

  function toggleMute() {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    showVpToast(v.muted ? "Muted" : "Unmuted");
    resetHideTimer();
  }

  function setVideoSpeed(s: number) {
    const v = videoRef.current;
    if (!v) return;
    speedRef.current = s;
    preHoldSpeedRef.current = s;
    v.playbackRate = s;
    setSpeed(s);
    closeMenus();
    showVpToast(`Speed: ${s}x`);
  }

  function selectQuality(height: number | "auto") {
    if (hlsRef.current) {
      if (height === "auto") {
        hlsRef.current.currentLevel = -1;
        setActiveQuality("auto");
      } else {
        const item = qualities.find((q) => q.height === height);
        if (item && item.raw && typeof item.raw.levelIndex === "number") {
          hlsRef.current.currentLevel = item.raw.levelIndex;
          setActiveQuality(height);
        }
      }
    } else if (playerRef.current) {
      if (height === "auto") {
        playerRef.current.configure({ abr: { enabled: true } });
        setActiveQuality("auto");
      } else {
        playerRef.current.configure({ abr: { enabled: false } });
        const tracks = playerRef.current.getVariantTracks();
        const best = (tracks as any[]).filter((t) => t.height === height).sort((a: any, b: any) => b.bandwidth - a.bandwidth)[0];
        if (best) playerRef.current.selectVariantTrack(best, true);
        setActiveQuality(height);
      }
    }
    closeMenus();
    showVpToast(`Quality: ${height === "auto" ? "Auto" : `${height}p`}`);
  }

  function showGesture(msg: string) {
    setGestureMsg(msg);
    setGestureVisible(true);
    if (gestureTimerRef.current) clearTimeout(gestureTimerRef.current);
    gestureTimerRef.current = setTimeout(() => setGestureVisible(false), 650);
  }

  function showLevel(type: "volume" | "brightness", value: number) {
    setLevelState({ visible: true, type, value: Math.max(0, Math.min(1, value)) });
    if (levelTimerRef.current) clearTimeout(levelTimerRef.current);
    levelTimerRef.current = setTimeout(() => {
      setLevelState((prev) => ({ ...prev, visible: false }));
    }, 900);
  }

  function getScrubTarget(clientX: number): { target: number; pct: number } | null {
    const bar = seekBarRef.current;
    const v = videoRef.current;
    const dur = (v && Number.isFinite(v.duration) && v.duration > 0) ? v.duration : duration;
    if (!bar || !dur || dur <= 0) return null;
    const rect = bar.getBoundingClientRect();
    if (!rect || !rect.width) return null;
    const pct = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return { target: pct * dur, pct };
  }

  function updateScrubPreview(clientX: number) {
    const res = getScrubTarget(clientX);
    if (!res) return;
    scrubTargetRef.current = res.target;
    setScrubPreviewTime(res.target);
    setSeekTooltip({ time: res.target, pct: res.pct });
  }

  function finishScrub(clientX: number) {
    if (!scrubbingRef.current) return;
    updateScrubPreview(clientX);
    const target = scrubTargetRef.current;
    scrubbingRef.current = false;
    scrubTargetRef.current = null;
    setScrubPreviewTime(null);
    setSeekTooltip(null);
    if (target !== null) seekToSec(target);
    resetHideTimer();
  }

  function handleProgressPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== undefined && e.button !== 0) return;
    e.stopPropagation();
    cancelPendingTap();
    endHold2x();
    scrubbingRef.current = true;
    scrubTargetRef.current = null;
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    showControlsRef.current = true;
    setShowControls(true);
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { }
    updateScrubPreview(e.clientX);
    e.preventDefault();
  }

  function handleProgressPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    e.stopPropagation();
    const res = getScrubTarget(e.clientX);
    if (res) {
      setSeekTooltip({ time: res.target, pct: res.pct });
    }
    if (scrubbingRef.current) {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      showControlsRef.current = true;
      setShowControls(true);
      updateScrubPreview(e.clientX);
    } else if (e.pointerType === "mouse" && Date.now() - lastTouchEndTimeRef.current > 1000) {
      resetHideTimer();
    }
  }

  function handleProgressPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    e.stopPropagation();
    finishScrub(e.clientX);
  }

  function isControlElement(target: EventTarget | null): boolean {
    const targetEl = target as HTMLElement | null;
    if (!targetEl || typeof targetEl.closest !== "function") return false;
    return Boolean(
      targetEl.closest("button") ||
      targetEl.closest("a") ||
      targetEl.closest("input") ||
      targetEl.closest("form") ||
      targetEl.closest(".vp-top-bar") ||
      targetEl.closest(".vp-bottom-bar") ||
      targetEl.closest(".vp-lock-btn") ||
      targetEl.closest(".vp-progress-wrap") ||
      targetEl.closest(".vp-dropdown-menu") ||
      targetEl.closest(".vp-settings-sheet") ||
      targetEl.closest(".vp-menu-backdrop") ||
      targetEl.closest(".vp-snake-overlay") ||
      targetEl.closest(".vp-loader-overlay") ||
      targetEl.closest(".vp-error-overlay")
    );
  }

  function handleShellPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary) {
      endHold2x();
      return;
    }
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (
      playerLockedRef.current ||
      isEntryGameRef.current ||
      statusRef.current !== "ready" ||
      menuOpenRef.current ||
      showSettingsRef.current ||
      scrubbingRef.current
    ) {
      return;
    }
    if (isControlElement(e.target)) return;

    if (hold2xTimerRef.current) {
      clearTimeout(hold2xTimerRef.current);
      hold2xTimerRef.current = null;
    }
    holdStartPosRef.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    hold2xTimerRef.current = setTimeout(() => {
      hold2xTimerRef.current = null;
      if (
        !holdStartPosRef.current ||
        holdStartPosRef.current.pointerId !== e.pointerId ||
        playerLockedRef.current ||
        isEntryGameRef.current ||
        statusRef.current !== "ready" ||
        menuOpenRef.current ||
        showSettingsRef.current ||
        scrubbingRef.current ||
        gestureStartRef.current?.moved
      ) {
        return;
      }
      cancelPendingTap();
      hold2xActiveRef.current = true;
      const v = videoRef.current;
      preHoldSpeedRef.current = v ? (v.playbackRate !== 2 ? v.playbackRate : speedRef.current) : speedRef.current;
      if (v) v.playbackRate = 2;
      setIsHold2xActive(true);
    }, 260);
  }

  function handleShellPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (
      e.pointerType === "mouse" &&
      Date.now() - lastTouchEndTimeRef.current > 1000 &&
      Date.now() - lastTouchStartTimeRef.current > 1000 &&
      !hold2xActiveRef.current
    ) {
      resetHideTimer();
    }
    const startPos = holdStartPosRef.current;
    if (startPos && startPos.pointerId === e.pointerId && !hold2xActiveRef.current) {
      if (Math.hypot(e.clientX - startPos.x, e.clientY - startPos.y) > 10) {
        if (hold2xTimerRef.current) {
          clearTimeout(hold2xTimerRef.current);
          hold2xTimerRef.current = null;
        }
        holdStartPosRef.current = null;
      }
    }
  }

  function handleShellPointerUpOrCancel(e: React.PointerEvent<HTMLDivElement>) {
    if (holdStartPosRef.current && holdStartPosRef.current.pointerId === e.pointerId) {
      endHold2x();
    } else if (e.type === "pointercancel") {
      endHold2x();
    }
  }

  function handleShellClick(e: React.MouseEvent<HTMLDivElement>) {
    if (
      Date.now() - lastTouchEndTimeRef.current < 500 ||
      Date.now() - lastHold2xEndTimeRef.current < 450
    ) {
      return;
    }
    if (isControlElement(e.target)) {
      return;
    }
    if (menuOpenRef.current || showSettingsRef.current) {
      closeMenus();
      return;
    }
    setLockIdle(false);
    scheduleLockedUiHide();
    if (playerLocked || isEntryGameRef.current) return;
    if (status !== "ready") return;
    if (!showControlsRef.current || Date.now() - controlsShownAtRef.current < 450) {
      resetHideTimer();
    } else if (playing) {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      showControlsRef.current = false;
      setShowControls(false);
    } else {
      togglePlay();
    }
  }

  function handleTouchStartShell(e: React.TouchEvent<HTMLDivElement>) {
    lastTouchStartTimeRef.current = Date.now();
    if (e.touches.length !== 1) {
      endHold2x();
      gestureStartRef.current = null;
      return;
    }
    if (isControlElement(e.target)) {
      cancelPendingTap();
      return;
    }
    touchStartedHiddenRef.current = !showControlsRef.current;
    if (playerLocked || isEntryGameRef.current) return;
    const t = e.touches[0];
    const r = containerRef.current?.getBoundingClientRect();
    if (!r) return;
    const v = videoRef.current;
    gestureStartRef.current = {
      y: t.clientY,
      x: t.clientX,
      volume: v ? v.volume : volume,
      brightness,
      side: t.clientX < r.left + r.width / 2 ? "left" : "right",
      moved: false,
    };
  }

  function handleTouchMoveShell(e: React.TouchEvent<HTMLDivElement>) {
    const g = gestureStartRef.current;
    const el = containerRef.current;
    const v = videoRef.current;
    if (hold2xActiveRef.current) return;
    if (!g || !el || playerLocked || isEntryGameRef.current || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dyPx = Math.abs(t.clientY - g.y);
    const dxPx = Math.abs(t.clientX - g.x);
    if (dyPx > 10 || dxPx > 10) {
      if (hold2xTimerRef.current) {
        clearTimeout(hold2xTimerRef.current);
        hold2xTimerRef.current = null;
      }
      holdStartPosRef.current = null;
    }
    if (dyPx > 10 && dyPx >= dxPx) g.moved = true;
    if (!g.moved) return;
    resetHideTimer();
    const delta = (g.y - t.clientY) / Math.max(1, el.clientHeight);
    if (g.side === "right" && v) {
      const nextVol = Math.max(0, Math.min(1, g.volume + delta));
      v.volume = nextVol;
      v.muted = nextVol === 0;
      setVolume(nextVol);
      showLevel("volume", nextVol);
      showGesture(`${Math.round(nextVol * 100)}% Volume`);
    } else if (g.side === "left") {
      const nextBri = Math.max(0.15, Math.min(1, g.brightness + delta));
      setBrightness(nextBri);
      showLevel("brightness", nextBri);
      showGesture(`${Math.round(nextBri * 100)}% Brightness`);
    }
  }

  function handleTouchCancelShell() {
    lastTouchEndTimeRef.current = Date.now();
    gestureStartRef.current = null;
    endHold2x();
    cancelPendingTap();
  }

  function handleTouchEndShell(e: React.TouchEvent<HTMLDivElement>) {
    lastTouchEndTimeRef.current = Date.now();
    const g = gestureStartRef.current;
    gestureStartRef.current = null;
    const wasHold2x = hold2xActiveRef.current || Date.now() - lastHold2xEndTimeRef.current < 300;
    endHold2x();
    if (wasHold2x || g?.moved) return;

    if (isControlElement(e.target)) {
      cancelPendingTap();
      resetHideTimer();
      return;
    }
    if (menuOpenRef.current || showSettingsRef.current) {
      closeMenus();
      return;
    }
    setLockIdle(false);
    scheduleLockedUiHide();
    if (playerLocked || isEntryGameRef.current) return;
    if (status !== "ready") return;

    const now = Date.now();
    const touch = e.changedTouches[0];
    const rect = containerRef.current?.getBoundingClientRect();
    if (!touch || !rect) return;
    const relX = touch.clientX - rect.left;

    if (lastTapRef.current && now - lastTapRef.current.time < 280) {
      cancelPendingTap();
      const side = relX < rect.width / 2 ? "left" : "right";
      seekToSec((videoRef.current?.currentTime || 0) + (side === "right" ? 10 : -10));
      showGesture(side === "right" ? "+10s" : "-10s");
      resetHideTimer();
      return;
    }

    lastTapRef.current = { time: now, x: relX };

    if (touchStartedHiddenRef.current || !showControlsRef.current) {
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      resetHideTimer();
      return;
    }

    if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    singleTapTimerRef.current = setTimeout(() => {
      singleTapTimerRef.current = null;
      if (
        lastTapRef.current &&
        Date.now() - lastTapRef.current.time >= 280 &&
        !scrubbingRef.current &&
        !menuOpenRef.current &&
        !showSettingsRef.current
      ) {
        if (videoRef.current && !videoRef.current.paused) {
          if (hideTimerRef.current) {
            clearTimeout(hideTimerRef.current);
            hideTimerRef.current = null;
          }
          showControlsRef.current = false;
          setShowControls(false);
        }
        lastTapRef.current = null;
      }
    }, 280);
  }

  const displayTime = scrubPreviewTime !== null ? scrubPreviewTime : currentTime;
  const playedPct = duration > 0 ? Math.min(100, Math.max(0, (displayTime / duration) * 100)) : 0;
  const bufPct = duration > 0 ? Math.min(100, Math.max(0, (buffered / duration) * 100)) : 0;
  const qualityLabel = activeQuality === "auto" ? "Auto" : `${activeQuality}p`;
  const dotsText = ".".repeat(dotStep);

  const normalizedSlides = useMemo(() => {
    if (!Array.isArray(slides) || slides.length === 0) return [];
    const parseTs = (raw: unknown): number | null => {
      if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
      if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (/^\d+(\.\d+)?$/.test(trimmed)) return parseFloat(trimmed);
        const parts = trimmed.split(":").map((p) => Number(p));
        if (parts.length >= 2 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
          return parts.reduce((acc, n) => acc * 60 + n, 0);
        }
      }
      return null;
    };

    const withImages = slides
      .map((s: any, idx: number) => {
        const imageUrl =
          (s?.img?.baseUrl || s?.img?.key ? `${s.img.baseUrl || "https://static.pw.live/"}${s.img.key || ""}` : "") ||
          s?.imageUrl ||
          s?.url ||
          "";
        if (!imageUrl) return null;
        const ts = parseTs(s?.timeStamp ?? s?.timestamp ?? s?.time);
        return {
          id: String(s?._id || s?.id || idx),
          index: idx,
          name: String(s?.name || `Slide ${idx + 1}`).trim(),
          timestamp: ts,
          imageUrl,
        };
      })
      .filter((x): x is { id: string; index: number; name: string; timestamp: number | null; imageUrl: string } => Boolean(x));

    if (withImages.length === 0) return [];

    const hasAnyTs = withImages.some((s) => s.timestamp !== null);
    if (hasAnyTs) {
      return withImages
        .filter((s): s is { id: string; index: number; name: string; timestamp: number; imageUrl: string } => s.timestamp !== null)
        .sort((a, b) => a.timestamp - b.timestamp)
        .map((s, idx) => ({ ...s, slideNumber: idx + 1 }));
    }

    const totalDur = duration > 0 ? duration : 0;
    return withImages.map((s, idx) => ({
      ...s,
      timestamp: totalDur > 0 ? (idx / withImages.length) * totalDur : idx * 60,
      slideNumber: idx + 1,
    }));
  }, [slides, duration]);

  const activeHoverSlide = useMemo(() => {
    if (!seekTooltip || normalizedSlides.length === 0) return null;
    const t = seekTooltip.time;
    let chosen = normalizedSlides[0];
    for (let i = 0; i < normalizedSlides.length; i++) {
      if (normalizedSlides[i].timestamp <= t) {
        chosen = normalizedSlides[i];
      } else {
        break;
      }
    }
    return chosen;
  }, [seekTooltip, normalizedSlides]);

  if (useTelegramPlayer) {
    const tgBotLink =
      customTelegramUrl ||
      (batchId && childId
        ? `https://t.me/AS_MultiverseRoBot?start=${batchId}_${childId}`
        : undefined);

    return (
      <TelegramVideoPlayer
        videoUrl={tgBotLink}
        batchId={batchId}
        childId={childId}
        title={title}
        poster={poster}
        attachments={attachments}
        onOpenSlides={onOpenSlides}
        onBackToNative={() => {
          setUseTelegramPlayer(false);
          recoveryAttemptsRef.current = 0;
          setAttempt((a) => a + 1);
        }}
      />
    );
  }

  if (useEmbedPlayer) {
    const proxiedVidcloudUrl = `${PROXY_BASE}/vidcloud-embed?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&childId=${encodeURIComponent(childId)}`;

    return (
      <div className="relative w-full h-full bg-black flex flex-col">
        <div className="flex items-center justify-between px-4 py-2 bg-zinc-950/90 border-b border-zinc-800 z-30 flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-white/90">Embed Player (Backup)</span>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => { setUseEmbedPlayer(false); setAttempt((a) => a + 1); }}
              className="text-xs px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white font-medium transition-colors"
            >
              Switch to Native Player
            </button>
          </div>
        </div>
        <iframe
          key="vidcloud"
          src={proxiedVidcloudUrl}
          className="w-full flex-1 border-0"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowFullScreen
          title={title || "Video Player"}
        />
      </div>
    );
  }

  if (youtubeEmbedUrl) {
    return (
      <div className="relative w-full h-full bg-black flex flex-col">
        <div className="flex items-center justify-between px-4 py-2 bg-zinc-950/90 border-b border-zinc-800 z-30 gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="text-xs px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white font-medium transition-colors cursor-pointer shrink-0"
              >
                ← Back
              </button>
            )}
            <span className="text-xs font-semibold text-white/90 truncate">{title || "Lecture Video"}</span>
          </div>
          {onOpenSlides && (
            <button
              type="button"
              onClick={onOpenSlides}
              className="text-xs px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white font-medium transition-colors cursor-pointer shrink-0"
            >
              Slides
            </button>
          )}
        </div>
        <iframe
          key={youtubeEmbedUrl}
          src={youtubeEmbedUrl}
          className="w-full flex-1 border-0"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowFullScreen
          title={title || "YouTube Video Player"}
        />
      </div>
    );
  }

  const controlsHidden = playing && !showControls && !menuOpen && !showSettings;
  const shellClasses = [
    "custom-vp-shell",
    snakePhase === "active" ? "entry-game-active" : "",
    controlsHidden ? "controls-hidden" : "",
    playerLocked ? "player-locked" : "",
    lockIdle ? "lock-idle" : "",
    audioOnly ? "audio-only" : "",
  ].filter(Boolean).join(" ");

  return (
    <div
      ref={containerRef}
      className={shellClasses}
      onPointerDown={handleShellPointerDown}
      onPointerMove={handleShellPointerMove}
      onPointerUp={handleShellPointerUpOrCancel}
      onPointerCancel={handleShellPointerUpOrCancel}
      onClick={handleShellClick}
      onTouchStart={handleTouchStartShell}
      onTouchMove={handleTouchMoveShell}
      onTouchEnd={handleTouchEndShell}
      onTouchCancel={handleTouchCancelShell}
      onContextMenu={(e) => {
        const targetEl = e.target as HTMLElement | null;
        if (!targetEl?.closest("input")) e.preventDefault();
      }}
    >
      <video
        ref={videoRef}
        poster={poster}
        playsInline
        preload="auto"
        style={{ filter: `brightness(${brightness})` }}
      />

      <div className="vp-brightness-layer" style={{ opacity: 1 - brightness }} />

      {/* Fullscreen Snake Entry Game */}
      <SnakeEntryOverlay phase={snakePhase} dotsText={dotsText} />

      {/* Center Dotted Circle Disturbance Loader (mid-playback / seek delay only) */}
      <div className={`vp-loader-overlay ${disturbState && snakePhase === "hidden" ? "active" : ""}`}>
        <div className="vp-loader-center">
          <div className="vp-dots-circle" aria-hidden="true">
            <span style={{ ["--i" as any]: 0 }} />
            <span style={{ ["--i" as any]: 1 }} />
            <span style={{ ["--i" as any]: 2 }} />
            <span style={{ ["--i" as any]: 3 }} />
            <span style={{ ["--i" as any]: 4 }} />
            <span style={{ ["--i" as any]: 5 }} />
            <span style={{ ["--i" as any]: 6 }} />
            <span style={{ ["--i" as any]: 7 }} />
            <span style={{ ["--i" as any]: 8 }} />
            <span style={{ ["--i" as any]: 9 }} />
          </div>
          <div className="vp-loader-label">
            {disturbState || "Loading Lectutes"}
            <span className="vp-anim-dots">{dotsText}</span>
          </div>
        </div>
      </div>

      {/* Side Screen Lock Button */}
      <button
        type="button"
        className={`vp-lock-btn ${lockAnimClass}`}
        aria-label={playerLocked ? "Unlock controls" : "Lock controls"}
        onPointerDown={(e) => { e.stopPropagation(); cancelPendingTap(); endHold2x(); }}
        onTouchStart={(e) => { e.stopPropagation(); cancelPendingTap(); }}
        onTouchEnd={(e) => { e.stopPropagation(); }}
        onClick={(e) => {
          e.stopPropagation();
          const next = !playerLocked;
          setPlayerLocked(next);
          setLockIdle(false);
          setLockAnimClass(next ? "is-locked" : "is-unlocked");
          if (next) {
            scheduleLockedUiHide();
          } else {
            resetHideTimer();
          }
          showVpToast(next ? "Controls locked" : "Controls unlocked");
        }}
      >
        {playerLocked ? (
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="10" width="16" height="11" rx="2" />
            <path d="M8 10V7a4 4 0 0 1 8 0v3" />
          </svg>
        ) : (
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="10" width="16" height="11" rx="2" />
            <path d="M8 10V7a4 4 0 0 1 8 0" />
          </svg>
        )}
      </button>

      {/* Press-and-Hold 2x Speed Indicator */}
      <div
        className={`vp-speed-2x-indicator ${isHold2xActive ? "show" : ""}`}
        data-testid="vp-speed-2x-indicator"
        aria-live="polite"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <polygon points="3 5 12 12 3 19 3 5" />
          <polygon points="12 5 21 12 12 19 12 5" />
        </svg>
        <span>2x Speed</span>
      </div>

      {/* Center Gesture Toast */}
      <div className={`vp-gesture-toast ${gestureVisible ? "show" : ""}`}>{gestureMsg}</div>

      {/* Volume / Brightness Level Indicator */}
      <div
        className={`vp-level-indicator ${levelState.visible ? "show" : ""} ${levelState.type === "volume" ? "is-volume" : "is-brightness"}`}
        aria-hidden="true"
      >
        <div className="vp-level-icon">{levelState.type === "volume" ? "VOL" : "BRI"}</div>
        <div className="vp-level-track">
          <div
            className="vp-level-fill"
            style={{
              height: `${Math.round(levelState.value * 100)}%`,
              background:
                levelState.type === "volume"
                  ? "linear-gradient(0deg,#28c6a4,#49a5ff)"
                  : "linear-gradient(0deg,#f5b942,#fff08a)",
            }}
          />
        </div>
        <div className="vp-level-value">{Math.round(levelState.value * 100)}%</div>
      </div>

      {/* Error Recovery Overlay */}
      {status === "error" && (
        <div className="vp-error-overlay absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center z-40 overflow-y-auto py-8" style={{ background: "rgba(10,12,20,.95)", touchAction: "pan-y" }}>
          <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 text-2xl shadow-lg">
            ⚠️
          </div>

          <div className="max-w-[420px] space-y-1.5">
            <h3 className="text-white text-base font-semibold">
              {error.includes("1001") || error.includes("403") ? "CloudFront Protected Lecture" : "Playback Interrupted"}
            </h3>
            <p className="text-xs text-white/60 leading-relaxed">
              {error.includes("1001") || error.includes("403")
                ? "This lecture requires stream authentication because Physics Wallah uses private AWS CloudFront signatures."
                : error}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3 mt-1">
            <button
              onClick={(e) => {
                e.stopPropagation();
                const saved = readSavedResumeTime(childId);
                if (saved > 1) pendingResumeTimeRef.current = saved;
                drmCache.delete(`${batchId}:${subjectId}:${childId}`);
                forceNextRefreshRef.current = true;
                recoveryAttemptsRef.current = 0;
                setAttempt((a) => a + 1);
              }}
              className="flex items-center gap-2 px-5 py-2.5 rounded-xl text-white text-xs font-semibold bg-violet-600 hover:bg-violet-500 transition-colors shadow-lg shadow-violet-600/30"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Retry Stream
            </button>

            <button
              onClick={(e) => { e.stopPropagation(); setUseEmbedPlayer(true); }}
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-white/80 hover:text-white text-xs font-medium bg-white/10 hover:bg-white/15 transition-colors border border-white/10"
            >
              <Tv className="w-3.5 h-3.5" />
              Try Backup Player
            </button>
          </div>

          <form onSubmit={handleSaveCustomStream} className="w-full max-w-[400px] mt-2 p-4 rounded-2xl bg-white/[0.04] border border-white/10 text-left">
            <div className="text-[11px] font-medium text-white/70 mb-2 flex items-center justify-between">
              <span>Have a stream link, token, or Telegram bot link?</span>
              <span className="text-[10px] text-indigo-400 font-mono">Auto-Resolves</span>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={customLinkInput}
                onChange={(e) => setCustomLinkInput(e.target.value)}
                placeholder="Paste mediaToken, stream URL, or Telegram link..."
                className="flex-1 bg-black/60 border border-white/15 rounded-xl px-3 py-1.5 text-xs text-white placeholder-white/30 outline-none focus:border-indigo-500 transition-colors font-mono"
              />
              <button
                type="submit"
                disabled={isSavingCustomLink || !customLinkInput.trim()}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white transition-colors flex items-center gap-1.5 shrink-0 shadow-lg shadow-emerald-600/20"
              >
                {isSavingCustomLink ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3 h-3 fill-white" />}
                Play
              </button>
            </div>
            {customLinkError && (
              <p className="text-[11px] text-red-400 mt-2 font-medium">{customLinkError}</p>
            )}
          </form>
        </div>
      )}

      {/* Top Bar */}
      <div
        className="vp-top-bar"
        onPointerDown={(e) => { e.stopPropagation(); cancelPendingTap(); endHold2x(); resetHideTimer(); }}
        onTouchStart={(e) => { e.stopPropagation(); cancelPendingTap(); }}
        onTouchEnd={(e) => { e.stopPropagation(); }}
        onClick={(e) => { e.stopPropagation(); resetHideTimer(); }}
      >
        <button
          type="button"
          className="vp-icon-btn"
          aria-label="Back"
          onClick={() => {
            if (document.fullscreenElement) {
              document.exitFullscreen().catch(() => { });
            } else if (onBack) {
              onBack();
            } else {
              window.history.back();
            }
          }}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5" />
            <path d="M12 19l-7-7 7-7" />
          </svg>
        </button>

        <div className="vp-title-wrap">
          <div className="vp-video-title">{title || "Lecture Video"}</div>
        </div>

        <button
          type="button"
          className="vp-icon-btn"
          aria-label="More options"
          onClick={(e) => {
            e.stopPropagation();
            const willOpen = !menuOpen;
            closeMenus();
            if (willOpen) {
              setMenuOpen(true);
              resetHideTimer();
            }
          }}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="12" cy="5" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="12" cy="19" r="2" />
          </svg>
        </button>
      </div>

      {/* Bottom Bar */}
      <div
        className="vp-bottom-bar"
        onPointerDown={(e) => { e.stopPropagation(); cancelPendingTap(); endHold2x(); resetHideTimer(); }}
        onTouchStart={(e) => { e.stopPropagation(); cancelPendingTap(); }}
        onTouchEnd={(e) => { e.stopPropagation(); }}
        onClick={(e) => { e.stopPropagation(); resetHideTimer(); }}
      >
        <div className="vp-time-row">
          <span>{`${formatVpTime(displayTime)} / ${formatVpTime(duration)}`}</span>
          <span style={{ fontSize: 11, opacity: 0.85 }}>{qualityLabel}</span>
        </div>

        <div
          ref={seekBarRef}
          className="vp-progress-wrap"
          onPointerDown={handleProgressPointerDown}
          onPointerMove={handleProgressPointerMove}
          onPointerUp={handleProgressPointerUp}
          onPointerCancel={handleProgressPointerUp}
          onTouchStart={(e) => { e.stopPropagation(); cancelPendingTap(); }}
          onTouchMove={(e) => { e.stopPropagation(); }}
          onTouchEnd={(e) => { e.stopPropagation(); resetHideTimer(); }}
          onClick={(e) => { e.stopPropagation(); resetHideTimer(); }}
          onMouseLeave={() => { if (!scrubbingRef.current) setSeekTooltip(null); }}
        >
          {seekTooltip && (
            activeHoverSlide ? (
              <div
                className="absolute -translate-x-1/2 pointer-events-none z-20 flex flex-col items-center gap-1.5"
                style={{
                  left: `clamp(96px, calc(${seekTooltip.pct * 100}%), calc(100% - 96px))`,
                  bottom: "calc(100% + 6px)",
                }}
              >
                <div className="w-40 sm:w-44 aspect-video rounded-lg overflow-hidden bg-zinc-950 border border-white/25 shadow-[0_8px_28px_rgba(0,0,0,0.85)] relative">
                  <img
                    src={activeHoverSlide.imageUrl}
                    alt={activeHoverSlide.name}
                    className="w-full h-full object-contain bg-black"
                  />
                  <div className="absolute top-1.5 left-1.5 bg-black/75 backdrop-blur-sm text-white text-[10px] font-medium px-1.5 py-0.5 rounded">
                    Slide {activeHoverSlide.slideNumber}
                  </div>
                </div>
                <div className="bg-black/90 text-white text-[11px] font-mono px-2 py-0.5 rounded-md whitespace-nowrap border border-white/10">
                  {formatVpTime(seekTooltip.time)}
                </div>
              </div>
            ) : (
              <div
                className="absolute -translate-x-1/2 bg-black/90 text-white text-[11px] font-mono px-2 py-0.5 rounded-md pointer-events-none whitespace-nowrap z-20 border border-white/10"
                style={{ left: `clamp(32px, ${seekTooltip.pct * 100}%, calc(100% - 32px))`, bottom: "calc(100% + 4px)" }}
              >
                {formatVpTime(seekTooltip.time)}
              </div>
            )
          )}

          <div className="vp-progress-track">
            <div className="vp-progress-buffered" style={{ width: `${bufPct}%` }} />
            <div className="vp-progress-played" style={{ width: `${playedPct}%` }} />
            {duration > 0 && normalizedSlides.length > 0 && normalizedSlides.map((s) => {
              const pct = Math.max(0, Math.min((s.timestamp / duration) * 100, 100));
              return (
                <div
                  key={s.id}
                  className="absolute top-0 bottom-0 w-[2px] bg-white/60 pointer-events-none"
                  style={{ left: `${pct}%` }}
                />
              );
            })}
          </div>
        </div>

        <div className="vp-action-row">
          <div className="vp-left-actions">
            <button
              type="button"
              className="vp-ctrl-btn"
              aria-label={playing ? "Pause" : "Play"}
              onClick={togglePlay}
            >
              {playing ? (
                <svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="6" y="4" width="4" height="16" />
                  <rect x="14" y="4" width="4" height="16" />
                </svg>
              ) : (
                <svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor">
                  <polygon points="6 4 20 12 6 20 6 4" />
                </svg>
              )}
            </button>

            <button
              type="button"
              className="vp-ctrl-btn vp-seek-btn"
              aria-label="Rewind 10 seconds"
              onClick={() => { seekToSec((videoRef.current?.currentTime || 0) - 10); resetHideTimer(); }}
            >
              <svg width="30" height="30" viewBox="0 0 36 36" fill="none" aria-hidden="true">
                <path d="M8.8 13.0A11.2 11.2 0 1 0 18.4 8.3" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" />
                <polyline points="21.2 5.5 18.4 8.3 21.2 11.1" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                <polyline points="15.2 5.5 12.4 8.3 15.2 11.1" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                <text x="18" y="19.8" textAnchor="middle" dominantBaseline="central" fill="#FFFFFF" fontSize="10.8" fontWeight="800" fontFamily="'Plus Jakarta Sans', system-ui, -apple-system, sans-serif">10</text>
              </svg>
            </button>

            <button
              type="button"
              className="vp-ctrl-btn vp-seek-btn"
              aria-label="Forward 10 seconds"
              onClick={() => { seekToSec((videoRef.current?.currentTime || 0) + 10); resetHideTimer(); }}
            >
              <svg width="30" height="30" viewBox="0 0 36 36" fill="none" aria-hidden="true">
                <path d="M27.2 13.0A11.2 11.2 0 1 1 17.6 8.3" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" />
                <polyline points="14.8 5.5 17.6 8.3 14.8 11.1" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                <polyline points="20.8 5.5 23.6 8.3 20.8 11.1" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                <text x="18" y="19.8" textAnchor="middle" dominantBaseline="central" fill="#FFFFFF" fontSize="10.8" fontWeight="800" fontFamily="'Plus Jakarta Sans', system-ui, -apple-system, sans-serif">10</text>
              </svg>
            </button>

            <button
              type="button"
              className="vp-ctrl-btn"
              aria-label="Mute/Unmute"
              onClick={toggleMute}
            >
              {muted || volume === 0 ? (
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" />
                  <line x1="23" y1="9" x2="17" y2="15" />
                  <line x1="17" y1="9" x2="23" y2="15" />
                </svg>
              ) : (
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" />
                  <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                  <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                </svg>
              )}
            </button>
          </div>

          <div className="vp-right-actions">
            <button
              type="button"
              className="vp-ctrl-btn"
              aria-label="Settings"
              onClick={(e) => {
                e.stopPropagation();
                const willOpen = !showSettings;
                closeMenus();
                if (willOpen) {
                  setShowSettings(true);
                  resetHideTimer();
                }
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>

            <button
              type="button"
              className="vp-ctrl-btn"
              aria-label="Audio only mode"
              title="Audio mode"
              style={{ color: audioOnly ? "#60a5fa" : "#ffffff" }}
              onClick={(e) => {
                e.stopPropagation();
                const next = !audioOnly;
                setAudioOnly(next);
                showVpToast(next ? "Audio mode ON" : "Video mode ON");
                resetHideTimer();
              }}
            >
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 14v-3a9 9 0 0 1 18 0v3" />
                <path d="M3 13h4v7H5a2 2 0 0 1-2-2zM17 13h4v5a2 2 0 0 1-2 2h-2z" />
              </svg>
            </button>

            <button
              type="button"
              className="vp-ctrl-btn"
              aria-label="Fullscreen"
              onClick={(e) => { e.stopPropagation(); toggleFullscreen(); resetHideTimer(); }}
            >
              {fullscreen ? (
                <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3" />
                </svg>
              ) : (
                <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 3H5a2 2 0 0 0-2 2v3" />
                  <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
                  <path d="M3 16v3a2 2 0 0 0 2 2h3" />
                  <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
                </svg>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Menu Backdrop */}
      <div
        className={`vp-menu-backdrop ${menuOpen || showSettings ? "open" : ""}`}
        onPointerDown={(e) => { e.stopPropagation(); cancelPendingTap(); endHold2x(); resetHideTimer(); }}
        onTouchStart={(e) => { e.stopPropagation(); cancelPendingTap(); }}
        onTouchEnd={(e) => { e.stopPropagation(); }}
        onClick={(e) => { e.stopPropagation(); closeMenus(); }}
      />

      {/* Top-Right More Dropdown Menu */}
      <div
        className={`vp-dropdown-menu ${menuOpen ? "open" : ""}`}
        onPointerDown={(e) => { e.stopPropagation(); cancelPendingTap(); endHold2x(); resetHideTimer(); }}
        onTouchStart={(e) => { e.stopPropagation(); cancelPendingTap(); }}
        onTouchEnd={(e) => { e.stopPropagation(); }}
        onClick={(e) => { e.stopPropagation(); resetHideTimer(); }}
      >
        {topMenuPanel === "main" && (
          <>
            {telegramChannelUrl ? (
              <a
                href={telegramChannelUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="vp-menu-item"
                onClick={() => closeMenus()}
              >
                <span>Telegram</span>
                <span style={{ fontSize: 11, opacity: 0.8 }}>↗</span>
              </a>
            ) : (
              <button
                type="button"
                className="vp-menu-item"
                onClick={() => { closeMenus(); showVpToast("Telegram link not set yet"); }}
              >
                <span>Telegram</span>
                <span style={{ fontSize: 11, opacity: 0.8 }}>+</span>
              </button>
            )}

            {onOpenTimeline && (
              <>
                <div className="vp-divider" />
                <button
                  type="button"
                  className="vp-menu-item"
                  onClick={() => { closeMenus(); onOpenTimeline(); }}
                >
                  <span>Timeline</span>
                  <span>⏱</span>
                </button>
              </>
            )}

            {onOpenSlides && (
              <>
                <div className="vp-divider" />
                <button
                  type="button"
                  className="vp-menu-item"
                  onClick={() => { closeMenus(); onOpenSlides(); }}
                >
                  <span>Slides</span>
                  <span>▣</span>
                </button>
              </>
            )}

            {attachments && attachments.length > 0 && (
              <>
                <div className="vp-divider" />
                <button
                  type="button"
                  className="vp-menu-item"
                  onClick={() => { setTopMenuPanel("attachments"); resetHideTimer(); }}
                >
                  <span>Attachments</span>
                  <span>📎</span>
                </button>
              </>
            )}
          </>
        )}

        {topMenuPanel === "attachments" && (
          <div>
            <button
              type="button"
              className="vp-menu-item"
              onClick={() => { setTopMenuPanel("main"); resetHideTimer(); }}
            >
              <span>← Attachments</span>
            </button>
            <div className="vp-divider" />
            <div className="max-h-[220px] overflow-y-auto no-scrollbar">
              {attachments?.map((att, i) => (
                <a
                  key={i}
                  href={att.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="vp-menu-item"
                  onClick={() => closeMenus()}
                >
                  <span className="truncate">{att.name}</span>
                  <span style={{ fontSize: 11, opacity: 0.8 }}>↗</span>
                </a>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Bottom-Right Settings Sheet */}
      <div
        className={`vp-settings-sheet ${showSettings ? "open" : ""}`}
        onPointerDown={(e) => { e.stopPropagation(); cancelPendingTap(); endHold2x(); resetHideTimer(); }}
        onTouchStart={(e) => { e.stopPropagation(); cancelPendingTap(); }}
        onTouchEnd={(e) => { e.stopPropagation(); }}
        onClick={(e) => { e.stopPropagation(); resetHideTimer(); }}
      >
        <div className="vp-menu-sub-title">Playback Speed</div>
        <div className="vp-chip-row">
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              className={`vp-chip-btn ${speed === s ? "active" : ""}`}
              onClick={() => setVideoSpeed(s)}
            >
              {s}x
            </button>
          ))}
        </div>

        <div className="vp-divider" />

        <div className="vp-menu-sub-title">Quality</div>
        <div className="vp-chip-row">
          <button
            type="button"
            className={`vp-chip-btn ${activeQuality === "auto" ? "active" : ""}`}
            onClick={() => selectQuality("auto")}
          >
            Auto
          </button>
          {qualities.map((q) => (
            <button
              key={q.height}
              type="button"
              className={`vp-chip-btn ${activeQuality === q.height ? "active" : ""}`}
              onClick={() => selectQuality(q.height)}
            >
              {q.height}p
            </button>
          ))}
        </div>
      </div>

      {/* Player Toast */}
      <div className={`vp-toast ${vpToastVisible ? "show" : ""}`}>{vpToastMsg}</div>
    </div>
  );
});
