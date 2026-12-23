import { useMemo, useState, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { usePageMeta, breadcrumbSchema } from "@/hooks/usePageMeta";
import {
  useTopicContents,
  useAllTopicContents,
  useBatchDetails,
  useTopics,
  useDppList,
  getPdfUrl,
  isValidPdfUrl,
  ContentType,
  ContentItem,
  DppQuizItem,
  Topic as TopicType,
} from "@/hooks/usePWApi";
import { Layout } from "@/components/layout";
import { SITE_FAVICON_URL } from "@/components/lazy-image";
import { PdfViewerModal } from "@/components/PdfViewerModal";
import { Link, useParams, useLocation } from "wouter";
import { motion, AnimatePresence } from "framer-motion";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  AlertCircle,
  Play,
  FileText,
  BookOpen,
  ExternalLink,
  CheckCircle2,
  Loader2,
  ListChecks,
  HelpCircle,
  Trophy,
  Timer,
} from "lucide-react";
import { useCompletedItems } from "@/hooks/useCompletedItems";
import { useToast } from "@/hooks/use-toast";
import { PW_API } from "@/lib/pwApiStore";
import { apiUrl } from "@/lib/apiUrl";
import { useVerifiedAccess } from "@/hooks/useAdmin";
import { addStudyXp } from "@/hooks/useStudyXp";

type TabKey = ContentType | "DppQuiz";

const TABS: { key: TabKey; label: string }[] = [
  { key: "videos", label: "Lectures" },
  { key: "notes", label: "Notes" },
  { key: "DppNotes", label: "DPP Notes" },
  { key: "DppQuiz", label: "DPP Quiz" },
];

function getVideoThumb(vid: any): string | null {
  if (!vid) return null;
  if (vid.image) return vid.image;
  const imageId = vid.imageId;
  if (!imageId) return null;
  if (typeof imageId === "string") return imageId;
  if (imageId.baseUrl && imageId.key) return `${imageId.baseUrl}${imageId.key}`;
  return null;
}

const prefetchedLectureKeys = new Set<string>();

function prefetchLectureStream(
  batchId: string,
  subjectId: string,
  childId: string,
  title?: string,
) {
  if (!batchId || !childId) return;
  const key = `${batchId}:${subjectId}:${childId}`;
  if (prefetchedLectureKeys.has(key)) return;
  prefetchedLectureKeys.add(key);

  const qs = new URLSearchParams({
    batchId,
    subjectId: subjectId || "",
    childId,
    lectureId: childId,
    scheduleId: childId,
  });
  if (title) qs.set("title", title);
  fetch(apiUrl(`/prefetch-stream?${qs.toString()}`), {
    method: "POST",
    keepalive: true,
  }).catch(() => {});
}

interface NoteItemProps {
  batchId: string;
  subjectId: string;
  content: ContentItem;
  contentType: ContentType;
  baseIndex: number;
  onOpenPdf: (url: string, title: string) => void;
}

interface ExtractedPdf {
  title: string;
  url: string | null;
  homeworkId?: string;
  pdfId: string;
  attachmentId?: string;
}

function getPdfsFromContent(content: any, isDpp: boolean): ExtractedPdf[] {
  const baseTitle = content.name ?? content.topic ?? (isDpp ? "DPP Sheet" : "Study Notes");
  const candidates: (ExtractedPdf & { priority: number })[] = [];

  const extractAttachments = (
    atts: any[],
    title: string,
    hwId: string | undefined,
    priority: number,
  ) => {
    if (!atts || atts.length === 0) return false;
    let found = false;
    atts.forEach((att: any) => {
      let url: string | null = getPdfUrl(att);
      let p = priority;
      if (url) {
        if (!url.includes(".pdf") && !url.includes(".doc")) {
          p -= 50;
        }
      } else {
        url = null;
        p -= 10;
      }
      candidates.push({
        title,
        url,
        homeworkId: hwId,
        pdfId: content._id,
        attachmentId: att?._id,
        priority: p,
      });
      found = true;
    });
    return found;
  };

  if (content.homeworkIds && content.homeworkIds.length > 0) {
    content.homeworkIds.forEach((hw: any) => {
      const hwTitle = hw.topic ?? hw.note ?? hw.slug ?? baseTitle;
      const found = extractAttachments(hw.attachmentIds, hwTitle, hw._id, 30);
      if (!found) {
        candidates.push({
          title: hwTitle,
          url: null,
          homeworkId: hw._id,
          pdfId: content._id,
          priority: 25,
        });
      }
    });
  }

  if (content.attachmentIds && content.attachmentIds.length > 0) {
    extractAttachments(content.attachmentIds, baseTitle, undefined, 20);
  }

  if (content.urls && content.urls.length > 0) {
    content.urls.forEach((u: any) => {
      candidates.push({
        title: u.name ?? baseTitle,
        url: u.url,
        pdfId: content._id,
        priority: 10,
      });
    });
  }

  let bestCandidates = candidates;
  if (candidates.length > 0) {
    const withUrls = candidates.filter((c) => !!c.url);
    if (withUrls.length > 0) {
      const maxPriority = Math.max(...withUrls.map((c) => c.priority));
      bestCandidates = withUrls.filter((c) => c.priority === maxPriority);
    } else {
      const maxPriority = Math.max(...candidates.map((c) => c.priority));
      bestCandidates = candidates.filter((c) => c.priority === maxPriority);
    }
  }

  const rows: ExtractedPdf[] = bestCandidates.map((c) => ({
    title: c.title,
    url: c.url,
    homeworkId: c.homeworkId,
    pdfId: c.pdfId,
    attachmentId: c.attachmentId,
  }));

  if (rows.length === 0) {
    rows.push({ title: baseTitle, url: null, pdfId: content._id });
  }

  return rows;
}

async function resolveSchedulePdfUrl(
  batchId: string,
  subjectId: string,
  contentId: string,
  homeworkId: string | undefined,
  attachmentId: string | undefined,
  isDpp: boolean,
  index: number,
  fallbackUrl: string,
): Promise<string> {
  let finalUrl = isValidPdfUrl(fallbackUrl) ? fallbackUrl : "";

  if (!finalUrl) {
    try {
      const qs = new URLSearchParams({
        BatchId: batchId,
        SubjectId: subjectId,
        PdfId: contentId,
        HomeworkId: homeworkId || "",
      });
      if (attachmentId) qs.set("AttachmentId", attachmentId);
      const res = await fetch(apiUrl(`/GetPdf?${qs.toString()}`), {
        signal: AbortSignal.timeout(9000),
      });
      if (res.ok) {
        const json = await res.json();
        const d = json.data;
        const candidate =
          d?.fullUrl ||
          (d?.key && d.key !== "undefined" && d.key !== "null"
            ? (d.baseUrl || "https://static.pw.live/") + d.key
            : "");
        if (isValidPdfUrl(candidate)) {
          finalUrl = candidate;
        }
      }
    } catch (err) {
      console.warn("GetPdf resolution error:", err);
    }
  }

  if (!finalUrl) {
    try {
      const res = await fetch(
        `${PW_API}/v1/batches/${batchId}/subject/${subjectId}/schedule/${contentId}/schedule-details`,
        { signal: AbortSignal.timeout(7000) },
      );
      if (res.ok) {
        const json = await res.json();
        const schedData = json.data;

        const urls: string[] = [];
        let matchedById = "";
        const extractAtts = (atts: any[], hwId?: string) => {
          if (!atts) return;
          atts.forEach((att) => {
            const u = getPdfUrl(att);
            if (u && isValidPdfUrl(u)) {
              urls.push(u);
              if (
                !matchedById &&
                ((attachmentId && att?._id === attachmentId) ||
                  (homeworkId && (hwId === homeworkId || att?._id === homeworkId)))
              ) {
                matchedById = u;
              }
            }
          });
        };

        if (isDpp) {
          if (schedData?.dpp?.homeworkIds) {
            schedData.dpp.homeworkIds.forEach((hw: any) => extractAtts(hw.attachmentIds, hw?._id));
          } else if (schedData?.homeworkIds) {
            schedData.homeworkIds.forEach((hw: any) => extractAtts(hw.attachmentIds, hw?._id));
          }
        } else {
          if (schedData?.homeworkIds) {
            schedData.homeworkIds.forEach((hw: any) => extractAtts(hw.attachmentIds, hw?._id));
          }
          if (schedData?.attachmentIds) {
            extractAtts(schedData.attachmentIds);
          }
        }
        if (schedData?.urls) {
          schedData.urls.forEach((u: any) => {
            if (u?.url && isValidPdfUrl(u.url)) urls.push(u.url);
          });
        }

        if (matchedById) {
          finalUrl = matchedById;
        } else if (urls[index]) {
          finalUrl = urls[index];
        } else if (urls.length > 0 && !finalUrl) {
          finalUrl = urls[0];
        }
      }
    } catch (err) {
      console.warn("Failed to fetch schedule-details", err);
    }
  }

  return finalUrl;
}

function OpenPdfButton({
  batchId,
  subjectId,
  contentId,
  homeworkId,
  attachmentId,
  title,
  isDpp,
  index,
  fallbackUrl,
  onOpenPdf,
}: {
  batchId: string;
  subjectId: string;
  contentId: string;
  homeworkId?: string;
  attachmentId?: string;
  title: string;
  isDpp: boolean;
  index: number;
  fallbackUrl: string;
  onOpenPdf: (url: string, docTitle: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const { toast } = useToast();
  const { ensureAccessOrRedirect } = useVerifiedAccess();

  const handleOpen = async () => {
    if (!ensureAccessOrRedirect()) return;

    setLoading(true);
    try {
      const finalUrl = await resolveSchedulePdfUrl(
        batchId,
        subjectId,
        contentId,
        homeworkId,
        attachmentId,
        isDpp,
        index,
        fallbackUrl,
      );

      if (finalUrl && isValidPdfUrl(finalUrl)) {
        addStudyXp(1);
        onOpenPdf(finalUrl, title);
      } else {
        toast({
          title: "Document Not Found",
          description: "This DPP or Notes PDF is not available on the server yet.",
          variant: "destructive",
        });
      }
    } catch (err) {
      console.error(err);
      toast({
        title: "Error",
        description: "Unable to open this PDF document.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <Button
      variant="outline"
      className="flex items-center gap-1.5 rounded-full cursor-pointer touch-manipulation"
      onClick={handleOpen}
      disabled={loading}
    >
      {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ExternalLink className="w-4 h-4" />}
      Open
    </Button>
  );
}

function NoteItem({ batchId, subjectId, content, contentType, baseIndex, onOpenPdf }: NoteItemProps) {
  const { toggle, isCompleted } = useCompletedItems();
  const isDpp = contentType === "DppNotes";

  const pdfs = useMemo(() => getPdfsFromContent(content, isDpp), [content, isDpp]);

  const dppItemId = (i: number) => `${content._id}-${i}`;

  return (
    <>
      {pdfs.map(({ title, url, homeworkId, attachmentId }, i) => {
        const itemId = dppItemId(i);
        const done = contentType === "DppNotes" && isCompleted(itemId);
        return (
          <motion.div
            key={url ?? `${content._id}-${homeworkId ?? i}`}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, delay: Math.min((baseIndex + i) * 0.03, 0.25) }}
            className={`flex items-center gap-3.5 sm:gap-4 p-3.5 sm:p-4 bg-card rounded-[18px] border transition-all ${
              done
                ? "border-green-500/40 bg-green-500/5"
                : "border-border/80 hover:border-primary/70"
            }`}
            data-testid={`card-note-${content._id}-${i}`}
          >
            <div
              className={`w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0 border ${
                done
                  ? "bg-green-500/15 border-green-500/30 text-green-500"
                  : "bg-secondary border-border/50 text-primary"
              }`}
            >
              {done ? (
                <CheckCircle2 className="w-5 h-5" />
              ) : contentType === "DppNotes" ? (
                <BookOpen className="w-5 h-5" />
              ) : (
                <FileText className="w-5 h-5" />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <p
                className={`font-display font-semibold text-sm sm:text-[15.5px] truncate ${
                  done ? "line-through text-muted-foreground" : "text-foreground"
                }`}
              >
                {title}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {done ? "Completed" : "PDF Document"}
              </p>
            </div>
            <div className="flex items-center gap-2 flex-shrink-0">
              {contentType === "DppNotes" && (
                <button
                  onClick={() => toggle({ id: itemId, type: "dpp", batchId, title })}
                  title={done ? "Mark as incomplete" : "Mark as done"}
                  className={`w-8 h-8 rounded-full flex items-center justify-center border transition-all touch-manipulation ${
                    done
                      ? "bg-green-500/15 border-green-500/40 text-green-500 hover:bg-green-500/25"
                      : "border-border/60 text-muted-foreground hover:border-green-500/50 hover:text-green-500 hover:bg-green-500/10"
                  }`}
                >
                  <CheckCircle2 className="w-4 h-4" />
                </button>
              )}
              <OpenPdfButton
                batchId={batchId}
                subjectId={subjectId}
                contentId={content._id}
                homeworkId={homeworkId}
                attachmentId={attachmentId}
                title={title}
                isDpp={isDpp}
                index={i}
                fallbackUrl={url || ""}
                onOpenPdf={onOpenPdf}
              />
            </div>
          </motion.div>
        );
      })}
    </>
  );
}

const MAX_NOTE_PAGES = 50;

interface TabContentProps {
  batchId: string;
  subjectId: string;
  topicId: string;
  contentType: ContentType;
}

/* ── Notes: sequential page-walker (no Download All one-click zip) ── */
function NotesTabContent({
  batchId,
  subjectId,
  topicId,
  contentType,
  onOpenPdf,
}: TabContentProps & { onOpenPdf: (url: string, title: string) => void }) {
  const [fetchPage, setFetchPage] = useState(1);
  const [allItems, setAllItems] = useState<ContentItem[]>([]);
  const [done, setDone] = useState(false);
  const seenIds = useRef<Set<string>>(new Set());

  useEffect(() => {
    setFetchPage(1);
    setAllItems([]);
    setDone(false);
    seenIds.current = new Set();
  }, [batchId, subjectId, topicId, contentType]);

  const { data, isLoading, isError, refetch } = useTopicContents(
    batchId,
    subjectId,
    topicId,
    contentType,
    fetchPage,
  );

  useEffect(() => {
    if (!data) return;
    const incoming = Array.isArray(data.data) ? data.data : [];

    const fresh = incoming.filter((item) => item && !seenIds.current.has(item._id));
    fresh.forEach((item) => seenIds.current.add(item._id));

    if (fresh.length > 0) {
      setAllItems((prev) => [...prev, ...fresh]);
      if (fetchPage < MAX_NOTE_PAGES) {
        setFetchPage((p) => p + 1);
      } else {
        setDone(true);
      }
    } else {
      setDone(true);
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const isFetchingMore = !done && (isLoading || fetchPage > 1);

  if (isLoading && allItems.length === 0) {
    return (
      <div className="mt-4 space-y-3">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-[74px] w-full rounded-[18px]" />
        ))}
      </div>
    );
  }

  if (isError && allItems.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 gap-4 text-center">
        <AlertCircle className="w-10 h-10 text-destructive" />
        <p className="text-muted-foreground">Failed to load content.</p>
        <Button onClick={() => refetch()} variant="outline" size="sm">
          Retry
        </Button>
      </div>
    );
  }

  if (done && allItems.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground bg-card rounded-[18px] border border-border/60 mt-4">
        <FileText className="w-12 h-12 mb-4 opacity-30" />
        <p className="text-base font-medium">
          No {contentType === "DppNotes" ? "DPP Notes" : "Notes"} available for this topic.
        </p>
      </div>
    );
  }

  return (
    <div className="mt-4 flex flex-col gap-3">
      {allItems.map((content, index) => (
        <NoteItem
          key={content._id}
          batchId={batchId}
          subjectId={subjectId}
          content={content}
          contentType={contentType}
          baseIndex={index}
          onOpenPdf={onOpenPdf}
        />
      ))}
      {isFetchingMore && (
        <div className="flex items-center gap-3 py-3 text-sm text-muted-foreground">
          <div className="w-4 h-4 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
          Loading more…
        </div>
      )}
    </div>
  );
}

/* ── Lecture card matching Photo 3 (thumbnail left, title/meta middle, NOTES & DPP right) ── */
function LectureRowCard({
  content,
  index,
  batchId,
  subjectId,
  topicId,
  onSwitchTab,
  onOpenPdf,
}: {
  content: ContentItem;
  index: number;
  batchId: string;
  subjectId: string;
  topicId: string;
  onSwitchTab: (tab: TabKey) => void;
  onOpenPdf: (url: string, title: string) => void;
}) {
  const { toggle, isCompleted } = useCompletedItems();
  const { ensureAccessOrRedirect } = useVerifiedAccess();
  const { toast } = useToast();
  const [loadingKind, setLoadingKind] = useState<"notes" | "dpp" | null>(null);

  const vid = content.videoDetails;
  const thumb = getVideoThumb(vid);
  const dur = vid?.duration ? String(vid.duration) : "";
  const title = vid?.name ?? content.topic ?? "Lecture Video";
  const videoTypeParam = (vid as any)?.videoType || (vid as any)?.urlType || (content as any)?.urlType || "";
  const watchUrl = `/watch?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subjectId)}&childId=${encodeURIComponent(content._id)}&title=${encodeURIComponent(title)}${thumb ? `&poster=${encodeURIComponent(thumb)}` : ""}${videoTypeParam ? `&videoType=${encodeURIComponent(String(videoTypeParam))}` : ""}`;
  const done = isCompleted(content._id);

  let resumeTime = 0;
  let resumePct = 0;
  try {
    const raw = localStorage.getItem(`pw-resume-${content._id}`);
    if (raw) {
      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw);
        resumeTime = Number(parsed?.time) || 0;
        const d = Number(parsed?.duration) || 0;
        if (d > 0 && resumeTime > 5) resumePct = Math.min(100, Math.round((resumeTime / d) * 100));
      } else {
        resumeTime = parseFloat(raw) || 0;
      }
    }
  } catch {}
  const resumeLabel =
    resumeTime > 5
      ? `${Math.floor(resumeTime / 60)}:${String(Math.floor(resumeTime % 60)).padStart(2, "0")}`
      : "";

  const handleQuickPdf = async (kind: "notes" | "dpp") => {
    if (!ensureAccessOrRedirect()) return;
    if (loadingKind) return;

    setLoadingKind(kind);
    try {
      const pdfs = getPdfsFromContent(content, kind === "dpp");
      const first = pdfs[0];
      const finalUrl = await resolveSchedulePdfUrl(
        batchId,
        subjectId,
        content._id,
        first?.homeworkId,
        first?.attachmentId,
        kind === "dpp",
        0,
        first?.url || "",
      );

      if (finalUrl && isValidPdfUrl(finalUrl)) {
        addStudyXp(1);
        onOpenPdf(finalUrl, first?.title || `${title} - ${kind === "dpp" ? "DPP" : "Notes"}`);
      } else {
        toast({
          title: kind === "dpp" ? "DPP Not Available" : "Notes Not Available",
          description: `Opening ${kind === "dpp" ? "DPP Notes" : "Notes"} tab to check all documents.`,
        });
        onSwitchTab(kind === "dpp" ? "DppNotes" : "notes");
      }
    } catch {
      onSwitchTab(kind === "dpp" ? "DppNotes" : "notes");
    } finally {
      setLoadingKind(null);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, delay: Math.min(index * 0.025, 0.25) }}
      onMouseEnter={() => prefetchLectureStream(batchId, subjectId, content._id, title)}
      onPointerDown={() => prefetchLectureStream(batchId, subjectId, content._id, title)}
      onFocus={() => prefetchLectureStream(batchId, subjectId, content._id, title)}
      className={`group flex items-center gap-3 sm:gap-4 p-3 sm:p-4 rounded-[18px] bg-card border transition-all duration-150 ${
        done
          ? "border-green-500/40"
          : "border-border/80 hover:border-primary/70"
      }`}
      data-testid={`card-video-${content._id}`}
    >
      {/* Left: Small video thumbnail with center accent play button */}
      <Link
        href={watchUrl}
        onClick={() => addStudyXp(2)}
        className="relative w-28 sm:w-36 aspect-video rounded-xl overflow-hidden flex-shrink-0 bg-secondary block"
      >
        <div className="w-full h-full bg-gradient-to-br from-[#17131d] to-[#09090d] flex items-center justify-center">
          {thumb ? (
            <img
              src={thumb}
              alt={title}
              loading="lazy"
              referrerPolicy="no-referrer"
              className={`w-full h-full object-cover transition-transform duration-300 group-hover:scale-105 ${
                done ? "opacity-60" : ""
              }`}
              onError={(e) => {
                const img = e.currentTarget;
                if (img.dataset.fallbackApplied) return;
                img.dataset.fallbackApplied = "1";
                img.src = SITE_FAVICON_URL;
                img.className = `h-[72%] aspect-square rounded-full object-cover shadow-md ring-2 ring-white/25 ${done ? "opacity-60" : ""}`;
              }}
            />
          ) : (
            <img
              src={SITE_FAVICON_URL}
              alt={title}
              loading="lazy"
              className={`h-[72%] aspect-square rounded-full object-cover shadow-md ring-2 ring-white/25 ${done ? "opacity-60" : ""}`}
            />
          )}
        </div>

        <div className="absolute inset-0 bg-black/20 group-hover:bg-black/10 transition-colors flex items-center justify-center">
          <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-full bg-primary text-primary-foreground flex items-center justify-center shadow-lg group-hover:scale-105 transition-transform">
            <Play className="w-4 h-4 sm:w-5 sm:h-5 fill-current ml-0.5" />
          </div>
        </div>

        {(done || resumePct > 0) && (
          <div className="absolute bottom-0 inset-x-0 h-1 bg-black/40">
            <div
              className={`h-full transition-all ${done ? "bg-green-500" : "bg-primary"}`}
              style={{ width: `${done ? 100 : resumePct}%` }}
            />
          </div>
        )}
      </Link>

      {/* Middle: Lecture number + duration + title */}
      <Link
        href={watchUrl}
        onClick={() => addStudyXp(2)}
        className="flex-1 min-w-0 block no-underline text-inherit"
      >
        <div className="flex items-center gap-2 sm:gap-2.5 flex-wrap">
          <span className="text-[11px] sm:text-xs font-medium uppercase tracking-wider text-muted-foreground tabular-nums">
            LECTURE {index + 1}
          </span>
          {dur && (
            <span className="text-[11px] sm:text-xs font-semibold font-mono text-primary tabular-nums">
              {dur}
            </span>
          )}
          {!done && resumeLabel && (
            <span className="text-[11px] text-muted-foreground tabular-nums">
              · {resumeLabel}
            </span>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              toggle({ id: content._id, type: "video", batchId, subjectId, topicId, title });
            }}
            title={done ? "Completed" : "Mark done"}
            aria-label={done ? "Mark lecture incomplete" : "Mark lecture done"}
            className={`inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer ${
              done
                ? "text-green-500"
                : "text-muted-foreground/70 hover:text-green-500"
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            {done && <span className="hidden sm:inline">Done</span>}
          </button>
        </div>

        <h3
          className={`font-display text-[14.5px] sm:text-[16px] font-semibold leading-snug mt-1 line-clamp-2 transition-colors ${
            done
              ? "text-muted-foreground line-through"
              : "text-foreground group-hover:text-primary"
          }`}
        >
          {title}
        </h3>
      </Link>

      {/* Right: Stacked NOTES and DPP pill buttons */}
      <div className="flex flex-col gap-1.5 flex-shrink-0">
        <button
          type="button"
          onClick={() => handleQuickPdf("notes")}
          disabled={loadingKind !== null}
          className="px-2.5 sm:px-3 py-1.5 rounded-full border border-border/90 bg-secondary/70 hover:border-primary/70 hover:text-primary text-[10.5px] sm:text-[11px] font-semibold uppercase tracking-wide inline-flex items-center justify-center gap-1.5 text-muted-foreground transition-colors whitespace-nowrap min-w-[74px] sm:min-w-[84px] cursor-pointer"
        >
          {loadingKind === "notes" ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : (
            <FileText className="w-3 h-3 flex-shrink-0" />
          )}
          NOTES
        </button>

        <button
          type="button"
          onClick={() => handleQuickPdf("dpp")}
          disabled={loadingKind !== null}
          className="px-2.5 sm:px-3 py-1.5 rounded-full border border-border/90 bg-secondary/70 hover:border-primary/70 hover:text-primary text-[10.5px] sm:text-[11px] font-semibold uppercase tracking-wide inline-flex items-center justify-center gap-1.5 text-muted-foreground transition-colors whitespace-nowrap min-w-[74px] sm:min-w-[84px] cursor-pointer"
        >
          {loadingKind === "dpp" ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : (
            <ListChecks className="w-3 h-3 flex-shrink-0" />
          )}
          DPP
        </button>
      </div>
    </motion.div>
  );
}

/* ── Videos ── */
function VideosTabContent({
  batchId,
  subjectId,
  topicId,
  contentType,
  onSwitchTab,
  onOpenPdf,
}: TabContentProps & {
  onSwitchTab: (tab: TabKey) => void;
  onOpenPdf: (url: string, title: string) => void;
}) {
  const { data, isLoading, isError, refetch } = useAllTopicContents(
    batchId,
    subjectId,
    topicId,
    contentType,
  );

  const items = useMemo(
    () => (Array.isArray(data?.data) ? data.data.filter(Boolean) : []),
    [data],
  );

  // Warm the first two lectures in the background so clicking Play starts within 5s
  useEffect(() => {
    if (items.length === 0) return;
    items.slice(0, 2).forEach((item) => {
      const title = item.videoDetails?.name ?? item.topic ?? "Lecture Video";
      prefetchLectureStream(batchId, subjectId, item._id, title);
    });
  }, [batchId, subjectId, items]);

  if (isLoading) {
    return (
      <div className="flex flex-col gap-3.5 mt-4">
        {Array.from({ length: 5 }).map((_, i) => (
          <div
            key={i}
            className="flex items-center gap-4 p-3.5 rounded-[18px] border border-border/70 bg-card"
          >
            <Skeleton className="w-28 sm:w-36 aspect-video rounded-xl flex-shrink-0" />
            <div className="flex-1 space-y-2 min-w-0">
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-2/3" />
            </div>
            <div className="flex flex-col gap-1.5 flex-shrink-0">
              <Skeleton className="h-7 w-20 rounded-full" />
              <Skeleton className="h-7 w-20 rounded-full" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (isError) {
    return (
      <div className="flex flex-col items-center justify-center py-16 gap-4 text-center">
        <AlertCircle className="w-10 h-10 text-destructive" />
        <p className="text-muted-foreground">Failed to load content.</p>
        <Button onClick={() => refetch()} variant="outline" size="sm">
          Retry
        </Button>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground bg-card rounded-[18px] border border-border/60 mt-4">
        <Play className="w-12 h-12 mb-4 opacity-30" />
        <p className="text-base font-medium">No lectures available for this topic.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3.5 mt-4">
      {items.map((content, index) => (
        <LectureRowCard
          key={content._id}
          content={content}
          index={index}
          batchId={batchId}
          subjectId={subjectId}
          topicId={topicId}
          onSwitchTab={onSwitchTab}
          onOpenPdf={onOpenPdf}
        />
      ))}
    </div>
  );
}

/* ── DPP Quiz tab ── */
function DppQuizTabContent({
  batchId,
  subjectId,
  topicId,
  cohortId = "",
}: {
  batchId: string;
  subjectId: string;
  topicId: string;
  cohortId?: string;
}) {
  const { data, isLoading, isError, refetch } = useDppList(batchId, subjectId, topicId);
  const { ensureAccessOrRedirect } = useVerifiedAccess();
  const [, setLocation] = useLocation();

  if (isLoading) {
    return (
      <div className="mt-4 flex flex-col gap-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-24 w-full rounded-[18px]" />
        ))}
      </div>
    );
  }

  if (isError) {
    return (
      <div className="flex flex-col items-center justify-center py-16 gap-4 text-center">
        <AlertCircle className="w-10 h-10 text-destructive" />
        <p className="text-muted-foreground">Failed to load DPP quizzes.</p>
        <Button onClick={() => refetch()} variant="outline" size="sm">
          Retry
        </Button>
      </div>
    );
  }

  const quizzes: DppQuizItem[] = Array.isArray(data?.data) ? data.data.filter(Boolean) : [];

  if (quizzes.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground bg-card rounded-[18px] border border-border/60 mt-4">
        <ListChecks className="w-12 h-12 mb-4 opacity-30" />
        <p className="text-base font-medium">No DPP quizzes available for this topic.</p>
      </div>
    );
  }

  const openQuiz = (item: DppQuizItem) => {
    if (!ensureAccessOrRedirect()) return;
    const details = item.dppQuizDetails;
    const test = details?.test;
    if (!test?._id) return;
    const realMappingId =
      details.testStudentMapping?._id && /^[a-f0-9]{24}$/i.test(details.testStudentMapping._id)
        ? details.testStudentMapping._id
        : "";
    const backUrl = `/batch/${batchId}/subject/${subjectId}/topic/${topicId}?tab=DppQuiz`;
    const params = new URLSearchParams({
      batchId,
      subjectId,
      topicId,
      scheduleId: details.scheduleId || item._id,
      testId: test._id,
      tag: details.tag || "Start",
      isFreeTest: String(Boolean(details.isFree)),
      title: test.name || "DPP Quiz",
      duration: String(test.maxDuration || 30),
      backUrl,
    });
    if (realMappingId) params.set("mappingId", realMappingId);
    if (cohortId) params.set("cohortId", cohortId);
    setLocation(`/dpp-quiz?${params.toString()}`);
  };

  return (
    <div className="mt-4 flex flex-col gap-3">
      {quizzes.map((item, idx) => {
        const details = item.dppQuizDetails;
        const test = details?.test;
        if (!test) return null;
        const statusText =
          details.testStudentMapping?.testActivityStatus || details.tag || "Start";

        return (
          <motion.div
            key={item._id}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, delay: Math.min(idx * 0.03, 0.25) }}
            className="flex items-center justify-between gap-4 p-4 rounded-[18px] bg-card border border-border/80 hover:border-primary/70 transition-all"
          >
            <div className="flex items-center gap-3.5 min-w-0 flex-1">
              <div className="w-11 h-11 rounded-xl bg-secondary border border-border/50 flex items-center justify-center flex-shrink-0 text-primary">
                <ListChecks className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="font-display text-[15px] sm:text-[16px] font-semibold text-foreground truncate">
                  {test.name}
                </h3>
                <div className="flex items-center gap-3.5 mt-1 text-xs text-muted-foreground tabular-nums flex-wrap">
                  <span className="inline-flex items-center gap-1">
                    <HelpCircle className="w-3.5 h-3.5" />
                    {test.totalQuestions} Qs
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Trophy className="w-3.5 h-3.5" />
                    {test.totalMarks} Marks
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Timer className="w-3.5 h-3.5" />
                    {test.maxDuration}m
                  </span>
                </div>
              </div>
            </div>

            <Button
              size="sm"
              onClick={() => openQuiz(item)}
              className="rounded-full px-4 flex-shrink-0 cursor-pointer"
            >
              {statusText === "Resume"
                ? "Resume"
                : statusText.toLowerCase().includes("complete") || details.isReattempted
                  ? "Reattempt"
                  : "Start Quiz"}
            </Button>
          </motion.div>
        );
      })}
    </div>
  );
}

export default function Topic() {
  const { batchId, subjectId, topicId } = useParams<{
    batchId: string;
    subjectId: string;
    topicId: string;
  }>();
  const sp = new URLSearchParams(window.location.search);
  const tabParam = sp.get("tab") as TabKey | null;
  const validTabKeys: TabKey[] = ["videos", "notes", "DppNotes", "DppQuiz"];
  const initialTab: TabKey = tabParam && validTabKeys.includes(tabParam) ? tabParam : "videos";
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab);
  const [activePdf, setActivePdf] = useState<{ url: string; title: string } | null>(null);
  const fromMix = sp.get("fromMix") ?? "";
  const safeDecode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const fromMixName = safeDecode(sp.get("fromMixName") ?? "");
  const fromMixSubject = safeDecode(sp.get("fromMixSubject") ?? "");

  const queryClient = useQueryClient();
  const { data: batchData } = useBatchDetails(batchId!);
  const { data: topicsData } = useTopics(batchId!, subjectId!, 1);
  const { data: videosData } = useAllTopicContents(batchId!, subjectId!, topicId!, "videos");

  const batchName = batchData?.data?.name || "Batch";
  const subjectObj = Array.isArray(batchData?.data?.subjects)
    ? batchData.data.subjects.find((s) => s._id === subjectId)
    : undefined;
  const baseSubjectName = fromMixSubject || subjectObj?.subject || "Subject";
  const teacherNames = Array.isArray(subjectObj?.teacherIds)
    ? subjectObj.teacherIds
        .filter(Boolean)
        .map((t) => `${t.firstName ?? ""} ${t.lastName ?? ""}`.trim())
        .filter(Boolean)
        .join(", ")
    : "";
  const subjectTitle =
    teacherNames && !/\bby\b/i.test(baseSubjectName)
      ? `${baseSubjectName} By ${teacherNames}`
      : baseSubjectName;

  const cachedTopicObj = (() => {
    const page1 = Array.isArray(topicsData?.data)
      ? topicsData.data.find((t) => t._id === topicId)
      : undefined;
    if (page1) return page1;
    const cachedPages = queryClient.getQueriesData<{ data?: TopicType[] }>({
      queryKey: ["topics", batchId, subjectId],
    });
    for (const [, val] of cachedPages) {
      const found = Array.isArray(val?.data)
        ? val.data.find((t) => t._id === topicId)
        : undefined;
      if (found) return found;
    }
    return undefined;
  })();
  const topicObj = cachedTopicObj;
  const topicName = topicObj?.name || "Topic";
  const loadedVideoCount = Array.isArray(videosData?.data) ? videosData.data.length : 0;
  const lectureCount = loadedVideoCount || topicObj?.videos || topicObj?.lectureVideos || 0;

  usePageMeta({
    title: `${topicName} — ${baseSubjectName} | Free PW Videos & Notes`,
    description: `Watch ${topicName} video lectures in ${baseSubjectName} (${batchName}) on YOUR STUDY. Open notes and DPP sheets.`,
    canonical: `/batch/${batchId}/subject/${subjectId}/topic/${topicId}`,
    schema: breadcrumbSchema([
      { label: "Home", href: "/" },
      { label: batchName, href: `/batch/${batchId}` },
      { label: baseSubjectName, href: `/batch/${batchId}/subject/${subjectId}` },
      { label: topicName },
    ]),
  });

  const subjectHref = fromMix
    ? `/batch/${batchId}/subject/${subjectId}?fromMix=${fromMix}&fromMixName=${encodeURIComponent(fromMixName)}&fromMixSubject=${encodeURIComponent(baseSubjectName)}`
    : `/batch/${batchId}/subject/${subjectId}`;

  const breadcrumbs = fromMix
    ? [
        { label: "Home", href: "/" },
        { label: "My Mix", href: "/my-mix" },
        { label: fromMixName || "Mix", href: `/my-mix/${fromMix}` },
        { label: baseSubjectName, href: subjectHref },
        { label: topicName },
      ]
    : [
        { label: "Home", href: "/" },
        { label: batchName, href: `/batch/${batchId}` },
        { label: baseSubjectName, href: `/batch/${batchId}/subject/${subjectId}` },
        { label: topicName },
      ];

  return (
    <Layout breadcrumbs={breadcrumbs}>
      {/* Editorial Serif Chapter Header matching Photo 3 */}
      <div className="mb-5">
        <h1 className="font-serif text-[28px] sm:text-[38px] font-normal leading-tight tracking-[-0.01em] text-foreground">
          {topicName}
        </h1>
        <p className="text-sm text-muted-foreground mt-1.5 tabular-nums">
          {lectureCount} {lectureCount === 1 ? "lecture" : "lectures"} · {subjectTitle}
        </p>
      </div>

      {/* Filter Pills Tab Row matching Photo 3 */}
      <div className="flex items-center gap-1.5 sm:gap-2 mb-5 overflow-x-auto pb-1">
        {TABS.map(({ key, label }) => {
          const active = activeTab === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => setActiveTab(key)}
              data-testid={`tab-${key}`}
              className={`px-4 sm:px-5 py-2 rounded-full text-sm transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                active
                  ? "bg-primary text-primary-foreground font-semibold shadow-sm"
                  : "text-muted-foreground hover:text-foreground hover:bg-secondary/70 font-medium"
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>

      <AnimatePresence mode="wait">
        <motion.div
          key={activeTab}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.15, ease: "easeOut" }}
        >
          {activeTab === "videos" ? (
            <VideosTabContent
              batchId={batchId!}
              subjectId={subjectId!}
              topicId={topicId!}
              contentType="videos"
              onSwitchTab={setActiveTab}
              onOpenPdf={(url, title) => setActivePdf({ url, title })}
            />
          ) : activeTab === "DppQuiz" ? (
            <DppQuizTabContent
              batchId={batchId!}
              subjectId={subjectId!}
              topicId={topicId!}
              cohortId={(batchData?.data as any)?.cohortId || ""}
            />
          ) : (
            <NotesTabContent
              batchId={batchId!}
              subjectId={subjectId!}
              topicId={topicId!}
              contentType={activeTab}
              onOpenPdf={(url, title) => setActivePdf({ url, title })}
            />
          )}
        </motion.div>
      </AnimatePresence>

      <PdfViewerModal
        open={Boolean(activePdf)}
        url={activePdf?.url || null}
        title={activePdf?.title}
        onClose={() => setActivePdf(null)}
      />
    </Layout>
  );
}
