export type ManagedPageId = "batches" | "mybatches" | "community" | "contact";

export interface CustomPageLink {
  id: string;
  label: string;
  url: string;
  description?: string;
}

export interface PageContentConfig {
  eyebrow: string;
  title: string;
  subtitle: string;
  badgeText: string;
  bodyTitle: string;
  bodyText: string;
  customLinks: CustomPageLink[];
}

export interface SiteConfig {
  community: {
    sectionTitle: string;
    whatsappUrl: string;
    whatsappLabel: string;
    telegramUrl: string;
    telegramLabel: string;
  };
  pages: Record<ManagedPageId, PageContentConfig>;
}

export const DEFAULT_SITE_CONFIG: SiteConfig = {
  community: {
    sectionTitle: "JOIN OUR COMMUNITY",
    whatsappUrl: "",
    whatsappLabel: "WhatsApp",
    telegramUrl: "",
    telegramLabel: "Telegram",
  },
  pages: {
    batches: {
      eyebrow: "YOUR LEARNING SPACE",
      title: "Explore Batches",
      subtitle: "Choose a batch and continue your learning journey.",
      badgeText: "✦ LEARN · PRACTICE · GROW",
      bodyTitle: "",
      bodyText: "",
      customLinks: [],
    },
    mybatches: {
      eyebrow: "YOUR LEARNING SPACE",
      title: "My Batches",
      subtitle: "Your saved learning batches.",
      badgeText: "✦ LEARN · PRACTICE · GROW",
      bodyTitle: "",
      bodyText: "",
      customLinks: [],
    },
    community: {
      eyebrow: "YOUR LEARNING SPACE",
      title: "Community",
      subtitle: "Your learning community space.",
      badgeText: "✦ LEARN · PRACTICE · GROW",
      bodyTitle: "Community",
      bodyText: "Community features and official channels can be configured from the Admin Panel.",
      customLinks: [],
    },
    contact: {
      eyebrow: "YOUR LEARNING SPACE",
      title: "Contact Us",
      subtitle: "A place for support and questions.",
      badgeText: "✦ LEARN · PRACTICE · GROW",
      bodyTitle: "Contact Us",
      bodyText: "Add your preferred contact details or support links from the Admin Panel when you are ready.",
      customLinks: [],
    },
  },
};

function mergePageConfig(
  fallback: PageContentConfig,
  raw: Partial<PageContentConfig> | undefined,
): PageContentConfig {
  const links = Array.isArray(raw?.customLinks)
    ? raw!.customLinks
        .filter((item): item is CustomPageLink => Boolean(item && typeof item === "object"))
        .map((item, idx) => ({
          id: typeof item.id === "string" && item.id ? item.id : `link-${idx}`,
          label: typeof item.label === "string" ? item.label : "",
          url: typeof item.url === "string" ? item.url : "",
          description: typeof item.description === "string" ? item.description : "",
        }))
        .filter((item) => item.label.trim() || item.url.trim())
    : fallback.customLinks;

  return {
    eyebrow: typeof raw?.eyebrow === "string" ? raw.eyebrow : fallback.eyebrow,
    title: typeof raw?.title === "string" ? raw.title : fallback.title,
    subtitle: typeof raw?.subtitle === "string" ? raw.subtitle : fallback.subtitle,
    badgeText: typeof raw?.badgeText === "string" ? raw.badgeText : fallback.badgeText,
    bodyTitle: typeof raw?.bodyTitle === "string" ? raw.bodyTitle : fallback.bodyTitle,
    bodyText: typeof raw?.bodyText === "string" ? raw.bodyText : fallback.bodyText,
    customLinks: links,
  };
}

export function normalizeSiteConfig(raw: unknown): SiteConfig {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<SiteConfig>;
  const c = (input.community && typeof input.community === "object" ? input.community : {}) as Partial<
    SiteConfig["community"]
  >;
  const p = (input.pages && typeof input.pages === "object" ? input.pages : {}) as Partial<
    Record<ManagedPageId, Partial<PageContentConfig>>
  >;

  return {
    community: {
      sectionTitle:
        typeof c.sectionTitle === "string" && c.sectionTitle.trim()
          ? c.sectionTitle
          : DEFAULT_SITE_CONFIG.community.sectionTitle,
      whatsappUrl: typeof c.whatsappUrl === "string" ? c.whatsappUrl.trim() : "",
      whatsappLabel:
        typeof c.whatsappLabel === "string" && c.whatsappLabel.trim()
          ? c.whatsappLabel
          : DEFAULT_SITE_CONFIG.community.whatsappLabel,
      telegramUrl: typeof c.telegramUrl === "string" ? c.telegramUrl.trim() : "",
      telegramLabel:
        typeof c.telegramLabel === "string" && c.telegramLabel.trim()
          ? c.telegramLabel
          : DEFAULT_SITE_CONFIG.community.telegramLabel,
    },
    pages: {
      batches: mergePageConfig(DEFAULT_SITE_CONFIG.pages.batches, p.batches),
      mybatches: mergePageConfig(DEFAULT_SITE_CONFIG.pages.mybatches, p.mybatches),
      community: mergePageConfig(DEFAULT_SITE_CONFIG.pages.community, p.community),
      contact: mergePageConfig(DEFAULT_SITE_CONFIG.pages.contact, p.contact),
    },
  };
}
