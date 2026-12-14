import express, { type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import fs from "node:fs";
import path from "path";
import { fileURLToPath } from "node:url";
import router, { publicRootRouter } from "./routes";

const currentDir =
  typeof __dirname !== "undefined"
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));
import { logger } from "./lib/logger";
import { ensureTables } from "./lib/migrate";
import { createSsrMiddleware, getRequestOrigin, getSitemapXml } from "./lib/seo";
import {
  getConfiguredFrontendOrigins,
  requireSameSiteApiAccess,
  sitePageSessionMiddleware,
} from "./lib/siteGuard";

const app: Express = express();

app.set("trust proxy", process.env.VERCEL ? true : "loopback, linklocal, uniquelocal");

app.use(
  pinoHttp({
    logger,
    customLogLevel(req, res, err) {
      if (res.statusCode >= 500 || err || res.err) {
        return "error";
      }
      const url = req.url?.split("?")[0] || "";
      if (
        res.statusCode < 400 &&
        (url.startsWith("/src/") ||
          url.startsWith("/@") ||
          url.startsWith("/node_modules/") ||
          url.startsWith("/assets/") ||
          url === "/favicon.ico" ||
          /\.(css|js|ts|tsx|map|png|jpg|jpeg|svg|webp|ico|woff2?)$/i.test(url))
      ) {
        return "silent";
      }
      if (res.statusCode >= 400) {
        return "warn";
      }
      return "info";
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
const configuredFrontendOrigins = getConfiguredFrontendOrigins();
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, false);
      if (configuredFrontendOrigins.has(origin.toLowerCase())) {
        return callback(null, origin);
      }
      return callback(null, false);
    },
    credentials: true,
  }),
);
app.use(cookieParser());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

let dbInitPromise: Promise<void> | null = null;
function triggerDbInit(): Promise<void> {
  if (!dbInitPromise) {
    dbInitPromise = ensureTables().catch((err) => {
      logger.error({ err }, "Failed to initialize DB tables on request");
      dbInitPromise = null;
    });
  }
  return dbInitPromise;
}

const FAST_PROXY_PREFIXES = [
  "/api/health",
  "/api/batches",
  "/api/pw-proxy",
  "/api/GetPdf",
  "/api/get-pdf",
  "/api/getPdf",
  "/api/pdf",
  "/api/proxy-pdf",
  "/api/proxy",
  "/api/pwmarco-primary-stream",
  "/api/pwmarco-video-url",
  "/api/pwmarco-stream-url",
  "/api/own-stream-url",
  "/api/resolve-stream",
  "/api/akp-video-url",
  "/api/pw-schedule-assets",
  "/api/pw-video",
  "/api/dash-seg",
  "/api/og",
  "/sitemap.xml",
];

app.use(async (req, _res, next) => {
  const init = triggerDbInit();
  const reqPath = req.path || "";
  const isFastRoute = FAST_PROXY_PREFIXES.some(
    (prefix) => reqPath === prefix || reqPath.startsWith(prefix + "/"),
  );
  if (!isFastRoute) {
    await init;
  }
  next();
});

app.use(sitePageSessionMiddleware);

const ROOT_PROXY_PREFIXES = [
  "/v1/",
  "/streamvideo-proxy",
  "/save-stream",
  "/own-stream-url",
  "/pwmarco-primary-stream",
  "/pwmarco-video-url",
  "/pwmarco-stream-url",
  "/vidcloud-stream",
  "/vidcloud-embed",
  "/aryavidya-embed",
  "/aryavidya-proxy",
  "/resolve-stream",
  "/akp-video-url",
  "/pw-schedule-assets",
  "/video-download",
  "/pw-video",
  "/resolver-status",
  "/GetPdf",
  "/get-pdf",
  "/getPdf",
  "/pdf",
  "/proxy-pdf",
  "/proxy",
  "/dash-seg",
  "/rarestudy-pdf",
  "/drive/",
  "/streama-proxy",
  "/batches",
  "/pw-proxy",
];

// API routes (protected so only requests originating from this website can consume them)
app.use("/api", requireSameSiteApiAccess, router);
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found" });
});
app.use(
  (req, res, next) => {
    const p = req.path;
    const isRootProxyRoute = ROOT_PROXY_PREFIXES.some(
      (prefix) => p === prefix || p.startsWith(prefix + "/") || (prefix.endsWith("/") && p.startsWith(prefix)),
    );
    if (isRootProxyRoute) {
      return requireSameSiteApiAccess(req, res, next);
    }
    return next();
  },
  publicRootRouter,
);

// Dynamic sitemap — served at root so Googlebot finds it without a redirect
app.get("/sitemap.xml", (req, res) => {
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(getSitemapXml(getRequestOrigin(req)));
});

export async function mountFrontend(serverApp: Express) {
  if (process.env.VERCEL) return;
  if (process.env.NODE_ENV === "production") {
    const frontendDist = path.resolve(
      currentDir,
      "../../pw-clone/dist/public",
    );

    if (fs.existsSync(path.join(frontendDist, "index.html"))) {
      serverApp.use(
        express.static(frontendDist, {
          index: false,
          maxAge: "1y",
          immutable: true,
        }),
      );

      const ssrMiddleware = createSsrMiddleware(frontendDist);
      serverApp.get("/{*path}", ssrMiddleware);
    } else {
      serverApp.get("/", (_req, res) => {
        res.json({ status: "ok", service: "your-study-api", mode: "api-only" });
      });
    }
    return;
  }

  // Development: serve pw-clone Vite frontend on the same port (3000) via Vite middleware
  const frontendRoot = path.resolve(currentDir, "../../pw-clone");
  if (fs.existsSync(path.join(frontendRoot, "index.html"))) {
    const { pathToFileURL } = await import("node:url");
    const localVitePath = path.join(frontendRoot, "node_modules/vite/dist/node/index.js");
    const viteModuleId = fs.existsSync(localVitePath) ? pathToFileURL(localVitePath).href : "vite";
    const { createServer: createViteServer } = await import(viteModuleId);
    const vite = await createViteServer({
      configFile: path.join(frontendRoot, "vite.config.ts"),
      root: frontendRoot,
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== "true",
      },
      appType: "spa",
    });
    serverApp.use(vite.middlewares);

    // Pre-warm entry modules so Vite finishes dependency optimization before browser requests arrive
    await Promise.allSettled([
      vite.warmupRequest("/src/main.tsx"),
      vite.warmupRequest("/src/App.tsx"),
      vite.warmupRequest("/src/components/app-error-boundary.tsx"),
    ]).catch(() => undefined);
  }
}

export default app;
