import { useCallback, useRef, useState } from "react";
import { CheckCircle2, KeyRound, Lock, RefreshCw, ShieldCheck, Unlock } from "lucide-react";
import { Layout } from "@/components/layout";
import {
  TokenGatedPlayer,
  type TokenGatedPlayerHandle,
} from "@/components/TokenGatedPlayer";
import type {
  ResolvedTokenStream,
  StreamFormat,
  TraceEvent,
} from "@/lib/tokenPlayerClient";

type DeckTab = "trace" | "payload" | "guide";

const VIDCLOUD_STEPS = [
  {
    step: "01. Page Bootstrap & Config Hydration",
    howVidcloudDoesIt:
      "The player page renders minimal window config flags (payload encryption enabled, allowed speeds, timeline/attachments toggles) and an encrypted stream variable instead of exposing raw CDN links.",
    howToApplyInReactNode:
      "Keep your React/Next.js video page light—pass only the video ID to the player component and never embed raw .mpd/.m3u8 URLs in HTML or server props.",
  },
  {
    step: "02. Short-Lived Bearer Token Issuance",
    howVidcloudDoesIt:
      "The client calls a no-cache token endpoint (generate_token.php), receives a short-lived Bearer access token, and saves it in localStorage and a SameSite=Lax cookie.",
    howToApplyInReactNode:
      "Create a Node endpoint that checks user session/entitlements and issues a signed HMAC/JWT Bearer token (15m TTL) with Cache-Control: no-store.",
  },
  {
    step: "03. Encrypted Stream Payload Fetch",
    howVidcloudDoesIt:
      "Using Authorization: Bearer plus client headers, the script requests the lesson stream details. If the server responds 401 Unauthorised/Expired, it rotates the token and retries automatically.",
    howToApplyInReactNode:
      "Return an AES-256-GCM encrypted envelope from Node containing streamUrl, signedParams, and ClearKey/AES keys. Handle 401 in your fetch hook by silently refreshing the token without reloading the page.",
  },
  {
    step: "04. Hostname Guard & Client Decryption",
    howVidcloudDoesIt:
      "Before initializing the player, the script verifies window.location.hostname against an allowlist and decrypts the AES payload with CryptoJS into usable stream metadata.",
    howToApplyInReactNode:
      "Decrypt the AES-256-GCM envelope inside the browser using native Web Crypto (crypto.subtle) and verify the active hostname matches your authorized domain.",
  },
  {
    step: "05. Shaka / HLS Engine & Request Filter",
    howVidcloudDoesIt:
      "For DASH (.mpd), Shaka Player loads drm.clearKeys and registers a networking RequestFilter so signed CDN query parameters stay attached on every manifest and segment call. For HLS (.m3u8), Hls.js runs with xhrSetup.",
    howToApplyInReactNode:
      "Mount Shaka Player for DASH+ClearKey (recommended) and Hls.js for AES-128 HLS / iOS Safari fallback, attaching your RequestFilter / xhrSetup hook to forward Bearer tokens and signed query strings.",
  },
  {
    step: "06. Signed Segments & Zero-Reload Seeking",
    howVidcloudDoesIt:
      "Media segments (.m4s or .ts) validate short-lived signatures and support HTTP Range requests so scrubbing anywhere jumps straight to the target chunk without stalling.",
    howToApplyInReactNode:
      "Serve or proxy segments with HMAC expiration checks and HTTP 206 Range support. If a signature expires mid-watch, re-fetch credentials in the background and call player.load(newUrl, savedTime).",
  },
];

export default function StreamBlueprintPage() {
  const playerRef = useRef<TokenGatedPlayerHandle>(null);

  const [format, setFormat] = useState<StreamFormat>("dash");
  const [deckTab, setDeckTab] = useState<DeckTab>("trace");
  const [trace, setTrace] = useState<TraceEvent[]>([]);
  const [resolved, setResolved] = useState<ResolvedTokenStream | null>(null);
  const [engineName, setEngineName] = useState<string>("Initializing...");
  const [segmentStats, setSegmentStats] = useState<{ count: number; lastUrl: string }>({
    count: 0,
    lastUrl: "",
  });
  const [simulatingExpiry, setSimulatingExpiry] = useState(false);

  const handleTraceUpdate = useCallback((events: TraceEvent[]) => {
    setTrace(events);
  }, []);

  const handleResolved = useCallback((data: ResolvedTokenStream, engine: string) => {
    setResolved(data);
    setEngineName(engine);
  }, []);

  const handleSegmentCountChange = useCallback((count: number, lastUrl: string) => {
    setSegmentStats({ count, lastUrl });
  }, []);

  const handleSimulateExpiry = async () => {
    if (!playerRef.current || simulatingExpiry) return;
    setSimulatingExpiry(true);
    try {
      await playerRef.current.refreshStreamInPlace(true);
    } finally {
      setSimulatingExpiry(false);
    }
  };

  return (
    <Layout
      breadcrumbs={[
        { label: "Home", href: "/pw" },
        { label: "Token-Gated Stream Blueprint" },
      ]}
    >
      <div className="max-w-[1280px] mx-auto space-y-6">
        {/* Clean Editorial Header */}
        <header className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 pb-4 border-b border-border">
          <div className="space-y-1.5 max-w-2xl">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground">
              Token-Gated Video Player Architecture
            </h1>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Live React and Node.js reference demonstrating how Vidcloud-style token issuance,
              AES-256-GCM payload encryption, and adaptive Shaka/HLS playback operate step by step.
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground pt-1">
              <span>Recommended Format: MPEG-DASH + ClearKey</span>
              <span aria-hidden="true">·</span>
              <span>Safari Fallback: AES-128 HLS</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                Signed Chunks Fetched: {segmentStats.count}
              </span>
            </div>
          </div>

          {/* Interactive Controls */}
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <div
              className="inline-flex items-center gap-1 p-1 rounded-lg bg-card border border-border"
              role="group"
              aria-label="Stream format selector"
            >
              <button
                type="button"
                onClick={() => setFormat("dash")}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  format === "dash"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                DASH (.mpd + ClearKey)
              </button>
              <button
                type="button"
                onClick={() => setFormat("hls")}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  format === "hls"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                HLS (.m3u8 + AES-128)
              </button>
            </div>

            <button
              type="button"
              onClick={() => void handleSimulateExpiry()}
              disabled={simulatingExpiry}
              className="px-4 py-2 text-xs font-semibold rounded-lg border border-border bg-card hover:bg-secondary text-foreground inline-flex items-center gap-2 transition-colors whitespace-nowrap disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${simulatingExpiry ? "animate-spin" : ""}`} />
              <span>Simulate Token Expiry</span>
            </button>
          </div>
        </header>

        {/* Two-Zone Sandbox Layout: Primary Stage (Left 65%) + Control & Concept Deck (Right 35%) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Zone: Interactive Video Stage */}
          <section className="lg:col-span-7 xl:col-span-8 space-y-4">
            <TokenGatedPlayer
              ref={playerRef}
              videoId="architecture-demo-01"
              format={format}
              onTraceUpdate={handleTraceUpdate}
              onResolved={handleResolved}
              onSegmentCountChange={handleSegmentCountChange}
            />

            {/* Engine Summary & Interactive Chapters Strip */}
            <div className="rounded-xl bg-card border border-border p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-border">
                <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <ShieldCheck className="w-4 h-4 text-sky-500 shrink-0" />
                  <span>Active Engine: {engineName}</span>
                </div>
                <span className="text-xs font-mono tabular-nums text-muted-foreground">
                  {resolved
                    ? `Token Expires: ${new Date(resolved.tokenExpiresAt).toLocaleTimeString()}`
                    : "Authenticating..."}
                </span>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-semibold text-muted-foreground">
                  Interactive Chapters (In-Place Seek Test)
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {(
                    resolved?.payload.chapters || [
                      { id: "ch-1", label: "Token Handshake & Config", timeSeconds: 0 },
                      { id: "ch-2", label: "AES Payload Decryption", timeSeconds: 4 },
                      { id: "ch-3", label: "Signed Segment Streaming", timeSeconds: 8 },
                    ]
                  ).map((ch) => (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => playerRef.current?.seekTo(ch.timeSeconds)}
                      className="text-left px-3 py-2.5 rounded-lg border border-border bg-secondary/40 hover:border-primary transition-colors"
                    >
                      <div className="text-xs font-mono tabular-nums text-primary font-semibold">
                        00:{String(ch.timeSeconds).padStart(2, "0")}
                      </div>
                      <div className="text-xs font-medium text-foreground truncate mt-0.5">
                        {ch.label}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>

          {/* Right Zone: Live Execution Trace, Ciphertext Inspector, & Step-by-Step Guide */}
          <aside className="lg:col-span-5 xl:col-span-4 rounded-xl bg-card border border-border overflow-hidden">
            {/* Tab Bar */}
            <div className="flex items-center gap-1 p-1.5 border-b border-border bg-secondary/30">
              <button
                type="button"
                onClick={() => setDeckTab("trace")}
                className={`flex-1 py-2 px-2.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  deckTab === "trace"
                    ? "bg-card text-foreground shadow-sm border border-border"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Live Trace
              </button>
              <button
                type="button"
                onClick={() => setDeckTab("payload")}
                className={`flex-1 py-2 px-2.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  deckTab === "payload"
                    ? "bg-card text-foreground shadow-sm border border-border"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Encrypted vs Plain
              </button>
              <button
                type="button"
                onClick={() => setDeckTab("guide")}
                className={`flex-1 py-2 px-2.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  deckTab === "guide"
                    ? "bg-card text-foreground shadow-sm border border-border"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                6-Step Guide
              </button>
            </div>

            <div className="p-4 max-h-[540px] overflow-y-auto space-y-3">
              {deckTab === "trace" && (
                <>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Watch the real browser-to-Node handshake as the player loads or recovers from an
                    expired token without refreshing the page.
                  </p>
                  <div className="space-y-2.5">
                    {trace.map((item) => (
                      <div
                        key={item.id}
                        className="p-3 rounded-lg border border-border bg-secondary/25 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                            <CheckCircle2
                              className={`w-3.5 h-3.5 shrink-0 ${
                                item.status === "refreshed"
                                  ? "text-amber-500"
                                  : item.status === "error"
                                    ? "text-red-500"
                                    : "text-emerald-500"
                              }`}
                            />
                            {item.stepNumber}. {item.title}
                          </span>
                          <span className="text-[11px] font-mono tabular-nums text-muted-foreground">
                            {item.durationMs !== undefined ? `${item.durationMs}ms` : item.timestamp}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground leading-relaxed">
                          {item.detail}
                        </p>
                      </div>
                    ))}
                    {segmentStats.lastUrl && (
                      <div className="p-3 rounded-lg border border-border bg-secondary/25 space-y-1">
                        <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                          <span>5. Signed Segment Request Filter</span>
                          <span className="font-mono tabular-nums text-muted-foreground">
                            #{segmentStats.count}
                          </span>
                        </div>
                        <p className="text-[11px] font-mono text-muted-foreground break-all">
                          {segmentStats.lastUrl}
                        </p>
                      </div>
                    )}
                  </div>
                </>
              )}

              {deckTab === "payload" && (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <KeyRound className="w-3.5 h-3.5 text-sky-500" />
                      <span>Active Bearer Token</span>
                    </div>
                    <pre className="p-2.5 rounded-lg bg-secondary/50 border border-border text-[11px] font-mono text-muted-foreground overflow-x-auto">
                      {resolved?.accessToken
                        ? `${resolved.accessToken.slice(0, 48)}…`
                        : "Waiting for token..."}
                    </pre>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <Lock className="w-3.5 h-3.5 text-amber-500" />
                      <span>Server Wire Response (AES-256-GCM)</span>
                    </div>
                    <pre className="p-2.5 rounded-lg bg-secondary/50 border border-border text-[11px] font-mono text-muted-foreground overflow-x-auto whitespace-pre-wrap break-all">
                      {resolved
                        ? JSON.stringify(
                            {
                              encrypted: resolved.envelope.encrypted,
                              algorithm: resolved.envelope.algorithm,
                              keySalt: resolved.envelope.keySalt,
                              iv: resolved.envelope.iv,
                              ciphertext: `${resolved.envelope.ciphertext.slice(0, 88)}…`,
                            },
                            null,
                            2
                          )
                        : "Loading..."}
                    </pre>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <Unlock className="w-3.5 h-3.5 text-emerald-500" />
                      <span>Browser Decrypted Stream Metadata</span>
                    </div>
                    <pre className="p-2.5 rounded-lg bg-secondary/50 border border-border text-[11px] font-mono text-muted-foreground overflow-x-auto whitespace-pre-wrap break-all">
                      {resolved ? JSON.stringify(resolved.payload, null, 2) : "Loading..."}
                    </pre>
                  </div>
                </div>
              )}

              {deckTab === "guide" && (
                <div className="space-y-3">
                  {VIDCLOUD_STEPS.map((s) => (
                    <div
                      key={s.step}
                      className="p-3 rounded-lg border border-border bg-secondary/20 space-y-1.5"
                    >
                      <h3 className="text-xs font-bold text-foreground">{s.step}</h3>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        <strong className="text-foreground">How Vidcloud works:</strong>{" "}
                        {s.howVidcloudDoesIt}
                      </p>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        <strong className="text-foreground">In React + Node:</strong>{" "}
                        {s.howToApplyInReactNode}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        </div>

        {/* Full-Width Step-by-Step Comparison Table for Easy Implementation Reference */}
        <section className="rounded-xl bg-card border border-border p-5 space-y-4">
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-foreground">
              End-to-End Implementation Breakdown (Vidcloud Logic vs Your React + Node Stack)
            </h2>
            <p className="text-xs text-muted-foreground">
              Every stage below is running live in the player above using your Node API and React
              browser client.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {VIDCLOUD_STEPS.map((item) => (
              <article
                key={item.step}
                className="p-4 rounded-lg border border-border bg-secondary/15 space-y-2"
              >
                <h3 className="text-sm font-bold text-foreground">{item.step}</h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {item.howVidcloudDoesIt}
                </p>
                <div className="pt-2 border-t border-border text-xs text-foreground/90 leading-relaxed">
                  {item.howToApplyInReactNode}
                </div>
              </article>
            ))}
          </div>
        </section>
      </div>
    </Layout>
  );
}
