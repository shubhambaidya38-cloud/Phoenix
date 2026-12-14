import { apiUrl } from "@/lib/apiUrl";
import { refreshVideoProxyUrl } from "@/lib/videoProxyStore";

const DEFAULT_PW_API = apiUrl("/pw-proxy");
const PW_API_STORAGE_KEY = "pwx_pw_api_url";

function normalizeClientPwApiUrl(raw?: string | null): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed === "/" || trimmed === "/api") {
    return DEFAULT_PW_API;
  }

  // Keep relative same-origin routes on the website's own domain
  if (trimmed.startsWith("/")) {
    return trimmed.replace(/\/+$/, "") || DEFAULT_PW_API;
  }

  // If an external URL matches the current browser origin, convert it to relative path;
  // otherwise mask ALL external upstream APIs behind our own domain /api/pw-proxy.
  try {
    const parsed = new URL(trimmed);
    if (typeof window !== "undefined" && parsed.origin === window.location.origin) {
      return parsed.pathname.replace(/\/+$/, "") || DEFAULT_PW_API;
    }
  } catch {
    return DEFAULT_PW_API;
  }

  return DEFAULT_PW_API;
}

function getInitialPwApi(): string {
  try {
    const cached =
      typeof localStorage !== "undefined" ? localStorage.getItem(PW_API_STORAGE_KEY) : null;
    if (cached) {
      return normalizeClientPwApiUrl(cached);
    }
  } catch {}
  return DEFAULT_PW_API;
}

export let PW_API = getInitialPwApi();

export function invalidatePwApiCache(): void {
  PW_API = DEFAULT_PW_API;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(PW_API_STORAGE_KEY);
    }
  } catch {}
}

export async function initializePwApi(force = false): Promise<{ pwApiChanged: boolean }> {
  let pwApiChanged = false;

  const loadPwApi = async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(apiUrl("/settings/pw_api_url"), {
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const rawVal = typeof data?.value === "string" ? data.value.trim() : "";
        const resolved = normalizeClientPwApiUrl(rawVal);
        if (resolved !== PW_API) {
          PW_API = resolved;
          pwApiChanged = true;
        }
        try {
          localStorage.setItem(PW_API_STORAGE_KEY, resolved);
        } catch {}
      }
    } catch {
      // Keep default/cached PW_API on timeout or network error
    }
  };

  await Promise.all([loadPwApi(), refreshVideoProxyUrl(force)]);
  return { pwApiChanged };
}
