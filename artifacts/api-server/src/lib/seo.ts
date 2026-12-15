/**
 * SSR meta-injection middleware for production.
 *
 * In production, Express serves the built Vite output (dist/public/).
 * Before returning index.html for any SPA route, this middleware injects
 * route-specific <title>, <meta>, <link rel="canonical">, and JSON-LD so
 * Googlebot (which doesn't reliably execute JS) sees proper per-page metadata.
 *
 * Route → meta mapping lives in ROUTE_META below.
 */

import { readFileSync } from "fs";
import path from "path";
import type { Request, Response } from "express";

function resolveConfiguredSiteUrl(): string {
  const envUrl =
    process.env.FRONTEND_URL ||
    process.env.APP_URL ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : "") ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "");
  return (envUrl || "https://yourstudy.app").replace(/\/+$/, "");
}

export function getRequestOrigin(req: Request): string {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    ?.trim();
  const proto = forwardedProto || req.protocol || "https";
  const forwardedHost = String(req.headers["x-forwarded-host"] || "")
    .split(",")[0]
    ?.trim();
  const host = forwardedHost || req.get("host");
  if (host) {
    return `${proto}://${host}`.replace(/\/+$/, "");
  }
  return resolveConfiguredSiteUrl();
}

const SITE_URL = resolveConfiguredSiteUrl();
const SITE_NAME = "YOUR STUDY";
const DEFAULT_IMAGE = "https://cdn.pw.live/subjects/pwicons/PW.png";
const TITLE_SUFFIX = "YOUR STUDY";

// ── meta per static route ────────────────────────────────────────────────────

interface PageMeta {
  title: string;
  description: string;
  ogImage?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schema?: Record<string, any>;
}

const STATIC_ROUTES: Record<string, PageMeta> = {
  "/": {
    title: `${SITE_NAME} — Explore Batches & Study Materials`,
    description:
      "Access all batches, video lectures, notes and DPP materials on YOUR STUDY.",
    schema: {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: SITE_NAME,
      url: SITE_URL,
      description:
        "Access all batches, video lectures, notes and DPP materials on YOUR STUDY.",
      potentialAction: {
        "@type": "SearchAction",
        target: `${SITE_URL}/?q={search_term_string}`,
        "query-input": "required name=search_term_string",
      },
    },
  },
  "/schedule": {
    title: `Today's Live Class Schedule | ${TITLE_SUFFIX}`,
    description:
      "View today's live class schedule and lecture timings on YOUR STUDY.",
    schema: {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: `Today's Live Class Schedule | ${TITLE_SUFFIX}`,
      url: `${SITE_URL}/schedule`,
      description:
        "Today's class schedule with live lecture timings.",
      breadcrumb: {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: SITE_URL },
          {
            "@type": "ListItem",
            position: 2,
            name: "Schedule",
            item: `${SITE_URL}/schedule`,
          },
        ],
      },
    },
  },
  "/my-mix": {
    title: `My Study Mix | ${TITLE_SUFFIX}`,
    description:
      "Create your personalised study mix from your batches on YOUR STUDY.",
    schema: {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: `My Study Mix | ${TITLE_SUFFIX}`,
      url: `${SITE_URL}/my-mix`,
      description: "Custom study mix from your batches.",
    },
  },
  "/materials": {
    title: `Study Materials | Notes & DPP Sheets | ${TITLE_SUFFIX}`,
    description:
      "Download study materials, DPP sheets, and notes on YOUR STUDY.",
  },
};

// ── dynamic route meta generators ───────────────────────────────────────────

function batchMeta(batchId: string): PageMeta {
  return {
    title: `Batch Details | ${TITLE_SUFFIX}`,
    description: `Explore subjects, video lectures, DPP quizzes, and study materials on YOUR STUDY.`,
    schema: {
      "@context": "https://schema.org",
      "@type": "Course",
      name: "YOUR STUDY Batch",
      description:
        "Video lectures, DPP quizzes, and study materials on YOUR STUDY.",
      url: `${SITE_URL}/batch/${batchId}`,
      image: DEFAULT_IMAGE,
      provider: {
        "@type": "Organization",
        name: "YOUR STUDY",
      },
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: "0", priceCurrency: "INR" },
    },
  };
}

function subjectMeta(batchId: string, subjectId: string): PageMeta {
  return {
    title: `Subject Lectures | ${TITLE_SUFFIX}`,
    description: `Browse video lectures, chapters, notes and DPP on YOUR STUDY.`,
    schema: {
      "@context": "https://schema.org",
      "@type": "ItemList",
      name: "Subject Chapters",
      url: `${SITE_URL}/batch/${batchId}/subject/${subjectId}`,
      description: "Subject lectures and chapters on YOUR STUDY.",
    },
  };
}

function topicMeta(
  batchId: string,
  subjectId: string,
  topicId: string,
): PageMeta {
  return {
    title: `Chapter Videos, Notes & DPP | ${TITLE_SUFFIX}`,
    description: `Watch video lectures and open notes and DPP sheets on YOUR STUDY.`,
    schema: {
      "@context": "https://schema.org",
      "@type": "ItemList",
      name: "Chapter Content",
      url: `${SITE_URL}/batch/${batchId}/subject/${subjectId}/topic/${topicId}`,
      description:
        "Chapter video lectures, notes, and DPP sheets.",
    },
  };
}

// ── route resolver ───────────────────────────────────────────────────────────

function resolveRouteMeta(pathname: string): PageMeta | null {
  // Static routes — exact match
  if (STATIC_ROUTES[pathname]) return STATIC_ROUTES[pathname];

  // Dynamic: /batch/:batchId
  const batchMatch = pathname.match(/^\/batch\/([^/]+)$/);
  if (batchMatch) return batchMeta(batchMatch[1]);

  // Dynamic: /batch/:batchId/subject/:subjectId
  const subjectMatch = pathname.match(/^\/batch\/([^/]+)\/subject\/([^/]+)$/);
  if (subjectMatch) return subjectMeta(subjectMatch[1], subjectMatch[2]);

  // Dynamic: /batch/:batchId/subject/:subjectId/topic/:topicId
  const topicMatch = pathname.match(
    /^\/batch\/([^/]+)\/subject\/([^/]+)\/topic\/([^/]+)$/,
  );
  if (topicMatch)
    return topicMeta(topicMatch[1], topicMatch[2], topicMatch[3]);

  return null;
}

// ── HTML injection ───────────────────────────────────────────────────────────

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function injectMeta(html: string, pathname: string, meta: PageMeta): string {
  const title = meta.title;
  const description = escapeHtml(meta.description);
  const image = meta.ogImage || DEFAULT_IMAGE;
  const canonical = `${SITE_URL}${pathname}`;

  // Replace <title>
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`);

  // Replace existing meta description
  html = html.replace(
    /(<meta\s+name="description"\s+content=")[^"]*(")/,
    `$1${description}$2`,
  );

  // Replace OG tags
  html = html.replace(
    /(<meta\s+property="og:title"\s+content=")[^"]*(")/,
    `$1${escapeHtml(title)}$2`,
  );
  html = html.replace(
    /(<meta\s+property="og:description"\s+content=")[^"]*(")/,
    `$1${description}$2`,
  );
  html = html.replace(
    /(<meta\s+property="og:url"\s+content=")[^"]*(")/,
    `$1${escapeHtml(canonical)}$2`,
  );
  html = html.replace(
    /(<meta\s+property="og:image"\s+content=")[^"]*(")/,
    `$1${escapeHtml(image)}$2`,
  );

  // Replace Twitter tags
  html = html.replace(
    /(<meta\s+name="twitter:title"\s+content=")[^"]*(")/,
    `$1${escapeHtml(title)}$2`,
  );
  html = html.replace(
    /(<meta\s+name="twitter:description"\s+content=")[^"]*(")/,
    `$1${description}$2`,
  );

  // Replace canonical link
  html = html.replace(
    /(<link\s+rel="canonical"\s+href=")[^"]*(")/,
    `$1${escapeHtml(canonical)}$2`,
  );

  // Inject page-specific JSON-LD before </head>
  if (meta.schema) {
    const schemaTag = `<script type="application/ld+json" id="__ssr-page-schema__">${JSON.stringify(meta.schema)}</script>`;
    html = html.replace("</head>", `${schemaTag}\n</head>`);
  }

  return html;
}

// ── middleware factory ───────────────────────────────────────────────────────

let cachedHtml: string | null = null;

export function createSsrMiddleware(distPublicPath: string) {
  return function ssrMiddleware(req: Request, res: Response) {
    try {
      // Read index.html once per process start, then cache it
      if (!cachedHtml) {
        const htmlPath = path.join(distPublicPath, "index.html");
        cachedHtml = readFileSync(htmlPath, "utf-8");
      }

      const pathname = req.path;
      const meta = resolveRouteMeta(pathname);
      const html = meta ? injectMeta(cachedHtml, pathname, meta) : cachedHtml;

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader(
        "Cache-Control",
        meta ? "public, max-age=300, stale-while-revalidate=3600" : "no-cache",
      );
      res.send(html);
    } catch (err) {
      // Fallback: let Vite/CDN serve the file
      res.status(500).send("Internal Server Error");
    }
  };
}

export function getSitemapXml(baseUrl = resolveConfiguredSiteUrl()): string {
  const siteUrl = baseUrl.replace(/\/+$/, "");
  const today = new Date().toISOString().split("T")[0];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
        xsi:schemaLocation="http://www.sitemaps.org/schemas/sitemap/0.9
        http://www.sitemaps.org/schemas/sitemap/0.9/sitemap.xsd">

  <!-- Core pages -->
  <url>
    <loc>${siteUrl}/</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>

  <url>
    <loc>${siteUrl}/schedule</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>

  <url>
    <loc>${siteUrl}/my-mix</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.7</priority>
  </url>

  <url>
    <loc>${siteUrl}/materials</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.6</priority>
  </url>

</urlset>`;
}
