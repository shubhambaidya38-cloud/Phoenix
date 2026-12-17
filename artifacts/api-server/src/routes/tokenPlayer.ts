import { Router, type IRouter, type Request, type Response } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const tokenPlayerRouter: IRouter = Router();

const TOKEN_SECRET =
  process.env.SESSION_SECRET?.trim() ||
  process.env.COOKIE_SECRET?.trim() ||
  crypto.randomBytes(32).toString("hex");

const DEMO_DIR = path.join(os.tmpdir(), "pwx-token-player-demo");
const DASH_DIR = path.join(DEMO_DIR, "dash");
const HLS_DIR = path.join(DEMO_DIR, "hls");
const HLS_KEY_PATH = path.join(DEMO_DIR, "enc.key");
const HLS_KEY_INFO_PATH = path.join(DEMO_DIR, "keyinfo.txt");

// Fixed demo key bytes for AES-128 HLS & ClearKey illustration
const DEMO_KEY_HEX = "100b6c20940f779a4589152b57d2dacb";
const DEMO_KID_HEX = "eb676abbcb345e96bbcf616630f1a3da";
const DEMO_IV_HEX = "1234567890abcdef1234567890abcdef";

let demoAssetsPromise: Promise<void> | null = null;

async function ensureDemoMediaAssets(): Promise<void> {
  const dashManifest = path.join(DASH_DIR, "stream.mpd");
  const hlsManifest = path.join(HLS_DIR, "playlist.m3u8");
  if (fs.existsSync(dashManifest) && fs.existsSync(hlsManifest) && fs.existsSync(HLS_KEY_PATH)) {
    return;
  }

  if (!demoAssetsPromise) {
    demoAssetsPromise = (async () => {
      fs.mkdirSync(DASH_DIR, { recursive: true });
      fs.mkdirSync(HLS_DIR, { recursive: true });
      fs.writeFileSync(HLS_KEY_PATH, Buffer.from(DEMO_KEY_HEX, "hex"));
      fs.writeFileSync(
        HLS_KEY_INFO_PATH,
        `KEY_URI_PLACEHOLDER\n${HLS_KEY_PATH}\n${DEMO_IV_HEX}\n`,
        "utf8"
      );

      // Generate multi-bitrate DASH stream (720p + 360p)
      await execFileAsync("ffmpeg", [
        "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24:duration=12",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
        "-filter_complex", "[0:v]split=2[v1][v2];[v1]scale=1280:720[v720];[v2]scale=640:360[v360]",
        "-map", "[v720]", "-map", "[v360]", "-map", "1:a",
        "-c:v:0", "libx264", "-b:v:0", "900k", "-preset", "ultrafast",
        "-c:v:1", "libx264", "-b:v:1", "380k", "-preset", "ultrafast",
        "-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
        "-c:a", "aac", "-b:a", "96k",
        "-f", "dash", "-seg_duration", "2", "-use_template", "1", "-use_timeline", "1",
        dashManifest,
      ]);

      // Generate AES-128 encrypted HLS stream
      await execFileAsync("ffmpeg", [
        "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24:duration=12",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
        "-c:v", "libx264", "-b:v", "700k", "-preset", "ultrafast",
        "-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
        "-c:a", "aac", "-b:a", "96k",
        "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
        "-hls_key_info_file", HLS_KEY_INFO_PATH,
        "-hls_segment_filename", path.join(HLS_DIR, "seg_%03d.ts"),
        hlsManifest,
      ]);
    })().catch((err) => {
      demoAssetsPromise = null;
      throw err;
    });
  }

  return demoAssetsPromise;
}

interface TokenClaims {
  sub: string;
  videoId: string;
  iat: number;
  exp: number;
  nonce: string;
}

function hmacSign(data: string): string {
  return crypto.createHmac("sha256", TOKEN_SECRET).update(data).digest("base64url");
}

function issueAccessToken(videoId: string, ttlSeconds = 900): { token: string; claims: TokenClaims } {
  const now = Math.floor(Date.now() / 1000);
  const claims: TokenClaims = {
    sub: "student-session",
    videoId,
    iat: now,
    exp: now + ttlSeconds,
    nonce: crypto.randomBytes(10).toString("base64url"),
  };
  const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = hmacSign(body);
  return { token: `${body}.${sig}`, claims };
}

function verifyAccessToken(token: string | undefined): { valid: boolean; claims?: TokenClaims; reason?: string } {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "Missing Bearer token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "Malformed token" };
  }
  const [body, sig] = parts;
  const expected = hmacSign(body);
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: "Invalid token signature" };
    }
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenClaims;
    const now = Math.floor(Date.now() / 1000);
    if (!claims.exp || claims.exp <= now) {
      return { valid: false, reason: "Token expired" };
    }
    return { valid: true, claims };
  } catch {
    return { valid: false, reason: "Corrupt token payload" };
  }
}

function extractBearerOrCookie(req: Request): string | undefined {
  const auth = String(req.headers.authorization || "");
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const cookieToken = (req as Request & { cookies?: Record<string, string> }).cookies?.tp_auth_token;
  if (cookieToken) return cookieToken;
  return undefined;
}

function signStreamParams(videoId: string, format: string, ttlSeconds = 7200): { exp: number; sig: string } {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = hmacSign(`stream:${videoId}:${format}:${exp}`);
  return { exp, sig };
}

function verifyStreamParams(videoId: string, format: string, expStr: string, sig: string): boolean {
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = hmacSign(`stream:${videoId}:${format}:${exp}`);
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function encryptStreamPayload(accessToken: string, payloadObj: unknown) {
  const keySalt = crypto.randomBytes(16).toString("hex");
  const key = crypto
    .createHash("sha256")
    .update(`${accessToken}:${keySalt}`)
    .digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payloadObj), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Web Crypto AES-GCM expects ciphertext || authTag concatenated in one buffer
  const combined = Buffer.concat([encrypted, authTag]);

  return {
    encrypted: true,
    algorithm: "AES-256-GCM",
    keySalt,
    iv: iv.toString("base64"),
    ciphertext: combined.toString("base64"),
  };
}

// 1. Token Issuance Endpoint (mirrors vidcloud's generate_token.php)
function handleGenerateToken(req: Request, res: Response) {
  const videoId = String(req.query.videoId || req.body?.videoId || "demo-lecture-01");
  const shortLived = req.query.shortLived === "1" || req.body?.shortLived === true;
  const ttlSeconds = shortLived ? 20 : 900;

  const { token, claims } = issueAccessToken(videoId, ttlSeconds);

  res.cookie("tp_auth_token", token, {
    maxAge: ttlSeconds * 1000,
    path: "/",
    sameSite: "lax",
    httpOnly: false,
  });

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.json({
    success: true,
    token_type: "Bearer",
    access_token: token,
    expires_at: claims.exp * 1000,
    ttl_seconds: ttlSeconds,
    video_id: videoId,
  });
}

tokenPlayerRouter.get("/token-player/generate-token", handleGenerateToken);
tokenPlayerRouter.post("/token-player/generate-token", handleGenerateToken);

// 2. Encrypted Stream Metadata Endpoint
tokenPlayerRouter.get("/token-player/stream", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  if (req.query.simulateExpired === "1") {
    res.status(401).json({
      success: false,
      code: "TOKEN_EXPIRED",
      error: "Unauthorised: access token expired",
    });
    return;
  }

  const token = extractBearerOrCookie(req);
  const check = verifyAccessToken(token);
  if (!check.valid || !token) {
    res.status(401).json({
      success: false,
      code: "UNAUTHORISED",
      error: `Unauthorised: ${check.reason || "invalid token"}`,
    });
    return;
  }

  const videoId = String(req.query.videoId || check.claims?.videoId || "demo-lecture-01");
  const format = req.query.format === "hls" ? "hls" : "dash";

  try {
    await ensureDemoMediaAssets();
  } catch (err) {
    req.log?.error({ err }, "Failed to prepare demo adaptive streams");
    res.status(500).json({ success: false, error: "Failed to prepare adaptive stream" });
    return;
  }

  const { exp, sig } = signStreamParams(videoId, format, 7200);
  const signedQuery = `videoId=${encodeURIComponent(videoId)}&exp=${exp}&sig=${encodeURIComponent(sig)}`;

  const payload = {
    videoId,
    title: "Adaptive Token-Gated Stream Architecture Demo",
    format,
    streamUrl: `/api/token-player/manifest/${format}?${signedQuery}`,
    signedParams: signedQuery,
    clearKeys: format === "dash" ? { [DEMO_KID_HEX]: DEMO_KEY_HEX } : undefined,
    hlsEncryption: format === "hls" ? "AES-128" : undefined,
    expiresAt: exp * 1000,
    allowedHosts: ["localhost", "127.0.0.1", req.hostname],
    chapters: [
      { id: "ch-1", label: "Token Handshake & Config", timeSeconds: 0 },
      { id: "ch-2", label: "AES Payload Decryption", timeSeconds: 4 },
      { id: "ch-3", label: "Signed Segment Streaming", timeSeconds: 8 },
    ],
  };

  const envelope = encryptStreamPayload(token, payload);
  res.json({
    success: true,
    issuedAt: Date.now(),
    ...envelope,
  });
});

// 3. Signed Manifest Endpoint (.mpd or .m3u8)
tokenPlayerRouter.get("/token-player/manifest/:format", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  const format = req.params.format === "hls" ? "hls" : "dash";
  const videoId = String(req.query.videoId || "demo-lecture-01");
  const exp = String(req.query.exp || "");
  const sig = String(req.query.sig || "");

  if (!verifyStreamParams(videoId, format, exp, sig)) {
    res.status(403).send("Forbidden: invalid or expired stream signature");
    return;
  }

  await ensureDemoMediaAssets();

  if (format === "dash") {
    let mpd = fs.readFileSync(path.join(DASH_DIR, "stream.mpd"), "utf8");
    const baseSegmentUrl = `/api/token-player/segment/dash/`;
    if (!mpd.includes("<BaseURL>")) {
      mpd = mpd.replace(/(<Period[^>]*>)/, `$1\n\t\t<BaseURL>${baseSegmentUrl}</BaseURL>`);
    }
    res.setHeader("Content-Type", "application/dash+xml; charset=utf-8");
    res.send(mpd);
    return;
  }

  let m3u8 = fs.readFileSync(path.join(HLS_DIR, "playlist.m3u8"), "utf8");
  const signedSuffix = `videoId=${encodeURIComponent(videoId)}&exp=${encodeURIComponent(exp)}&sig=${encodeURIComponent(sig)}`;
  m3u8 = m3u8.replace(
    "KEY_URI_PLACEHOLDER",
    `/api/token-player/hls-key?${signedSuffix}`
  );
  m3u8 = m3u8.replace(/^(seg_\d+\.ts)$/gm, `/api/token-player/segment/hls/$1?${signedSuffix}`);

  res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
  res.send(m3u8);
});

// 4. Token & Signature-Gated AES-128 Key Endpoint for HLS
tokenPlayerRouter.get("/token-player/hls-key", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  const videoId = String(req.query.videoId || "demo-lecture-01");
  const exp = String(req.query.exp || "");
  const sig = String(req.query.sig || "");

  if (!verifyStreamParams(videoId, "hls", exp, sig)) {
    res.status(403).send("Forbidden: invalid or expired key signature");
    return;
  }

  await ensureDemoMediaAssets();
  res.setHeader("Content-Type", "application/octet-stream");
  res.sendFile(HLS_KEY_PATH);
});

// 5. Signed Media Segment Endpoint (with HTTP Range support for instant seeking)
tokenPlayerRouter.get("/token-player/segment/:format/:file", async (req: Request, res: Response) => {
  const format = req.params.format === "hls" ? "hls" : "dash";
  const file = path.basename(String(req.params.file || ""));
  const videoId = String(req.query.videoId || "demo-lecture-01");
  const exp = String(req.query.exp || "");
  const sig = String(req.query.sig || "");

  if (!verifyStreamParams(videoId, format, exp, sig)) {
    res.status(403).send("Forbidden: invalid or expired segment signature");
    return;
  }

  if (!/^(init-stream\d+\.m4s|chunk-stream\d+-\d{5}\.m4s|seg_\d{3}\.ts)$/.test(file)) {
    res.status(400).send("Invalid segment filename");
    return;
  }

  await ensureDemoMediaAssets();
  const dir = format === "hls" ? HLS_DIR : DASH_DIR;
  const fullPath = path.join(dir, file);
  if (!fs.existsSync(fullPath)) {
    res.status(404).send("Segment not found");
    return;
  }

  const stat = fs.statSync(fullPath);
  const contentType = file.endsWith(".ts") ? "video/mp2t" : "video/mp4";
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "private, max-age=300");

  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
        res.setHeader("Content-Length", String(end - start + 1));
        res.setHeader("Content-Type", contentType);
        fs.createReadStream(fullPath, { start, end }).pipe(res);
        return;
      }
    }
  }

  res.setHeader("Content-Length", String(stat.size));
  res.setHeader("Content-Type", contentType);
  fs.createReadStream(fullPath).pipe(res);
});

export default tokenPlayerRouter;
