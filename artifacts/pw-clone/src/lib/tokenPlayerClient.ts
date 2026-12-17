import { apiUrl } from "@/lib/apiUrl";

const TOKEN_STORAGE_KEY = ".tp_api_bearer_access_token";

export type StreamFormat = "dash" | "hls";

export interface StreamChapter {
  id: string;
  label: string;
  timeSeconds: number;
}

export interface EncryptedStreamEnvelope {
  success: boolean;
  issuedAt: number;
  encrypted: boolean;
  algorithm: string;
  keySalt: string;
  iv: string;
  ciphertext: string;
}

export interface DecryptedStreamPayload {
  videoId: string;
  title: string;
  format: StreamFormat;
  streamUrl: string;
  signedParams: string;
  clearKeys?: Record<string, string>;
  hlsEncryption?: string;
  expiresAt: number;
  allowedHosts: string[];
  chapters: StreamChapter[];
}

export interface TraceEvent {
  id: string;
  stepNumber: number;
  title: string;
  status: "running" | "done" | "refreshed" | "error";
  detail: string;
  durationMs?: number;
  timestamp: string;
}

export interface ResolvedTokenStream {
  accessToken: string;
  tokenExpiresAt: number;
  envelope: EncryptedStreamEnvelope;
  payload: DecryptedStreamPayload;
  trace: TraceEvent[];
}

export function getCachedBearerToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setCachedBearerToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / private mode restrictions
  }
}

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function generateBearerToken(
  videoId: string,
  shortLived = false
): Promise<{ accessToken: string; expiresAt: number }> {
  const url = apiUrl(
    `/api/token-player/generate-token?videoId=${encodeURIComponent(videoId)}${shortLived ? "&shortLived=1" : ""}`
  );
  const res = await fetch(url, {
    method: "GET",
    cache: "no-store",
    credentials: "include",
  });
  if (!res.ok) {
    throw new Error(`Token request failed (${res.status})`);
  }
  const data = await res.json();
  if (!data?.access_token) {
    throw new Error("Token endpoint did not return access_token");
  }
  setCachedBearerToken(data.access_token);
  return {
    accessToken: data.access_token as string,
    expiresAt: Number(data.expires_at || Date.now() + 900_000),
  };
}

export async function decryptStreamEnvelope(
  accessToken: string,
  envelope: EncryptedStreamEnvelope
): Promise<DecryptedStreamPayload> {
  const encoder = new TextEncoder();
  const material = encoder.encode(`${accessToken}:${envelope.keySalt}`);
  const keyDigest = await crypto.subtle.digest("SHA-256", material);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyDigest,
    { name: "AES-GCM" },
    false,
    ["decrypt"]
  );

  const ivBytes = base64ToUint8Array(envelope.iv);
  const cipherBytes = base64ToUint8Array(envelope.ciphertext);
  const decryptedBuffer = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ivBytes },
    cryptoKey,
    cipherBytes
  );

  const jsonText = new TextDecoder().decode(decryptedBuffer);
  const payload = JSON.parse(jsonText) as DecryptedStreamPayload;

  // Hostname verification guard (mirrors Vidcloud domain lock without blanking page)
  if (typeof window !== "undefined" && Array.isArray(payload.allowedHosts)) {
    const currentHost = window.location.hostname.toLowerCase();
    const allowed = payload.allowedHosts.some((h) => h.toLowerCase() === currentHost);
    if (!allowed && currentHost !== "localhost" && currentHost !== "127.0.0.1") {
      throw new Error(`Playback blocked on unauthorized host: ${currentHost}`);
    }
  }

  return payload;
}

function nowTime(): string {
  return new Date().toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export async function resolveProtectedStream(options: {
  videoId: string;
  format: StreamFormat;
  simulateExpired?: boolean;
  onTrace?: (events: TraceEvent[]) => void;
}): Promise<ResolvedTokenStream> {
  const { videoId, format, simulateExpired = false, onTrace } = options;
  const trace: TraceEvent[] = [];
  const pushTrace = (event: TraceEvent) => {
    const idx = trace.findIndex((t) => t.id === event.id);
    if (idx >= 0) {
      trace[idx] = event;
    } else {
      trace.push(event);
    }
    onTrace?.([...trace]);
  };

  // Step 1: Check cached Bearer token or issue a new one
  const t1 = performance.now();
  let token = getCachedBearerToken();
  let tokenExpiresAt = Date.now() + 900_000;

  if (!token) {
    pushTrace({
      id: "step-token",
      stepNumber: 1,
      title: "Token Handshake",
      status: "running",
      detail: "Requesting short-lived Bearer token from Node issuer...",
      timestamp: nowTime(),
    });
    const issued = await generateBearerToken(videoId);
    token = issued.accessToken;
    tokenExpiresAt = issued.expiresAt;
    pushTrace({
      id: "step-token",
      stepNumber: 1,
      title: "Token Handshake",
      status: "done",
      detail: `Issued Bearer token (${token.slice(0, 14)}…) & stored in memory/cookie.`,
      durationMs: Math.round(performance.now() - t1),
      timestamp: nowTime(),
    });
  } else {
    pushTrace({
      id: "step-token",
      stepNumber: 1,
      title: "Token Handshake",
      status: "done",
      detail: `Reusing active Bearer token (${token.slice(0, 14)}…) from local cache.`,
      durationMs: Math.round(performance.now() - t1),
      timestamp: nowTime(),
    });
  }

  // Step 2: Fetch AES-encrypted stream envelope (with silent 401 refresh & retry)
  const t2 = performance.now();
  pushTrace({
    id: "step-fetch",
    stepNumber: 2,
    title: "Encrypted Stream Fetch",
    status: "running",
    detail: `Calling stream endpoint with Authorization: Bearer (${format.toUpperCase()})...`,
    timestamp: nowTime(),
  });

  const streamEndpoint = apiUrl(
    `/api/token-player/stream?videoId=${encodeURIComponent(videoId)}&format=${format}`
  );

  let streamResp = await fetch(
    simulateExpired ? `${streamEndpoint}&simulateExpired=1` : streamEndpoint,
    {
      method: "GET",
      cache: "no-store",
      credentials: "include",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );

  if (streamResp.status === 401) {
    pushTrace({
      id: "step-fetch",
      stepNumber: 2,
      title: "Silent Token Auto-Refresh",
      status: "refreshed",
      detail: "401 Unauthorised detected — rotating Bearer token in background without page reload...",
      durationMs: Math.round(performance.now() - t2),
      timestamp: nowTime(),
    });

    const refreshed = await generateBearerToken(videoId);
    token = refreshed.accessToken;
    tokenExpiresAt = refreshed.expiresAt;

    const retryStart = performance.now();
    streamResp = await fetch(streamEndpoint, {
      method: "GET",
      cache: "no-store",
      credentials: "include",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    pushTrace({
      id: "step-fetch",
      stepNumber: 2,
      title: "Encrypted Stream Fetch",
      status: "done",
      detail: `Token rotated cleanly and encrypted ${format.toUpperCase()} envelope received.`,
      durationMs: Math.round(performance.now() - retryStart),
      timestamp: nowTime(),
    });
  } else {
    pushTrace({
      id: "step-fetch",
      stepNumber: 2,
      title: "Encrypted Stream Fetch",
      status: "done",
      detail: `Received AES-256-GCM encrypted payload (no raw CDN URLs exposed).`,
      durationMs: Math.round(performance.now() - t2),
      timestamp: nowTime(),
    });
  }

  if (!streamResp.ok) {
    throw new Error(`Stream endpoint returned HTTP ${streamResp.status}`);
  }

  const envelope = (await streamResp.json()) as EncryptedStreamEnvelope;

  // Step 3: Decrypt AES-256-GCM envelope in browser Web Crypto
  const t3 = performance.now();
  pushTrace({
    id: "step-decrypt",
    stepNumber: 3,
    title: "Web Crypto Decryption & Host Check",
    status: "running",
    detail: "Deriving SHA-256 session key and decrypting stream URL + keys...",
    timestamp: nowTime(),
  });

  const payload = await decryptStreamEnvelope(token, envelope);
  pushTrace({
    id: "step-decrypt",
    stepNumber: 3,
    title: "Web Crypto Decryption & Host Check",
    status: "done",
    detail:
      format === "dash"
        ? `Decrypted .mpd manifest + ClearKey KID (${Object.keys(payload.clearKeys || {})[0]?.slice(0, 8)}…).`
        : `Decrypted .m3u8 manifest + AES-128 token-gated key URL.`,
    durationMs: Math.round(performance.now() - t3),
    timestamp: nowTime(),
  });

  return {
    accessToken: token,
    tokenExpiresAt,
    envelope,
    payload,
    trace,
  };
}
