import { useEffect, useState, useRef } from "react";
import { DrmPlayer, DrmPlayerRef } from "@/components/DrmPlayer";
import { AlternativeVideoPlayer } from "@/components/AlternativeVideoPlayer";
import { useScheduleDetails, getPdfUrl, isValidPdfUrl, resolvePdfUrl, useSlides } from "@/hooks/usePWApi";
import { addStudyXp } from "@/hooks/useStudyXp";
import { X, Repeat2 } from "lucide-react";

export default function Watch() {
  const [params, setParams] = useState({
    batchId: "",
    subjectId: "",
    videoId: "",
    videoType: "",
    topicId: "",
    backUrl: "",
  });
  const [showSlides, setShowSlides] = useState(false);
  const [resolvedAttUrls, setResolvedAttUrls] = useState<Record<string, string>>({});
  const [playerMode, setPlayerMode] = useState<"primary" | "alt">(() => {
    if (typeof window === "undefined") return "primary";
    const sp = new URLSearchParams(window.location.search);
    if (sp.get("player") === "alt") return "alt";
    try {
      return localStorage.getItem("ys_player_mode") === "alt" ? "alt" : "primary";
    } catch {
      return "primary";
    }
  });
  const playerRef = useRef<DrmPlayerRef>(null);

  const switchPlayerMode = (mode: "primary" | "alt") => {
    setPlayerMode(mode);
    try {
      localStorage.setItem("ys_player_mode", mode);
    } catch {
      // ignore storage errors
    }
  };

  useEffect(() => {
    // Parse URL params
    const searchParams = new URLSearchParams(window.location.search);
    const vId =
      searchParams.get("videoId") ||
      searchParams.get("childId") ||
      searchParams.get("scheduleId") ||
      searchParams.get("schId") ||
      searchParams.get("video_id") ||
      "";

    const rawSub =
      searchParams.get("subjectId") ||
      searchParams.get("subject_id") ||
      searchParams.get("subject_id_original") ||
      "";
    const cleanSub =
      rawSub.includes("[object") || rawSub.includes("%5Bobject") ? "" : rawSub;

    if (vId) {
      setParams({
        batchId: searchParams.get("batchId") || searchParams.get("batch_id") || "",
        subjectId: cleanSub,
        videoId: vId,
        videoType: searchParams.get("video_type") || searchParams.get("videoType") || "",
        topicId: searchParams.get("topicId") || searchParams.get("topic_id") || vId,
        backUrl: searchParams.get("backUrl") || "",
      });
    }
  }, []);

  const { data: scheduleData } = useScheduleDetails(
    params.batchId,
    params.subjectId,
    params.videoId
  );

  const { data: slidesData } = useSlides(
    params.batchId,
    params.subjectId,
    params.videoId
  );

  const schedData = scheduleData?.data;
  const rawSched = schedData as any;
  const resolvedSubjectId =
    params.subjectId ||
    rawSched?.batchSubjectId ||
    (typeof rawSched?.subjectId === "object"
      ? rawSched?.subjectId?._id
      : rawSched?.subjectId) ||
    rawSched?.subject?._id ||
    rawSched?.subject?.slug ||
    "";
  const sp = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
  const title = schedData?.topic || sp?.get("title") || "Lecture Video";
  const poster =
    (schedData as any)?.image ||
    (schedData as any)?.videoDetails?.image ||
    sp?.get("poster") ||
    "";

  useEffect(() => {
    if (params.videoId) addStudyXp(2);
  }, [params.videoId]);

  const hwList = schedData?.homeworkIds ?? [];
  useEffect(() => {
    if (!params.batchId || !params.videoId || hwList.length === 0) return;
    let cancelled = false;
    (async () => {
      for (const hw of hwList) {
        for (const att of hw.attachmentIds ?? []) {
          if (getPdfUrl(att)) continue;
          const keyId = att._id || hw._id;
          if (!keyId) continue;
          const resolved = await resolvePdfUrl(
            params.batchId,
            resolvedSubjectId,
            params.videoId,
            hw._id,
            att._id,
          );
          if (!cancelled && resolved && isValidPdfUrl(resolved)) {
            setResolvedAttUrls((prev) => ({ ...prev, [keyId]: resolved }));
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [params.batchId, params.videoId, resolvedSubjectId, hwList]);

  const attachments = hwList.flatMap((hw) =>
    (hw.attachmentIds ?? [])
      .map((att) => {
        const direct = getPdfUrl(att);
        const keyId = att._id || hw._id || "";
        const finalUrl = direct || (keyId ? resolvedAttUrls[keyId] || "" : "");
        return {
          name: att.name || hw.topic || "Attachment",
          url: finalUrl,
        };
      })
      .filter((a) => isValidPdfUrl(a.url))
  );

  const slides = slidesData?.data?.slides ?? [];

  const handleGoBack = () => {
    if (params.backUrl) {
      window.location.href = params.backUrl;
    } else if (params.batchId) {
      window.location.href = `/batch/${encodeURIComponent(params.batchId)}`;
    } else {
      window.history.back();
    }
  };

  if (!params.videoId) {
    return (
      <div className="fixed inset-0 bg-[#0a0a0f] text-white flex items-center justify-center p-6 text-center">
        <div className="space-y-3">
          <h2 className="text-xl font-bold">No lecture selected</h2>
          <p className="text-zinc-400 text-sm">Please select a video from the topic or batch page.</p>
          <button
            onClick={() => window.history.back()}
            className="px-4 py-2 bg-zinc-800 hover:bg-zinc-700 text-white rounded-lg text-sm font-medium transition-colors cursor-pointer"
          >
            Go Back
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 w-full h-[100dvh] bg-black flex overflow-hidden min-h-0 select-none">
      <div className="flex-1 relative h-full min-w-0 bg-black">
        {playerMode === "alt" ? (
          <AlternativeVideoPlayer
            batchId={params.batchId}
            subjectId={params.subjectId || resolvedSubjectId}
            childId={params.videoId}
            title={title}
            poster={poster}
            videoType={params.videoType}
            topicId={params.topicId}
            onBack={handleGoBack}
            onSwitchToPrimary={() => switchPlayerMode("primary")}
          />
        ) : (
          <>
            <DrmPlayer
              ref={playerRef}
              batchId={params.batchId}
              subjectId={params.subjectId || resolvedSubjectId}
              childId={params.videoId}
              title={title}
              poster={poster}
              videoType={params.videoType}
              topicId={params.topicId}
              attachments={attachments}
              slides={slides}
              onOpenSlides={() => setShowSlides(true)}
              onBack={handleGoBack}
            />
            <button
              type="button"
              onClick={() => switchPlayerMode("alt")}
              title="Switch to Alternative Player"
              className="fixed top-3 right-16 z-40 flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-black/65 hover:bg-black/85 border border-white/15 text-white text-xs font-medium backdrop-blur-md transition-colors cursor-pointer"
            >
              <Repeat2 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Alt Player</span>
            </button>
          </>
        )}
      </div>

      {/* ── Slides Drawer ──────────────────────────────────────── */}
      {showSlides && (
        <aside className="fixed inset-y-0 right-0 w-80 max-w-[85vw] sm:static sm:w-80 h-full bg-zinc-950 border-l border-zinc-800 flex flex-col shrink-0 z-50">
            <div className="flex items-center justify-between p-4 border-b border-zinc-800">
              <h3 className="text-white font-semibold text-sm">Slides Timeline</h3>
              <button
                onClick={() => setShowSlides(false)}
                className="text-zinc-400 hover:text-white transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              {slides.length === 0 ? (
                <p className="text-zinc-500 text-sm text-center py-4">No slides available.</p>
              ) : (
                slides.map((slide: any, idx: number) => {
                  const imgUrl = (slide.img?.baseUrl || "https://static.pw.live/") + (slide.img?.key || "");
                  const rawTs = slide.timeStamp ?? slide.timestamp ?? slide.time;
                  let tsSeconds: number | null = null;
                  if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs >= 0) {
                    tsSeconds = rawTs;
                  } else if (typeof rawTs === "string" && /^\d+(\.\d+)?$/.test(rawTs.trim())) {
                    tsSeconds = parseFloat(rawTs.trim());
                  }
                  const fmtTs = tsSeconds !== null
                    ? `${Math.floor(tsSeconds / 60)}:${String(Math.floor(tsSeconds % 60)).padStart(2, "0")}`
                    : null;
                  return (
                    <div
                      key={slide._id || idx}
                      onClick={() => {
                        if (tsSeconds !== null) {
                          playerRef.current?.seekTo(tsSeconds);
                        }
                      }}
                      className={`bg-zinc-900 rounded-xl overflow-hidden border border-zinc-800 relative group transition-all ${
                        tsSeconds !== null ? "cursor-pointer hover:border-violet-500/70 hover:ring-1 hover:ring-violet-500/40" : ""
                      }`}
                    >
                      <img
                        src={imgUrl}
                        alt={`Slide ${idx + 1}`}
                        className="w-full h-auto object-cover"
                        loading="lazy"
                      />
                      <div className="absolute top-2 left-2 bg-black/75 backdrop-blur-md text-white text-[11px] px-2 py-0.5 rounded font-medium flex items-center gap-1.5">
                        <span>Slide {idx + 1}</span>
                        {fmtTs && <span className="text-violet-300 font-mono">{fmtTs}</span>}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}
      </div>
    );
  }
