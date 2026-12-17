import { Switch, Route, Router as WouterRouter, useLocation, Redirect } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { lazy, Suspense, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LoadingBar } from "@/components/loading-bar";
import DevToolsBlocked from "@/pages/devtools-blocked";
import { NotificationBanner } from "@/components/notification-banner";
import { MaintenanceGate } from "@/components/maintenance-gate";
import { getStoredAccessKey, verifyAccessKey } from "@/lib/access-key";
import {
  SETTINGS_SYNC_CHANNEL,
  SETTINGS_SYNC_STORAGE_KEY,
  useAccessGateSetting,
  useInfinitePracticeSetting,
} from "@/hooks/useAdmin";
import { apiUrl } from "@/lib/apiUrl";
import { initializePwApi, PW_API } from "@/lib/pwApiStore";

// Pages
import Home from "@/pages/home";
import { CommunityPage, ContactPage } from "@/pages/managed-page";
import Batch from "@/pages/batch";
import Subject from "@/pages/subject";
import Topic from "@/pages/topic";
import Watch from "@/pages/watch";
import LiveWatch from "@/pages/live-watch";
import ScheduleWatch from "@/pages/schedule-watch";
import Materials from "@/pages/materials";
import Schedule from "@/pages/schedule";
import { MyMixList, MyMixDetail } from "@/pages/my-mix";
import DppQuiz from "@/pages/dpp-quiz";
import TestPage from "@/pages/test";
import RevisionPage from "@/pages/revision";
import Dashboard from "@/pages/dashboard";
import NotFound from "@/pages/not-found";
import { AdminAccessProvider, useAdminAccess } from "@/lib/adminTrigger";
// New: key-system pages
import AccessPage from "@/pages/access";
import VerifyPage from "@/pages/verify";
import DownloadVerifyPage from "@/pages/download-verify";
import TelegramPlayerPage from "@/pages/telegram-player";

const LazyAdminPanel = lazy(() => import("@/pages/admin"));
const LazyStreamBlueprint = lazy(() => import("@/pages/stream-blueprint"));

const LazyInfinitePractice = lazy(() =>
  import("@/Infinity Practice").then((m) => ({ default: m.InfinitePractice })),
);
const LazyInfinitePracticeHub = lazy(() =>
  import("@/Infinity Practice").then((m) => ({ default: m.InfinitePracticeHub })),
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      staleTime: 1000 * 60 * 10,
      gcTime: 1000 * 60 * 60,
    },
  },
});

function ScrollToTop() {
  const [location] = useLocation();
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [location]);
  return null;
}

// Content Protection Gate: When enabled, protected content (videos, materials, quizzes)
// requires a valid access key. Public routes (Home, Batches, Subjects, Topics, Syllabus, Calendar)
// remain completely open for visitor exploration and search engine SEO indexing.
const PROTECTED_ROUTES = [
  "/watch",
  "/live-watch",
  "/schedule-watch",
  "/schedule-details",
  "/materials",
  "/dpp-quiz",
  "/test",
];

function isProtectedContentRoute(path: string): boolean {
  return PROTECTED_ROUTES.some(
    (prefix) => path === prefix || path.startsWith(prefix + "/") || path.startsWith(prefix + "?")
  );
}

function AccessGate({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const isProtected = isProtectedContentRoute(location);
  const { data: setting, isLoading: settingLoading } = useAccessGateSetting();
  const accessGateEnabled = setting?.value?.enabled ?? false;
  const storedKey = getStoredAccessKey();
  const verification = useQuery({
    queryKey: ["access-key-verification", storedKey],
    queryFn: () => verifyAccessKey(storedKey),
    enabled: isProtected && accessGateEnabled && Boolean(storedKey),
    staleTime: 1000 * 60,
    refetchOnMount: true,
  });

  // Open / SEO routes are never blocked
  if (!isProtected) return <>{children}</>;

  if (settingLoading || (accessGateEnabled && Boolean(storedKey) && verification.isLoading)) {
    return (
      <div className="min-h-screen bg-[#0a0a0f] flex items-center justify-center">
        <div className="w-8 h-8 rounded-full border-2 border-primary/30 border-t-primary animate-spin" />
      </div>
    );
  }
  if (accessGateEnabled && (!storedKey || verification.data !== true)) {
    const returnTarget = location + (typeof window !== "undefined" ? window.location.search : "");
    try {
      localStorage.setItem("pwx_access_redirect", returnTarget);
    } catch {}
    return <Redirect to={`/access?redirect=${encodeURIComponent(returnTarget)}`} />;
  }
  return <>{children}</>;
}

function InfinitePracticeGate({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const { data: setting, isLoading } = useInfinitePracticeSetting();
  const enabled = setting?.value?.enabled ?? false;
  const { data: accessSetting, isLoading: accessLoading } = useAccessGateSetting();
  const accessGateEnabled = accessSetting?.value?.enabled ?? false;
  const storedKey = getStoredAccessKey();
  const verification = useQuery({
    queryKey: ["access-key-verification", storedKey],
    queryFn: () => verifyAccessKey(storedKey),
    enabled: enabled && accessGateEnabled && Boolean(storedKey),
    staleTime: 1000 * 60,
    refetchOnMount: true,
  });

  useEffect(() => {
    if (!enabled) return;
    import("@/Infinity Practice").then((m) => {
      m.setPracticeApiBase(PW_API);
    });
  }, [enabled]);

  if (isLoading) {
    return null;
  }

  if (!enabled) {
    return <Redirect to="/pw" />;
  }

  if (accessLoading || (accessGateEnabled && Boolean(storedKey) && verification.isLoading)) {
    return null;
  }

  if (accessGateEnabled && (!storedKey || verification.data !== true)) {
    const returnTarget = location + (typeof window !== "undefined" ? window.location.search : "");
    try {
      localStorage.setItem("pwx_access_redirect", returnTarget);
    } catch {}
    return <Redirect to={`/access?redirect=${encodeURIComponent(returnTarget)}`} />;
  }

  return <Suspense fallback={null}>{children}</Suspense>;
}

function AdminOverlayHost() {
  const { isOpen, closeAdmin } = useAdminAccess();
  if (!isOpen) return null;
  return (
    <Suspense fallback={null}>
      <LazyAdminPanel onClose={closeAdmin} />
    </Suspense>
  );
}

function Router() {
  return (
    <>
      <ScrollToTop />
      <MaintenanceGate>
        <AccessGate>
          <NotificationBanner />
          <Switch>
            <Route path="/">{() => <Home mode="batches" />}</Route>
            <Route path="/access" component={AccessPage} />
            <Route path="/verify" component={VerifyPage} />
            <Route path="/download-verify" component={DownloadVerifyPage} />
            <Route path="/pw">{() => <Home mode="batches" />}</Route>
            <Route path="/my-batches">{() => <Home mode="mybatches" />}</Route>
            <Route path="/community" component={CommunityPage} />
            <Route path="/contact" component={ContactPage} />
            <Route path="/batch/infinite-practice">
              {() => (
                <InfinitePracticeGate>
                  <LazyInfinitePracticeHub />
                </InfinitePracticeGate>
              )}
            </Route>
            <Route path="/batch/:batchId/infinite-practice">
              {(params) => (
                <InfinitePracticeGate>
                  <LazyInfinitePractice key={params.batchId} />
                </InfinitePracticeGate>
              )}
            </Route>
            <Route path="/batch/:batchId">
              {(params) => <Batch key={params.batchId} />}
            </Route>
            <Route path="/batch/:batchId/subject/:subjectId">
              {(params) => <Subject key={`${params.batchId}-${params.subjectId}`} />}
            </Route>
            <Route path="/batch/:batchId/subject/:subjectId/topic/:topicId">
              {(params) => (
                <Topic key={`${params.batchId}-${params.subjectId}-${params.topicId}`} />
              )}
            </Route>
            <Route path="/watch" component={Watch} />
            <Route path="/schedule-details" component={Watch} />
            <Route path="/live-watch" component={LiveWatch} />
            <Route path="/schedule-watch" component={ScheduleWatch} />
            <Route path="/telegram-player" component={TelegramPlayerPage} />
            <Route path="/tg-player" component={TelegramPlayerPage} />
            <Route path="/telegram-watch" component={TelegramPlayerPage} />
            <Route path="/materials" component={Materials} />
            <Route path="/schedule" component={Schedule} />
            <Route path="/my-mix" component={MyMixList} />
            <Route path="/my-mix/:mixId" component={MyMixDetail} />
            <Route path="/dpp-quiz" component={DppQuiz} />
            <Route path="/test" component={TestPage} />
            <Route path="/revision" component={RevisionPage} />
            <Route path="/dashboard" component={Dashboard} />
            <Route path="/stream-blueprint">
              {() => (
                <Suspense fallback={null}>
                  <LazyStreamBlueprint />
                </Suspense>
              )}
            </Route>
            <Route component={NotFound} />
          </Switch>
        </AccessGate>
      </MaintenanceGate>
      <AdminOverlayHost />
    </>
  );
}

function AppInit({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const syncAll = async (scope?: "settings" | "notifications", key?: string) => {
      if (!scope || scope === "notifications") {
        void queryClient.invalidateQueries({ queryKey: ["public-notifications"] });
      }
      if (!scope || scope === "settings") {
        void queryClient.invalidateQueries({ queryKey: ["settings"] });
        if (key === "access_gate") {
          void queryClient.invalidateQueries({ queryKey: ["access-key-verification"] });
        }
        if (!key || key === "pw_api_url" || key === "video_proxy_url" || key === "pwmarco_url") {
          const { pwApiChanged } = await initializePwApi(true);
          if (pwApiChanged) {
            void queryClient.invalidateQueries({
              predicate: (q) => {
                const head = q.queryKey[0];
                return (
                  head === "batchDetails" ||
                  head === "topics" ||
                  head === "contents" ||
                  head === "dppList" ||
                  head === "scheduleDetails"
                );
              },
            });
          }
        }
      }
    };

    // Initial background sync
    void initializePwApi(true);

    // Real-time Server-Sent Events stream from backend
    let eventSource: EventSource | null = null;
    try {
      if (typeof EventSource !== "undefined") {
        eventSource = new EventSource(apiUrl("/settings-stream"));
        eventSource.addEventListener("settings-update", (evt) => {
          try {
            const parsed = JSON.parse((evt as MessageEvent<string>).data || "{}");
            void syncAll(parsed?.scope, parsed?.key);
          } catch {
            void syncAll();
          }
        });
      }
    } catch {}

    // Instant same-browser cross-tab sync
    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(SETTINGS_SYNC_CHANNEL);
        channel.onmessage = (evt) => {
          const parsed = evt?.data;
          void syncAll(parsed?.scope, parsed?.key);
        };
      }
    } catch {}

    const handleStorage = (evt: StorageEvent) => {
      if (evt.key !== SETTINGS_SYNC_STORAGE_KEY || !evt.newValue) return;
      try {
        const parsed = JSON.parse(evt.newValue);
        void syncAll(parsed?.scope, parsed?.key);
      } catch {
        void syncAll();
      }
    };

    const handleVisibleOrFocus = () => {
      if (document.visibilityState === "hidden") return;
      void syncAll();
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener("focus", handleVisibleOrFocus);
    document.addEventListener("visibilitychange", handleVisibleOrFocus);

    return () => {
      eventSource?.close();
      channel?.close();
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("focus", handleVisibleOrFocus);
      document.removeEventListener("visibilitychange", handleVisibleOrFocus);
    };
  }, []);
  return <>{children}</>;
}

function App() {
  const [dtState, setDtState] = useState<{ detected: boolean; strikes: number }>({
    detected: false,
    strikes: 0,
  });

  useEffect(() => {
    const handler = (e: Event) => {
      const { strikes } = (e as CustomEvent<{ strikes: number }>).detail;
      setDtState({ detected: true, strikes });
    };
    window.addEventListener("pwx-devtools-open", handler);
    return () => window.removeEventListener("pwx-devtools-open", handler);
  }, []);

  const dismiss = () => setDtState((s) => ({ ...s, detected: false }));

  return (
    <QueryClientProvider client={queryClient}>
      <AppInit>
        <TooltipProvider>
          <AdminAccessProvider>
            <LoadingBar />
            <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
              <Router />
            </WouterRouter>
            <Toaster />
            {dtState.detected && (
              <DevToolsBlocked strikes={dtState.strikes} onDismiss={dismiss} />
            )}
          </AdminAccessProvider>
        </TooltipProvider>
      </AppInit>
    </QueryClientProvider>
  );
}

export default App;
