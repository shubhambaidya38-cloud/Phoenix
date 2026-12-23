import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Bookmark,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Eraser,
  FileText,
  LayoutGrid,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Trophy,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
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

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface DppPdfQuizPlayerProps {
  pdfUrl: string;
  title: string;
  durationMinutes?: number;
  expectedQuestions?: number;
  onBack: () => void;
  onRetryNative?: () => void;
}

interface TextItemPos {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CropRect {
  pageNum: number;
  x: number;
  yStart: number;
  width: number;
  height: number;
}

interface ExtractedQuestion {
  num: number;
  rects: CropRect[];
}

interface AnswerEntry {
  kind: "choice" | "numeric" | "text";
  value: string; // e.g. "B", "A,C", "4.5", or "(5/3,3)"
}

interface ParsedDppPdf {
  questionPages: number[];
  answerKeyPages: number[];
  solutionPages: number[];
  questions: ExtractedQuestion[];
  answerKey: Record<number, AnswerEntry>;
  isTwoColumn: boolean;
}

const OPTION_LETTERS = ["A", "B", "C", "D"] as const;

function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function getPageTextItems(tc: any, pageHeight: number): TextItemPos[] {
  const out: TextItemPos[] = [];
  const items = Array.isArray(tc?.items) ? tc.items : [];
  for (const raw of items) {
    const str = String(raw?.str ?? "").trim();
    if (!str || !Array.isArray(raw?.transform)) continue;
    const x = Number(raw.transform[4] || 0);
    const y = pageHeight - Number(raw.transform[5] || 0);
    const width = Number(raw.width || 0);
    const height = Number(raw.height || Math.abs(raw.transform[3] || 10));
    out.push({ str, x, y, width, height });
  }
  return out;
}

function isFooterOrBrandLine(s: string): boolean {
  return /master\s+ncert|pw\s+books\s+app|physics\s+wallah|android\s+app|ios\s+app|scan\s+the\s+qr\s+code/i.test(
    s,
  );
}

function isHeaderBadgeLine(s: string): boolean {
  return /^(JEE|NEET|BOARDS|FOUNDATION|DPP\s*:|PARISHRAM|ARJUNA|LAKSHYA|PRAYAS|YAKEEN|UDEESH|UDAAN)$/i.test(
    s.trim(),
  );
}

interface RowSpan {
  str: string;
  x: number;
  xEnd: number;
  y: number;
  items: TextItemPos[];
}

function groupIntoRows(items: TextItemPos[], yTolerance = 4.5): TextItemPos[][] {
  const sorted = [...items].sort((a, b) => {
    if (Math.abs(a.y - b.y) <= yTolerance) return a.x - b.x;
    return a.y - b.y;
  });
  const rows: TextItemPos[][] = [];
  for (const it of sorted) {
    let placed = false;
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 3); i--) {
      const refY = rows[i][0].y;
      if (Math.abs(it.y - refY) <= yTolerance) {
        rows[i].push(it);
        placed = true;
        break;
      }
    }
    if (!placed) rows.push([it]);
  }
  for (const r of rows) r.sort((a, b) => a.x - b.x);
  return rows;
}

function mergeRowSpans(row: TextItemPos[], maxGap = 14): RowSpan[] {
  const spans: RowSpan[] = [];
  for (const it of row) {
    const itEnd = it.x + Math.max(it.width, it.str.length * 4.2);
    const prev = spans[spans.length - 1];
    if (prev) {
      const gap = it.x - prev.xEnd;
      if (gap <= maxGap) {
        // Avoid adding spaces inside split parentheses like "(" "d" ")"
        const noSpace =
          prev.str.endsWith("(") ||
          it.str.startsWith(")") ||
          it.str === "," ||
          it.str === ".";
        prev.str = noSpace ? `${prev.str}${it.str}` : `${prev.str} ${it.str}`;
        prev.xEnd = Math.max(prev.xEnd, itEnd);
        prev.items.push(it);
        continue;
      }
    }
    spans.push({ str: it.str, x: it.x, xEnd: itEnd, y: it.y, items: [it] });
  }
  return spans;
}

function normalizePageText(items: TextItemPos[]): string {
  const rows = groupIntoRows(items, 5);
  return rows
    .map((r) => mergeRowSpans(r, 40).map((s) => s.str).join(" "))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseAnswerToken(rawValue: string, allowFreeform: boolean): AnswerEntry | null {
  const trimmed = rawValue.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;

  // Choice: "(B)", "B", "(A,C)", "(A, B)", "A, C"
  const choice = trimmed.match(/^\(?\s*([A-D](?:\s*,\s*[A-D])*)\s*\)?\.?$/i);
  if (choice) {
    return {
      kind: "choice",
      value: choice[1].replace(/\s+/g, "").toUpperCase(),
    };
  }

  // Plain concatenated multi-choice like "(AC)" or "(BCD)"
  const multiCompact = trimmed.match(/^\(\s*([A-D]{2,4})\s*\)$/i);
  if (multiCompact) {
    const letters = Array.from(new Set(multiCompact[1].toUpperCase().split(""))).sort();
    return { kind: "choice", value: letters.join(",") };
  }

  // Numeric: "(3.5)", "[25]", "3.5", "(-2)", "0", "12"
  const num = trimmed.match(/^[[(]?\s*(-?\d+(?:\.\d+)?)\s*[\])]?$/);
  if (num) {
    return { kind: "numeric", value: num[1] };
  }

  // Freeform math / interval / coordinate answer (only allowed on confirmed Answer Key pages!)
  if (
    allowFreeform &&
    trimmed.length >= 1 &&
    trimmed.length <= 60 &&
    !isFooterOrBrandLine(trimmed) &&
    !/^(answer|key|hints?|solutions?|text\s+solution|video\s+solution)/i.test(trimmed)
  ) {
    return { kind: "text", value: trimmed };
  }

  return null;
}

function extractAnswerKeyFromItems(
  items: TextItemPos[],
  pageWidth: number,
  options?: { allowFreeform?: boolean; minY?: number },
): Record<number, AnswerEntry> {
  const answers: Record<number, AnswerEntry> = {};
  const allowFreeform = Boolean(options?.allowFreeform);
  const minY = options?.minY ?? -1;

  const filtered = items.filter((it) => it.y >= minY && !isFooterOrBrandLine(it.str));
  const rows = groupIntoRows(filtered, 5.5);

  // Pass 1: horizontal merged spans (handles Lakshya split "(", "d", ")" grid keys AND inline "Q1 (B)" / "1. (b)" / "Q1: B")
  for (const row of rows) {
    // Tight gap merge joins "1." + "(" + "d" + ")" -> "1. (d)" while keeping adjacent grid columns separate
    const tightSpans = mergeRowSpans(row, 16);
    for (const sp of tightSpans) {
      const s = sp.str.trim();
      // Matches "Q1 (B)", "1. (d)", "Q1: B", "Q12 (A,C)", "Q5 (3.5)", "1. C", "1) (a)"
      const m = s.match(
        /^(?:Q\.?\s*)?(\d{1,3})\s*(?:[.):\-]|\s)\s*(\(\s*[A-D](?:\s*,\s*[A-D])*\s*\)|\(\s*[A-D]{2,4}\s*\)|\(-?\d+(?:\.\d+)?\)|[A-D](?=\s*$)|[A-D](?:\s*,\s*[A-D])+)\.?$/i,
      );
      if (m) {
        const num = Number(m[1]);
        if (num >= 1 && num <= 200 && !answers[num]) {
          const parsed = parseAnswerToken(m[2], false);
          if (parsed) answers[num] = parsed;
        }
      }
    }

    // Also scan globally across the merged row string for packed horizontal grid pairs like "1. (d) 2. (a) 3. (d) ..."
    const rowCompact = mergeRowSpans(row, 10)
      .map((sp) => sp.str)
      .join(" ");
    const gridRe = /(?:^|\s)(?:Q\.?\s*)?(\d{1,3})\s*[.):\-]?\s*\(\s*([A-D](?:\s*,\s*[A-D])*|-?\d+(?:\.\d+)?)\s*\)/gi;
    let gm: RegExpExecArray | null;
    while ((gm = gridRe.exec(rowCompact)) !== null) {
      const num = Number(gm[1]);
      if (num >= 1 && num <= 200 && !answers[num]) {
        const parsed = parseAnswerToken(`(${gm[2]})`, false);
        if (parsed) answers[num] = parsed;
      }
    }
  }

  // Pass 2: 2-column or wide-gap separate label + value items on the same horizontal row
  // (e.g. PW standard: "Q1@29,105 | (B)@62,105", PARISHRAM: "Q1@17,83 | C@51,83", Prayas: "Q5@29,195 | x ∈ (−∞, −2) ∪ (−1, ∞)@62,195")
  const colSplitX = pageWidth * 0.46;
  for (const row of rows) {
    // Split row into logical cells (so col 0 Q1 doesn't eat col 1 Q8 value)
    const labelItems = row.filter((it) => {
      if (!/^(?:Q\.?\s*)?(\d{1,3})[.):\-]?$/i.test(it.str)) return false;
      // Avoid standalone huge numbers or bare decimals
      return true;
    });

    for (let li = 0; li < labelItems.length; li++) {
      const qItem = labelItems[li];
      const lm = qItem.str.match(/^(?:Q\.?\s*)?(\d{1,3})[.):\-]?$/i);
      if (!lm) continue;
      const num = Number(lm[1]);
      if (num < 1 || num > 200 || answers[num]) continue;

      const isQPrefixed = /^Q/i.test(qItem.str);
      // Bound horizontal search before next label item in the same row (or half page)
      const nextLabel = labelItems[li + 1];
      const sameColRightLimit = nextLabel
        ? nextLabel.x - 4
        : qItem.x < colSplitX
          ? colSplitX + 20
          : pageWidth - 10;

      const rightTokens = row.filter(
        (it) =>
          it !== qItem &&
          it.x > qItem.x + 4 &&
          it.x < sameColRightLimit &&
          it.x - qItem.x <= 240,
      );
      if (rightTokens.length === 0) continue;

      // Join tokens belonging to this label's answer value
      const combined = mergeRowSpans(rightTokens, 14)
        .map((sp) => sp.str)
        .join(" ")
        .trim();

      // Guard: on non-Q labels, require parens or single letter if strict
      const strictEntry = parseAnswerToken(combined, false);
      if (strictEntry && (isQPrefixed || /^\(/.test(combined) || /^[A-D]$/i.test(combined))) {
        answers[num] = strictEntry;
        continue;
      }

      // Freeform math/interval/coordinate answers (only on confirmed Answer Key pages, only Q-prefixed or tight column gap)
      if (allowFreeform && (isQPrefixed || /[.):]/.test(qItem.str))) {
        const free = parseAnswerToken(combined, true);
        if (free) answers[num] = free;
      }
    }
  }

  return answers;
}

function extractAnswersFromSolutionsText(
  solutionPagesItems: TextItemPos[][],
  pageWidths: number[],
): Record<number, AnswerEntry> {
  const found: Record<number, AnswerEntry> = {};

  for (let i = 0; i < solutionPagesItems.length; i++) {
    const items = solutionPagesItems[i];
    const width = pageWidths[i] || 600;
    const splitX = width * 0.48;

    // Sort in 2-column reading order (left col top->bottom, then right col top->bottom)
    const sorted = [...items].sort((a, b) => {
      const colA = a.x > splitX ? 1 : 0;
      const colB = b.x > splitX ? 1 : 0;
      if (colA !== colB) return colA - colB;
      if (Math.abs(a.y - b.y) <= 5) return a.x - b.x;
      return a.y - b.y;
    });

    const fullText = sorted.map((it) => it.str).join(" ");
    // Split on solution question headers like "Q1 Text Solution:" / "Q1." / "1."
    const blockRe =
      /(?:^|\s)(?:Q\.?\s*(\d{1,3})\s*(?:Text\s*Solution|[:.)\-]|$))([\s\S]*?)(?=(?:\sQ\.?\s*\d{1,3}\s*(?:Text\s*Solution|[:.)\-]|$))|$)/gi;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(fullText)) !== null) {
      const num = Number(m[1]);
      if (num < 1 || num > 200 || found[num]) continue;
      const body = m[2] || "";
      const ansMatch = body.match(
        /(?:correct\s+(?:answer|option)\s+(?:is\s*)?(?:option\s*)?\(?\s*([A-D])\s*\)?|option\s*\(?\s*([A-D])\s*\)?\s*is\s*correct|hence,?\s*(?:option\s*)?\(\s*([A-D])\s*\)|\b(?:ans(?:wer)?\.?)\s*[:\-]?\s*\(?\s*([A-D])\s*\)?\b)/i,
      );
      const letter = (ansMatch?.[1] || ansMatch?.[2] || ansMatch?.[3] || ansMatch?.[4] || "").toUpperCase();
      if (letter) found[num] = { kind: "choice", value: letter };
    }
  }

  return found;
}

function detectPageAnswerKeyHeadingY(items: TextItemPos[]): number | null {
  const rows = groupIntoRows(items, 6);
  for (const row of rows) {
    const joined = row.map((it) => it.str).join(" ").trim();
    if (
      /^\s*answer\s*keys?\s*$/i.test(joined) ||
      /^\s*answers?\s*(?:&|and)\s*solutions?\s*$/i.test(joined) ||
      /^\s*answers?\s*$/i.test(joined)
    ) {
      return Math.min(...row.map((it) => it.y));
    }
  }
  return null;
}

function isSolutionPageText(pageText: string): boolean {
  return /\bhints?\s*(?:&|and)\s*solutions?\b|\btext\s*solution\s*:|\bvideo\s*solution\s*:|\bdetailed\s*solutions?\b|\banswer\s*with\s*solutions?\b/i.test(
    pageText,
  );
}

function countChoiceOptionTokens(items: TextItemPos[]): number {
  let count = 0;
  for (const it of items) {
    if (/^\([A-D]\)/i.test(it.str) && it.str.length > 3) count++;
    else if (/^\([A-D]\)$/i.test(it.str)) count++;
  }
  return count;
}

function selectAscendingMarkers<T extends { num: number }>(raw: T[]): T[] {
  // Group candidate occurrences by reading order and extract the best strictly increasing sequence
  if (raw.length === 0) return [];
  const chosen: T[] = [];
  const seen = new Set<number>();

  // Filter out huge backward jumps (e.g. a stray "1." or "2." inside a question figure)
  for (const m of raw) {
    if (seen.has(m.num)) continue;
    const prev = chosen[chosen.length - 1];
    if (!prev) {
      // Prefer starting near 1; ignore a stray large number like "25." before Q1
      if (m.num <= 3) {
        chosen.push(m);
        seen.add(m.num);
      }
      continue;
    }
    if (m.num > prev.num && m.num <= prev.num + 6) {
      chosen.push(m);
      seen.add(m.num);
    }
  }

  // Fallback if starting marker wasn't <= 3 (e.g., partial DPP starting at Q5)
  if (chosen.length === 0) {
    for (const m of raw) {
      if (seen.has(m.num)) continue;
      const prev = chosen[chosen.length - 1];
      if (!prev || m.num > prev.num) {
        chosen.push(m);
        seen.add(m.num);
      }
    }
  }

  return chosen;
}

async function analyzeDppPdf(doc: pdfjsLib.PDFDocumentProxy): Promise<ParsedDppPdf> {
  interface PageMeta {
    pageNum: number;
    width: number;
    height: number;
    items: TextItemPos[];
    pageText: string;
    hasAnswerHeading: boolean;
    answerHeadingY: number | null;
    hasSolutionHeading: boolean;
    prelimAnswerCount: number;
    isAnswerKeyPage: boolean;
    isSolutionPage: boolean;
    colBottom: [number, number];
    colTop: [number, number];
  }

  const pagesMeta: PageMeta[] = [];

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const items = getPageTextItems(tc, vp.height);
    const pageText = normalizePageText(items);

    const answerHeadingY = detectPageAnswerKeyHeadingY(items);
    const hasAnswerHeading =
      answerHeadingY !== null ||
      /\banswer\s*keys?\b|\banswers?\s+key\b/i.test(pageText);
    const hasSolutionHeading = isSolutionPageText(pageText);

    const prelimAnswers = extractAnswerKeyFromItems(items, vp.width, { allowFreeform: false });
    const prelimAnswerCount = Object.keys(prelimAnswers).length;

    pagesMeta.push({
      pageNum: p,
      width: vp.width,
      height: vp.height,
      items,
      pageText,
      hasAnswerHeading,
      answerHeadingY,
      hasSolutionHeading,
      prelimAnswerCount,
      isAnswerKeyPage: false,
      isSolutionPage: false,
      colBottom: [vp.height - 32, vp.height - 32],
      colTop: [68, 68],
    });
  }

  // Classify Answer Key vs Solution vs Question pages cleanly
  // Find the first page that starts back matter (Answer Key or Hints & Solutions)
  let firstBackMatterPage = doc.numPages + 1;
  let inlineAnswerKeyPage: number | null = null;

  for (const pm of pagesMeta) {
    // Check if this page is a headingless Answer Key grid (e.g. Lakshya PYQ p7: many sequential pairs, low prose)
    const optionCount = countChoiceOptionTokens(pm.items);
    const avgItemLen =
      pm.items.length > 0
        ? pm.items.reduce((acc, it) => acc + it.str.length, 0) / pm.items.length
        : 0;
    const looksLikeHeadinglessAnswerGrid =
      pm.pageNum >= 2 &&
      pm.prelimAnswerCount >= 5 &&
      !pm.hasSolutionHeading &&
      avgItemLen <= 8.5 &&
      !/solve\s+the|following|which\s+of\s+the|statement\s+i|assertion/i.test(pm.pageText);

    // Inline Answer Key at the bottom of the last question page (heading sits below y = 30% of page height)
    const isInlineAnswerOnQuestionPage =
      pm.hasAnswerHeading &&
      pm.answerHeadingY !== null &&
      pm.answerHeadingY > pm.height * 0.3 &&
      (optionCount >= 4 || /Q\s*1\b/i.test(pm.pageText.slice(0, 180)));

    if (isInlineAnswerOnQuestionPage && !pm.hasSolutionHeading) {
      inlineAnswerKeyPage = pm.pageNum;
      pm.isAnswerKeyPage = false; // Still contains questions above answerHeadingY!
      if (pm.pageNum + 1 < firstBackMatterPage) firstBackMatterPage = pm.pageNum + 1;
      continue;
    }

    if (pm.hasAnswerHeading && !pm.hasSolutionHeading) {
      pm.isAnswerKeyPage = true;
      if (pm.pageNum < firstBackMatterPage) firstBackMatterPage = pm.pageNum;
    } else if (looksLikeHeadinglessAnswerGrid) {
      pm.isAnswerKeyPage = true;
      if (pm.pageNum < firstBackMatterPage) firstBackMatterPage = pm.pageNum;
    } else if (pm.hasSolutionHeading) {
      pm.isSolutionPage = true;
      if (pm.pageNum < firstBackMatterPage) firstBackMatterPage = pm.pageNum;
    } else if (pm.pageNum === doc.numPages && pm.prelimAnswerCount >= 3 && doc.numPages >= 2) {
      pm.isAnswerKeyPage = true;
      if (pm.pageNum < firstBackMatterPage) firstBackMatterPage = pm.pageNum;
    }
  }

  // Mark EVERY page strictly after the first Answer Key/Solution page as solution/back-matter (never as questions!)
  for (const pm of pagesMeta) {
    if (pm.pageNum > firstBackMatterPage && !pm.isAnswerKeyPage) {
      const avgItemLen =
        pm.items.length > 0
          ? pm.items.reduce((acc, it) => acc + it.str.length, 0) / pm.items.length
          : 0;
      const isCompactContinuationKey =
        !pm.hasSolutionHeading &&
        (pm.hasAnswerHeading || (pm.prelimAnswerCount >= 5 && avgItemLen <= 8.5));
      if (isCompactContinuationKey) {
        pm.isAnswerKeyPage = true;
      } else {
        pm.isSolutionPage = true;
      }
    }
  }

  // Detect corrupted ToUnicode CMap / garbled-glyph PDFs (e.g., PW exports emitting raw CID codes 0x00..0x1f)
  const sampleTextChars = pagesMeta
    .flatMap((pm) => pm.items.map((it) => it.str))
    .join("");
  const controlCount = [...sampleTextChars].filter((ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 && code !== 9 && code !== 10 && code !== 13;
  }).length;
  const isGarbledCMap =
    sampleTextChars.length >= 40 && controlCount / sampleTextChars.length >= 0.35;

  if (isGarbledCMap && pagesMeta.length >= 2) {
    // Trailing compact page is the visual Answer Key — exclude it from question pages
    for (let i = pagesMeta.length - 1; i >= 1; i--) {
      const pm = pagesMeta[i];
      if (pm.items.length > 0 && pm.items.length <= 130 && pagesMeta[i - 1].items.length > pm.items.length * 2.2) {
        pm.isAnswerKeyPage = true;
        pm.isSolutionPage = false;
      } else {
        break;
      }
    }
  }

  const questionPages: number[] = [];
  const answerKeyPages: number[] = [];
  const solutionPages: number[] = [];
  const answerKey: Record<number, AnswerEntry> = {};

  for (const pm of pagesMeta) {
    if (pm.isAnswerKeyPage) {
      answerKeyPages.push(pm.pageNum);
      const pageAns = extractAnswerKeyFromItems(pm.items, pm.width, { allowFreeform: true });
      for (const [k, v] of Object.entries(pageAns)) {
        const num = Number(k);
        if (!answerKey[num]) answerKey[num] = v;
      }
    } else if (pm.isSolutionPage) {
      solutionPages.push(pm.pageNum);
    } else {
      questionPages.push(pm.pageNum);
      if (inlineAnswerKeyPage === pm.pageNum && pm.answerHeadingY !== null) {
        answerKeyPages.push(pm.pageNum);
        const pageAns = extractAnswerKeyFromItems(pm.items, pm.width, {
          allowFreeform: true,
          minY: pm.answerHeadingY,
        });
        for (const [k, v] of Object.entries(pageAns)) {
          const num = Number(k);
          if (!answerKey[num]) answerKey[num] = v;
        }
      }
    }

    // Compute footer & top content boundaries
    let footerY = pm.height - 28;
    for (const it of pm.items) {
      if (isFooterOrBrandLine(it.str) && it.y > pm.height * 0.72) {
        footerY = Math.min(footerY, it.y - 12);
      }
    }
    if (inlineAnswerKeyPage === pm.pageNum && pm.answerHeadingY !== null) {
      footerY = Math.min(footerY, pm.answerHeadingY - 10);
    }
    pm.colBottom = [footerY, footerY];

    const colSplitX = pm.width * 0.46;
    const contentTopCandidates: [number[], number[]] = [[], []];
    for (const it of pm.items) {
      if (it.y < 36 || it.y > pm.height * 0.35) continue;
      if (isFooterOrBrandLine(it.str) || isHeaderBadgeLine(it.str)) continue;
      const col = it.x > colSplitX ? 1 : 0;
      contentTopCandidates[col].push(it.y);
    }
    for (const col of [0, 1] as const) {
      if (contentTopCandidates[col].length > 0) {
        const minY = Math.min(...contentTopCandidates[col]);
        pm.colTop[col] = Math.max(26, minY - 16);
      }
    }
  }

  // Detect question start markers on question pages ONLY
  interface Marker {
    num: number;
    prefixed: boolean;
    pageNum: number;
    col: 0 | 1;
    x: number;
    y: number;
    pageWidth: number;
    pageHeight: number;
  }

  const rawQPrefixed: Marker[] = [];
  const rawNumbered: Marker[] = [];

  for (const pm of pagesMeta) {
    if (pm.isAnswerKeyPage || pm.isSolutionPage) continue;
    const roughSplitX = pm.width * 0.46;
    const maxY = pm.colBottom[0];

    for (const it of pm.items) {
      if (it.y > maxY || it.y < 24) continue;
      const col: 0 | 1 = it.x >= roughSplitX ? 1 : 0;
      const nearLeftMargin =
        col === 0 ? it.x < pm.width * 0.14 : it.x >= pm.width * 0.44 && it.x < pm.width * 0.64;
      if (!nearLeftMargin) continue;

      // Style A: "Q1", "Q1.", "Q1:", "Q.1", "Q 1", or "Q1 The value..."
      const qm = it.str.match(/^Q\.?\s*(\d{1,3})(?:\s*[.):\-]|\s+[A-Z(]|$)/);
      if (qm) {
        const num = Number(qm[1]);
        if (num >= 1 && num <= 200) {
          rawQPrefixed.push({
            num,
            prefixed: true,
            pageNum: pm.pageNum,
            col,
            x: it.x,
            y: it.y,
            pageWidth: pm.width,
            pageHeight: pm.height,
          });
        }
        continue;
      }

      // Style B: "1.", "1)", "2." (NO Q prefix — e.g. Lakshya JEE PYQ Practice Sheets)
      const nm = it.str.match(/^(\d{1,3})\s*[.)](?:\s|$)/);
      if (nm && !/^\d+\.\d+/.test(it.str)) {
        const num = Number(nm[1]);
        if (num >= 1 && num <= 200) {
          rawNumbered.push({
            num,
            prefixed: false,
            pageNum: pm.pageNum,
            col,
            x: it.x,
            y: it.y,
            pageWidth: pm.width,
            pageHeight: pm.height,
          });
        }
      }
    }
  }

  // Prefer Q-prefixed markers when present; otherwise fall back to numbered "1." / "1)" markers
  const activeRaw = rawQPrefixed.length >= 2 ? rawQPrefixed : rawNumbered;

  // Fallback for corrupted-CMap PDFs: detect repeated column left-margin glyph prefix (e.g. charCode 15 = "Q")
  let garbledMarkers: Marker[] = [];
  if (activeRaw.length < 2 && isGarbledCMap) {
    const qPages = pagesMeta.filter((pm) => !pm.isAnswerKeyPage && !pm.isSolutionPage);
    // Find the LEFTMOST column-margin cluster (with >=2 items) so indented option lines are ignored
    const leftmostBucket = (vals: number[], tol = 5): number | null => {
      if (vals.length === 0) return null;
      const sorted = [...vals].sort((a, b) => a - b);
      const clusters: number[][] = [];
      for (const v of sorted) {
        const last = clusters[clusters.length - 1];
        if (last && v - last[0] <= tol) last.push(v);
        else clusters.push([v]);
      }
      const valid = clusters.find((c) => c.length >= 2);
      return valid ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
    };

    // Anchor on column 0's leftmost margin to find the exact "Q" glyph code, then match both columns
    const marginCands: Array<{ pm: PageMeta; col: 0 | 1; it: TextItemPos }> = [];
    const leadCounts = new Map<number, number>();
    const col0ByPage = new Map<number, number>();

    for (const pm of qPages) {
      const col0Xs = pm.items
        .filter((it) => it.x < pm.width * 0.14 && it.y > 90 && it.y < pm.colBottom[0])
        .map((it) => it.x);
      const c0X = leftmostBucket(col0Xs, 5);
      if (c0X === null) continue;
      col0ByPage.set(pm.pageNum, c0X);
      for (const it of pm.items) {
        if (it.y <= 90 || it.y >= pm.colBottom[0]) continue;
        if (Math.abs(it.x - c0X) <= 3.5) {
          const ch = it.str.charCodeAt(0);
          if (ch !== 32) leadCounts.set(ch, (leadCounts.get(ch) || 0) + 1);
        }
      }
    }

    let bestLead = -1;
    let bestLeadCount = 0;
    for (const [ch, cnt] of leadCounts.entries()) {
      if (cnt > bestLeadCount) { bestLead = ch; bestLeadCount = cnt; }
    }

    if (bestLead >= 0 && bestLeadCount >= 2) {
      for (const pm of qPages) {
        const c0X = col0ByPage.get(pm.pageNum);
        const col1LeadXs = pm.items
          .filter(
            (it) =>
              it.x >= pm.width * 0.48 &&
              it.x < pm.width * 0.62 &&
              it.y > 90 &&
              it.y < pm.colBottom[0] &&
              it.str.charCodeAt(0) === bestLead,
          )
          .map((it) => it.x);
        const c1X = leftmostBucket(col1LeadXs, 5);

        for (const it of pm.items) {
          if (it.y <= 90 || it.y >= pm.colBottom[0]) continue;
          if (it.str.charCodeAt(0) !== bestLead) continue;
          if (c0X != null && Math.abs(it.x - c0X) <= 3.5) {
            marginCands.push({ pm, col: 0, it });
          } else if (c1X != null && Math.abs(it.x - c1X) <= 3.5) {
            marginCands.push({ pm, col: 1, it });
          }
        }
      }

      const ordered = marginCands.sort((a, b) => {
        if (a.pm.pageNum !== b.pm.pageNum) return a.pm.pageNum - b.pm.pageNum;
        if (a.col !== b.col) return a.col - b.col;
        return a.it.y - b.it.y;
      });
      let seq = 1;
      for (const c of ordered) {
        const prev = garbledMarkers[garbledMarkers.length - 1];
        if (prev && prev.pageNum === c.pm.pageNum && prev.col === c.col && Math.abs(prev.y - c.it.y) < 18) {
          continue;
        }
        garbledMarkers.push({
          num: seq++,
          prefixed: true,
          pageNum: c.pm.pageNum,
          col: c.col,
          x: c.it.x,
          y: c.it.y,
          pageWidth: c.pm.width,
          pageHeight: c.pm.height,
        });
      }
    }
  }

  // Determine 2-column vs 1-column layout AND dynamic splitX from actual column-2 markers
  const effectiveRaw = activeRaw.length >= 2 ? activeRaw : garbledMarkers;
  const col2Markers = effectiveRaw.filter((m) => m.col === 1);
  const isTwoColumn = col2Markers.length >= 1;

  const sortMarkers = (list: Marker[]) =>
    list
      .map((m) => ({ ...m, col: (isTwoColumn ? m.col : 0) as 0 | 1 }))
      .sort((a, b) => {
        if (a.pageNum !== b.pageNum) return a.pageNum - b.pageNum;
        if (a.col !== b.col) return a.col - b.col;
        return a.y - b.y;
      });

  const markers =
    activeRaw.length >= 2
      ? selectAscendingMarkers(sortMarkers(activeRaw))
      : garbledMarkers;

  // Cross-check missing answer entries against Hints & Solutions pages
  if (solutionPages.length > 0 && markers.length > 0) {
    const solMetas = pagesMeta.filter((pm) => pm.isSolutionPage);
    const solDerived = extractAnswersFromSolutionsText(
      solMetas.map((pm) => pm.items),
      solMetas.map((pm) => pm.width),
    );
    for (const [k, v] of Object.entries(solDerived)) {
      const num = Number(k);
      if (!answerKey[num]) answerKey[num] = v;
    }
  }

  // Build dynamic splitX per page so no characters are sliced near the gutter
  const globalCol2MinX = col2Markers.length
    ? Math.min(...col2Markers.map((m) => m.x))
    : null;

  const slots: Array<{ pageNum: number; col: 0 | 1; x: number; width: number; topY: number; bottomY: number }> = [];
  for (const pm of pagesMeta) {
    if (pm.isAnswerKeyPage || pm.isSolutionPage) continue;
    if (isTwoColumn) {
      const pageCol2 = col2Markers.filter((m) => m.pageNum === pm.pageNum);
      const refCol2X = pageCol2.length
        ? Math.min(...pageCol2.map((m) => m.x))
        : (globalCol2MinX ?? pm.width * 0.52);
      const splitX = Math.max(pm.width * 0.44, Math.min(pm.width * 0.56, refCol2X - 8));
      slots.push({
        pageNum: pm.pageNum,
        col: 0,
        x: 10,
        width: splitX - 14,
        topY: pm.colTop[0],
        bottomY: pm.colBottom[0],
      });
      slots.push({
        pageNum: pm.pageNum,
        col: 1,
        x: splitX + 1,
        width: pm.width - splitX - 11,
        topY: pm.colTop[1],
        bottomY: pm.colBottom[1],
      });
    } else {
      slots.push({
        pageNum: pm.pageNum,
        col: 0,
        x: 10,
        width: pm.width - 20,
        topY: pm.colTop[0],
        bottomY: pm.colBottom[0],
      });
    }
  }

  const slotIndex = (pageNum: number, col: 0 | 1) =>
    slots.findIndex((s) => s.pageNum === pageNum && s.col === col);

  const questions: ExtractedQuestion[] = [];
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i];
    const next = markers[i + 1];
    const startSlotIdx = slotIndex(cur.pageNum, cur.col);
    if (startSlotIdx < 0) continue;

    const startSlot = slots[startSlotIdx];
    const yStart = Math.max(startSlot.topY - 8, cur.y - 16);
    const rects: CropRect[] = [];

    if (next) {
      const endSlotIdx = slotIndex(next.pageNum, next.col);
      if (endSlotIdx === startSlotIdx) {
        const yEnd = Math.max(yStart + 36, next.y - 14);
        rects.push({
          pageNum: startSlot.pageNum,
          x: startSlot.x,
          yStart,
          width: startSlot.width,
          height: yEnd - yStart,
        });
      } else if (endSlotIdx > startSlotIdx) {
        const curMeta = pagesMeta.find((pm) => pm.pageNum === startSlot.pageNum);
        const curBottom = curMeta
          ? findTightBottom(curMeta.items, startSlot.x, startSlot.x + startSlot.width, cur.y, startSlot.bottomY)
          : startSlot.bottomY;
        if (curBottom - yStart > 18) {
          rects.push({
            pageNum: startSlot.pageNum,
            x: startSlot.x,
            yStart,
            width: startSlot.width,
            height: curBottom - yStart,
          });
        }
        for (let si = startSlotIdx + 1; si < endSlotIdx; si++) {
          const mid = slots[si];
          const midMeta = pagesMeta.find((pm) => pm.pageNum === mid.pageNum);
          if (!midMeta) continue;
          const midItems = midMeta.items.filter(
            (it) =>
              it.x >= mid.x - 10 &&
              it.x <= mid.x + mid.width + 10 &&
              it.y >= mid.topY &&
              it.y <= mid.bottomY &&
              !isFooterOrBrandLine(it.str) &&
              !isHeaderBadgeLine(it.str),
          );
          if (midItems.length === 0) continue;
          const midTop = Math.max(mid.topY, Math.min(...midItems.map((it) => it.y)) - 14);
          const midBottom = findTightBottom(midMeta.items, mid.x, mid.x + mid.width, midTop, mid.bottomY);
          if (midBottom - midTop > 18) {
            rects.push({
              pageNum: mid.pageNum,
              x: mid.x,
              yStart: midTop,
              width: mid.width,
              height: midBottom - midTop,
            });
          }
        }
        const endSlot = slots[endSlotIdx];
        const endMeta = pagesMeta.find((pm) => pm.pageNum === endSlot.pageNum);
        const contItems = (endMeta?.items || []).filter(
          (it) =>
            it.x >= endSlot.x - 10 &&
            it.x <= endSlot.x + endSlot.width + 10 &&
            it.y >= endSlot.topY - 6 &&
            it.y < next.y - 16 &&
            !isFooterOrBrandLine(it.str) &&
            !isHeaderBadgeLine(it.str),
        );
        if (contItems.length > 0) {
          const contTop = Math.max(endSlot.topY - 12, Math.min(...contItems.map((it) => it.y)) - 14);
          const contEnd = Math.max(contTop + 28, next.y - 14);
          rects.push({
            pageNum: endSlot.pageNum,
            x: endSlot.x,
            yStart: contTop,
            width: endSlot.width,
            height: contEnd - contTop,
          });
        }
      }
    } else {
      const curMeta = pagesMeta.find((pm) => pm.pageNum === startSlot.pageNum);
      const yEnd = curMeta
        ? findTightBottom(curMeta.items, startSlot.x, startSlot.x + startSlot.width, cur.y, startSlot.bottomY)
        : startSlot.bottomY;
      rects.push({
        pageNum: startSlot.pageNum,
        x: startSlot.x,
        yStart,
        width: startSlot.width,
        height: Math.max(48, yEnd - yStart),
      });
    }

    if (rects.length > 0) {
      questions.push({ num: cur.num, rects });
    }
  }

  return {
    questionPages,
    answerKeyPages,
    solutionPages,
    questions,
    answerKey,
    isTwoColumn,
  };
}

function findTightBottom(
  items: TextItemPos[],
  xMin: number,
  xMax: number,
  yMin: number,
  hardBottom: number,
): number {
  let maxY = yMin + 44;
  for (const it of items) {
    if (it.x < xMin - 10 || it.x > xMax + 10) continue;
    if (it.y < yMin || it.y > hardBottom) continue;
    if (isFooterOrBrandLine(it.str)) continue;
    maxY = Math.max(maxY, it.y + 18);
  }
  return Math.min(hardBottom, maxY);
}

function QuestionCropCanvas({
  doc,
  pageCanvasCache,
  rects,
}: {
  doc: pdfjsLib.PDFDocumentProxy;
  pageCanvasCache: Map<number, HTMLCanvasElement>;
  rects: CropRect[];
}) {
  const outRef = useRef<HTMLCanvasElement>(null);
  const [rendering, setRendering] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const render = async () => {
      setRendering(true);
      const scale = 2.4;
      const gapPx = 12;

      const sliceCanvases: Array<{ src: HTMLCanvasElement; sx: number; sy: number; sw: number; sh: number }> = [];
      let outWidth = 0;
      let outHeight = 0;

      for (const rect of rects) {
        let full = pageCanvasCache.get(rect.pageNum);
        if (!full) {
          const page = await doc.getPage(rect.pageNum);
          if (cancelled) return;
          const vp = page.getViewport({ scale });
          full = document.createElement("canvas");
          full.width = Math.floor(vp.width);
          full.height = Math.floor(vp.height);
          const fctx = full.getContext("2d");
          if (fctx) {
            fctx.fillStyle = "#ffffff";
            fctx.fillRect(0, 0, full.width, full.height);
            await page.render({ canvasContext: fctx, viewport: vp, canvas: full }).promise;
          }
          if (cancelled) return;
          pageCanvasCache.set(rect.pageNum, full);
        }

        const sx = Math.max(0, Math.floor(rect.x * scale));
        const sy = Math.max(0, Math.floor(rect.yStart * scale));
        const sw = Math.min(full.width - sx, Math.floor(rect.width * scale));
        const sh = Math.min(full.height - sy, Math.floor(rect.height * scale));
        if (sw <= 10 || sh <= 10) continue;

        sliceCanvases.push({ src: full, sx, sy, sw, sh });
        outWidth = Math.max(outWidth, sw);
        outHeight += sh;
      }

      if (cancelled || !outRef.current || sliceCanvases.length === 0) {
        setRendering(false);
        return;
      }

      outHeight += gapPx * Math.max(0, sliceCanvases.length - 1);
      const canvas = outRef.current;
      canvas.width = outWidth;
      canvas.height = outHeight;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, outWidth, outHeight);
        let destY = 0;
        for (let i = 0; i < sliceCanvases.length; i++) {
          const sl = sliceCanvases[i];
          ctx.drawImage(sl.src, sl.sx, sl.sy, sl.sw, sl.sh, 0, destY, sl.sw, sl.sh);
          if (i < sliceCanvases.length - 1) {
            ctx.strokeStyle = "#e2e8f0";
            ctx.setLineDash([6, 6]);
            ctx.beginPath();
            ctx.moveTo(0, destY + sl.sh + gapPx / 2);
            ctx.lineTo(outWidth, destY + sl.sh + gapPx / 2);
            ctx.stroke();
            ctx.setLineDash([]);
          }
          destY += sl.sh + gapPx;
        }
      }
      setRendering(false);
    };

    void render();
    return () => {
      cancelled = true;
    };
  }, [doc, pageCanvasCache, rects]);

  return (
    <div className="relative w-full bg-white rounded-xl border border-slate-200 p-3 sm:p-4 overflow-x-auto shadow-sm">
      {rendering && (
        <div className="flex items-center justify-center py-10 text-slate-500 gap-2 text-sm">
          <Loader2 className="w-4 h-4 animate-spin" />
          Rendering question…
        </div>
      )}
      <canvas
        ref={outRef}
        className={`block max-w-full h-auto mx-auto ${rendering ? "hidden" : "block"}`}
      />
    </div>
  );
}

function FullPdfPages({
  doc,
  pages,
  zoom,
}: {
  doc: pdfjsLib.PDFDocumentProxy;
  pages: number[];
  zoom: number;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const renderIdRef = useRef(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const myId = ++renderIdRef.current;
    host.innerHTML = "";

    const renderAll = async () => {
      const containerWidth = Math.max(280, Math.min(820, (host.clientWidth || 720) - 24));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      for (const pageNum of pages) {
        if (renderIdRef.current !== myId) return;
        const page = await doc.getPage(pageNum);
        if (renderIdRef.current !== myId) return;

        const baseVp = page.getViewport({ scale: 1 });
        const fitScale = (containerWidth / baseVp.width) * zoom;
        const vp = page.getViewport({ scale: fitScale });

        const wrap = document.createElement("div");
        wrap.className = "relative mx-auto mb-3 rounded-lg overflow-hidden bg-white shadow border border-slate-200";
        wrap.style.width = `${Math.floor(vp.width)}px`;

        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(vp.width * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width = `${Math.floor(vp.width)}px`;
        canvas.style.height = `${Math.floor(vp.height)}px`;
        canvas.className = "block";

        const badge = document.createElement("div");
        badge.textContent = `Page ${pageNum} / ${doc.numPages}`;
        badge.className =
          "absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/70 text-white text-[10px] font-mono pointer-events-none";

        wrap.appendChild(canvas);
        wrap.appendChild(badge);
        host.appendChild(wrap);

        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
        }
      }
    };

    void renderAll();
  }, [doc, pages, zoom]);

  return <div ref={hostRef} className="w-full" />;
}

export function DppPdfQuizPlayer({
  pdfUrl,
  title,
  durationMinutes = 30,
  expectedQuestions = 0,
  onBack,
  onRetryNative,
}: DppPdfQuizPlayerProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [doc, setDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [parsed, setParsed] = useState<ParsedDppPdf | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const pageCanvasCacheRef = useRef<Map<number, HTMLCanvasElement>>(new Map());

  const [viewMode, setViewMode] = useState<"question" | "pdf">("question");
  const [pdfZoom, setPdfZoom] = useState(1);
  const [pdfSection, setPdfSection] = useState<"questions" | "answers" | "solutions">("questions");

  const [activeIdx, setActiveIdx] = useState(0);
  const [visitedNums, setVisitedNums] = useState<Set<number>>(() => new Set([1]));
  const [markedNums, setMarkedNums] = useState<Set<number>>(() => new Set());
  const [responses, setResponses] = useState<Record<number, string>>({});
  const [paletteOpen, setPaletteOpen] = useState(false);

  const totalSecsAllocated = Math.max(60, Math.round((durationMinutes || 30) * 60));
  const [secondsLeft, setSecondsLeft] = useState(totalSecsAllocated);
  const [paused, setPaused] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const safeFileBase = (title || "DPP_Quiz").replace(/[^a-zA-Z0-9_.\- ]/g, "_").slice(0, 80) || "DPP_Quiz";
  const filename = safeFileBase.toLowerCase().endsWith(".pdf") ? safeFileBase : `${safeFileBase}.pdf`;
  const proxySrc = useMemo(
    () => apiUrl(`/proxy-pdf?url=${encodeURIComponent(pdfUrl)}&filename=${encodeURIComponent(filename)}`),
    [pdfUrl, filename],
  );
  const downloadSrc = `${proxySrc}&download=1`;

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    pageCanvasCacheRef.current.clear();

    const load = async () => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetch(proxySrc);
        if (!res.ok) {
          throw new Error(`Failed to fetch DPP PDF (HTTP ${res.status})`);
        }
        const buf = await res.arrayBuffer();
        if (cancelled) return;

        loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
        const loadedDoc = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy().catch(() => {});
          return;
        }

        const analysis = await analyzeDppPdf(loadedDoc);
        if (cancelled) {
          await loadingTask.destroy().catch(() => {});
          return;
        }

        setDoc(loadedDoc);
        setParsed(analysis);
        setViewMode(analysis.questions.length >= 2 ? "question" : "pdf");
        const firstNum = analysis.questions[0]?.num ?? 1;
        setActiveIdx(0);
        setVisitedNums(new Set([firstNum]));
        setMarkedNums(new Set());
        setResponses({});
        setSubmitted(false);
        setPdfSection("questions");
        setSecondsLeft(totalSecsAllocated);
        setPaused(false);
      } catch (err: any) {
        if (!cancelled) {
          setErrorMsg(err?.message || "Could not load DPP quiz PDF.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
      pageCanvasCacheRef.current.clear();
      if (loadingTask) {
        void loadingTask.destroy().catch(() => {});
      }
    };
  }, [proxySrc, reloadNonce, totalSecsAllocated]);

  // Countdown timer
  useEffect(() => {
    if (loading || submitted || paused || !parsed) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          setSubmitted(true);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [loading, submitted, paused, parsed]);

  const questionNumbers = useMemo(() => {
    if (!parsed) return [] as number[];
    if (parsed.questions.length >= 2) {
      return parsed.questions.map((q) => q.num);
    }
    const keyNums = Object.keys(parsed.answerKey).map(Number).filter((n) => n >= 1);
    const maxN = Math.max(expectedQuestions || 0, keyNums.length ? Math.max(...keyNums) : 0, 10);
    return Array.from({ length: maxN }, (_, i) => i + 1);
  }, [parsed, expectedQuestions]);

  const activeNum = questionNumbers[activeIdx] ?? questionNumbers[0] ?? 1;
  const activeQuestionObj = useMemo(
    () => parsed?.questions.find((q) => q.num === activeNum) || null,
    [parsed, activeNum],
  );
  const answerKey = parsed?.answerKey || {};
  const hasAnswerKey = Object.keys(answerKey).length > 0;

  const goToIndex = useCallback(
    (idx: number) => {
      const clamped = Math.max(0, Math.min(questionNumbers.length - 1, idx));
      setActiveIdx(clamped);
      const qNum = questionNumbers[clamped];
      if (qNum !== undefined) {
        setVisitedNums((prev) => {
          const next = new Set(prev);
          next.add(qNum);
          return next;
        });
      }
      setPaletteOpen(false);
    },
    [questionNumbers],
  );

  const selectChoice = (qNum: number, letter: string) => {
    if (submitted) return;
    setResponses((prev) => ({
      ...prev,
      [qNum]: prev[qNum] === letter ? "" : letter,
    }));
  };

  const toggleMark = (qNum: number) => {
    setMarkedNums((prev) => {
      const next = new Set(prev);
      if (next.has(qNum)) next.delete(qNum);
      else next.add(qNum);
      return next;
    });
  };

  const evaluate = useCallback(
    (qNum: number): "correct" | "incorrect" | "unattempted" | "pending" => {
      const userAns = (responses[qNum] || "").trim().toUpperCase();
      if (!userAns) return "unattempted";
      const official = answerKey[qNum];
      if (!official) return "pending";
      if (official.kind === "text") {
        // Freeform math/interval/coordinate answers are self-checked against the official key
        const normUser = userAns.replace(/\s+/g, "").toLowerCase();
        const normOff = official.value.replace(/\s+/g, "").toLowerCase();
        if (normUser === normOff) return "correct";
        return "pending";
      }
      if (official.kind === "numeric") {
        const uNum = Number(userAns);
        const oNum = Number(official.value);
        if (Number.isFinite(uNum) && Number.isFinite(oNum)) {
          return Math.abs(uNum - oNum) <= 0.01 ? "correct" : "incorrect";
        }
        return userAns === official.value.toUpperCase() ? "correct" : "incorrect";
      }
      return userAns === official.value.toUpperCase() ? "correct" : "incorrect";
    },
    [responses, answerKey],
  );

  const summary = useMemo(() => {
    let correct = 0;
    let incorrect = 0;
    let unattempted = 0;
    let pending = 0;
    for (const num of questionNumbers) {
      const st = evaluate(num);
      if (st === "correct") correct++;
      else if (st === "incorrect") incorrect++;
      else if (st === "pending") pending++;
      else unattempted++;
    }
    const score = correct * 4 - incorrect;
    const maxScore = questionNumbers.length * 4;
    const accuracy = correct + incorrect > 0 ? Math.round((correct / (correct + incorrect)) * 100) : 0;
    const attempted = correct + incorrect + pending;
    return {
      correct,
      incorrect,
      unattempted,
      pending,
      attempted,
      score,
      maxScore,
      accuracy,
      timeTaken: Math.max(0, totalSecsAllocated - secondsLeft),
    };
  }, [questionNumbers, evaluate, totalSecsAllocated, secondsLeft]);

  const handleReattempt = () => {
    setSubmitted(false);
    setPdfSection("questions");
    setResponses({});
    setMarkedNums(new Set());
    setActiveIdx(0);
    setVisitedNums(new Set([questionNumbers[0] ?? 1]));
    setSecondsLeft(totalSecsAllocated);
    setPaused(false);
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-background text-foreground flex flex-col">
        <header className="h-14 border-b border-border px-4 sm:px-6 flex items-center justify-between bg-card">
          <Button variant="ghost" size="sm" onClick={onBack} className="gap-1.5 cursor-pointer">
            <ArrowLeft className="w-4 h-4" />
            Back
          </Button>
          <span className="font-display font-semibold text-sm truncate max-w-[240px] sm:max-w-md">
            {title}
          </span>
        </header>
        <div className="flex-1 flex flex-col items-center justify-center gap-4 p-6">
          <Loader2 className="w-8 h-8 text-primary animate-spin" />
          <div className="text-center space-y-1">
            <p className="font-display font-semibold text-base">Loading interactive DPP quiz…</p>
            <p className="text-xs text-muted-foreground">Preparing questions & answer key inside your website</p>
          </div>
        </div>
      </div>
    );
  }

  if (errorMsg || !doc || !parsed) {
    return (
      <div className="min-h-screen bg-background text-foreground flex flex-col">
        <header className="h-14 border-b border-border px-4 sm:px-6 flex items-center justify-between bg-card">
          <Button variant="ghost" size="sm" onClick={onBack} className="gap-1.5 cursor-pointer">
            <ArrowLeft className="w-4 h-4" />
            Back
          </Button>
          <span className="font-display font-semibold text-sm truncate max-w-[240px]">{title}</span>
        </header>
        <div className="flex-1 flex flex-col items-center justify-center gap-4 p-6 text-center">
          <AlertCircle className="w-10 h-10 text-destructive" />
          <p className="font-display font-semibold text-lg">{errorMsg || "Unable to load DPP quiz."}</p>
          <div className="flex flex-wrap justify-center gap-3">
            <Button onClick={() => setReloadNonce((n) => n + 1)} className="gap-2 cursor-pointer">
              <RefreshCw className="w-4 h-4" />
              Retry
            </Button>
            {onRetryNative && (
              <Button variant="outline" onClick={onRetryNative} className="gap-2 cursor-pointer">
                Retry Live Server
              </Button>
            )}
            <Button variant="outline" onClick={onBack} className="gap-2 cursor-pointer">
              Go Back
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const officialForActive = answerKey[activeNum];
  const activeUserAns = (responses[activeNum] || "").trim().toUpperCase();
  const activeEval = submitted ? evaluate(activeNum) : null;
  const visiblePdfPages =
    pdfSection === "answers" && parsed.answerKeyPages.length > 0
      ? parsed.answerKeyPages
      : pdfSection === "solutions" && parsed.solutionPages.length > 0
        ? parsed.solutionPages
        : parsed.questionPages.length > 0
          ? parsed.questionPages
          : Array.from({ length: doc.numPages }, (_, i) => i + 1);

  const answeredCount = questionNumbers.filter((n) => (responses[n] || "").trim().length > 0).length;

  const paletteContent = (
    <div className="flex flex-col h-full">
      <div className="p-4 border-b border-border flex items-center justify-between">
        <div>
          <h2 className="font-display font-bold text-sm">Question Palette</h2>
          <p className="text-[11px] text-muted-foreground tabular-nums">
            {submitted
              ? `${summary.correct} correct · ${summary.incorrect} wrong`
              : `${answeredCount} of ${questionNumbers.length} answered`}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="lg:hidden h-8 w-8"
          onClick={() => setPaletteOpen(false)}
        >
          <X className="w-4 h-4" />
        </Button>
      </div>

      <div className="p-4 flex-1 overflow-y-auto space-y-4">
        <div className="grid grid-cols-5 gap-2">
          {questionNumbers.map((qNum, idx) => {
            const isActive = idx === activeIdx;
            const hasAns = (responses[qNum] || "").trim().length > 0;
            const isMarked = markedNums.has(qNum);
            const isVisited = visitedNums.has(qNum);

            let tone = "bg-secondary text-muted-foreground border-border";
            if (submitted) {
              const st = evaluate(qNum);
              if (st === "correct") tone = "bg-emerald-500 text-white border-emerald-500";
              else if (st === "incorrect") tone = "bg-rose-500 text-white border-rose-500";
              else if (st === "pending") tone = "bg-primary/20 text-primary border-primary/50";
              else tone = "bg-secondary text-muted-foreground border-border";
            } else if (isMarked) {
              tone = "bg-purple-600 text-white border-purple-600";
            } else if (hasAns) {
              tone = "bg-emerald-600 text-white border-emerald-600";
            } else if (isVisited) {
              tone = "bg-amber-500/20 text-amber-600 dark:text-amber-300 border-amber-500/50";
            }

            return (
              <button
                key={qNum}
                type="button"
                onClick={() => goToIndex(idx)}
                className={`h-9 rounded-lg border text-xs font-semibold tabular-nums transition-all cursor-pointer ${tone} ${
                  isActive ? "ring-2 ring-primary ring-offset-1 ring-offset-card scale-105" : "hover:opacity-90"
                }`}
              >
                {qNum}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-2 text-[11px] text-muted-foreground pt-2 border-t border-border/60">
          {submitted ? (
            <>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500" />
                Correct ({summary.correct})
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-rose-500" />
                Incorrect ({summary.incorrect})
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-secondary border border-border" />
                Skipped ({summary.unattempted})
              </div>
              {summary.pending > 0 && (
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-sm bg-primary/40" />
                  Unkeyed ({summary.pending})
                </div>
              )}
            </>
          ) : (
            <>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-emerald-600" />
                Answered ({answeredCount})
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-purple-600" />
                Review ({markedNums.size})
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-amber-500/40 border border-amber-500/60" />
                Visited
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-secondary border border-border" />
                Unvisited
              </div>
            </>
          )}
        </div>

        <div className="pt-2 border-t border-border/60 space-y-2">
          <Button
            variant="outline"
            size="sm"
            className="w-full gap-2 cursor-pointer"
            onClick={() => {
              setViewMode((m) => (m === "pdf" && pdfSection === "questions" ? "question" : "pdf"));
              setPdfSection("questions");
            }}
          >
            <FileText className="w-3.5 h-3.5" />
            {viewMode === "pdf" && pdfSection === "questions" ? "Switch to Question View" : "View Full DPP PDF"}
          </Button>
          {submitted && parsed.answerKeyPages.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="w-full gap-2 cursor-pointer"
              onClick={() => {
                setViewMode("pdf");
                setPdfSection("answers");
              }}
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              View Answer Key Page
            </Button>
          )}
          {submitted && parsed.solutionPages.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="w-full gap-2 cursor-pointer"
              onClick={() => {
                setViewMode("pdf");
                setPdfSection("solutions");
              }}
            >
              <FileText className="w-3.5 h-3.5" />
              View Solutions ({parsed.solutionPages.length}p)
            </Button>
          )}
          <a href={downloadSrc} download={filename} className="block">
            <Button variant="ghost" size="sm" className="w-full gap-2 cursor-pointer">
              <Download className="w-3.5 h-3.5" />
              Download DPP PDF
            </Button>
          </a>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 h-14 border-b border-border bg-card/95 backdrop-blur px-3 sm:px-5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Button variant="ghost" size="sm" onClick={onBack} className="gap-1 px-2 cursor-pointer flex-shrink-0">
            <ArrowLeft className="w-4 h-4" />
            <span className="hidden sm:inline">Back</span>
          </Button>
          <div className="min-w-0">
            <h1 className="font-display font-bold text-xs sm:text-sm truncate">{title}</h1>
            <p className="text-[10px] text-muted-foreground hidden sm:block">
              Interactive DPP Quiz · {questionNumbers.length} Questions
              {hasAnswerKey ? " · Official Answer Key Loaded" : ""}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 flex-shrink-0">
          {!submitted && (
            <div
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-mono font-semibold tabular-nums ${
                secondsLeft < 180
                  ? "bg-rose-500/15 border-rose-500/40 text-rose-500"
                  : "bg-secondary border-border text-foreground"
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              {formatClock(secondsLeft)}
              <button
                type="button"
                onClick={() => setPaused((p) => !p)}
                className="ml-0.5 hover:text-primary cursor-pointer"
                title={paused ? "Resume timer" : "Pause timer"}
              >
                {paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
              </button>
            </div>
          )}

          {parsed.questions.length >= 2 && (
            <Button
              variant="outline"
              size="sm"
              className="hidden md:inline-flex gap-1.5 text-xs h-8 cursor-pointer"
              onClick={() => {
                setViewMode((m) => (m === "question" ? "pdf" : "question"));
                setPdfSection("questions");
              }}
            >
              <FileText className="w-3.5 h-3.5" />
              {viewMode === "question" ? "Full PDF" : "Questions"}
            </Button>
          )}

          <Button
            variant="outline"
            size="sm"
            className="lg:hidden h-8 px-2.5 gap-1 cursor-pointer"
            onClick={() => setPaletteOpen(true)}
          >
            <LayoutGrid className="w-4 h-4" />
          </Button>

          {submitted ? (
            <Button size="sm" onClick={handleReattempt} className="gap-1.5 h-8 text-xs cursor-pointer">
              <RotateCcw className="w-3.5 h-3.5" />
              Reattempt
            </Button>
          ) : (
            <Button
              size="sm"
              onClick={() => setSubmitOpen(true)}
              className="gap-1.5 h-8 text-xs bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              Submit
            </Button>
          )}
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 flex min-h-0">
        <main className="flex-1 overflow-y-auto p-3 sm:p-5 lg:p-6">
          <div className="max-w-4xl mx-auto space-y-4">
            {/* Result Summary Banner */}
            {submitted && (
              <div className="bg-card border border-border rounded-2xl p-4 sm:p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <div className="w-10 h-10 rounded-xl bg-primary/15 text-primary flex items-center justify-center">
                      <Trophy className="w-5 h-5" />
                    </div>
                    <div>
                      <h2 className="font-display font-bold text-base sm:text-lg">Quiz Submitted!</h2>
                      <p className="text-xs text-muted-foreground">
                        {hasAnswerKey
                          ? `Graded using the official answer key (+4 / -1) in ${formatClock(summary.timeTaken)}`
                          : `Completed ${summary.attempted} of ${questionNumbers.length} questions in ${formatClock(summary.timeTaken)}`}
                      </p>
                    </div>
                  </div>
                  <Button variant="outline" size="sm" onClick={handleReattempt} className="gap-1.5 cursor-pointer">
                    <RotateCcw className="w-3.5 h-3.5" />
                    Try Again
                  </Button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="bg-secondary/60 border border-border/60 rounded-xl p-3 text-center">
                    <p className="text-[11px] text-muted-foreground">Score</p>
                    <p className="text-lg font-bold tabular-nums text-primary">
                      {hasAnswerKey ? `${summary.score}/${summary.maxScore}` : `${summary.attempted}/${questionNumbers.length}`}
                    </p>
                  </div>
                  <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-3 text-center">
                    <p className="text-[11px] text-emerald-600 dark:text-emerald-400">Correct</p>
                    <p className="text-lg font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
                      {summary.correct}
                    </p>
                  </div>
                  <div className="bg-rose-500/10 border border-rose-500/30 rounded-xl p-3 text-center">
                    <p className="text-[11px] text-rose-600 dark:text-rose-400">Incorrect</p>
                    <p className="text-lg font-bold tabular-nums text-rose-600 dark:text-rose-400">
                      {summary.incorrect}
                    </p>
                  </div>
                  <div className="bg-secondary/60 border border-border/60 rounded-xl p-3 text-center">
                    <p className="text-[11px] text-muted-foreground">Accuracy</p>
                    <p className="text-lg font-bold tabular-nums">{summary.accuracy}%</p>
                  </div>
                </div>
              </div>
            )}

            {/* Question Card or Full PDF View */}
            {viewMode === "question" && activeQuestionObj ? (
              <div className="bg-card border border-border rounded-2xl p-4 sm:p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-border/70">
                  <div className="flex items-center gap-2">
                    <span className="px-2.5 py-1 rounded-lg bg-primary/15 text-primary text-xs font-bold tabular-nums">
                      Question {activeNum}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      of {questionNumbers.length}
                    </span>
                    {submitted && activeEval === "correct" && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-xs font-semibold">
                        <CheckCircle2 className="w-3.5 h-3.5" /> Correct (+4)
                      </span>
                    )}
                    {submitted && activeEval === "incorrect" && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400 text-xs font-semibold">
                        <XCircle className="w-3.5 h-3.5" /> Incorrect (-1)
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 text-xs font-mono">
                    <span className="text-emerald-600 dark:text-emerald-400">+4</span>
                    <span className="text-muted-foreground">/</span>
                    <span className="text-rose-600 dark:text-rose-400">-1</span>
                  </div>
                </div>

                {/* Cropped Question Image */}
                <QuestionCropCanvas
                  doc={doc}
                  pageCanvasCache={pageCanvasCacheRef.current}
                  rects={activeQuestionObj.rects}
                />

                {/* Interactive Answer Selector */}
                <div className="space-y-2.5">
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                    {officialForActive?.kind === "numeric"
                      ? "Enter Your Numeric Answer"
                      : officialForActive?.kind === "text"
                        ? "Enter Your Answer (Subjective)"
                        : "Select Your Option"}
                  </p>

                  {officialForActive?.kind === "numeric" || officialForActive?.kind === "text" ? (
                    <div className="flex flex-wrap items-center gap-3">
                      <input
                        type="text"
                        inputMode={officialForActive.kind === "numeric" ? "decimal" : "text"}
                        disabled={submitted}
                        value={responses[activeNum] || ""}
                        onChange={(e) => setResponses((prev) => ({ ...prev, [activeNum]: e.target.value }))}
                        placeholder={
                          officialForActive.kind === "numeric"
                            ? "Type numeric value…"
                            : "Type your answer…"
                        }
                        className="h-11 px-4 rounded-xl border border-border bg-background text-sm font-mono w-64 max-w-full focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                      {submitted && officialForActive && (
                        <span className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                          Official Answer: {officialForActive.value}
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      {OPTION_LETTERS.map((letter) => {
                        const isSelected = activeUserAns === letter;
                        const isOfficial = Boolean(
                          submitted && officialForActive && officialForActive.value.split(",").includes(letter),
                        );

                        let cls =
                          "bg-secondary/60 border-border hover:border-primary/70 text-foreground";
                        if (submitted) {
                          if (isOfficial) {
                            cls =
                              "bg-emerald-500/15 border-emerald-500 text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500";
                          } else if (isSelected && !isOfficial) {
                            cls =
                              "bg-rose-500/15 border-rose-500 text-rose-700 dark:text-rose-300 ring-1 ring-rose-500";
                          } else {
                            cls = "bg-secondary/30 border-border/60 text-muted-foreground opacity-70";
                          }
                        } else if (isSelected) {
                          cls =
                            "bg-primary text-primary-foreground border-primary shadow-sm ring-2 ring-primary/30";
                        }

                        return (
                          <button
                            key={letter}
                            type="button"
                            disabled={submitted}
                            onClick={() => selectChoice(activeNum, letter)}
                            className={`h-12 rounded-xl border font-display font-bold text-sm flex items-center justify-center gap-2 transition-all cursor-pointer disabled:cursor-default ${cls}`}
                          >
                            <span>({letter})</span>
                            {submitted && isOfficial && <CheckCircle2 className="w-4 h-4" />}
                            {submitted && isSelected && !isOfficial && <XCircle className="w-4 h-4" />}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {submitted && officialForActive && (
                    <p className="text-xs text-muted-foreground pt-1">
                      Official Answer Key:{" "}
                      <span className="font-bold text-emerald-600 dark:text-emerald-400">
                        {officialForActive.kind === "choice"
                          ? `(${officialForActive.value})`
                          : officialForActive.value}
                      </span>
                      {activeUserAns ? (
                        <>
                          {" · "}Your Response:{" "}
                          <span className="font-bold">
                            {officialForActive.kind === "choice"
                              ? `(${activeUserAns})`
                              : responses[activeNum]}
                          </span>
                        </>
                      ) : (
                        " · Not Attempted"
                      )}
                    </p>
                  )}
                </div>

                {/* Navigation Controls */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-border/70">
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={activeIdx <= 0}
                      onClick={() => goToIndex(activeIdx - 1)}
                      className="gap-1 cursor-pointer"
                    >
                      <ChevronLeft className="w-4 h-4" />
                      Prev
                    </Button>
                    {!submitted && (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setResponses((prev) => ({ ...prev, [activeNum]: "" }))}
                          className="gap-1 cursor-pointer"
                        >
                          <Eraser className="w-3.5 h-3.5" />
                          Clear
                        </Button>
                        <Button
                          variant={markedNums.has(activeNum) ? "secondary" : "outline"}
                          size="sm"
                          onClick={() => toggleMark(activeNum)}
                          className="gap-1 cursor-pointer"
                        >
                          <Bookmark className="w-3.5 h-3.5" />
                          {markedNums.has(activeNum) ? "Marked" : "Mark"}
                        </Button>
                      </>
                    )}
                  </div>

                  {activeIdx < questionNumbers.length - 1 ? (
                    <Button
                      size="sm"
                      onClick={() => goToIndex(activeIdx + 1)}
                      className="gap-1 cursor-pointer"
                    >
                      {submitted ? "Next" : "Save & Next"}
                      <ChevronRight className="w-4 h-4" />
                    </Button>
                  ) : !submitted ? (
                    <Button
                      size="sm"
                      onClick={() => setSubmitOpen(true)}
                      className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      Submit Quiz
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              /* Full PDF + Interactive OMR Bar */
              <div className="space-y-4">
                <div className="bg-card border border-border rounded-2xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-display font-bold text-sm">
                        {pdfSection === "answers"
                          ? "Official Answer Key"
                          : pdfSection === "solutions"
                            ? "Hints & Solutions"
                            : "DPP Question Paper"}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        (Q{activeNum} selected below)
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-8 w-8 cursor-pointer"
                        onClick={() => setPdfZoom((z) => Math.max(0.7, Number((z - 0.15).toFixed(2))))}
                      >
                        <ZoomOut className="w-3.5 h-3.5" />
                      </Button>
                      <span className="text-xs font-mono w-11 text-center">{Math.round(pdfZoom * 100)}%</span>
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-8 w-8 cursor-pointer"
                        onClick={() => setPdfZoom((z) => Math.min(2, Number((z + 0.15).toFixed(2))))}
                      >
                        <ZoomIn className="w-3.5 h-3.5" />
                      </Button>
                      {submitted && parsed.answerKeyPages.length > 0 && (
                        <Button
                          variant={pdfSection === "answers" ? "default" : "secondary"}
                          size="sm"
                          className="h-8 text-xs cursor-pointer"
                          onClick={() => setPdfSection((s) => (s === "answers" ? "questions" : "answers"))}
                        >
                          {pdfSection === "answers" ? "Questions" : "Answer Key"}
                        </Button>
                      )}
                      {submitted && parsed.solutionPages.length > 0 && (
                        <Button
                          variant={pdfSection === "solutions" ? "default" : "secondary"}
                          size="sm"
                          className="h-8 text-xs cursor-pointer"
                          onClick={() => setPdfSection((s) => (s === "solutions" ? "questions" : "solutions"))}
                        >
                          {pdfSection === "solutions" ? "Questions" : "Solutions"}
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* Quick OMR strip */}
                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border/60">
                    <span className="text-xs font-bold text-primary mr-1">Q{activeNum}:</span>
                    {OPTION_LETTERS.map((letter) => {
                      const isSelected = activeUserAns === letter;
                      const isOfficial = Boolean(
                        submitted && officialForActive && officialForActive.value.split(",").includes(letter),
                      );
                      return (
                        <button
                          key={letter}
                          type="button"
                          disabled={submitted}
                          onClick={() => selectChoice(activeNum, letter)}
                          className={`px-3.5 py-1.5 rounded-lg border text-xs font-bold cursor-pointer transition-all ${
                            submitted && isOfficial
                              ? "bg-emerald-500 text-white border-emerald-500"
                              : submitted && isSelected && !isOfficial
                                ? "bg-rose-500 text-white border-rose-500"
                                : isSelected
                                  ? "bg-primary text-primary-foreground border-primary"
                                  : "bg-secondary border-border hover:border-primary"
                          }`}
                        >
                          {letter}
                        </button>
                      );
                    })}
                    <div className="ml-auto flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={activeIdx <= 0}
                        onClick={() => goToIndex(activeIdx - 1)}
                        className="h-8 px-2 cursor-pointer"
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={activeIdx >= questionNumbers.length - 1}
                        onClick={() => goToIndex(activeIdx + 1)}
                        className="h-8 px-2 cursor-pointer"
                      >
                        <ChevronRight className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                </div>

                <FullPdfPages doc={doc} pages={visiblePdfPages} zoom={pdfZoom} />
              </div>
            )}
          </div>
        </main>

        {/* Desktop Sidebar Palette */}
        <aside className="hidden lg:flex w-72 xl:w-80 border-l border-border bg-card flex-col flex-shrink-0">
          {paletteContent}
        </aside>
      </div>

      {/* Mobile Drawer Palette */}
      {paletteOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="flex-1 bg-black/60" onClick={() => setPaletteOpen(false)} />
          <aside className="w-72 max-w-[85vw] bg-card border-l border-border flex flex-col">
            {paletteContent}
          </aside>
        </div>
      )}

      {/* Submit Confirmation */}
      <AlertDialog open={submitOpen} onOpenChange={setSubmitOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Submit DPP Quiz?</AlertDialogTitle>
            <AlertDialogDescription>
              You have answered <strong>{answeredCount}</strong> out of{" "}
              <strong>{questionNumbers.length}</strong> questions.
              {hasAnswerKey
                ? " Your quiz will be graded immediately using the official answer key."
                : " You can review your responses after submitting."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="cursor-pointer">Continue Quiz</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setSubmitOpen(false);
                setSubmitted(true);
                setPaused(true);
              }}
              className="bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
            >
              Submit Now
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
