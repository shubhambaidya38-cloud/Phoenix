import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import renderMathInElement from "katex/contrib/auto-render";
import "katex/dist/katex.min.css";
import {
  AlertCircle,
  ArrowLeft,
  Bookmark,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eraser,
  FileText,
  Flag,
  HelpCircle,
  LayoutGrid,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  Trophy,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { apiUrl } from "@/lib/apiUrl";
import { PdfViewerModal } from "@/components/PdfViewerModal";
import { DppPdfQuizPlayer } from "@/components/DppPdfQuizPlayer";
import { getPdfUrl, resolvePdfUrl } from "@/hooks/usePWApi";
import { PW_API as API_BASE } from "@/lib/pwApiStore";

export interface PwImageAsset {
  _id?: string;
  baseUrl?: string;
  key?: string;
  name?: string;
}

export interface PwLangText {
  en?: string;
  hi?: string;
  [k: string]: string | undefined;
}

export interface PwOption {
  _id: string;
  texts?: PwLangText;
  imageIds?: {
    en?: PwImageAsset;
    hi?: PwImageAsset;
    [k: string]: PwImageAsset | undefined;
  };
}

export interface PwSolutionDescItem {
  _id?: string;
  texts?: PwLangText;
  imageIds?: {
    en?: PwImageAsset;
    hi?: PwImageAsset;
    [k: string]: PwImageAsset | undefined;
  };
  videos?: { en?: { videoType?: string; videoUrl?: string } };
  videoDetails?: {
    name?: string;
    image?: string;
    embedCode?: string;
    duration?: string;
  };
}

export interface PwQuestion {
  _id: string;
  type: string;
  questionNumber?: number;
  positiveMarks?: number;
  negativeMarks?: number;
  texts?: PwLangText;
  imageIds?: {
    en?: PwImageAsset;
    hi?: PwImageAsset;
    [k: string]: PwImageAsset | undefined;
  };
  options?: PwOption[];
  solutions?: string[];
  solutionText?: string | null;
  solutionTextMax?: string | null;
  solutionDescription?: PwSolutionDescItem[] | null;
  topicId?: { _id?: string; name?: string } | string;
  comprehensionId?: string;
  numericDecimalLimit?: number | null;
}

export interface PwSection {
  _id: string;
  name: string;
  questions: PwQuestion[];
}

export interface TestAnswerEntry {
  solutions: string[];
  solutionText?: string | null;
  solutionTextMax?: string | null;
  solutionDescription?: PwSolutionDescItem[] | null;
}

interface StartResponseData {
  test?: {
    _id?: string;
    name?: string;
    maxDuration?: number;
    totalMarks?: number;
    totalQuestions?: number;
    template?: string;
    type?: string;
  };
  sections: PwSection[];
  testStudentMapping?: {
    _id?: string;
    testActivityStatus?: string;
  };
  remainingDuration?: number;
  comprehensionData?: {
    comprehensions?: Array<{
      _id: string;
      texts?: PwLangText;
      imageIds?: { en?: PwImageAsset; hi?: PwImageAsset };
    }>;
  };
}

export interface TestRunnerProps {
  batchId: string;
  testId: string;
  scheduleId?: string;
  subjectId?: string;
  topicId?: string;
  cohortId?: string;
  mappingId?: string;
  testSource?: string;
  initialTag?: string;
  title?: string;
  durationMinutes?: number;
  backHref?: string;
  isQuiz?: boolean;
}

function buildImgUrl(asset?: PwImageAsset | null): string | null {
  if (!asset?.baseUrl) return null;
  if (!asset.key) return /^https?:\/\//i.test(asset.baseUrl) ? asset.baseUrl : null;
  return `${asset.baseUrl.replace(/\/+$/, "")}/${asset.key.replace(/^\/+/, "")}`;
}

function stripUnsafeHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object[\s\S]*?<\/object>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(['"]).*?\1/gi, "");
}

function SafeMathHtml({ html, className = "" }: { html?: string | null; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const safe = useMemo(() => (html ? stripUnsafeHtml(html) : ""), [html]);

  useLayoutEffect(() => {
    if (!ref.current) return;
    ref.current.innerHTML = safe;
    try {
      renderMathInElement(ref.current, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "\\[", right: "\\]", display: true },
          { left: "\\(", right: "\\)", display: false },
          { left: "$", right: "$", display: false },
        ],
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      // ignore katex render edge errors
    }
  }, [safe]);

  if (!safe.trim()) return null;
  return <div ref={ref} className={className} />;
}

function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function isNumericQuestion(q: PwQuestion): boolean {
  const t = (q.type || "").toLowerCase();
  return (
    t.includes("numeric") ||
    t.includes("integer") ||
    t.includes("decimal") ||
    t.includes("subjective") ||
    (Array.isArray(q.options) && q.options.length === 0)
  );
}

function isMultipleChoiceQuestion(q: PwQuestion): boolean {
  const t = (q.type || "").toLowerCase();
  return t.includes("multi");
}

function isQuestionAnswered(
  q: PwQuestion,
  selectedOptions: Record<string, string[]>,
  numericInputs: Record<string, string>,
): boolean {
  if (isNumericQuestion(q)) {
    return (numericInputs[q._id] || "").trim().length > 0;
  }
  return (selectedOptions[q._id]?.length || 0) > 0;
}

function evaluateQuestion(
  q: PwQuestion,
  ansEntry: TestAnswerEntry | undefined,
  selectedOptions: Record<string, string[]>,
  numericInputs: Record<string, string>,
): { status: "correct" | "incorrect" | "unattempted" | "pending"; marks: number } {
  const pos = typeof q.positiveMarks === "number" ? q.positiveMarks : 4;
  const neg = typeof q.negativeMarks === "number" ? q.negativeMarks : 0;
  const answered = isQuestionAnswered(q, selectedOptions, numericInputs);
  if (!answered) return { status: "unattempted", marks: 0 };

  if (!ansEntry) return { status: "pending", marks: 0 };

  if (isNumericQuestion(q)) {
    const rawUser = (numericInputs[q._id] || "").trim();
    const rawAns = ansEntry.solutionText != null ? String(ansEntry.solutionText).trim() : "";
    const rawMax = ansEntry.solutionTextMax != null ? String(ansEntry.solutionTextMax).trim() : "";
    if (!rawAns && (!ansEntry.solutions || ansEntry.solutions.length === 0)) {
      return { status: "pending", marks: 0 };
    }

    const userNum = Number(rawUser);
    const ansNum = Number(rawAns);
    let isCorrect = false;
    if (Number.isFinite(userNum) && Number.isFinite(ansNum) && rawAns !== "") {
      if (rawMax && Number.isFinite(Number(rawMax))) {
        const maxNum = Number(rawMax);
        const lo = Math.min(ansNum, maxNum);
        const hi = Math.max(ansNum, maxNum);
        isCorrect = userNum >= lo - 1e-4 && userNum <= hi + 1e-4;
      } else {
        isCorrect = Math.abs(userNum - ansNum) <= 1e-4;
      }
    } else if (rawAns) {
      isCorrect = rawUser.toLowerCase() === rawAns.toLowerCase();
    } else if (ansEntry.solutions?.length) {
      isCorrect = ansEntry.solutions.some((s) => String(s).trim().toLowerCase() === rawUser.toLowerCase());
    }
    return isCorrect ? { status: "correct", marks: pos } : { status: "incorrect", marks: -neg };
  }

  const correctIds = Array.isArray(ansEntry.solutions) ? ansEntry.solutions : [];
  if (correctIds.length === 0) return { status: "pending", marks: 0 };

  const picked = selectedOptions[q._id] || [];
  if (isMultipleChoiceQuestion(q)) {
    const a = [...picked].sort().join(",");
    const b = [...correctIds].sort().join(",");
    return a === b ? { status: "correct", marks: pos } : { status: "incorrect", marks: -neg };
  }

  return picked.length === 1 && correctIds.includes(picked[0])
    ? { status: "correct", marks: pos }
    : { status: "incorrect", marks: -neg };
}

export function TestRunner({
  batchId,
  testId,
  scheduleId = "",
  subjectId = "",
  topicId = "",
  cohortId = "",
  mappingId = "",
  testSource = "BATCH_TEST_SERIES",
  initialTag = "Start",
  title,
  durationMinutes,
  backHref,
  isQuiz = false,
}: TestRunnerProps) {
  const [, setLocation] = useLocation();
  const rootRef = useRef<HTMLDivElement>(null);

  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{
    message: string;
    code?: string;
    details?: any;
    instructions?: any;
    dppPdf?: { url: string; title?: string } | null;
  } | null>(null);
  const [paper, setPaper] = useState<StartResponseData | null>(null);
  const [dppQuizFallback, setDppQuizFallback] = useState<{
    url: string;
    title: string;
    expectedQuestions?: number;
    durationMinutes?: number;
  } | null>(null);

  // Navigation & interaction state
  const [activeSecIdx, setActiveSecIdx] = useState(0);
  const [activeQIdx, setActiveQIdx] = useState(0);
  const [lang, setLang] = useState<"en" | "hi">("en");
  const [visitedIds, setVisitedIds] = useState<Set<string>>(() => new Set());
  const [markedIds, setMarkedIds] = useState<Set<string>>(() => new Set());
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string[]>>({});
  const [numericInputs, setNumericInputs] = useState<Record<string, string>>({});

  // Timer & UI modals
  const [secondsLeft, setSecondsLeft] = useState<number>(0);
  const [totalSecondsAllocated, setTotalSecondsAllocated] = useState<number>(0);
  const [paused, setPaused] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [submitConfirmOpen, setSubmitConfirmOpen] = useState(false);
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);

  // Submission & review state
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [answerKey, setAnswerKey] = useState<Record<string, TestAnswerEntry>>({});
  const [reviewFilter, setReviewFilter] = useState<"all" | "correct" | "incorrect" | "unattempted">("all");
  const [infoTab, setInfoTab] = useState<"instructions" | "syllabus">("syllabus");
  const [dppPdfLoading, setDppPdfLoading] = useState(false);
  const [dppPdfError, setDppPdfError] = useState<string | null>(null);
  const [activeDppPdf, setActiveDppPdf] = useState<{ url: string; title: string } | null>(null);

  const goBack = useCallback(() => {
    if (backHref) {
      setLocation(backHref);
    } else if (batchId) {
      setLocation(`/batch/${batchId}`);
    } else if (window.history.length > 1) {
      window.history.back();
    } else {
      setLocation("/pw");
    }
  }, [backHref, batchId, setLocation]);

  const loadTest = useCallback(
    async (forceRefresh = false) => {
      if (!batchId || !testId) {
        setErrorState({ message: "Missing batch or test identifier." });
        setLoading(false);
        return;
      }

      setLoading(true);
      setErrorState(null);
      setDppQuizFallback(null);
      try {
        const qs = new URLSearchParams({
          batchId,
          testId,
          testSource: scheduleId ? "BATCH_QUIZ" : testSource,
          type: initialTag || "Start",
        });
        if (scheduleId) qs.set("scheduleId", scheduleId);
        if (subjectId) qs.set("subjectId", subjectId);
        if (topicId) qs.set("topicId", topicId);
        if (title) qs.set("title", title);
        if (cohortId) qs.set("cohortId", cohortId);
        if (mappingId && /^[a-f0-9]{24}$/i.test(mappingId)) qs.set("mappingId", mappingId);
        if (forceRefresh) qs.set("forceRefresh", "1");

        const res = await fetch(apiUrl(`/test-start?${qs.toString()}`));
        const json = await res.json().catch(() => null);

        if (!res.ok || !json?.success || !Array.isArray(json?.data?.sections)) {
          const pdfCandidate = json?.dppPdf?.url ? json.dppPdf : null;
          if (isQuiz && pdfCandidate?.url) {
            setDppQuizFallback({
              url: pdfCandidate.url,
              title: title || pdfCandidate.title || json?.details?.name || "DPP Quiz",
              expectedQuestions: Number(json?.details?.totalQuestions || 0) || undefined,
              durationMinutes: Number(json?.details?.maxDuration || durationMinutes || 30) || 30,
            });
            setLoading(false);
            return;
          }
          setErrorState({
            message: json?.error || "Unable to load this test right now.",
            code: json?.code,
            details: json?.details,
            instructions: json?.instructions,
            dppPdf: pdfCandidate,
          });
          setLoading(false);
          return;
        }

        const data = json.data as StartResponseData;
        const cleanSections = (data.sections || []).filter(
          (s) => Array.isArray(s?.questions) && s.questions.length > 0,
        );
        if (cleanSections.length === 0) {
          setErrorState({ message: "This test has no questions available yet." });
          setLoading(false);
          return;
        }

        data.sections = cleanSections;
        setPaper(data);
        setActiveSecIdx(0);
        setActiveQIdx(0);
        setVisitedIds(new Set([cleanSections[0].questions[0]._id]));
        setMarkedIds(new Set());
        setSelectedOptions({});
        setNumericInputs({});
        setSubmitted(false);
        setAnswerKey({});

        const maxMins = data.test?.maxDuration || durationMinutes || (isQuiz ? 30 : 180);
        const rem = typeof data.remainingDuration === "number" ? data.remainingDuration : 0;
        let initialSecs = maxMins * 60;
        if (rem > 0) {
          initialSecs = rem > maxMins * 2 ? Math.round(rem) : Math.round(rem * 60);
        }
        if (initialSecs <= 60) initialSecs = maxMins * 60;
        setSecondsLeft(initialSecs);
        setTotalSecondsAllocated(initialSecs);
      } catch (err: any) {
        setErrorState({
          message: err?.message || "Network error while loading test.",
        });
      } finally {
        setLoading(false);
      }
    },
    [batchId, testId, scheduleId, subjectId, topicId, title, cohortId, mappingId, testSource, initialTag, durationMinutes, isQuiz],
  );

  useEffect(() => {
    void loadTest(false);
  }, [loadTest]);

  const handleOpenMatchingDppPdf = useCallback(async () => {
    if (!batchId || !subjectId || !topicId || dppPdfLoading) return;
    setDppPdfLoading(true);
    setDppPdfError(null);
    try {
      const notesUrl = `${API_BASE}/v2/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(subjectId)}/contents?page=1&contentType=DppNotes&tag=${encodeURIComponent(topicId)}`;
      const res = await fetch(notesUrl);
      const json = await res.json().catch(() => null);
      const items = Array.isArray(json?.data) ? json.data : [];

      const dppMatch = (title || "").match(/DPP\s*(\d+)/i);
      const targetNum = dppMatch ? dppMatch[1] : null;

      let chosenNote: any = null;
      let chosenHw: any = null;
      let chosenAtt: any = null;
      for (const noteItem of items) {
        const hws = Array.isArray(noteItem?.homeworkIds) ? noteItem.homeworkIds : [];
        for (const hw of hws) {
          const atts = Array.isArray(hw?.attachmentIds) ? hw.attachmentIds : [];
          if (!atts.length) continue;
          const label = `${String(hw?.topic || "")} ${String(atts[0]?.name || "")}`;
          if (targetNum && new RegExp(`DPP\\s*[-:#]?\\s*0*${targetNum}(?!\\d)`, "i").test(label)) {
            chosenNote = noteItem;
            chosenHw = hw;
            chosenAtt = atts[0];
            break;
          }
          if (!chosenAtt && noteItem?._id === scheduleId) {
            chosenNote = noteItem;
            chosenHw = hw;
            chosenAtt = atts[0];
          }
        }
        if (chosenAtt && targetNum) break;
      }

      if (!chosenAtt && items[0]?.homeworkIds?.[0]?.attachmentIds?.[0]) {
        chosenNote = items[0];
        chosenHw = items[0].homeworkIds[0];
        chosenAtt = chosenHw.attachmentIds[0];
      }

      if (!chosenAtt) {
        setDppPdfError("No matching DPP PDF was found for this topic yet.");
        return;
      }

      const directUrl = getPdfUrl(chosenAtt);
      if (directUrl) {
        setActiveDppPdf({
          url: directUrl,
          title: chosenAtt.name || chosenHw?.topic || title || "DPP PDF",
        });
        return;
      }

      const resolved = await resolvePdfUrl(
        batchId,
        subjectId,
        chosenNote?._id || scheduleId,
        chosenHw?._id,
        chosenAtt._id,
      );
      if (resolved) {
        setActiveDppPdf({
          url: resolved,
          title: chosenAtt.name || title || "DPP PDF",
        });
        return;
      }
      setDppPdfError("The matching DPP PDF could not be resolved right now.");
    } catch {
      setDppPdfError("Failed to look up the matching DPP PDF.");
    } finally {
      setDppPdfLoading(false);
    }
  }, [batchId, subjectId, topicId, scheduleId, title, dppPdfLoading]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const toggleFullscreen = () => {
    if (!rootRef.current) return;
    if (!document.fullscreenElement) {
      rootRef.current.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  };

  const handleSubmitTest = useCallback(async () => {
    if (submitting || submitted || !paper) return;
    setSubmitConfirmOpen(false);
    setSubmitting(true);
    try {
      const res = await fetch(apiUrl("/test-submit"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          batchId,
          testId,
          scheduleId: scheduleId || undefined,
          subjectId: subjectId || undefined,
          cohortId: cohortId || undefined,
          mappingId: paper.testStudentMapping?._id || mappingId || "",
        }),
      });
      const json = await res.json().catch(() => null);
      if (json?.success && json?.answerKey && typeof json.answerKey === "object") {
        setAnswerKey(json.answerKey);
      }
    } catch {
      // gracefully show local summary even if answer key lookup fails
    } finally {
      setSubmitting(false);
      setSubmitted(true);
    }
  }, [submitting, submitted, paper, batchId, testId, scheduleId, subjectId, cohortId, mappingId]);

  // Countdown tick
  useEffect(() => {
    if (loading || errorState || !paper || submitted || paused || secondsLeft <= 0) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(id);
          void handleSubmitTest();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [loading, errorState, paper, submitted, paused, secondsLeft, handleSubmitTest]);

  const sections = paper?.sections || [];
  const activeSection = sections[activeSecIdx] || sections[0];
  const activeQuestions = activeSection?.questions || [];
  const currentQ = activeQuestions[activeQIdx] || activeQuestions[0];

  const hasHindi = useMemo(() => {
    return sections.some((s) =>
      s.questions.some(
        (q) =>
          Boolean(q.imageIds?.hi?.key) ||
          Boolean(q.texts?.hi) ||
          q.options?.some((o) => Boolean(o.texts?.hi) || Boolean(o.imageIds?.hi?.key)),
      ),
    );
  }, [sections]);

  const flatQuestions = useMemo(() => {
    const list: Array<{ secIdx: number; qIdx: number; secName: string; q: PwQuestion }> = [];
    sections.forEach((sec, sIdx) => {
      sec.questions.forEach((q, qIdx) => {
        list.push({ secIdx: sIdx, qIdx, secName: sec.name, q });
      });
    });
    return list;
  }, [sections]);

  const counts = useMemo(() => {
    let answered = 0;
    let marked = 0;
    let markedAndAnswered = 0;
    let notAnswered = 0;
    let notVisited = 0;

    for (const item of flatQuestions) {
      const q = item.q;
      const isAns = isQuestionAnswered(q, selectedOptions, numericInputs);
      const isMark = markedIds.has(q._id);
      const isVis = visitedIds.has(q._id);

      if (isAns && isMark) markedAndAnswered++;
      else if (isMark) marked++;
      else if (isAns) answered++;
      else if (isVis) notAnswered++;
      else notVisited++;
    }
    return {
      total: flatQuestions.length,
      answered: answered + markedAndAnswered,
      marked,
      markedAndAnswered,
      notAnswered,
      notVisited,
    };
  }, [flatQuestions, selectedOptions, numericInputs, markedIds, visitedIds]);

  const jumpTo = (secIdx: number, qIdx: number) => {
    const target = sections[secIdx]?.questions[qIdx];
    if (!target) return;
    setActiveSecIdx(secIdx);
    setActiveQIdx(qIdx);
    setVisitedIds((prev) => {
      const next = new Set(prev);
      next.add(target._id);
      return next;
    });
    setPaletteOpen(false);
  };

  const goPrev = () => {
    if (activeQIdx > 0) {
      jumpTo(activeSecIdx, activeQIdx - 1);
    } else if (activeSecIdx > 0) {
      const prevSecQs = sections[activeSecIdx - 1]?.questions || [];
      if (prevSecQs.length > 0) jumpTo(activeSecIdx - 1, prevSecQs.length - 1);
    }
  };

  const goNext = () => {
    if (activeQIdx < activeQuestions.length - 1) {
      jumpTo(activeSecIdx, activeQIdx + 1);
    } else if (activeSecIdx < sections.length - 1) {
      jumpTo(activeSecIdx + 1, 0);
    }
  };

  const handleToggleOption = (q: PwQuestion, optId: string) => {
    if (isMultipleChoiceQuestion(q)) {
      setSelectedOptions((prev) => {
        const cur = prev[q._id] || [];
        const exists = cur.includes(optId);
        const next = exists ? cur.filter((id) => id !== optId) : [...cur, optId];
        return { ...prev, [q._id]: next };
      });
    } else {
      setSelectedOptions((prev) => {
        const cur = prev[q._id] || [];
        if (cur.length === 1 && cur[0] === optId) {
          const copy = { ...prev };
          delete copy[q._id];
          return copy;
        }
        return { ...prev, [q._id]: [optId] };
      });
    }
  };

  const handleClearCurrent = () => {
    if (!currentQ) return;
    setSelectedOptions((prev) => {
      const next = { ...prev };
      delete next[currentQ._id];
      return next;
    });
    setNumericInputs((prev) => {
      const next = { ...prev };
      delete next[currentQ._id];
      return next;
    });
    setMarkedIds((prev) => {
      const next = new Set(prev);
      next.delete(currentQ._id);
      return next;
    });
  };

  const handleMarkAndNext = () => {
    if (!currentQ) return;
    setMarkedIds((prev) => {
      const next = new Set(prev);
      next.add(currentQ._id);
      return next;
    });
    goNext();
  };

  const handleReattempt = () => {
    setSelectedOptions({});
    setNumericInputs({});
    setMarkedIds(new Set());
    setSubmitted(false);
    setActiveSecIdx(0);
    setActiveQIdx(0);
    if (sections[0]?.questions[0]) {
      setVisitedIds(new Set([sections[0].questions[0]._id]));
    }
    setSecondsLeft(totalSecondsAllocated);
    setPaused(false);
  };

  const testTitle = paper?.test?.name || title || (isQuiz ? "DPP Quiz" : "Mock Test");

  const resultsSummary = useMemo(() => {
    if (!submitted) return null;
    let totalScore = 0;
    let maxScore = 0;
    let correct = 0;
    let incorrect = 0;
    let unattempted = 0;
    let pending = 0;

    const perSection = sections.map((sec) => {
      let sScore = 0;
      let sMax = 0;
      let sCorr = 0;
      let sIncorr = 0;
      let sUnatt = 0;

      for (const q of sec.questions) {
        const pos = typeof q.positiveMarks === "number" ? q.positiveMarks : 4;
        sMax += pos;
        const ev = evaluateQuestion(q, answerKey[q._id], selectedOptions, numericInputs);
        if (ev.status === "correct") {
          sCorr++;
          sScore += ev.marks;
        } else if (ev.status === "incorrect") {
          sIncorr++;
          sScore += ev.marks;
        } else if (ev.status === "pending") {
          pending++;
        } else {
          sUnatt++;
        }
      }
      totalScore += sScore;
      maxScore += sMax;
      correct += sCorr;
      incorrect += sIncorr;
      unattempted += sUnatt;

      return {
        id: sec._id,
        name: sec.name,
        total: sec.questions.length,
        score: sScore,
        maxScore: sMax,
        correct: sCorr,
        incorrect: sIncorr,
        unattempted: sUnatt,
      };
    });

    const attempted = correct + incorrect + pending;
    const accuracy = correct + incorrect > 0 ? Math.round((correct / (correct + incorrect)) * 100) : 0;
    const timeTaken = Math.max(0, totalSecondsAllocated - secondsLeft);

    return {
      totalScore,
      maxScore,
      correct,
      incorrect,
      unattempted,
      pending,
      attempted,
      accuracy,
      timeTaken,
      perSection,
    };
  }, [submitted, sections, answerKey, selectedOptions, numericInputs, totalSecondsAllocated, secondsLeft]);

  // ── Loading Screen ────────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="min-h-screen bg-background text-foreground flex flex-col">
        <header className="h-14 border-b border-border px-4 sm:px-6 flex items-center justify-between bg-card">
          <div className="flex items-center gap-3">
            <Button variant="ghost" size="sm" onClick={goBack} className="gap-1.5">
              <ArrowLeft className="w-4 h-4" />
              Back
            </Button>
            <span className="font-display font-semibold text-sm sm:text-base truncate max-w-[220px] sm:max-w-md">
              {testTitle}
            </span>
          </div>
        </header>
        <div className="flex-1 flex flex-col items-center justify-center gap-4 p-6">
          <Loader2 className="w-8 h-8 text-primary animate-spin" />
          <div className="text-center space-y-1">
            <p className="font-display font-semibold text-base">Preparing test environment…</p>
            <p className="text-xs text-muted-foreground">Loading sections and questions</p>
          </div>
        </div>
      </div>
    );
  }

  // ── In-Site Interactive DPP PDF Quiz Player (when native JSON is locked) ─
  if (dppQuizFallback?.url) {
    return (
      <DppPdfQuizPlayer
        pdfUrl={dppQuizFallback.url}
        title={dppQuizFallback.title}
        durationMinutes={dppQuizFallback.durationMinutes}
        expectedQuestions={dppQuizFallback.expectedQuestions}
        onBack={goBack}
        onRetryNative={() => void loadTest(true)}
      />
    );
  }

  // ── Error / Locked Test Screen ────────────────────────────────────────────
  if (errorState || !paper) {
    const details = errorState?.details;
    const instructions = errorState?.instructions;
    const isLocked = errorState?.code === "NOT_PURCHASED";
    const isUpstream502 = errorState?.code === "UPSTREAM_502";
    const syllabusHtml = instructions?.syllabus?.[lang] || instructions?.syllabus?.en || "";
    const instrHtml =
      instructions?.multiGeneralInstructions?.[lang] ||
      instructions?.multiGeneralInstructions?.en ||
      details?.generalInstructions ||
      "";

    return (
      <div className="min-h-screen bg-background text-foreground flex flex-col">
        <header className="h-14 border-b border-border px-4 sm:px-6 flex items-center justify-between bg-card">
          <Button variant="ghost" size="sm" onClick={goBack} className="gap-1.5 cursor-pointer">
            <ArrowLeft className="w-4 h-4" />
            Back to Batch
          </Button>
          <span className="font-display font-semibold text-sm truncate max-w-[240px]">
            {details?.name || testTitle}
          </span>
        </header>

        <main className="flex-1 max-w-3xl w-full mx-auto px-4 py-8 space-y-6">
          <div className="bg-card border border-border rounded-2xl p-6 sm:p-8 space-y-5">
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-xl bg-secondary border border-border flex items-center justify-center flex-shrink-0">
                {isLocked ? (
                  <Lock className="w-6 h-6 text-amber-500" />
                ) : (
                  <AlertCircle className="w-6 h-6 text-destructive" />
                )}
              </div>
              <div className="space-y-1.5">
                <h1 className="font-display text-xl sm:text-2xl font-bold text-foreground">
                  {details?.name || testTitle}
                </h1>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  {isUpstream502
                    ? "The PW test server is temporarily unavailable (502). Please click Try Again in a few seconds."
                    : isLocked
                      ? errorState?.message || "This paid test or DPP quiz is locked on the public test server. Free tests and open batch tests load directly here."
                      : errorState?.message || "This test could not be opened right now."}
                </p>
              </div>
            </div>

            {details && (
              <div className="grid grid-cols-3 gap-3 pt-2">
                <div className="bg-secondary/60 border border-border/50 rounded-xl p-3 text-center">
                  <p className="text-xs text-muted-foreground">Questions</p>
                  <p className="text-lg font-bold mt-0.5 tabular-nums">{details.totalQuestions ?? "—"}</p>
                </div>
                <div className="bg-secondary/60 border border-border/50 rounded-xl p-3 text-center">
                  <p className="text-xs text-muted-foreground">Max Marks</p>
                  <p className="text-lg font-bold mt-0.5 tabular-nums">{details.totalMarks ?? "—"}</p>
                </div>
                <div className="bg-secondary/60 border border-border/50 rounded-xl p-3 text-center">
                  <p className="text-xs text-muted-foreground">Duration</p>
                  <p className="text-lg font-bold mt-0.5 tabular-nums">
                    {details.maxDuration ? `${details.maxDuration}m` : "—"}
                  </p>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              {isQuiz && batchId && subjectId && topicId && (
                <Button
                  onClick={() => void handleOpenMatchingDppPdf()}
                  disabled={dppPdfLoading}
                  className="gap-2 cursor-pointer"
                >
                  {dppPdfLoading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <FileText className="w-4 h-4" />
                  )}
                  Open DPP PDF
                </Button>
              )}
              {isQuiz && (
                <Button
                  variant="secondary"
                  onClick={() => setLocation("/batch/infinite-practice")}
                  className="gap-2 cursor-pointer"
                >
                  <Sparkles className="w-4 h-4" />
                  Interactive Practice
                </Button>
              )}
              <Button
                variant={isQuiz && batchId && subjectId && topicId ? "outline" : "default"}
                onClick={() => void loadTest(true)}
                className="gap-2 cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                Try Again
              </Button>
              <Button variant="outline" onClick={goBack} className="gap-2 cursor-pointer">
                <ArrowLeft className="w-4 h-4" />
                {backHref ? "Return to DPP List" : "Return to Batch"}
              </Button>
            </div>
            {dppPdfError && (
              <p className="text-xs text-destructive pt-1">{dppPdfError}</p>
            )}
          </div>
          <PdfViewerModal
            open={Boolean(activeDppPdf)}
            url={activeDppPdf?.url ?? null}
            title={activeDppPdf?.title}
            onClose={() => setActiveDppPdf(null)}
          />

          {(syllabusHtml || instrHtml) && (
            <div className="bg-card border border-border rounded-2xl overflow-hidden">
              <div className="flex items-center gap-2 border-b border-border px-4 py-3 bg-secondary/30">
                {syllabusHtml && (
                  <button
                    type="button"
                    onClick={() => setInfoTab("syllabus")}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                      infoTab === "syllabus"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Syllabus
                  </button>
                )}
                {instrHtml && (
                  <button
                    type="button"
                    onClick={() => setInfoTab("instructions")}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                      infoTab === "instructions"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Instructions
                  </button>
                )}
              </div>
              <div className="p-5 prose prose-sm dark:prose-invert max-w-none text-sm leading-relaxed [&_p]:text-muted-foreground [&_strong]:text-foreground">
                <SafeMathHtml
                  html={infoTab === "syllabus" && syllabusHtml ? syllabusHtml : instrHtml}
                />
              </div>
            </div>
          )}
        </main>
      </div>
    );
  }

  // ── Submitted Results & Solutions Screen ──────────────────────────────────
  if (submitted && resultsSummary) {
    const filteredReview = flatQuestions.filter((item) => {
      if (reviewFilter === "all") return true;
      const ev = evaluateQuestion(item.q, answerKey[item.q._id], selectedOptions, numericInputs);
      return ev.status === reviewFilter;
    });

    return (
      <div ref={rootRef} className="min-h-screen bg-background text-foreground flex flex-col">
        <header className="sticky top-0 z-30 h-14 border-b border-border px-4 sm:px-6 flex items-center justify-between bg-card/95 backdrop-blur">
          <div className="flex items-center gap-3 min-w-0">
            <Button variant="ghost" size="sm" onClick={goBack} className="gap-1.5 cursor-pointer shrink-0">
              <ArrowLeft className="w-4 h-4" />
              Back
            </Button>
            <h1 className="font-display font-semibold text-sm sm:text-base truncate">
              {testTitle} — Result
            </h1>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {hasHindi && (
              <button
                type="button"
                onClick={() => setLang((l) => (l === "en" ? "hi" : "en"))}
                className="px-2.5 py-1 rounded-md border border-border bg-secondary text-xs font-semibold cursor-pointer"
              >
                {lang === "en" ? "EN" : "HI"}
              </button>
            )}
            <Button size="sm" variant="outline" onClick={handleReattempt} className="gap-1.5 cursor-pointer">
              <RotateCcw className="w-3.5 h-3.5" />
              Reattempt
            </Button>
          </div>
        </header>

        <main className="max-w-5xl w-full mx-auto px-4 py-6 sm:py-8 space-y-6">
          {/* Scoreboard Summary */}
          <div className="bg-card border border-border rounded-2xl p-5 sm:p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                  Performance Summary
                </p>
                <h2 className="font-display text-2xl sm:text-3xl font-bold mt-1 tabular-nums">
                  {resultsSummary.totalScore}{" "}
                  <span className="text-base font-normal text-muted-foreground">
                    / {resultsSummary.maxScore} Marks
                  </span>
                </h2>
              </div>
              <div className="flex items-center gap-5 text-sm tabular-nums">
                <div className="flex items-center gap-1.5 text-muted-foreground">
                  <Clock className="w-4 h-4 text-primary" />
                  <span>{formatClock(resultsSummary.timeTaken)}</span>
                </div>
                <div className="flex items-center gap-1.5 text-muted-foreground">
                  <Trophy className="w-4 h-4 text-amber-500" />
                  <span>{resultsSummary.accuracy}% Accuracy</span>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="bg-secondary/60 border border-border/60 rounded-xl p-3.5">
                <p className="text-xs text-muted-foreground">Correct</p>
                <p className="text-xl font-bold text-emerald-500 mt-0.5 tabular-nums">
                  {resultsSummary.correct}
                </p>
              </div>
              <div className="bg-secondary/60 border border-border/60 rounded-xl p-3.5">
                <p className="text-xs text-muted-foreground">Incorrect</p>
                <p className="text-xl font-bold text-rose-500 mt-0.5 tabular-nums">
                  {resultsSummary.incorrect}
                </p>
              </div>
              <div className="bg-secondary/60 border border-border/60 rounded-xl p-3.5">
                <p className="text-xs text-muted-foreground">Unattempted</p>
                <p className="text-xl font-bold text-foreground mt-0.5 tabular-nums">
                  {resultsSummary.unattempted}
                </p>
              </div>
              <div className="bg-secondary/60 border border-border/60 rounded-xl p-3.5">
                <p className="text-xs text-muted-foreground">Total Qs</p>
                <p className="text-xl font-bold text-foreground mt-0.5 tabular-nums">
                  {flatQuestions.length}
                </p>
              </div>
            </div>

            {resultsSummary.perSection.length > 1 && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                {resultsSummary.perSection.map((sec) => (
                  <div
                    key={sec.id}
                    className="rounded-xl border border-border/70 bg-background/50 p-3.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm truncate">{sec.name}</span>
                      <span className="text-xs font-bold tabular-nums text-primary">
                        {sec.score}/{sec.maxScore}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {sec.correct} correct · {sec.incorrect} wrong · {sec.unattempted} skipped
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Filter Bar for Solution Review */}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <h3 className="font-display text-lg font-semibold">Detailed Solutions</h3>
            <div className="flex items-center gap-1.5 flex-wrap">
              {(
                [
                  { id: "all", label: `All (${flatQuestions.length})` },
                  { id: "correct", label: `Correct (${resultsSummary.correct})` },
                  { id: "incorrect", label: `Incorrect (${resultsSummary.incorrect})` },
                  { id: "unattempted", label: `Unattempted (${resultsSummary.unattempted})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setReviewFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-full text-xs font-medium cursor-pointer transition-colors ${
                    reviewFilter === tab.id
                      ? "bg-primary text-primary-foreground"
                      : "bg-secondary text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* Question-by-Question Review */}
          <div className="space-y-4">
            {filteredReview.map(({ secName, q }, idx) => {
              const ans = answerKey[q._id];
              const ev = evaluateQuestion(q, ans, selectedOptions, numericInputs);
              const qImg =
                buildImgUrl(q.imageIds?.[lang]) || buildImgUrl(q.imageIds?.en);
              const qText = q.texts?.[lang] || q.texts?.en || "";
              const pickedOpts = selectedOptions[q._id] || [];
              const numVal = (numericInputs[q._id] || "").trim();
              const isNum = isNumericQuestion(q);

              return (
                <div key={q._id} className="bg-card border border-border rounded-2xl p-4 sm:p-5 space-y-4">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-semibold text-foreground text-sm">
                        Q{q.questionNumber ?? idx + 1}
                      </span>
                      <span>·</span>
                      <span>{secName}</span>
                      <span>·</span>
                      <span>{isNum ? "Numerical" : q.type || "Single"}</span>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      {ev.status === "correct" && (
                        <span className="inline-flex items-center gap-1 text-emerald-500">
                          <CheckCircle2 className="w-4 h-4" /> +{ev.marks} Marks
                        </span>
                      )}
                      {ev.status === "incorrect" && (
                        <span className="inline-flex items-center gap-1 text-rose-500">
                          <XCircle className="w-4 h-4" /> {ev.marks} Marks
                        </span>
                      )}
                      {ev.status === "unattempted" && (
                        <span className="text-muted-foreground">Unattempted (0)</span>
                      )}
                      {ev.status === "pending" && (
                        <span className="text-amber-500">Answer key unavailable</span>
                      )}
                    </div>
                  </div>

                  {qText && (
                    <SafeMathHtml
                      html={qText}
                      className="text-sm sm:text-base leading-relaxed text-foreground"
                    />
                  )}
                  {qImg && (
                    <div className="bg-white rounded-xl p-3 border border-border/60 overflow-x-auto">
                      <img
                        src={qImg}
                        alt={`Question ${q.questionNumber ?? idx + 1}`}
                        className="max-w-full h-auto mx-auto"
                        loading="lazy"
                      />
                    </div>
                  )}

                  {isNum ? (
                    <div className="flex flex-wrap items-center gap-4 text-sm bg-secondary/50 rounded-xl p-3 border border-border/50">
                      <span>
                        Your Answer:{" "}
                        <strong className="text-foreground">{numVal || "Not Attempted"}</strong>
                      </span>
                      {ans?.solutionText != null && (
                        <span>
                          Correct Answer:{" "}
                          <strong className="text-emerald-500">
                            {ans.solutionText}
                            {ans.solutionTextMax ? ` to ${ans.solutionTextMax}` : ""}
                          </strong>
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {(q.options || []).map((opt, optIdx) => {
                        const isPicked = pickedOpts.includes(opt._id);
                        const isCorrectOpt = ans?.solutions?.includes(opt._id) ?? false;
                        const optLabel =
                          opt.texts?.[lang] || opt.texts?.en || String.fromCharCode(65 + optIdx);
                        const optImg =
                          buildImgUrl(opt.imageIds?.[lang]) || buildImgUrl(opt.imageIds?.en);

                        let borderCls = "border-border/70 bg-secondary/30";
                        if (isCorrectOpt) {
                          borderCls = "border-emerald-500 bg-emerald-500/10 text-foreground";
                        } else if (isPicked && !isCorrectOpt) {
                          borderCls = "border-rose-500 bg-rose-500/10 text-foreground";
                        }

                        return (
                          <div
                            key={opt._id}
                            className={`rounded-xl border px-3.5 py-2.5 text-sm flex items-center gap-3 ${borderCls}`}
                          >
                            <span className="font-bold text-xs w-6 h-6 rounded-full border border-current/30 flex items-center justify-center shrink-0">
                              {String.fromCharCode(65 + optIdx)}
                            </span>
                            <div className="min-w-0 flex-1">
                              {optLabel.trim().length > 2 && (
                                <SafeMathHtml html={optLabel} className="text-sm" />
                              )}
                              {optImg && (
                                <div className="bg-white rounded-lg p-1.5 mt-1 inline-block">
                                  <img src={optImg} alt="" className="max-h-24 w-auto" />
                                </div>
                              )}
                              {optLabel.trim().length <= 2 && !optImg && (
                                <span className="text-xs text-muted-foreground">
                                  Option {optLabel}
                                </span>
                              )}
                            </div>
                            {isCorrectOpt && (
                              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                            )}
                            {isPicked && !isCorrectOpt && (
                              <XCircle className="w-4 h-4 text-rose-500 shrink-0" />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Official Solution */}
                  {Array.isArray(ans?.solutionDescription) && ans.solutionDescription.length > 0 && (
                    <div className="border-t border-border/60 pt-3 space-y-2.5">
                      <p className="text-xs font-semibold uppercase tracking-wider text-primary">
                        Solution
                      </p>
                      {ans.solutionDescription.map((sol, sIdx) => {
                        const solImg =
                          buildImgUrl(sol.imageIds?.[lang]) || buildImgUrl(sol.imageIds?.en);
                        const solText = sol.texts?.[lang] || sol.texts?.en || "";
                        return (
                          <div key={sol._id || sIdx} className="space-y-2">
                            {solText && (
                              <SafeMathHtml
                                html={solText}
                                className="text-sm text-muted-foreground leading-relaxed"
                              />
                            )}
                            {solImg && (
                              <div className="bg-white rounded-xl p-3 border border-border/60 overflow-x-auto">
                                <img
                                  src={solImg}
                                  alt="Solution"
                                  className="max-w-full h-auto mx-auto"
                                  loading="lazy"
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </main>
      </div>
    );
  }

  // ── Active Test CBT Workspace ─────────────────────────────────────────────
  if (!currentQ) return null;

  const qImgUrl =
    buildImgUrl(currentQ.imageIds?.[lang]) || buildImgUrl(currentQ.imageIds?.en);
  const qTextHtml = currentQ.texts?.[lang] || currentQ.texts?.en || "";
  const topicName =
    typeof currentQ.topicId === "object" ? currentQ.topicId?.name : "";
  const isNum = isNumericQuestion(currentQ);
  const isMulti = isMultipleChoiceQuestion(currentQ);
  const options = currentQ.options || [];
  const allShortOptionLabels =
    options.length > 0 &&
    options.every(
      (o) =>
        !o.imageIds?.en?.key &&
        !o.imageIds?.hi?.key &&
        ((o.texts?.[lang] || o.texts?.en || "").trim().length <= 2),
    );
  const passage = currentQ.comprehensionId
    ? paper.comprehensionData?.comprehensions?.find((c) => c._id === currentQ.comprehensionId)
    : undefined;
  const passageImg = passage
    ? buildImgUrl(passage.imageIds?.[lang]) || buildImgUrl(passage.imageIds?.en)
    : null;
  const passageText = passage ? passage.texts?.[lang] || passage.texts?.en || "" : "";

  const timerUrgent = secondsLeft > 0 && secondsLeft <= 300;

  return (
    <div ref={rootRef} className="min-h-screen bg-background text-foreground flex flex-col">
      {/* Exit Confirmation */}
      <AlertDialog open={exitConfirmOpen} onOpenChange={setExitConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave this test?</AlertDialogTitle>
            <AlertDialogDescription>
              Your current unsaved responses in this session will be discarded unless you submit first.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Continue Test</AlertDialogCancel>
            <AlertDialogAction onClick={goBack}>Leave</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Submit Confirmation */}
      <AlertDialog open={submitConfirmOpen} onOpenChange={setSubmitConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Submit Test?</AlertDialogTitle>
            <AlertDialogDescription>
              Review your attempt summary before submitting to view your score and solutions.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="grid grid-cols-3 gap-2.5 py-2 text-center">
            <div className="bg-secondary rounded-xl p-2.5">
              <p className="text-xs text-muted-foreground">Answered</p>
              <p className="text-lg font-bold text-emerald-500 tabular-nums">{counts.answered}</p>
            </div>
            <div className="bg-secondary rounded-xl p-2.5">
              <p className="text-xs text-muted-foreground">Marked</p>
              <p className="text-lg font-bold text-amber-500 tabular-nums">{counts.marked}</p>
            </div>
            <div className="bg-secondary rounded-xl p-2.5">
              <p className="text-xs text-muted-foreground">Unanswered</p>
              <p className="text-lg font-bold tabular-nums">
                {counts.total - counts.answered}
              </p>
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Resume</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleSubmitTest()}>
              Submit Now
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Top Exam Bar */}
      <header className="sticky top-0 z-30 h-14 border-b border-border bg-card/95 backdrop-blur px-3 sm:px-5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setExitConfirmOpen(true)}
            className="h-9 px-2.5 gap-1 cursor-pointer shrink-0"
          >
            <ArrowLeft className="w-4 h-4" />
            <span className="hidden sm:inline">Exit</span>
          </Button>
          <h1 className="font-display font-semibold text-sm sm:text-base truncate">
            {testTitle}
          </h1>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Timer */}
          <div
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs sm:text-sm font-bold tabular-nums ${
              timerUrgent
                ? "border-rose-500/60 bg-rose-500/10 text-rose-500"
                : "border-border bg-secondary text-foreground"
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>{formatClock(secondsLeft)}</span>
            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              className="ml-1 text-muted-foreground hover:text-foreground cursor-pointer"
              title={paused ? "Resume timer" : "Pause timer"}
            >
              {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
            </button>
          </div>

          {hasHindi && (
            <button
              type="button"
              onClick={() => setLang((l) => (l === "en" ? "hi" : "en"))}
              className="h-9 px-2.5 rounded-lg border border-border bg-secondary text-xs font-semibold cursor-pointer hover:border-primary/60"
            >
              {lang === "en" ? "EN" : "HI"}
            </button>
          )}

          <button
            type="button"
            onClick={toggleFullscreen}
            className="hidden sm:flex w-9 h-9 rounded-lg border border-border bg-secondary items-center justify-center text-muted-foreground hover:text-foreground cursor-pointer"
            title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={() => setPaletteOpen((o) => !o)}
            className="lg:hidden h-9 px-2.5 rounded-lg border border-border bg-secondary flex items-center gap-1.5 text-xs font-semibold cursor-pointer"
          >
            <LayoutGrid className="w-4 h-4" />
            <span>
              {activeQIdx + 1}/{activeQuestions.length}
            </span>
          </button>

          <Button
            size="sm"
            onClick={() => setSubmitConfirmOpen(true)}
            disabled={submitting}
            className="h-9 px-3.5 gap-1.5 font-semibold cursor-pointer"
          >
            {submitting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Send className="w-3.5 h-3.5" />
            )}
            <span>Submit</span>
          </Button>
        </div>
      </header>

      {/* Section Tabs */}
      {sections.length > 1 && (
        <div className="border-b border-border bg-card/60 px-3 sm:px-5 py-2 flex items-center gap-2 overflow-x-auto">
          {sections.map((sec, idx) => {
            const active = idx === activeSecIdx;
            const secAnsCount = sec.questions.filter((q) =>
              isQuestionAnswered(q, selectedOptions, numericInputs),
            ).length;
            return (
              <button
                key={sec._id || idx}
                type="button"
                onClick={() => jumpTo(idx, 0)}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  active
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary text-muted-foreground hover:text-foreground"
                }`}
              >
                {sec.name}{" "}
                <span className="opacity-75 tabular-nums">
                  ({secAnsCount}/{sec.questions.length})
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Main Split Workspace */}
      <div className="flex-1 flex min-h-0 relative">
        {/* Left Question Stage */}
        <div className="flex-1 flex flex-col min-w-0">
          <div className="flex-1 overflow-y-auto px-4 sm:px-7 py-5 sm:py-6 space-y-5">
            {/* Question Metadata Line */}
            <div className="flex items-center justify-between gap-3 flex-wrap border-b border-border/60 pb-3">
              <div className="flex items-center gap-2.5 flex-wrap text-xs text-muted-foreground">
                <span className="text-base font-bold text-foreground">
                  Question {currentQ.questionNumber ?? activeQIdx + 1}
                </span>
                <span>·</span>
                <span>
                  {isNum ? "Numerical Value" : isMulti ? "Multiple Correct" : "Single Choice"}
                </span>
                <span>·</span>
                <span className="tabular-nums font-medium text-foreground">
                  +{currentQ.positiveMarks ?? 4} / -{currentQ.negativeMarks ?? 0}
                </span>
                {topicName && (
                  <>
                    <span>·</span>
                    <span className="truncate max-w-[220px]">{topicName}</span>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() =>
                  setMarkedIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(currentQ._id)) next.delete(currentQ._id);
                    else next.add(currentQ._id);
                    return next;
                  })
                }
                className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-md border cursor-pointer transition-colors ${
                  markedIds.has(currentQ._id)
                    ? "border-amber-500/60 bg-amber-500/10 text-amber-500"
                    : "border-border bg-secondary/50 text-muted-foreground hover:text-foreground"
                }`}
              >
                <Bookmark className="w-3.5 h-3.5" />
                {markedIds.has(currentQ._id) ? "Marked" : "Mark"}
              </button>
            </div>

            {/* Comprehension Passage if present */}
            {(passageText || passageImg) && (
              <div className="bg-secondary/40 border border-border rounded-xl p-4 space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Passage
                </p>
                {passageText && <SafeMathHtml html={passageText} className="text-sm leading-relaxed" />}
                {passageImg && (
                  <div className="bg-white rounded-lg p-3 border border-border/50">
                    <img src={passageImg} alt="Passage" className="max-w-full h-auto mx-auto" />
                  </div>
                )}
              </div>
            )}

            {/* Question Stem */}
            <div className="space-y-4">
              {qTextHtml && (
                <SafeMathHtml
                  html={qTextHtml}
                  className="text-base leading-relaxed text-foreground"
                />
              )}
              {qImgUrl && (
                <div className="bg-white rounded-xl p-3 sm:p-4 border border-border/70 shadow-xs overflow-x-auto">
                  <img
                    src={qImgUrl}
                    alt={`Question ${currentQ.questionNumber ?? activeQIdx + 1}`}
                    className="max-w-full h-auto mx-auto select-none"
                  />
                </div>
              )}
              {!qTextHtml && !qImgUrl && (
                <div className="rounded-xl border border-border bg-secondary/40 p-4 text-sm text-muted-foreground flex items-center gap-2">
                  <HelpCircle className="w-4 h-4" />
                  Question content unavailable for this item.
                </div>
              )}
            </div>

            {/* Answer Selection Area */}
            {isNum ? (
              <div className="bg-card border border-border rounded-2xl p-4 sm:p-5 max-w-md space-y-3">
                <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Enter Numerical Answer
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={numericInputs[currentQ._id] || ""}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (/^-?\d*\.?\d*$/.test(v)) {
                      setNumericInputs((prev) => ({ ...prev, [currentQ._id]: v }));
                    }
                  }}
                  placeholder="Type your answer…"
                  className="w-full h-11 px-3.5 rounded-xl bg-background border border-border text-base font-semibold tabular-nums focus:outline-none focus:ring-2 focus:ring-primary"
                />
                <div className="grid grid-cols-4 gap-2 pt-1">
                  {["7", "8", "9", "⌫", "4", "5", "6", "-", "1", "2", "3", ".", "0", "00", "Clear"].map(
                    (key) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setNumericInputs((prev) => {
                            const cur = prev[currentQ._id] || "";
                            let next = cur;
                            if (key === "Clear") next = "";
                            else if (key === "⌫") next = cur.slice(0, -1);
                            else if (key === "-") next = cur.startsWith("-") ? cur.slice(1) : `-${cur}`;
                            else if (key === "." && cur.includes(".")) next = cur;
                            else next = cur + key;
                            return { ...prev, [currentQ._id]: next };
                          });
                        }}
                        className={`h-10 rounded-lg border border-border bg-secondary hover:bg-secondary/80 text-sm font-semibold cursor-pointer ${
                          key === "Clear" ? "col-span-2 text-rose-500" : ""
                        }`}
                      >
                        {key}
                      </button>
                    ),
                  )}
                </div>
              </div>
            ) : allShortOptionLabels ? (
              <div className="space-y-2.5">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {isMulti ? "Select One or More Options" : "Select Answer Option"}
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 max-w-xl">
                  {options.map((opt, idx) => {
                    const selected = (selectedOptions[currentQ._id] || []).includes(opt._id);
                    const label = (opt.texts?.[lang] || opt.texts?.en || String.fromCharCode(65 + idx)).trim();
                    return (
                      <button
                        key={opt._id}
                        type="button"
                        onClick={() => handleToggleOption(currentQ, opt._id)}
                        className={`h-12 rounded-xl border-2 font-bold text-sm flex items-center justify-center gap-2 transition-all cursor-pointer ${
                          selected
                            ? "border-primary bg-primary text-primary-foreground shadow-sm"
                            : "border-border bg-card text-foreground hover:border-primary/60"
                        }`}
                      >
                        <span>Option {label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {isMulti ? "Select One or More Options" : "Select Answer Option"}
                </p>
                <div className="grid grid-cols-1 gap-2.5">
                  {options.map((opt, idx) => {
                    const selected = (selectedOptions[currentQ._id] || []).includes(opt._id);
                    const optText = opt.texts?.[lang] || opt.texts?.en || "";
                    const optImg =
                      buildImgUrl(opt.imageIds?.[lang]) || buildImgUrl(opt.imageIds?.en);
                    const keyLetter = String.fromCharCode(65 + idx);

                    return (
                      <button
                        key={opt._id}
                        type="button"
                        onClick={() => handleToggleOption(currentQ, opt._id)}
                        className={`w-full text-left rounded-xl border p-3.5 flex items-center gap-3.5 transition-all cursor-pointer ${
                          selected
                            ? "border-primary bg-primary/10 ring-1 ring-primary"
                            : "border-border bg-card hover:border-primary/50"
                        }`}
                      >
                        <span
                          className={`w-7 h-7 rounded-full border text-xs font-bold flex items-center justify-center shrink-0 ${
                            selected
                              ? "bg-primary text-primary-foreground border-primary"
                              : "border-border bg-secondary text-foreground"
                          }`}
                        >
                          {keyLetter}
                        </span>
                        <div className="min-w-0 flex-1 space-y-2">
                          {optText && <SafeMathHtml html={optText} className="text-sm text-foreground" />}
                          {optImg && (
                            <div className="bg-white rounded-lg p-2 inline-block border border-border/40">
                              <img src={optImg} alt={`Option ${keyLetter}`} className="max-h-28 w-auto" />
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Sticky Bottom Controls */}
          <footer className="sticky bottom-0 z-20 border-t border-border bg-card/95 backdrop-blur px-3 sm:px-6 py-3 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={goPrev}
                disabled={activeSecIdx === 0 && activeQIdx === 0}
                className="h-9 gap-1 cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
                <span className="hidden sm:inline">Prev</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={handleClearCurrent}
                className="h-9 gap-1.5 text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <Eraser className="w-3.5 h-3.5" />
                <span>Clear</span>
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={handleMarkAndNext}
                className="h-9 gap-1.5 cursor-pointer"
              >
                <Flag className="w-3.5 h-3.5 text-amber-500" />
                <span className="hidden sm:inline">Mark & Next</span>
                <span className="sm:hidden">Mark</span>
              </Button>
              <Button size="sm" onClick={goNext} className="h-9 px-4 gap-1.5 cursor-pointer">
                <span>Save & Next</span>
                <ChevronRight className="w-4 h-4" />
              </Button>
            </div>
          </footer>
        </div>

        {/* Desktop Right Question Palette + Mobile Slide-over */}
        {paletteOpen && (
          <div
            className="fixed inset-0 bg-black/50 z-40 lg:hidden"
            onClick={() => setPaletteOpen(false)}
          />
        )}
        <aside
          className={`${
            paletteOpen
              ? "fixed right-0 top-0 bottom-0 z-50 w-80 max-w-[85vw] flex"
              : "hidden lg:flex lg:w-72 xl:w-80"
          } flex-col border-l border-border bg-card`}
        >
          <div className="h-14 border-b border-border px-4 flex items-center justify-between lg:h-auto lg:py-3">
            <span className="font-display font-semibold text-sm">Question Palette</span>
            <button
              type="button"
              onClick={() => setPaletteOpen(false)}
              className="lg:hidden w-8 h-8 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Counts Legend */}
          <div className="grid grid-cols-2 gap-2 p-3.5 border-b border-border/70 text-[11px] tabular-nums">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-sm bg-emerald-500 shrink-0" />
              <span>Answered ({counts.answered})</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-sm bg-rose-500/80 shrink-0" />
              <span>Not Answered ({counts.notAnswered})</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-sm bg-amber-500 shrink-0" />
              <span>Marked ({counts.marked + counts.markedAndAnswered})</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-sm bg-secondary border border-border shrink-0" />
              <span>Not Visited ({counts.notVisited})</span>
            </div>
          </div>

          {/* Section Question Grid */}
          <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
              {activeSection?.name}
            </p>
            <div className="grid grid-cols-5 gap-2">
              {activeQuestions.map((q, idx) => {
                const isCurrent = idx === activeQIdx;
                const isAns = isQuestionAnswered(q, selectedOptions, numericInputs);
                const isMark = markedIds.has(q._id);
                const isVis = visitedIds.has(q._id);

                let cls = "bg-secondary text-muted-foreground border-border hover:border-primary/50";
                if (isAns && isMark) {
                  cls = "bg-amber-500 text-white border-amber-500";
                } else if (isMark) {
                  cls = "bg-amber-500/20 text-amber-500 border-amber-500/60";
                } else if (isAns) {
                  cls = "bg-emerald-500 text-white border-emerald-500";
                } else if (isVis) {
                  cls = "bg-rose-500/15 text-rose-500 border-rose-500/50";
                }

                return (
                  <button
                    key={q._id}
                    type="button"
                    onClick={() => jumpTo(activeSecIdx, idx)}
                    className={`h-9 rounded-lg border text-xs font-bold tabular-nums transition-all cursor-pointer ${cls} ${
                      isCurrent ? "ring-2 ring-primary ring-offset-1 ring-offset-card" : ""
                    }`}
                  >
                    {q.questionNumber ?? idx + 1}
                  </button>
                );
              })}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
