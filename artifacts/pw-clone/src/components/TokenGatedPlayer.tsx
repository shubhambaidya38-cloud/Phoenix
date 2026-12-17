import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  Maximize2,
  Minimize2,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  Settings,
  Volume2,
  VolumeX,
} from "lucide-react";
import { apiUrl } from "@/lib/apiUrl";
import {
  resolveProtectedStream,
  type ResolvedTokenStream,
  type StreamFormat,
  type TraceEvent,
} from "@/lib/tokenPlayerClient";

export interface QualityVariant {
  id: string;
  label: string;
  height?: number;
}

export interface TokenGatedPlayerHandle {
  seekTo: (seconds: number) => void;
  refreshStreamInPlace: (simulateExpired?: boolean) => Promise<void>;
}

interface TokenGatedPlayerProps {
  videoId: string;
  format: StreamFormat;
  onTraceUpdate?: (events: TraceEvent[]) => void;
  onResolved?: (resolved: ResolvedTokenStream, engineName: string) => void;
  onSegmentCountChange?: (count: number, lastSegmentUrl: string) => void;
  onErrorState?: (message: string | null) => void;
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function mergeSignedQuery(rawUrl: string, signedParams: string): string {
  if (!signedParams) return rawUrl;
  try {
    const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
    const u = new URL(rawUrl, origin);
    const sp = new URLSearchParams(signedParams.startsWith("?") ? signedParams.slice(1) : signedParams);
    sp.forEach((val, key) => {
      if (!u.searchParams.has(key)) {
        u.searchParams.set(key, val);
      }
    });
    return rawUrl.startsWith("http") ? u.toString() : `${u.pathname}${u.search}`;
  } catch {
    return rawUrl;
  }
}

export const TokenGatedPlayer = forwardRef<TokenGatedPlayerHandle, TokenGatedPlayerProps>(
  function TokenGatedPlayer(
    { videoId, format, onTraceUpdate, onResolved, onSegmentCountChange, onErrorState },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const videoRef = useRef<HTMLVideoElement>(null);
    const shakaRef = useRef<any>(null);
    const hlsRef = useRef<any>(null);
    const signedParamsRef = useRef<string>("");
    const activeTokenRef = useRef<string>("");
    const segmentCountRef = useRef<number>(0);

    const [isPlaying, setIsPlaying] = useState(false);
    const [isBuffering, setIsBuffering] = useState(true);
    const [isMuted, setIsMuted] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const [bufferedPct, setBufferedPct] = useState(0);
    const [playbackRate, setPlaybackRate] = useState(1);
    const [qualities, setQualities] = useState<QualityVariant[]>([]);
    const [activeQuality, setActiveQuality] = useState<string>("auto");
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [statusBanner, setStatusBanner] = useState<string | null>(null);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const teardownEngines = useCallback(async () => {
      if (hlsRef.current) {
        try {
          hlsRef.current.destroy();
        } catch {}
        hlsRef.current = null;
      }
      if (shakaRef.current) {
        try {
          await shakaRef.current.destroy();
        } catch {}
        shakaRef.current = null;
      }
    }, []);

    const loadStream = useCallback(
      async (opts?: { simulateExpired?: boolean; preserveTime?: boolean }) => {
        const video = videoRef.current;
        if (!video) return;

        const savedTime = opts?.preserveTime ? video.currentTime : 0;
        const shouldResume = opts?.preserveTime ? !video.paused : false;

        setIsBuffering(true);
        setErrorMsg(null);
        onErrorState?.(null);
        if (opts?.simulateExpired) {
          setStatusBanner("Rotating expired token in background...");
        }

        try {
          const resolved = await resolveProtectedStream({
            videoId,
            format,
            simulateExpired: opts?.simulateExpired,
            onTrace: onTraceUpdate,
          });

          signedParamsRef.current = resolved.payload.signedParams;
          activeTokenRef.current = resolved.accessToken;
          segmentCountRef.current = 0;

          await teardownEngines();

          const manifestUrl = apiUrl(resolved.payload.streamUrl);
          let engineLabel = "native-hls";

          if (resolved.payload.format === "dash") {
            const shakaModule = await import("shaka-player");
            const shaka = (shakaModule as any).default || shakaModule;
            shaka.polyfill?.installAll?.();

            if (!shaka.Player.isBrowserSupported()) {
              throw new Error("Shaka Player MSE/EME is not supported in this browser.");
            }

            const player = new shaka.Player();
            await player.attach(video);
            shakaRef.current = player;
            engineLabel = "Shaka Player (DASH + ClearKey)";

            if (resolved.payload.clearKeys) {
              player.configure({
                drm: {
                  clearKeys: resolved.payload.clearKeys,
                },
                streaming: {
                  bufferingGoal: 10,
                  rebufferingGoal: 2,
                },
              });
            }

            player.getNetworkingEngine()?.registerRequestFilter((type: number, request: any) => {
              request.headers = request.headers || {};
              request.headers["Authorization"] = `Bearer ${activeTokenRef.current}`;
              if (Array.isArray(request.uris)) {
                request.uris = request.uris.map((u: string) =>
                  mergeSignedQuery(u, signedParamsRef.current)
                );
              }
              const reqTypes = shaka.net?.NetworkingEngine?.RequestType;
              if (reqTypes && type === reqTypes.SEGMENT && request.uris?.[0]) {
                segmentCountRef.current += 1;
                onSegmentCountChange?.(segmentCountRef.current, request.uris[0]);
              }
            });

            await player.load(manifestUrl, savedTime > 0 ? savedTime : undefined);

            const tracks = player.getVariantTracks?.() || [];
            const uniqueHeights = new Map<number, QualityVariant>();
            for (const t of tracks) {
              if (t.height && !uniqueHeights.has(t.height)) {
                uniqueHeights.set(t.height, {
                  id: String(t.id),
                  label: `${t.height}p`,
                  height: t.height,
                });
              }
            }
            setQualities(
              [...uniqueHeights.values()].sort((a, b) => (b.height || 0) - (a.height || 0))
            );
            setActiveQuality("auto");
          } else {
            const HlsModule = await import("hls.js");
            const Hls = (HlsModule as any).default || HlsModule;

            if (Hls.isSupported()) {
              engineLabel = "Hls.js (HLS + AES-128 Key)";
              const hls = new Hls({
                enableWorker: true,
                xhrSetup: (xhr: XMLHttpRequest, url: string) => {
                  const signed = mergeSignedQuery(url, signedParamsRef.current);
                  xhr.open("GET", signed, true);
                  xhr.setRequestHeader("Authorization", `Bearer ${activeTokenRef.current}`);
                  if (url.includes(".ts") || url.includes("hls-key")) {
                    segmentCountRef.current += 1;
                    onSegmentCountChange?.(segmentCountRef.current, signed);
                  }
                },
              });
              hlsRef.current = hls;

              await new Promise<void>((resolve, reject) => {
                hls.on(Hls.Events.MANIFEST_PARSED, (_evt: any, data: any) => {
                  const levels: QualityVariant[] = (data?.levels || []).map((lvl: any, i: number) => ({
                    id: String(i),
                    label: lvl.height ? `${lvl.height}p` : `Level ${i + 1}`,
                    height: lvl.height,
                  }));
                  setQualities(levels);
                  setActiveQuality("auto");
                  if (savedTime > 0) {
                    video.currentTime = savedTime;
                  }
                  resolve();
                });
                hls.on(Hls.Events.ERROR, (_evt: any, data: any) => {
                  if (data?.fatal) {
                    reject(new Error(data?.details || "HLS playback error"));
                  }
                });
                hls.loadSource(manifestUrl);
                hls.attachMedia(video);
              });
            } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
              engineLabel = "Native Safari HLS";
              video.src = manifestUrl;
              if (savedTime > 0) {
                video.currentTime = savedTime;
              }
            } else {
              throw new Error("HLS playback is not supported in this browser.");
            }
          }

          onTraceUpdate?.([
            ...resolved.trace,
            {
              id: "step-player",
              stepNumber: 4,
              title: "Adaptive Player & Request Filter",
              status: "done",
              detail: `${engineLabel} mounted with signed segment request filter.`,
              timestamp: new Date().toLocaleTimeString([], {
                hour12: false,
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              }),
            },
          ]);

          onResolved?.(resolved, engineLabel);
          video.playbackRate = playbackRate;
          if (shouldResume) {
            await video.play().catch(() => {});
          }
        } catch (err: any) {
          const msg = err?.message || "Failed to initialize protected stream";
          setErrorMsg(msg);
          onErrorState?.(msg);
        } finally {
          setIsBuffering(false);
          setStatusBanner(null);
        }
      },
      [
        videoId,
        format,
        playbackRate,
        onTraceUpdate,
        onResolved,
        onSegmentCountChange,
        onErrorState,
        teardownEngines,
      ]
    );

    useEffect(() => {
      void loadStream({ preserveTime: false });
      return () => {
        void teardownEngines();
      };
    }, [videoId, format]);

    useImperativeHandle(
      ref,
      () => ({
        seekTo: (seconds: number) => {
          const v = videoRef.current;
          if (!v) return;
          v.currentTime = Math.max(0, Math.min(seconds, v.duration || seconds));
          if (v.paused) {
            void v.play().catch(() => {});
          }
        },
        refreshStreamInPlace: async (simulateExpired = true) => {
          await loadStream({ simulateExpired, preserveTime: true });
        },
      }),
      [loadStream]
    );

    useEffect(() => {
      const v = videoRef.current;
      if (!v) return;

      const onPlay = () => setIsPlaying(true);
      const onPause = () => setIsPlaying(false);
      const onWaiting = () => setIsBuffering(true);
      const onPlaying = () => setIsBuffering(false);
      const onLoadedMetadata = () => {
        setDuration(Number.isFinite(v.duration) ? v.duration : 0);
      };
      const onTimeUpdate = () => {
        setCurrentTime(v.currentTime || 0);
        setDuration(Number.isFinite(v.duration) ? v.duration : 0);
        if (v.buffered.length > 0 && v.duration > 0) {
          const end = v.buffered.end(v.buffered.length - 1);
          setBufferedPct(Math.min(100, (end / v.duration) * 100));
        }
      };

      v.addEventListener("play", onPlay);
      v.addEventListener("pause", onPause);
      v.addEventListener("waiting", onWaiting);
      v.addEventListener("playing", onPlaying);
      v.addEventListener("loadedmetadata", onLoadedMetadata);
      v.addEventListener("timeupdate", onTimeUpdate);

      return () => {
        v.removeEventListener("play", onPlay);
        v.removeEventListener("pause", onPause);
        v.removeEventListener("waiting", onWaiting);
        v.removeEventListener("playing", onPlaying);
        v.removeEventListener("loadedmetadata", onLoadedMetadata);
        v.removeEventListener("timeupdate", onTimeUpdate);
      };
    }, []);

    useEffect(() => {
      const onFsChange = () => {
        setIsFullscreen(Boolean(document.fullscreenElement));
      };
      document.addEventListener("fullscreenchange", onFsChange);
      return () => document.removeEventListener("fullscreenchange", onFsChange);
    }, []);

    const togglePlay = () => {
      const v = videoRef.current;
      if (!v) return;
      if (v.paused) {
        void v.play().catch(() => {});
      } else {
        v.pause();
      }
    };

    const seekBy = (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      const target = Math.max(0, Math.min((v.currentTime || 0) + delta, v.duration || 12));
      v.currentTime = target;
    };

    const toggleMute = () => {
      const v = videoRef.current;
      if (!v) return;
      v.muted = !v.muted;
      setIsMuted(v.muted);
    };

    const handleRateChange = (rate: number) => {
      const v = videoRef.current;
      if (v) v.playbackRate = rate;
      setPlaybackRate(rate);
    };

    const handleQualityChange = (id: string) => {
      setActiveQuality(id);
      if (shakaRef.current) {
        if (id === "auto") {
          shakaRef.current.configure({ abr: { enabled: true } });
        } else {
          const tracks = shakaRef.current.getVariantTracks?.() || [];
          const match = tracks.find((t: any) => String(t.id) === id);
          if (match) {
            shakaRef.current.configure({ abr: { enabled: false } });
            shakaRef.current.selectVariantTrack(match, true);
          }
        }
      } else if (hlsRef.current) {
        hlsRef.current.currentLevel = id === "auto" ? -1 : Number(id);
      }
      setSettingsOpen(false);
    };

    const togglePip = async () => {
      const v = videoRef.current;
      if (!v || !document.pictureInPictureEnabled) return;
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
        } else {
          await v.requestPictureInPicture();
        }
      } catch {}
    };

    const toggleFullscreen = async () => {
      const el = containerRef.current;
      if (!el) return;
      try {
        if (document.fullscreenElement) {
          await document.exitFullscreen();
        } else {
          await el.requestFullscreen();
        }
      } catch {}
    };

    const playedPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

    return (
      <div
        ref={containerRef}
        className="relative w-full aspect-video bg-slate-950 rounded-xl overflow-hidden border border-slate-800 select-none group"
      >
        <video
          ref={videoRef}
          playsInline
          onClick={togglePlay}
          className="w-full h-full object-contain bg-black cursor-pointer"
        />

        {(isBuffering || statusBanner) && !errorMsg && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-black/55 backdrop-blur-[1px] gap-2.5">
            <div className="w-8 h-8 rounded-full border-2 border-sky-400/30 border-t-sky-400 animate-spin" />
            {statusBanner && (
              <span className="text-xs font-medium text-slate-100 bg-slate-900/90 px-3 py-1.5 rounded-md border border-slate-700">
                {statusBanner}
              </span>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 p-6 text-center gap-3">
            <p className="text-sm font-semibold text-red-400">{errorMsg}</p>
            <button
              type="button"
              onClick={() => void loadStream({ preserveTime: true })}
              className="px-4 py-2 text-xs font-semibold rounded-lg bg-sky-600 hover:bg-sky-500 text-white transition-colors"
            >
              Retry In Place
            </button>
          </div>
        )}

        {/* Settings Popover */}
        {settingsOpen && (
          <div className="absolute right-4 bottom-16 z-30 w-56 rounded-lg bg-slate-900/95 border border-slate-700 p-3 text-slate-100 shadow-xl backdrop-blur-md">
            <div className="text-xs font-semibold text-slate-300 mb-2">Playback Speed</div>
            <div className="grid grid-cols-4 gap-1 mb-3">
              {[0.75, 1, 1.5, 2].map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => handleRateChange(r)}
                  className={`py-1 text-xs font-mono rounded transition-colors ${
                    playbackRate === r
                      ? "bg-sky-600 text-white"
                      : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                  }`}
                >
                  {r}x
                </button>
              ))}
            </div>

            <div className="text-xs font-semibold text-slate-300 mb-2">Quality</div>
            <div className="flex flex-col gap-1 max-h-32 overflow-y-auto">
              <button
                type="button"
                onClick={() => handleQualityChange("auto")}
                className={`text-left px-2.5 py-1.5 text-xs rounded transition-colors ${
                  activeQuality === "auto"
                    ? "bg-sky-600 text-white font-semibold"
                    : "bg-slate-800/80 text-slate-300 hover:bg-slate-700"
                }`}
              >
                Auto (Adaptive Bitrate)
              </button>
              {qualities.map((q) => (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => handleQualityChange(q.id)}
                  className={`text-left px-2.5 py-1.5 text-xs rounded transition-colors ${
                    activeQuality === q.id
                      ? "bg-sky-600 text-white font-semibold"
                      : "bg-slate-800/80 text-slate-300 hover:bg-slate-700"
                  }`}
                >
                  {q.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Measured Contrast Scrim Control Bar */}
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-4 pt-8 pb-3 flex flex-col gap-2">
          {/* Interactive Progress Track */}
          <div
            role="slider"
            aria-label="Seek timeline"
            aria-valuemin={0}
            aria-valuemax={Math.max(duration, 1)}
            aria-valuenow={currentTime}
            tabIndex={0}
            onClick={(e) => {
              const v = videoRef.current;
              if (!v || !duration) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
              v.currentTime = pct * duration;
            }}
            className="relative h-4 flex items-center cursor-pointer group/track"
          >
            <div className="w-full h-1 group-hover/track:h-1.5 transition-all rounded-full bg-white/25 overflow-hidden relative">
              <div
                className="absolute inset-y-0 left-0 bg-white/35"
                style={{ width: `${bufferedPct}%` }}
              />
              <div
                className="absolute inset-y-0 left-0 bg-sky-500"
                style={{ width: `${playedPct}%` }}
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-white">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? "Pause video" : "Play video"}
                className="w-10 h-10 rounded-lg inline-flex items-center justify-center hover:bg-white/15 transition-colors"
              >
                {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              </button>

              <button
                type="button"
                onClick={() => seekBy(-5)}
                aria-label="Seek backward 5 seconds"
                className="w-10 h-10 rounded-lg inline-flex items-center justify-center hover:bg-white/15 transition-colors"
              >
                <RotateCcw className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={() => seekBy(5)}
                aria-label="Seek forward 5 seconds"
                className="w-10 h-10 rounded-lg inline-flex items-center justify-center hover:bg-white/15 transition-colors"
              >
                <RotateCw className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={toggleMute}
                aria-label={isMuted ? "Unmute audio" : "Mute audio"}
                className="w-10 h-10 rounded-lg inline-flex items-center justify-center hover:bg-white/15 transition-colors"
              >
                {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>

              <span className="ml-1 text-xs font-mono tabular-nums text-slate-200 whitespace-nowrap">
                {formatClock(currentTime)} / {formatClock(duration)}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSettingsOpen((o) => !o)}
                aria-label="Player settings"
                className="px-2.5 h-10 rounded-lg inline-flex items-center gap-1.5 text-xs font-mono hover:bg-white/15 transition-colors whitespace-nowrap"
              >
                <Settings className="w-4 h-4" />
                <span>{playbackRate}x</span>
              </button>

              <button
                type="button"
                onClick={() => void togglePip()}
                aria-label="Picture in Picture"
                className="w-10 h-10 rounded-lg inline-flex items-center justify-center hover:bg-white/15 transition-colors"
              >
                <PictureInPicture2 className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={() => void toggleFullscreen()}
                aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
                className="w-10 h-10 rounded-lg inline-flex items-center justify-center hover:bg-white/15 transition-colors"
              >
                {isFullscreen ? (
                  <Minimize2 className="w-4 h-4" />
                ) : (
                  <Maximize2 className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
);
