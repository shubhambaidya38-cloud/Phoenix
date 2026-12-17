import { useState, useEffect, useRef } from "react";
import { usePageMeta, breadcrumbSchema } from "@/hooks/usePageMeta";
import { useTopics, useBatchDetails, Topic } from "@/hooks/usePWApi";
import { useChapterOrder } from "@/hooks/useChapterOrder";
import { Layout } from "@/components/layout";
import { Link, useParams } from "wouter";
import { motion, AnimatePresence, Reorder, useDragControls } from "framer-motion";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  AlertCircle,
  FileText,
  PlayCircle,
  ChevronRight,
  Layers,
  Share2,
  Check,
  Search,
  X,
  GripVertical,
  ArrowUpDown,
  RotateCcw,
} from "lucide-react";

function ReorderItem({ topic, index }: { topic: Topic; index: number }) {
  const controls = useDragControls();
  const vCount = topic.videos || topic.lectureVideos || 0;
  const nCount = topic.notes || 0;
  const numStr = String(index + 1).padStart(2, "0");

  return (
    <Reorder.Item
      key={topic._id}
      value={topic}
      dragListener={false}
      dragControls={controls}
      className="list-none"
      whileDrag={{ scale: 1.02, boxShadow: "0 8px 32px rgba(0,0,0,0.35)", zIndex: 50 }}
    >
      <div className="flex items-center gap-3 bg-card border border-border/80 rounded-[18px] px-3 py-3.5 select-none">
        <div
          className="pl-1 py-2 text-muted-foreground flex-shrink-0 touch-none cursor-grab active:cursor-grabbing"
          onPointerDown={(e) => {
            e.preventDefault();
            controls.start(e);
          }}
        >
          <GripVertical className="w-5 h-5" />
        </div>
        <div className="w-11 h-11 rounded-xl bg-secondary border border-border/50 flex items-center justify-center flex-shrink-0 font-mono text-[13px] font-semibold text-muted-foreground tabular-nums">
          {numStr}
        </div>
        <div className="flex-1 min-w-0 pr-2">
          <p className="font-display text-[15px] sm:text-[16.5px] font-semibold leading-snug tracking-[-0.01em] text-foreground truncate">
            {topic.name}
          </p>
          <div className="flex items-center gap-3.5 mt-1 text-xs text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <PlayCircle className="w-3.5 h-3.5 text-muted-foreground/80" />
              {vCount} {vCount === 1 ? "lecture" : "lectures"}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-muted-foreground/80" />
              {nCount} {nCount === 1 ? "note" : "notes"}
            </span>
          </div>
        </div>
      </div>
    </Reorder.Item>
  );
}

const MAX_PAGES = 50;

function useAllTopics(batchId: string, subjectId: string) {
  const [fetchPage, setFetchPage] = useState(1);
  const [allTopics, setAllTopics] = useState<Topic[]>([]);
  const [done, setDone] = useState(false);
  const seenIds = useRef<Set<string>>(new Set());

  useEffect(() => {
    setFetchPage(1);
    setAllTopics([]);
    setDone(false);
    seenIds.current = new Set();
  }, [batchId, subjectId]);

  const { data, isLoading, isError, refetch } = useTopics(batchId, subjectId, fetchPage);

  useEffect(() => {
    if (!data) return;
    const incoming = Array.isArray(data.data) ? data.data : [];
    const fresh = incoming.filter((t) => t && !seenIds.current.has(t._id));
    fresh.forEach((t) => seenIds.current.add(t._id));

    if (fresh.length > 0) {
      setAllTopics((prev) => [...prev, ...fresh]);
      if (fetchPage < MAX_PAGES) {
        setFetchPage((p) => p + 1);
      } else {
        setDone(true);
      }
    } else {
      setDone(true);
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const isLoadingMore = !done && (isLoading || fetchPage > 1);

  return {
    allTopics,
    isLoading: isLoading && allTopics.length === 0,
    isLoadingMore,
    isError,
    done,
    refetch,
  };
}

export default function Subject() {
  const { batchId, subjectId } = useParams<{ batchId: string; subjectId: string }>();
  const [copied, setCopied] = useState(false);
  const [search, setSearch] = useState("");
  const [reorderMode, setReorderMode] = useState(false);

  const searchParams = new URLSearchParams(window.location.search);
  const fromMix = searchParams.get("fromMix") ?? "";
  const safeDecode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const fromMixName = safeDecode(searchParams.get("fromMixName") ?? "");

  const { data: batchData } = useBatchDetails(batchId!);
  const { allTopics, isLoading, isLoadingMore, isError, refetch } = useAllTopics(
    batchId!,
    subjectId!,
  );

  const batchName = batchData?.data?.name || "Batch";
  const subjectName =
    (Array.isArray(batchData?.data?.subjects)
      ? batchData.data.subjects.find((s) => s._id === subjectId)?.subject
      : undefined) || "Subject";

  usePageMeta({
    title: `${subjectName} — ${batchName} | Free PW Lectures`,
    description: `Browse all ${subjectName} chapters in ${batchName} on YOUR STUDY. Open video lectures, notes and DPP sheets.`,
    canonical: `/batch/${batchId}/subject/${subjectId}`,
    schema: breadcrumbSchema([
      { label: "Home", href: "/" },
      { label: batchName, href: `/batch/${batchId}` },
      { label: subjectName, href: `/batch/${batchId}/subject/${subjectId}` },
    ]),
  });

  const { orderedTopics, saveOrder, resetOrder, hasCustomOrder } = useChapterOrder(
    subjectId!,
    allTopics,
  );

  const displayTopics = reorderMode
    ? orderedTopics
    : search.trim()
      ? orderedTopics.filter((t) => {
          const text = (t.name ?? "").toLowerCase();
          const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
          return words.every((w) => text.includes(w));
        })
      : orderedTopics;

  const breadcrumbs = fromMix
    ? [
        { label: "Home", href: "/" },
        { label: "My Mix", href: "/my-mix" },
        { label: fromMixName || "Mix", href: `/my-mix/${fromMix}` },
        { label: subjectName },
      ]
    : [
        { label: "Home", href: "/" },
        { label: batchName, href: `/batch/${batchId}` },
        { label: subjectName },
      ];

  const topicHref = (topicId: string) => {
    const base = `/batch/${batchId}/subject/${subjectId}/topic/${topicId}`;
    return fromMix
      ? `${base}?fromMix=${fromMix}&fromMixName=${encodeURIComponent(fromMixName)}&fromMixSubject=${encodeURIComponent(subjectName)}`
      : base;
  };

  const handleShare = async () => {
    const url = window.location.href;
    const fallbackCopy = () => {
      const el = document.createElement("textarea");
      el.value = url;
      el.style.position = "fixed";
      el.style.opacity = "0";
      document.body.appendChild(el);
      el.focus();
      el.select();
      document.execCommand("copy");
      document.body.removeChild(el);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    };
    try {
      if (navigator.share) {
        await navigator.share({ title: subjectName, url });
      } else if (navigator.clipboard && document.hasFocus()) {
        await navigator.clipboard.writeText(url);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } else {
        fallbackCopy();
      }
    } catch {
      fallbackCopy();
    }
  };

  if (isError && allTopics.length === 0) {
    return (
      <Layout breadcrumbs={[{ label: "Home", href: "/" }, { label: "Error" }]}>
        <div className="flex flex-col items-center justify-center min-h-[50vh] text-center gap-4">
          <AlertCircle className="w-12 h-12 text-destructive" />
          <h2 className="text-2xl font-bold">Failed to load topics</h2>
          <p className="text-muted-foreground max-w-md">
            We couldn't retrieve the topics for this subject. Please check your connection and try
            again.
          </p>
          <Button onClick={() => refetch()} variant="outline">
            Retry Connection
          </Button>
        </div>
      </Layout>
    );
  }

  return (
    <Layout breadcrumbs={breadcrumbs}>
      {/* Header row */}
      <div className="flex items-center justify-between gap-2 mb-4">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="font-display text-xl sm:text-2xl font-bold tracking-tight">Chapters</h1>
          {hasCustomOrder && !reorderMode && (
            <button
              onClick={resetOrder}
              title="Reset to original order"
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground border border-border/50 rounded-lg px-2 py-1 transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              Reset
            </button>
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            onClick={() => {
              setReorderMode((m) => !m);
              setSearch("");
            }}
            title={reorderMode ? "Done reordering" : "Reorder chapters"}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-sm font-medium transition-all ${
              reorderMode
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border/60 bg-card text-muted-foreground hover:text-foreground hover:border-border"
            }`}
          >
            <ArrowUpDown className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{reorderMode ? "Done" : "Reorder"}</span>
          </button>
          {!reorderMode && (
            <button
              onClick={handleShare}
              title="Share this page"
              className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-sm font-medium transition-all ${
                copied
                  ? "border-green-500/60 bg-green-500/10 text-green-400"
                  : "border-primary/40 bg-primary/10 text-primary hover:bg-primary/20"
              }`}
            >
              {copied ? <Check className="w-4 h-4" /> : <Share2 className="w-4 h-4" />}
              <span className="hidden sm:inline">{copied ? "Copied!" : "Share"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Reorder hint banner */}
      <AnimatePresence>
        {reorderMode && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="mb-4 overflow-hidden"
          >
            <div className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary/10 border border-primary/25 text-sm text-primary">
              <GripVertical className="w-4 h-4 flex-shrink-0" />
              Drag the handle to reorder chapters. Tap Done when finished.
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Search bar — hidden in reorder mode */}
      {!reorderMode && (
        <div className="relative mb-5">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
          <input
            type="text"
            placeholder="Search chapters..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-10 pr-10 py-2.5 rounded-xl border border-border/70 bg-card text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/60 transition-all"
          />
          {search && (
            <button
              onClick={() => setSearch("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* Chapters list matching Photo 2 */}
      {isLoading ? (
        <div className="flex flex-col gap-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div
              key={i}
              className="flex items-center gap-4 px-4 py-3.5 rounded-[18px] border border-border/70 bg-card"
            >
              <Skeleton className="w-11 h-11 rounded-xl flex-shrink-0" />
              <div className="flex-1 space-y-2 min-w-0">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-3 w-40" />
              </div>
              <Skeleton className="w-4 h-4 rounded-full flex-shrink-0" />
            </div>
          ))}
        </div>
      ) : reorderMode ? (
        <Reorder.Group
          axis="y"
          values={displayTopics}
          onReorder={saveOrder}
          className="flex flex-col gap-3"
          style={{ overflowY: "visible" }}
        >
          {displayTopics.map((topic, index) => (
            <ReorderItem key={topic._id} topic={topic} index={index} />
          ))}
        </Reorder.Group>
      ) : (
        <div className="flex flex-col gap-3">
          {displayTopics.map((topic, index) => {
            const vCount = topic.videos || topic.lectureVideos || 0;
            const nCount = topic.notes || 0;
            const numStr = String(index + 1).padStart(2, "0");

            return (
              <motion.div
                key={topic._id}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.16, delay: Math.min(index * 0.025, 0.25) }}
              >
                <Link
                  href={topicHref(topic._id)}
                  className="group flex items-center gap-3.5 sm:gap-4 px-4 py-3.5 rounded-[18px] bg-card border border-border/80 hover:border-primary hover:bg-card/90 focus-visible:outline-none focus-visible:border-primary transition-all duration-150 cursor-pointer min-w-0"
                >
                  <div className="w-11 h-11 rounded-xl bg-secondary border border-border/50 flex items-center justify-center flex-shrink-0 font-mono text-[13px] font-semibold text-muted-foreground group-hover:text-primary group-hover:border-primary/40 transition-colors tabular-nums">
                    {numStr}
                  </div>

                  <div className="flex-1 min-w-0">
                    <h3 className="font-display text-[15px] sm:text-[16.5px] font-semibold leading-snug tracking-[-0.01em] text-foreground truncate group-hover:text-primary transition-colors">
                      {topic.name}
                    </h3>
                    <div className="flex items-center gap-3.5 mt-1 text-xs text-muted-foreground tabular-nums">
                      <span className="inline-flex items-center gap-1.5">
                        <PlayCircle className="w-3.5 h-3.5 text-muted-foreground/80" />
                        {vCount} {vCount === 1 ? "lecture" : "lectures"}
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <FileText className="w-3.5 h-3.5 text-muted-foreground/80" />
                        {nCount} {nCount === 1 ? "note" : "notes"}
                      </span>
                    </div>
                  </div>

                  <ChevronRight className="w-4 h-4 text-muted-foreground group-hover:text-primary group-hover:translate-x-0.5 transition-all flex-shrink-0" />
                </Link>
              </motion.div>
            );
          })}

          {displayTopics.length === 0 && !isLoading && (
            <div className="flex flex-col items-center justify-center p-12 bg-card rounded-[18px] border border-border/60">
              <Layers className="w-12 h-12 text-muted-foreground mb-4" />
              <h3 className="text-xl font-bold">
                {search ? "No chapters found" : "No Topics Found"}
              </h3>
              <p className="text-muted-foreground">
                {search
                  ? `No chapters match "${search}"`
                  : "There are no topics available for this subject yet."}
              </p>
              {search && (
                <button
                  onClick={() => setSearch("")}
                  className="mt-3 text-sm text-primary hover:underline"
                >
                  Clear search
                </button>
              )}
            </div>
          )}

          {isLoadingMore && (
            <div className="flex items-center gap-3 py-4 text-sm text-muted-foreground">
              <div className="w-4 h-4 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
              Loading more topics…
            </div>
          )}
        </div>
      )}
    </Layout>
  );
}
