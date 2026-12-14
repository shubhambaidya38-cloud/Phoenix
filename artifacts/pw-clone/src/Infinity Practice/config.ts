let runtimeApiBase =
  (typeof import.meta !== "undefined" && (import.meta as any).env?.VITE_PW_API_URL) ||
  "/pw-proxy";

export function getPracticeApiBase(): string {
  return runtimeApiBase;
}

export function setPracticeApiBase(url: string) {
  if (typeof url === "string" && url.trim()) {
    runtimeApiBase = url.trim().replace(/\/+$/, "");
  }
}
