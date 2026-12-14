import { useState, useEffect, useCallback } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiUrl } from "@/lib/apiUrl";
import { getStoredAccessKey, verifyAccessKey } from "@/lib/access-key";
import { initializePwApi } from "@/lib/pwApiStore";
import { refreshVideoProxyUrl } from "@/lib/videoProxyStore";

export const SETTINGS_SYNC_CHANNEL = "pwx_settings_sync";
export const SETTINGS_SYNC_STORAGE_KEY = "pwx_settings_sync_ping";

export function emitSettingsSyncSignal(payload: { scope: "settings" | "notifications"; key?: string }) {
  const msg = { ...payload, updatedAt: Date.now() };
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(SETTINGS_SYNC_CHANNEL);
      ch.postMessage(msg);
      ch.close();
    }
  } catch {}
  try {
    localStorage.setItem(SETTINGS_SYNC_STORAGE_KEY, JSON.stringify(msg));
  } catch {}
}

const api = (path: string) => apiUrl(path);

export interface AdminSessionState {
  loading: boolean;
  authed: boolean;
  email: string;
  locked: boolean;
  lockedUntil: number | null;
  retryAfterSeconds: number;
  lockDurationMinutes: number;
}

const initialSessionState: AdminSessionState = {
  loading: true,
  authed: false,
  email: "",
  locked: false,
  lockedUntil: null,
  retryAfterSeconds: 0,
  lockDurationMinutes: 0,
};

let currentSessionState: AdminSessionState = { ...initialSessionState };
const authListeners = new Set<() => void>();

function updateSessionState(patch: Partial<AdminSessionState>) {
  currentSessionState = { ...currentSessionState, ...patch };
  for (const listener of authListeners) listener();
}

function adminFetch(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("X-Requested-With", "XMLHttpRequest");
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return fetch(api(path), {
    ...init,
    credentials: "include",
    headers,
  });
}

async function adminJson<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await adminFetch(path, init);
  if (r.status === 401) {
    updateSessionState({ loading: false, authed: false, email: "" });
    throw new Error("Unauthorized");
  }
  if (!r.ok) {
    const text = await r.text();
    let msg = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) msg = parsed.error;
    } catch {}
    throw new Error(msg || `Request failed (${r.status})`);
  }
  return r.json();
}

export async function refreshAdminSession(): Promise<AdminSessionState> {
  updateSessionState({ loading: true });
  try {
    const r = await adminFetch("/admin/session", { cache: "no-store" });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data?.authenticated) {
      updateSessionState({
        loading: false,
        authed: true,
        email: typeof data.email === "string" ? data.email : "",
        locked: false,
        lockedUntil: null,
        retryAfterSeconds: 0,
        lockDurationMinutes: 0,
      });
    } else {
      const locked = Boolean(data?.locked);
      const retryAfterSeconds =
        typeof data?.retryAfterSeconds === "number" ? data.retryAfterSeconds : 0;
      const lockedUntil =
        typeof data?.lockedUntil === "number"
          ? data.lockedUntil
          : locked && retryAfterSeconds > 0
            ? Date.now() + retryAfterSeconds * 1000
            : null;
      updateSessionState({
        loading: false,
        authed: false,
        email: "",
        locked,
        lockedUntil,
        retryAfterSeconds,
        lockDurationMinutes:
          typeof data?.lockDurationMinutes === "number" ? data.lockDurationMinutes : 0,
      });
    }
  } catch {
    updateSessionState({ loading: false, authed: false, email: "" });
  }
  return currentSessionState;
}

export async function loginAdmin(payload: {
  email: string;
  password: string;
}): Promise<{
  ok: boolean;
  error?: string;
  locked?: boolean;
  lockedUntil?: number;
  retryAfterSeconds?: number;
  lockDurationMinutes?: number;
}> {
  try {
    const r = await adminFetch("/admin/login", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));

    if (r.ok && data?.ok) {
      updateSessionState({
        loading: false,
        authed: true,
        email: typeof data.email === "string" ? data.email : payload.email.trim().toLowerCase(),
        locked: false,
        lockedUntil: null,
        retryAfterSeconds: 0,
        lockDurationMinutes: 0,
      });
      return { ok: true };
    }

    const locked = r.status === 429 || Boolean(data?.locked);
    const retryAfterSeconds =
      typeof data?.retryAfterSeconds === "number" ? data.retryAfterSeconds : 0;
    const lockedUntil =
      typeof data?.lockedUntil === "number"
        ? data.lockedUntil
        : locked && retryAfterSeconds > 0
          ? Date.now() + retryAfterSeconds * 1000
          : undefined;
    const lockDurationMinutes =
      typeof data?.lockDurationMinutes === "number" ? data.lockDurationMinutes : 0;

    if (locked) {
      updateSessionState({
        loading: false,
        authed: false,
        email: "",
        locked: true,
        lockedUntil: lockedUntil ?? null,
        retryAfterSeconds,
        lockDurationMinutes,
      });
    }

    return {
      ok: false,
      error: data?.error || "Invalid credentials",
      locked,
      lockedUntil,
      retryAfterSeconds,
      lockDurationMinutes,
    };
  } catch {
    return { ok: false, error: "Network error while signing in" };
  }
}

export async function logoutAdmin(): Promise<void> {
  try {
    await adminFetch("/admin/logout", { method: "POST" });
  } catch {}
  updateSessionState({
    loading: false,
    authed: false,
    email: "",
  });
}

export function useAdminAuth() {
  const qc = useQueryClient();
  const [state, setState] = useState<AdminSessionState>(() => ({ ...currentSessionState }));

  useEffect(() => {
    const sync = () => setState({ ...currentSessionState });
    authListeners.add(sync);
    void refreshAdminSession();
    return () => {
      authListeners.delete(sync);
    };
  }, []);

  const clearLockUi = useCallback(() => {
    updateSessionState({
      locked: false,
      lockedUntil: null,
      retryAfterSeconds: 0,
      lockDurationMinutes: 0,
    });
  }, []);

  const logout = useCallback(async () => {
    await logoutAdmin();
    qc.removeQueries({ queryKey: ["admin-notifications"] });
    qc.removeQueries({ queryKey: ["admin-settings"] });
    qc.removeQueries({ queryKey: ["admin-access-keys"] });
    qc.removeQueries({ queryKey: ["admin-resolver-defaults"] });
    qc.removeQueries({ queryKey: ["admin-stream-cache"] });
  }, [qc]);

  return {
    ...state,
    refresh: refreshAdminSession,
    clearLockUi,
    logout,
  };
}

// ─── Public ─────────────────────────────────────────────────────

export function usePublicNotifications() {
  return useQuery({
    queryKey: ["public-notifications"],
    queryFn: async () => {
      try {
        const r = await fetch(api("/notifications"), { cache: "no-store" });
        if (!r.ok) return [];
        const data = await r.json();
        return Array.isArray(data) ? data : [];
      } catch {
        return [];
      }
    },
    staleTime: 0,
    refetchInterval: 1000 * 15,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
  });
}

async function fetchWithTimeout(url: string, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal, cache: "no-store" });
  } finally {
    clearTimeout(timer);
  }
}

export function useMaintenanceMode() {
  return useQuery({
    queryKey: ["settings", "maintenance"],
    queryFn: async () => {
      try {
        const r = await fetchWithTimeout(api("/settings/maintenance"), 4000);
        if (!r.ok) return null;
        return r.json();
      } catch {
        return null;
      }
    },
    staleTime: 0,
    refetchInterval: 1000 * 15,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    retry: 0,
  });
}

export function useAccessGateSetting() {
  return useQuery({
    queryKey: ["settings", "access_gate"],
    queryFn: async () => {
      try {
        const r = await fetchWithTimeout(api("/settings/access_gate"), 4000);
        if (!r.ok) return null;
        return r.json();
      } catch {
        return null;
      }
    },
    staleTime: 0,
    refetchInterval: 1000 * 15,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    retry: 0,
  });
}

export function useInfinitePracticeSetting() {
  return useQuery({
    queryKey: ["settings", "infinite_practice_enabled"],
    queryFn: async () => {
      try {
        const r = await fetchWithTimeout(api("/settings/infinite_practice_enabled"), 4000);
        if (!r.ok) return null;
        return r.json();
      } catch {
        return null;
      }
    },
    staleTime: 0,
    refetchInterval: 1000 * 15,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    retry: 0,
  });
}

export function useVideoDownloadSetting() {
  return useQuery({
    queryKey: ["settings", "video_download_enabled"],
    queryFn: async () => {
      try {
        const r = await fetchWithTimeout(api("/settings/video_download_enabled"), 4000);
        if (!r.ok) return null;
        return r.json();
      } catch {
        return null;
      }
    },
    staleTime: 0,
    refetchInterval: 1000 * 15,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    retry: 0,
  });
}

export function redirectToAccessGate() {
  const currentUrl = window.location.pathname + window.location.search;
  try {
    localStorage.setItem("pwx_access_redirect", currentUrl);
  } catch {}
  window.location.href = `/access?redirect=${encodeURIComponent(currentUrl)}`;
}

export function useVerifiedAccess() {
  const { data: setting, isLoading: settingLoading } = useAccessGateSetting();
  const accessGateEnabled = setting?.value?.enabled ?? false;
  const storedKey = getStoredAccessKey();

  const verification = useQuery({
    queryKey: ["access-key-verification", storedKey],
    queryFn: () => verifyAccessKey(storedKey),
    enabled: accessGateEnabled && Boolean(storedKey),
    staleTime: 1000 * 60,
    refetchOnMount: true,
  });

  const isChecking = settingLoading || (accessGateEnabled && Boolean(storedKey) && verification.isLoading);
  const hasAccess = !accessGateEnabled || (Boolean(storedKey) && verification.data === true);

  const ensureAccessOrRedirect = (): boolean => {
    if (isChecking) return false;
    if (hasAccess) return true;
    redirectToAccessGate();
    return false;
  };

  return { hasAccess, isChecking, accessGateEnabled, ensureAccessOrRedirect };
}

// ─── Admin ───────────────────────────────────────────────────────

export function useAdminNotifications() {
  return useQuery({
    queryKey: ["admin-notifications"],
    queryFn: () => adminJson("/admin/notifications"),
  });
}

export function useCreateNotification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: Record<string, any>) =>
      adminJson("/admin/notifications", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-notifications"] });
      qc.invalidateQueries({ queryKey: ["public-notifications"] });
      emitSettingsSyncSignal({ scope: "notifications" });
    },
  });
}

export function useToggleNotification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, active }: { id: number; active: boolean }) =>
      adminJson(`/admin/notifications/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ active }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-notifications"] });
      qc.invalidateQueries({ queryKey: ["public-notifications"] });
      emitSettingsSyncSignal({ scope: "notifications" });
    },
  });
}

export function useDeleteNotification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminJson(`/admin/notifications/${id}`, {
        method: "DELETE",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-notifications"] });
      qc.invalidateQueries({ queryKey: ["public-notifications"] });
      emitSettingsSyncSignal({ scope: "notifications" });
    },
  });
}

export function useAdminSettings() {
  return useQuery({
    queryKey: ["admin-settings"],
    queryFn: () => adminJson("/admin/settings"),
  });
}

export function useAdminAccessKeys() {
  return useQuery({
    queryKey: ["admin-access-keys"],
    queryFn: () => adminJson("/admin/access-keys"),
  });
}

export function useCreateAccessKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (label?: string) =>
      adminJson("/admin/access-keys", {
        method: "POST",
        body: JSON.stringify({ label: label?.trim() || undefined }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-access-keys"] });
    },
  });
}

export function useToggleAccessKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, active }: { id: number; active: boolean }) =>
      adminJson(`/admin/access-keys/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ active }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-access-keys"] });
    },
  });
}

export function useDeleteAccessKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminJson(`/admin/access-keys/${id}`, {
        method: "DELETE",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-access-keys"] });
    },
  });
}

export function useUpdateSetting() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ key, value }: { key: string; value: any }) =>
      adminJson(`/admin/settings/${key}`, {
        method: "PUT",
        body: JSON.stringify({ value }),
      }),
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: ["admin-settings"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
      if (variables?.key === "video_proxy_url") {
        void refreshVideoProxyUrl(true);
      } else if (variables?.key === "pw_api_url") {
        void initializePwApi(true);
      }
      emitSettingsSyncSignal({ scope: "settings", key: variables?.key });
    },
  });
}

export interface PwTokenStatusInfo {
  preview: string;
  userId?: string;
  username?: string;
  expiresAt?: string;
  expired: boolean;
  valid: boolean;
  enrolledBatchCount: number;
  sampleBatches: string[];
  error?: string;
}

export function useCheckPwTokensStatus() {
  return useMutation({
    mutationFn: (): Promise<{ tokens: PwTokenStatusInfo[] }> =>
      adminJson("/admin/pw-tokens/status"),
  });
}

export interface VideoResolverConfig {
  id: string;
  name: string;
  urlTemplate: string;
  enabled: boolean;
  urlPath?: string;
  keyIdPath?: string;
  keyPath?: string;
}

export function useResolverDefaults() {
  return useQuery({
    queryKey: ["admin-resolver-defaults"],
    queryFn: (): Promise<{ videoResolvers: VideoResolverConfig[]; pdfResolverUrl: string }> =>
      adminJson("/admin/resolvers/defaults"),
  });
}

export function useTestResolver() {
  return useMutation({
    mutationFn: (payload: {
      urlTemplate: string;
      name?: string;
      batchId: string;
      subjectId: string;
      childId: string;
      urlPath?: string;
      keyIdPath?: string;
      keyPath?: string;
    }) =>
      adminJson<{
        ok: boolean;
        elapsedMs: number;
        targetUrl: string;
        httpStatus?: number;
        resolved?: {
          url: string;
          format: string;
          clearKeys: Record<string, string> | null;
          title: string;
          source: string;
        };
        error?: string;
        rawPreview?: string;
      }>("/admin/resolvers/test", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
  });
}

export function useStreamCacheStats() {
  return useQuery({
    queryKey: ["admin-stream-cache"],
    queryFn: (): Promise<{
      total: number;
      active: number;
      entries: Array<{ key: string; source: string; format: string; expiresInSec: number }>;
    }> => adminJson("/admin/resolvers/cache"),
  });
}

export function useClearStreamCache() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminJson<{ cleared: number }>("/admin/resolvers/cache/clear", {
        method: "POST",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-stream-cache"] });
    },
  });
}
