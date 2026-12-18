import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { apiUrl } from "@/lib/apiUrl";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface PdfViewerModalProps {
  open: boolean;
  url: string | null;
  title?: string;
  onClose: () => void;
}

export function PdfViewerModal({ open, url, title, onClose }: PdfViewerModalProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<pdfjsLib.PDFDocumentLoadingTask | null>(null);
  const renderIdRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const docTitle = (title || "Document Preview").trim();
  const safeFileBase = docTitle.replace(/[^a-zA-Z0-9_.\- ]/g, "_").slice(0, 80) || "Document";
  const filename = safeFileBase.toLowerCase().endsWith(".pdf") ? safeFileBase : `${safeFileBase}.pdf`;
  const proxySrc = url
    ? apiUrl(`/proxy-pdf?url=${encodeURIComponent(url)}&filename=${encodeURIComponent(filename)}`)
    : "";
  const downloadSrc = proxySrc ? `${proxySrc}&download=1` : "";

  const renderPages = useCallback(async (doc: pdfjsLib.PDFDocumentProxy, scaleFactor: number) => {
    const host = containerRef.current;
    if (!host) return;
    const myRenderId = ++renderIdRef.current;
    host.innerHTML = "";

    const containerWidth = Math.max(300, Math.min(920, (host.clientWidth || 800) - 32));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
      if (renderIdRef.current !== myRenderId) return;
      const page = await doc.getPage(pageNum);
      if (renderIdRef.current !== myRenderId) return;

      const baseViewport = page.getViewport({ scale: 1 });
      const fitScale = (containerWidth / baseViewport.width) * scaleFactor;
      const viewport = page.getViewport({ scale: fitScale });

      const pageWrap = document.createElement("div");
      pageWrap.className = "relative mx-auto mb-4 rounded-lg overflow-hidden shadow-lg bg-white";
      pageWrap.style.width = `${Math.floor(viewport.width)}px`;

      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      canvas.className = "block";

      const badge = document.createElement("div");
      badge.textContent = `${pageNum} / ${doc.numPages}`;
      badge.className =
        "absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/70 text-white text-[10px] font-mono pointer-events-none";

      pageWrap.appendChild(canvas);
      pageWrap.appendChild(badge);
      host.appendChild(pageWrap);

      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      }
    }
  }, []);

  useEffect(() => {
    if (!open || !proxySrc) {
      if (loadingTaskRef.current) {
        void loadingTaskRef.current.destroy().catch(() => {});
        loadingTaskRef.current = null;
      }
      if (pdfDocRef.current) {
        void pdfDocRef.current.cleanup().catch(() => {});
        pdfDocRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const ac = new AbortController();
    setLoading(true);
    setErrorMsg(null);
    setNumPages(0);
    setZoom(1);

    (async () => {
      try {
        const res = await fetch(proxySrc, { signal: ac.signal });
        if (!res.ok) {
          throw new Error(`Document unavailable (HTTP ${res.status})`);
        }
        const buf = await res.arrayBuffer();
        if (cancelled) return;
        if (loadingTaskRef.current) {
          await loadingTaskRef.current.destroy().catch(() => {});
        }
        const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
        loadingTaskRef.current = loadingTask;
        const doc = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy().catch(() => {});
          return;
        }
        if (pdfDocRef.current && pdfDocRef.current !== doc) {
          await pdfDocRef.current.cleanup().catch(() => {});
        }
        pdfDocRef.current = doc;
        setNumPages(doc.numPages);
        setLoading(false);
        await renderPages(doc, 1);
      } catch (err: any) {
        if (cancelled || err?.name === "AbortError") return;
        setErrorMsg(err?.message || "Failed to load PDF document.");
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
      renderIdRef.current += 1;
    };
  }, [open, proxySrc, reloadKey, renderPages]);

  useEffect(() => {
    if (!open || !pdfDocRef.current || loading || errorMsg) return;
    void renderPages(pdfDocRef.current, zoom);
  }, [zoom, open, loading, errorMsg, renderPages]);

  if (!open || !url) return null;

  return (
    <div
      className="fixed inset-0 z-[120] bg-black/90 backdrop-blur-md flex flex-col"
      role="dialog"
      aria-modal="true"
      aria-label={docTitle}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex items-center justify-between gap-2 sm:gap-3 px-3 sm:px-4 py-3 bg-zinc-950 border-b border-zinc-800 text-white shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <FileText className="w-4 h-4 text-primary shrink-0" />
          <span className="font-semibold text-sm truncate">{docTitle}</span>
          {numPages > 0 && (
            <span className="hidden md:inline text-xs text-zinc-400 font-mono shrink-0">
              ({numPages} {numPages === 1 ? "page" : "pages"})
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {numPages > 0 && (
            <div className="hidden sm:flex items-center gap-1 bg-zinc-900 border border-zinc-800 rounded-lg px-1.5 py-0.5">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.2).toFixed(2))))}
                aria-label="Zoom out"
                className="p-1 text-zinc-300 hover:text-white cursor-pointer"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                className="text-[11px] font-mono px-1.5 text-zinc-200 hover:text-white cursor-pointer"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.2).toFixed(2))))}
                aria-label="Zoom in"
                className="p-1 text-zinc-300 hover:text-white cursor-pointer"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <a
            href={proxySrc}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-white transition-colors"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Open Tab</span>
          </a>

          <a
            href={downloadSrc}
            download={filename}
            className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg bg-primary text-primary-foreground hover:opacity-90 text-xs font-semibold transition-opacity"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Download</span>
          </a>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close document preview"
            className="inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
            <span>Close</span>
          </button>
        </div>
      </div>

      <div className="relative flex-1 min-h-0 bg-zinc-900 overflow-y-auto p-3 sm:p-5">
        {loading && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-zinc-950/80 text-zinc-200 z-10">
            <Loader2 className="w-7 h-7 animate-spin text-primary" />
            <span className="text-xs font-medium">Loading PDF Document…</span>
          </div>
        )}

        {!loading && errorMsg && (
          <div className="flex flex-col items-center justify-center h-full min-h-[260px] gap-3 text-center px-4">
            <AlertCircle className="w-9 h-9 text-rose-400" />
            <p className="text-sm text-zinc-200 max-w-md">{errorMsg}</p>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setReloadKey((k) => k + 1)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Retry
              </button>
              <a
                href={proxySrc}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-semibold"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open Directly
              </a>
            </div>
          </div>
        )}

        <div ref={containerRef} className="w-full max-w-4xl mx-auto" />
      </div>
    </div>
  );
}
