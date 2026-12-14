import { useState, useEffect, useRef, useCallback, useMemo, useDeferredValue } from "react";
import { Link } from "wouter";
import { usePageMeta } from "@/hooks/usePageMeta";
import { useBatches, type Batch } from "@/hooks/usePWApi";
import { useEnrolledBatches } from "@/hooks/useEnrolledBatches";
import { useCustomBatches } from "@/hooks/useCustomBatches";
import { useWatchHistory, type WatchHistoryItem } from "@/hooks/useWatchHistory";
import { usePinnedChapters } from "@/hooks/usePinnedChapters";
import { useSiteConfig } from "@/hooks/useSiteConfig";
import { useInfinitePracticeSetting } from "@/hooks/useAdmin";
import { Layout } from "@/components/layout";
import { LazyImage } from "@/components/lazy-image";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { triggerCelebration, ysToast } from "@/lib/ysFeedback";
import {
  AlertCircle,
  History,
  Layers,
  Loader2,
  Pin,
  PinOff,
  Play,
  PlaySquare,
  FileText,
  Trash2,
  X,
} from "lucide-react";

const PAGE_SIZE = 16;

const CATEGORY_RULES: { label: string; test: (text: string) => boolean }[] = [
  { label: "Class 8", test: (t) => /\b(class\s*8|8th)\b/i.test(t) },
  { label: "Class 9", test: (t) => /\b(class\s*9|9th)\b/i.test(t) },
  { label: "Class 10", test: (t) => /\b(class\s*10|10th|madhyamik)\b/i.test(t) },
  { label: "Class 11", test: (t) => /\b(class\s*11|11th|arjuna|uday)\b/i.test(t) },
  { label: "Class 12", test: (t) => /\b(class\s*12|12th|lakshya|parishram)\b/i.test(t) },
  { label: "JEE", test: (t) => /\b(jee|iit|prayas|varun|manzil)\b/i.test(t) },
  { label: "NEET", test: (t) => /\b(neet|yakeen|umeed|aiims)\b/i.test(t) },
  { label: "Foundation", test: (t) => /\b(foundation|udaan|neev|olympiad)\b/i.test(t) },
  { label: "Dropper", test: (t) => /\b(dropper|prayas|yakeen)\b/i.test(t) },
];

function getBatchImageSrc(batch: Batch): string {
  if (typeof batch.previewImage === "string") return batch.previewImage;
  if (batch.previewImage?.baseUrl && batch.previewImage?.key) {
    return `${batch.previewImage.baseUrl}${batch.previewImage.key}`;
  }
  return "";
}

function getBatchTag(batch: Batch, enrolled: boolean): string {
  if (enrolled) return "ENROLLED";
  const rawType = (batch.type || "").trim();
  if (rawType && rawType.length <= 16) return rawType.toUpperCase();
  return (batch.language || "BATCH").toUpperCase();
}

function WhatsAppIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2a9.9 9.9 0 0 0-8.5 15l-1 4 4.1-1.1A10 10 0 1 0 12 2Zm0 18a8 8 0 0 1-4.1-1.1l-.3-.2-2.4.6.6-2.3-.2-.3A8 8 0 1 1 12 20Zm4.4-5.9c-.2-.1-1.3-.7-1.5-.7s-.4-.1-.5.1-.6.7-.8.9-.3.2-.5.1a6.5 6.5 0 0 1-1.8-1.1 6.8 6.8 0 0 1-1.2-1.5c-.1-.2 0-.3.1-.4l.4-.5.2-.4c.1-.1 0-.3 0-.4s-.5-1.2-.7-1.6-.4-.3-.5-.3h-.5c-.2 0-.4.1-.6.3s-.8.8-.8 1.9.8 2.2.9 2.4a9.4 9.4 0 0 0 3.6 3.2c.5.2.9.4 1.2.5.5.2 1 .2 1.4.1.4-.1 1.3-.5 1.5-1 .2-.5.2-.9.1-1s-.2-.2-.4-.3Z" />
    </svg>
  );
}

function TelegramIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M21.8 3.2 18.6 20c-.24 1.19-.88 1.48-1.78.92l-4.92-3.63-2.38 2.29c-.26.26-.48.48-.98.48l.35-5.01 9.12-8.24c.4-.35-.09-.55-.62-.2L6.12 13.7l-4.86-1.52c-1.06-.33-1.08-1.06.22-1.57L20.5 3.1c.87-.32 1.63.21 1.3 1.1Z" />
    </svg>
  );
}

function PinnedChaptersStrip() {
  const { pinned, unpin } = usePinnedChapters();
  if (pinned.length === 0) return null;

  return (
    <div style={{ marginBottom: 20 }}>
      <div className="flex items-center gap-2 mb-2.5">
        <Pin className="w-4 h-4 text-amber-400 fill-current" />
        <h2 className="text-sm font-bold">Pinned Chapters</h2>
        <span className="text-xs text-muted-foreground bg-secondary px-1.5 py-0.5 rounded-full">
          {pinned.length}
        </span>
      </div>
      <div className="flex gap-3 overflow-x-auto pb-2" style={{ WebkitOverflowScrolling: "touch" }}>
        {pinned.map((chapter) => (
          <div
            key={chapter.topicId}
            className="relative flex-shrink-0 w-56 bg-card border border-border rounded-xl overflow-hidden hover:border-primary transition-colors group"
          >
            <Link href={chapter.href} className="block p-3.5">
              <div className="flex items-center gap-2 mb-1.5">
                <Pin className="w-3.5 h-3.5 text-amber-400 fill-current shrink-0" />
                <span className="text-[10px] font-semibold text-amber-400 uppercase tracking-wide truncate">
                  {chapter.batchName}
                </span>
              </div>
              <p className="font-semibold text-xs leading-snug line-clamp-2 mb-1">
                {chapter.topicName}
              </p>
              <p className="text-[10px] text-muted-foreground truncate mb-2">{chapter.subjectName}</p>
              <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                <span className="flex items-center gap-1">
                  <PlaySquare className="w-3 h-3 text-primary" />
                  {chapter.videoCount}
                </span>
                <span className="flex items-center gap-1">
                  <FileText className="w-3 h-3" />
                  {chapter.noteCount}
                </span>
              </div>
            </Link>
            <button
              type="button"
              onClick={() => unpin(chapter.topicId)}
              title="Unpin chapter"
              className="absolute top-2 right-2 p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted"
            >
              <PinOff className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function ContinueWatchingStrip({
  history,
  onRemove,
  onClear,
}: {
  history: WatchHistoryItem[];
  onRemove: (id: string) => void;
  onClear: () => void;
}) {
  if (history.length === 0) return null;

  return (
    <div style={{ marginBottom: 20 }}>
      <div className="flex items-center justify-between mb-2.5">
        <div className="flex items-center gap-2">
          <History className="w-4 h-4 text-primary" />
          <h2 className="text-sm font-bold">Continue Watching</h2>
        </div>
        <button
          type="button"
          onClick={onClear}
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <Trash2 className="w-3 h-3" />
          Clear all
        </button>
      </div>

      <div className="flex gap-3 overflow-x-auto pb-2" style={{ WebkitOverflowScrolling: "touch" }}>
        {history.map((item) => {
          const watchUrl = `/schedule-watch?batchId=${item.batchId}&subjectId=${item.subjectId}&scheduleId=${item.scheduleId}&title=${encodeURIComponent(item.title)}${item.thumbnail ? `&thumbnail=${encodeURIComponent(item.thumbnail)}` : ""}${item.subjectName ? `&subjectName=${encodeURIComponent(item.subjectName)}` : ""}`;
          return (
            <div key={item.scheduleId} className="flex-shrink-0 w-48 sm:w-56 group relative">
              <Link href={watchUrl} className="block">
                <div className="relative aspect-video rounded-xl overflow-hidden bg-muted mb-1.5 border border-border">
                  {item.thumbnail ? (
                    <img
                      src={item.thumbnail}
                      alt={item.title}
                      loading="lazy"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center bg-card">
                      <Play className="w-7 h-7 text-primary/70" />
                    </div>
                  )}
                </div>
                <p className="text-xs font-semibold line-clamp-1 group-hover:text-primary">
                  {item.title}
                </p>
                <p className="text-[10px] text-muted-foreground">
                  {item.subjectName ? `${item.subjectName} · ` : ""}
                  {timeAgo(item.watchedAt)}
                </p>
              </Link>
              <button
                type="button"
                onClick={() => onRemove(item.scheduleId)}
                className="absolute top-1 right-1 w-6 h-6 rounded-full bg-black/65 text-white flex items-center justify-center"
                title="Remove from history"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function BatchCard({
  batch,
  enrolled,
  myBatchesMode,
  onEnrollClick,
  onUnenrollClick,
}: {
  batch: Batch;
  enrolled: boolean;
  myBatchesMode?: boolean;
  onEnrollClick: (b: Batch) => void;
  onUnenrollClick?: (b: Batch) => void;
}) {
  const href = `/batch/${batch._id}`;
  const imgSrc = getBatchImageSrc(batch);
  const tag = getBatchTag(batch, enrolled);

  return (
    <article className="batch" data-testid={`card-batch-${batch._id}`}>
      <Link href={href} className="batch-art" aria-label={`Open ${batch.name}`}>
        {imgSrc ? (
          <LazyImage
            src={imgSrc}
            alt={batch.name || "Batch"}
            fallbackText={batch.name || "Batch"}
            className="w-full h-full object-cover"
          />
        ) : (
          <div className="art-icon">📘</div>
        )}
        <span className="batch-tag">{tag}</span>
        <span className="your-study-watermark">YOUR STUDY</span>
      </Link>

      <div className="batch-body">
        <h3>{batch.name}</h3>
        <div className="batch-actions-row">
          {myBatchesMode ? (
            <button
              type="button"
              className="enroll-btn enrolled"
              title="Click to remove from My Batches"
              onClick={() => onUnenrollClick?.(batch)}
            >
              Enrolled
            </button>
          ) : (
            <button
              type="button"
              className={`enroll-btn ${enrolled ? "enrolled" : ""}`}
              onClick={() => onEnrollClick(batch)}
            >
              {enrolled ? "Enrolled" : "Enroll"}
            </button>
          )}
          <Link href={href} className="study-btn">
            Let&apos;s Study
          </Link>
        </div>
      </div>
    </article>
  );
}

function MixBatchCard({
  mix,
}: {
  mix: { id: string; name: string };
}) {
  return (
    <article className="batch">
      <Link href={`/my-mix/${mix.id}`} className="batch-art" aria-label={`Open ${mix.name}`}>
        <div className="art-icon">
          <Layers className="w-10 h-10 text-white" />
        </div>
        <span className="batch-tag">MY MIX</span>
        <span className="your-study-watermark">YOUR STUDY</span>
      </Link>
      <div className="batch-body">
        <h3>{mix.name}</h3>
        <div className="batch-actions-row">
          <span className="enroll-btn enrolled">Saved Mix</span>
          <Link href={`/my-mix/${mix.id}`} className="study-btn">
            Let&apos;s Study
          </Link>
        </div>
      </div>
    </article>
  );
}

function InfinitePracticeBatchCard() {
  return (
    <article className="batch" data-testid="card-batch-infinite-practice">
      <Link href="/batch/infinite-practice" className="batch-art" aria-label="Open Infinity Practice">
        <LazyImage
          src="/infinite-practice-thumbnail.png"
          alt="Infinity Practice"
          fallbackText="Infinity Practice"
          className="w-full h-full object-cover"
        />
        <span className="batch-tag">PRACTICE</span>
        <span className="your-study-watermark">YOUR STUDY</span>
      </Link>
      <div className="batch-body">
        <h3>Infinity Practice</h3>
        <div className="batch-actions-row">
          <span className="enroll-btn enrolled">Practice Mode</span>
          <Link href="/batch/infinite-practice" className="study-btn">
            Let&apos;s Study
          </Link>
        </div>
      </div>
    </article>
  );
}

export default function Home({ mode = "batches" }: { mode?: "batches" | "mybatches" }) {
  const { config } = useSiteConfig();
  const pageConfig = mode === "mybatches" ? config.pages.mybatches : config.pages.batches;

  usePageMeta({
    title: pageConfig.title || (mode === "mybatches" ? "My Batches" : "Explore Batches"),
    description: pageConfig.subtitle || "Explore study batches, lectures, and notes on YOUR STUDY.",
    canonical: mode === "mybatches" ? "/my-batches" : "/pw",
  });

  const { data, isLoading, isError, refetch } = useBatches();
  const { enrolled, enroll, unenroll, isEnrolled } = useEnrolledBatches();
  const { mixes } = useCustomBatches();
  const { history, removeFromHistory, clearHistory } = useWatchHistory();
  const { data: infinitePracticeSetting } = useInfinitePracticeSetting();
  const infinitePracticeEnabled = infinitePracticeSetting?.value?.enabled ?? false;

  const [query, setQuery] = useState("");
  const [activeFilter, setActiveFilter] = useState("All");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadingMoreRef = useRef(false);

  const allBatches = useMemo<Batch[]>(
    () =>
      Array.isArray(data?.batches)
        ? data.batches.filter((b): b is Batch => Boolean(b && typeof b === "object" && b._id))
        : [],
    [data?.batches],
  );

  const availableFilters = useMemo(() => {
    const present = CATEGORY_RULES.filter((rule) =>
      allBatches.some((b) => rule.test(`${b.name ?? ""} ${b.byName ?? ""}`)),
    ).map((r) => r.label);
    return ["All", ...present];
  }, [allBatches]);

  const sourceBatches = mode === "mybatches" ? enrolled : allBatches;

  const deferredQuery = useDeferredValue(query);
  const filtered = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    const words = q ? q.split(/\s+/).filter(Boolean) : [];
    const filterRule =
      activeFilter !== "All" ? CATEGORY_RULES.find((r) => r.label === activeFilter) : null;

    return sourceBatches.filter((b) => {
      const combined = `${b.name ?? ""} ${b.byName ?? ""}`;
      if (filterRule && !filterRule.test(combined)) return false;
      if (words.length > 0) {
        const low = combined.toLowerCase();
        if (!words.every((w) => low.includes(w))) return false;
      }
      return true;
    });
  }, [sourceBatches, deferredQuery, activeFilter]);

  const visibleBatches = filtered.slice(0, visibleCount);
  const hasMore = visibleCount < filtered.length;

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [mode, query, activeFilter]);

  const loadMore = useCallback(() => {
    if (loadingMoreRef.current || !hasMore) return;
    loadingMoreRef.current = true;
    setTimeout(() => {
      setVisibleCount((c) => c + PAGE_SIZE);
      loadingMoreRef.current = false;
    }, 250);
  }, [hasMore]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) loadMore();
      },
      { rootMargin: "250px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMore]);

  function handleEnrollClick(batch: Batch) {
    if (isEnrolled(batch._id)) {
      ysToast("This batch is already in My Batches");
      return;
    }
    enroll(batch);
    triggerCelebration();
    ysToast("Batch added to My Batches");
  }

  function handleUnenrollClick(batch: Batch) {
    unenroll(batch._id);
    ysToast("Batch removed from My Batches");
  }

  if (isError && mode === "batches") {
    return (
      <Layout>
        <div className="flex flex-col items-center justify-center min-h-[50vh] text-center gap-4">
          <AlertCircle className="w-12 h-12 text-destructive" />
          <h2 className="text-2xl font-bold">Failed to load batches</h2>
          <p className="ys-muted max-w-md">
            We couldn&apos;t reach the content library. Please check your connection and try again.
          </p>
          <Button onClick={() => refetch()} variant="outline">
            Retry Connection
          </Button>
        </div>
      </Layout>
    );
  }

  const hasAdminPanelContent =
    Boolean(pageConfig.bodyTitle.trim()) ||
    Boolean(pageConfig.bodyText.trim()) ||
    pageConfig.customLinks.length > 0;

  return (
    <Layout>
      {/* Welcome Banner */}
      <div className="welcome">
        <div>
          <div className="eyebrow">{pageConfig.eyebrow}</div>
          <h1>{pageConfig.title}</h1>
          <p>{pageConfig.subtitle}</p>
        </div>
        {pageConfig.badgeText && <div className="welcome-mark">{pageConfig.badgeText}</div>}
      </div>

      {/* Optional Admin-Configured Info & Custom Links */}
      {hasAdminPanelContent && (
        <div className="panel" style={{ marginBottom: 18 }}>
          {pageConfig.bodyTitle && <h2>{pageConfig.bodyTitle}</h2>}
          {pageConfig.bodyText && (
            <p className="ys-muted" style={{ lineHeight: 1.65 }}>
              {pageConfig.bodyText}
            </p>
          )}
          {pageConfig.customLinks.length > 0 && (
            <div className="list-grid" style={{ marginTop: 12 }}>
              {pageConfig.customLinks.map((item) => {
                const url = item.url.trim();
                const isInternal = url.startsWith("/");
                if (!url) {
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="list-item"
                      onClick={() => ysToast("Link will be added soon.")}
                    >
                      <span className="list-icon">✦</span>
                      <span>
                        <strong>{item.label}</strong>
                        {item.description && <small>{item.description}</small>}
                      </span>
                      <span className="arrow">→</span>
                    </button>
                  );
                }
                if (isInternal) {
                  return (
                    <Link key={item.id} href={url} className="list-item">
                      <span className="list-icon">✦</span>
                      <span>
                        <strong>{item.label}</strong>
                        {item.description && <small>{item.description}</small>}
                      </span>
                      <span className="arrow">→</span>
                    </Link>
                  );
                }
                return (
                  <a
                    key={item.id}
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="list-item"
                  >
                    <span className="list-icon">✦</span>
                    <span>
                      <strong>{item.label}</strong>
                      {item.description && <small>{item.description}</small>}
                    </span>
                    <span className="arrow">→</span>
                  </a>
                );
              })}
            </div>
          )}
        </div>
      )}

      {mode === "batches" ? (
        <>
          {/* Exact 3-Card Stats Row */}
          <div className="stats">
            <div className="stat">
              <div className="slabel">AVAILABLE BATCHES</div>
              <strong>{isLoading ? "…" : allBatches.length}</strong>
              <small>Batches available</small>
            </div>

            <div className="stat">
              <div className="slabel">MY ENROLLMENTS</div>
              <strong>{enrolled.length + mixes.length}</strong>
              <small>Enrollment</small>
            </div>

            <div className="stat">
              <div className="slabel">
                {config.community.sectionTitle || "JOIN OUR COMMUNITY"}
              </div>
              <div className="community-links">
                {config.community.whatsappUrl ? (
                  <a
                    className="community-link whatsapp"
                    href={config.community.whatsappUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={config.community.whatsappLabel || "WhatsApp"}
                  >
                    <WhatsAppIcon />
                    <span>{config.community.whatsappLabel || "WhatsApp"}</span>
                  </a>
                ) : (
                  <button
                    type="button"
                    className="community-link whatsapp"
                    aria-label={config.community.whatsappLabel || "WhatsApp"}
                    onClick={() => ysToast("Community link will be added soon.")}
                  >
                    <WhatsAppIcon />
                    <span>{config.community.whatsappLabel || "WhatsApp"}</span>
                  </button>
                )}

                {config.community.telegramUrl ? (
                  <a
                    className="community-link telegram"
                    href={config.community.telegramUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={config.community.telegramLabel || "Telegram"}
                  >
                    <TelegramIcon />
                    <span>{config.community.telegramLabel || "Telegram"}</span>
                  </a>
                ) : (
                  <button
                    type="button"
                    className="community-link telegram"
                    aria-label={config.community.telegramLabel || "Telegram"}
                    onClick={() => ysToast("Community link will be added soon.")}
                  >
                    <TelegramIcon />
                    <span>{config.community.telegramLabel || "Telegram"}</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          <ContinueWatchingStrip
            history={history}
            onRemove={removeFromHistory}
            onClear={clearHistory}
          />

          <PinnedChaptersStrip />

          {/* Toolbar + Search */}
          <div className="toolbar">
            <div className="section-title">All Batches</div>
            <div className="search">
              <span className="search-ico">⌕</span>
              <input
                type="text"
                placeholder="Search batches..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear search"
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {/* Filter Pills */}
          <div className="filters">
            {availableFilters.map((label) => (
              <button
                key={label}
                type="button"
                className={`filter ${activeFilter === label ? "active" : ""}`}
                onClick={() => setActiveFilter(label)}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Batches Grid */}
          {(() => {
            const showInfinitePracticeCard =
              infinitePracticeEnabled &&
              activeFilter === "All" &&
              (!query.trim() ||
                query
                  .trim()
                  .toLowerCase()
                  .split(/\s+/)
                  .every((w) => "infinity practice".includes(w)));
            const hasAnyCard = visibleBatches.length > 0 || showInfinitePracticeCard;

            return (
              <div className="batch-grid">
                {isLoading ? (
                  Array.from({ length: 8 }).map((_, i) => (
                    <div key={i} className="batch" style={{ padding: 12, gap: 10 }}>
                      <Skeleton className="w-full aspect-[16/10] rounded-xl" />
                      <Skeleton className="h-5 w-4/5" />
                      <Skeleton className="h-8 w-full mt-2" />
                    </div>
                  ))
                ) : hasAnyCard ? (
                  <>
                    {showInfinitePracticeCard && <InfinitePracticeBatchCard />}
                    {visibleBatches.map((batch) => (
                      <BatchCard
                        key={batch._id}
                        batch={batch}
                        enrolled={isEnrolled(batch._id)}
                        onEnrollClick={handleEnrollClick}
                      />
                    ))}
                  </>
                ) : (
                  <div className="empty">No batches match your search.</div>
                )}
              </div>
            );
          })()}

          <div ref={sentinelRef} className="flex justify-center py-8">
            {!isLoading && hasMore && (
              <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
            )}
          </div>
        </>
      ) : (
        /* My Batches Page */
        <div className="batch-grid">
          {mixes.map((mix) => (
            <MixBatchCard key={`mix-${mix.id}`} mix={mix} />
          ))}
          {enrolled.map((batch) => (
            <BatchCard
              key={batch._id}
              batch={batch}
              enrolled
              myBatchesMode
              onEnrollClick={handleEnrollClick}
              onUnenrollClick={handleUnenrollClick}
            />
          ))}
          {mixes.length === 0 && enrolled.length === 0 && (
            <div className="empty">
              You have not added any batches yet.{" "}
              <Link href="/pw" className="underline text-primary font-semibold">
                Explore Batches
              </Link>{" "}
              to get started.
            </div>
          )}
        </div>
      )}
    </Layout>
  );
}
