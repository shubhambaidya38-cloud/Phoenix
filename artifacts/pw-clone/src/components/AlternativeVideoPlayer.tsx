import { useEffect, useRef, useState, useCallback } from "react";
import {
  ArrowLeft,
  Loader2,
  RefreshCw,
  RotateCcw,
  RotateCw,
  AlertCircle,
  Gauge,
  SlidersHorizontal,
  Play,
  Pause,
  Maximize,
  Minimize,
  Volume2,
  VolumeX,
} from "lucide-react";
import { buildVideoProxyUrl, isAlreadyProxiedUrl } from "@/lib/videoProxyStore";

const PROXY_BASE = "/api";
const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];

interface AlternativeVideoPlayerProps {
  batchId: string;
  subjectId: string;
  childId: string;
  title?: string;
  poster?: string;
  videoType?: string;
  topicId?: string;
  onBack?: () => void;
  onSwitchToPrimary?: () => void;
}

interface QualityOption {
  index: number;
  label: string;
}

function extractYouTubeEmbed(rawUrl?: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    let id = "";
    if (host === "youtu.be" || host.endsWith(".youtu.be")) {
      id = parsed.pathname.replace(/^\/+/, "").split("/")[0] || "";
    } else if (host.includes("youtube.com") || host.includes("youtube-nocookie.com")) {
      const m = parsed.pathname.match(/\/(?:embed|live|shorts|v)\/([A-Za-z0-9_-]{6,})/);
      id = m?.[1] || parsed.searchParams.get("v") || "";
    }
    if (id && /^[A-Za-z0-9_-]{6,}$/.test(id)) {
      return `https://www.youtube.com/embed/${encodeURIComponent(id)}?autoplay=1&rel=0`;
    }
  } catch {
    // ignore invalid URL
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

function formatSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function toProxiedUrl(rawUrl: string): string {
  if (!rawUrl || isAlreadyProxiedUrl(rawUrl)) return rawUrl;
  if (
    rawUrl.includes("pwgbstudy.ai.studio") ||
    rawUrl.includes("cloudfront.net") ||
    rawUrl.includes("pwmarco") ||
    rawUrl.includes("/api/lm/") ||
    rawUrl.includes("/api/ls/") ||
    rawUrl.includes("/recorded-stream/")
  ) {
    return buildVideoProxyUrl(rawUrl);
  }
  return rawUrl;
}

export function AlternativeVideoPlayer({
  batchId,
  subjectId,
  childId,
  title = "Lecture Video",
  poster = "",
  videoType = "",
  topicId = "",
  onBack,
  onSwitchToPrimary,
}: AlternativeVideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<any>(null);

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState("");
  const [youtubeUrl, setYoutubeUrl] = useState<string | null>(null);
  const [streamSource, setStreamSource] = useState("");
  const [attempt, setAttempt] = useState(0);

  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [activeQuality, setActiveQuality] = useState(-1);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [buffering, setBuffering] = useState(false);

  const cleanupHls = useCallback(() => {
    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {
        // ignore cleanup errors
      }
      hlsRef.current = null;
    }
  }, []);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    async function load() {
      cleanupHls();
      setStatus("loading");
      setErrorMsg("");
      setYoutubeUrl(null);
      setQualities([]);
      setActiveQuality(-1);

      const search = new URLSearchParams(window.location.search);
      const directUrl = search.get("vUrl") || search.get("streamUrl") || "";

      if (videoType.toLowerCase() === "youtube") {
        const yt = extractYouTubeFromPoster(poster);
        if (yt) {
          if (!cancelled) {
            setYoutubeUrl(yt);
            setStreamSource("youtube");
            setStatus("ready");
          }
          return;
        }
      }

      let resolvedUrl = directUrl;
      let resolvedSource = directUrl ? "direct" : "";

      if (!resolvedUrl) {
        const timer = setTimeout(() => controller.abort(), 26_000);
        try {
          const qs = new URLSearchParams({
            batchId,
            subjectId,
            childId,
            lectureId: childId,
            scheduleId: childId,
            title,
            ...(topicId ? { topicId } : {}),
            ...(attempt > 0 ? { refresh: "1" } : {}),
          });
          const res = await fetch(`${PROXY_BASE}/pwmarco-primary-stream?${qs.toString()}`, {
            signal: controller.signal,
            cache: "no-store",
          });
          clearTimeout(timer);
          if (res.ok) {
            const json = await res.json();
            if (json?.data?.url) {
              resolvedUrl = String(json.data.url);
              resolvedSource = String(json.data.source || "hls");
            }
          }
        } catch {
          clearTimeout(timer);
        }
      }

      if (!resolvedUrl) {
        const ytFallback = extractYouTubeFromPoster(poster);
        if (ytFallback) {
          if (!cancelled) {
            setYoutubeUrl(ytFallback);
            setStreamSource("youtube");
            setStatus("ready");
          }
          return;
        }
        if (!cancelled) {
          setErrorMsg("Unable to load a playable stream for this lecture right now.");
          setStatus("error");
        }
        return;
      }

      if (cancelled) return;

      const ytEmbed = extractYouTubeEmbed(resolvedUrl);
      if (ytEmbed) {
        setYoutubeUrl(ytEmbed);
        setStreamSource("youtube");
        setStatus("ready");
        return;
      }

      setStreamSource(resolvedSource);
      const video = videoRef.current;
      if (!video) return;

      const playUrl = toProxiedUrl(resolvedUrl);
      const isM3u8 = resolvedUrl.toLowerCase().includes(".m3u8") || resolvedUrl.includes("/api/stream/");

      if (isM3u8) {
        try {
          const mod = await import("hls.js");
          const Hls = (mod as any).default ?? mod;
          if (cancelled) return;

          if (Hls.isSupported()) {
            const hls = new Hls({
              enableWorker: true,
              lowLatencyMode: false,
              startFragPrefetch: true,
              manifestLoadingTimeOut: 30_000,
              levelLoadingTimeOut: 30_000,
              fragLoadingTimeOut: 45_000,
              fragLoadingMaxRetry: 4,
              fragLoadingRetryDelay: 600,
            });
            hlsRef.current = hls;

            hls.on(Hls.Events.MANIFEST_PARSED, (_: any, data: any) => {
              if (cancelled) return;
              const seen = new Set<number>();
              const opts: QualityOption[] = [];
              (data?.levels || []).forEach((lvl: any, idx: number) => {
                const h = lvl?.height || 0;
                if (h > 0 && !seen.has(h)) {
                  seen.add(h);
                  opts.push({ index: idx, label: `${h}p` });
                }
              });
              opts.sort((a, b) => parseInt(b.label, 10) - parseInt(a.label, 10));
              setQualities(opts);
              setStatus("ready");
              video.play().catch(() => {});
            });

            hls.on(Hls.Events.ERROR, (_: any, data: any) => {
              if (cancelled || !data?.fatal) return;
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                hls.startLoad();
              } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                hls.recoverMediaError();
              } else {
                setErrorMsg("Playback interrupted. Try retrying or switching back to the primary player.");
                setStatus("error");
              }
            });

            hls.loadSource(playUrl);
            hls.attachMedia(video);
            return;
          }
        } catch {
          // Fall through to native playback
        }
      }

      video.src = playUrl;
      video.load();
      setStatus("ready");
      video.play().catch(() => {});
    }

    void load();

    return () => {
      cancelled = true;
      controller.abort();
      cleanupHls();
    };
  }, [batchId, subjectId, childId, title, poster, videoType, topicId, attempt, cleanupHls]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const skip = (delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(v.duration || Infinity, v.currentTime + delta));
  };

  const changeSpeed = (next: number) => {
    setSpeed(next);
    if (videoRef.current) videoRef.current.playbackRate = next;
    setShowSpeedMenu(false);
  };

  const changeQuality = (idx: number) => {
    setActiveQuality(idx);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = idx;
    }
    setShowQualityMenu(false);
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      containerRef.current.requestFullscreen().catch(() => {});
    }
  };

  return (
    <div ref={containerRef} className="relative w-full h-full bg-black text-white flex flex-col overflow-hidden">
      {/* Top Bar */}
      <div className="absolute top-0 inset-x-0 z-30 flex items-center justify-between gap-2 px-3 py-2.5 bg-gradient-to-b from-black/80 via-black/40 to-transparent">
        <div className="flex items-center gap-2 min-w-0">
          {onBack && (
            <button
              onClick={onBack}
              className="p-2 rounded-lg hover:bg-white/10 transition-colors cursor-pointer shrink-0"
              aria-label="Go back"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
          )}
          <div className="min-w-0">
            <p className="text-sm font-medium truncate">{title}</p>
            <p className="text-[11px] text-zinc-400">
              Alt Player{streamSource ? ` • ${streamSource}` : ""}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {onSwitchToPrimary && (
            <button
              onClick={onSwitchToPrimary}
              className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-medium transition-colors cursor-pointer"
            >
              Primary Player
            </button>
          )}
          <button
            onClick={() => setAttempt((a) => a + 1)}
            className="p-2 rounded-lg bg-white/10 hover:bg-white/20 transition-colors cursor-pointer"
            aria-label="Reload stream"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Video Surface */}
      <div className="flex-1 relative bg-black flex items-center justify-center">
        {youtubeUrl ? (
          <iframe
            src={youtubeUrl}
            title={title}
            className="w-full h-full border-0"
            allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
            allowFullScreen
          />
        ) : (
          <video
            ref={videoRef}
            poster={poster || undefined}
            className="w-full h-full object-contain bg-black"
            playsInline
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onWaiting={() => setBuffering(true)}
            onPlaying={() => setBuffering(false)}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onLoadedMetadata={(e) => {
              setDuration(e.currentTarget.duration || 0);
              e.currentTarget.playbackRate = speed;
            }}
            onClick={togglePlay}
          />
        )}

        {status === "loading" && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-black/80">
            <Loader2 className="w-9 h-9 animate-spin text-violet-400" />
            <p className="text-sm text-zinc-300">Loading lecture stream…</p>
          </div>
        )}

        {buffering && status === "ready" && !youtubeUrl && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <Loader2 className="w-9 h-9 animate-spin text-white/80" />
          </div>
        )}

        {status === "error" && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-black/90 px-6 text-center">
            <AlertCircle className="w-10 h-10 text-red-400" />
            <p className="text-sm text-zinc-200 max-w-md">{errorMsg}</p>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                onClick={() => setAttempt((a) => a + 1)}
                className="px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-sm font-medium cursor-pointer"
              >
                Retry
              </button>
              {onSwitchToPrimary && (
                <button
                  onClick={onSwitchToPrimary}
                  className="px-4 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-sm font-medium cursor-pointer"
                >
                  Use Primary Player
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Controls (for non-YouTube streams) */}
      {!youtubeUrl && (
        <div className="absolute bottom-0 inset-x-0 z-30 px-3 pb-3 pt-6 bg-gradient-to-t from-black/85 via-black/45 to-transparent space-y-2">
          <input
            type="range"
            min={0}
            max={duration || 100}
            step={0.1}
            value={Math.min(currentTime, duration || 100)}
            onChange={(e) => {
              const val = Number(e.target.value);
              setCurrentTime(val);
              if (videoRef.current) videoRef.current.currentTime = val;
            }}
            className="w-full accent-violet-500 cursor-pointer h-1"
            aria-label="Seek"
          />

          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5">
              <button
                onClick={togglePlay}
                className="p-2 rounded-lg hover:bg-white/10 cursor-pointer"
                aria-label={playing ? "Pause" : "Play"}
              >
                {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              </button>
              <button
                onClick={() => skip(-10)}
                className="p-2 rounded-lg hover:bg-white/10 cursor-pointer"
                aria-label="Back 10 seconds"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                onClick={() => skip(10)}
                className="p-2 rounded-lg hover:bg-white/10 cursor-pointer"
                aria-label="Forward 10 seconds"
              >
                <RotateCw className="w-4 h-4" />
              </button>
              <button
                onClick={() => {
                  const next = !muted;
                  setMuted(next);
                  if (videoRef.current) videoRef.current.muted = next;
                }}
                className="p-2 rounded-lg hover:bg-white/10 cursor-pointer"
                aria-label={muted ? "Unmute" : "Mute"}
              >
                {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
              <span className="font-mono text-zinc-300 ml-1">
                {formatSec(currentTime)} / {formatSec(duration)}
              </span>
            </div>

            <div className="flex items-center gap-1.5 relative">
              {qualities.length > 0 && (
                <div className="relative">
                  <button
                    onClick={() => {
                      setShowQualityMenu((v) => !v);
                      setShowSpeedMenu(false);
                    }}
                    className="flex items-center gap-1 px-2 py-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>
                      {activeQuality === -1
                        ? "Auto"
                        : qualities.find((q) => q.index === activeQuality)?.label || "Auto"}
                    </span>
                  </button>
                  {showQualityMenu && (
                    <div className="absolute bottom-full right-0 mb-2 bg-zinc-900 border border-zinc-700 rounded-lg py-1 min-w-[96px] shadow-xl">
                      <button
                        onClick={() => changeQuality(-1)}
                        className={`w-full text-left px-3 py-1.5 hover:bg-zinc-800 cursor-pointer ${
                          activeQuality === -1 ? "text-violet-400 font-semibold" : ""
                        }`}
                      >
                        Auto
                      </button>
                      {qualities.map((q) => (
                        <button
                          key={q.index}
                          onClick={() => changeQuality(q.index)}
                          className={`w-full text-left px-3 py-1.5 hover:bg-zinc-800 cursor-pointer ${
                            activeQuality === q.index ? "text-violet-400 font-semibold" : ""
                          }`}
                        >
                          {q.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="relative">
                <button
                  onClick={() => {
                    setShowSpeedMenu((v) => !v);
                    setShowQualityMenu(false);
                  }}
                  className="flex items-center gap-1 px-2 py-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                >
                  <Gauge className="w-3.5 h-3.5" />
                  <span>{speed}x</span>
                </button>
                {showSpeedMenu && (
                  <div className="absolute bottom-full right-0 mb-2 bg-zinc-900 border border-zinc-700 rounded-lg py-1 min-w-[84px] shadow-xl">
                    {SPEEDS.map((s) => (
                      <button
                        key={s}
                        onClick={() => changeSpeed(s)}
                        className={`w-full text-left px-3 py-1.5 hover:bg-zinc-800 cursor-pointer ${
                          speed === s ? "text-violet-400 font-semibold" : ""
                        }`}
                      >
                        {s}x
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                onClick={toggleFullscreen}
                className="p-2 rounded-lg hover:bg-white/10 cursor-pointer"
                aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
              >
                {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
