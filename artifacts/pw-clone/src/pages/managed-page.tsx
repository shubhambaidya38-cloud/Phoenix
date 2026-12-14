import { Link } from "wouter";
import { Layout } from "@/components/layout";
import { useSiteConfig } from "@/hooks/useSiteConfig";
import { usePageMeta } from "@/hooks/usePageMeta";
import { ysToast } from "@/lib/ysFeedback";
import type { ManagedPageId } from "@/lib/siteConfig";

function WhatsAppSvg() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2a9.9 9.9 0 0 0-8.5 15l-1 4 4.1-1.1A10 10 0 1 0 12 2Zm0 18a8 8 0 0 1-4.1-1.1l-.3-.2-2.4.6.6-2.3-.2-.3A8 8 0 1 1 12 20Zm4.4-5.9c-.2-.1-1.3-.7-1.5-.7s-.4-.1-.5.1-.6.7-.8.9-.3.2-.5.1a6.5 6.5 0 0 1-1.8-1.1 6.8 6.8 0 0 1-1.2-1.5c-.1-.2 0-.3.1-.4l.4-.5.2-.4c.1-.1 0-.3 0-.4s-.5-1.2-.7-1.6-.4-.3-.5-.3h-.5c-.2 0-.4.1-.6.3s-.8.8-.8 1.9.8 2.2.9 2.4a9.4 9.4 0 0 0 3.6 3.2c.5.2.9.4 1.2.5.5.2 1 .2 1.4.1.4-.1 1.3-.5 1.5-1 .2-.5.2-.9.1-1s-.2-.2-.4-.3Z" />
    </svg>
  );
}

function TelegramSvg() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M21.8 3.2 18.6 20c-.24 1.19-.88 1.48-1.78.92l-4.92-3.63-2.38 2.29c-.26.26-.48.48-.98.48l.35-5.01 9.12-8.24c.4-.35-.09-.55-.62-.2L6.12 13.7l-4.86-1.52c-1.06-.33-1.08-1.06.22-1.57L20.5 3.1c.87-.32 1.63.21 1.3 1.1Z" />
    </svg>
  );
}

function ManagedSection({ pageId }: { pageId: ManagedPageId }) {
  const { config } = useSiteConfig();
  const page = config.pages[pageId];
  const isCommunity = pageId === "community";
  const icon = isCommunity ? "♧" : "✉";

  usePageMeta({
    title: page.title || (isCommunity ? "Community" : "Contact Us"),
    description: page.subtitle || "YOUR STUDY",
    canonical: isCommunity ? "/community" : "/contact",
  });

  const hasCommunityUrls =
    Boolean(config.community.whatsappUrl) || Boolean(config.community.telegramUrl);

  return (
    <Layout>
      <div className="welcome">
        <div>
          <div className="eyebrow">{page.eyebrow}</div>
          <h1>{page.title}</h1>
          <p>{page.subtitle}</p>
        </div>
        {page.badgeText && <div className="welcome-mark">{page.badgeText}</div>}
      </div>

      <div className="panel" style={{ textAlign: "center", padding: "44px 20px" }}>
        <div style={{ fontSize: "42px", marginBottom: "12px" }}>{icon}</div>
        <h2>{page.bodyTitle || page.title}</h2>
        <p className="ys-muted" style={{ maxWidth: 560, margin: "8px auto 0", lineHeight: 1.7 }}>
          {page.bodyText}
        </p>

        {isCommunity && (
          <div
            className="community-links"
            style={{ maxWidth: 380, margin: "24px auto 0" }}
          >
            {config.community.whatsappUrl ? (
              <a
                className="community-link whatsapp"
                href={config.community.whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={config.community.whatsappLabel || "WhatsApp"}
              >
                <WhatsAppSvg />
                <span>{config.community.whatsappLabel || "WhatsApp"}</span>
              </a>
            ) : (
              <button
                type="button"
                className="community-link whatsapp"
                onClick={() => ysToast("Community link will be added soon.")}
              >
                <WhatsAppSvg />
                <span>{config.community.whatsappLabel || "WhatsApp"}</span>
              </button>
            )}

            {config.community.telegramUrl ? (
              <a
                className="community-link telegram"
                href={config.community.telegramUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={config.community.telegramLabel || "Telegram"}
              >
                <TelegramSvg />
                <span>{config.community.telegramLabel || "Telegram"}</span>
              </a>
            ) : (
              <button
                type="button"
                className="community-link telegram"
                onClick={() => ysToast("Community link will be added soon.")}
              >
                <TelegramSvg />
                <span>{config.community.telegramLabel || "Telegram"}</span>
              </button>
            )}
          </div>
        )}

        {isCommunity && !hasCommunityUrls && page.customLinks.length === 0 && (
          <p className="ys-muted" style={{ marginTop: 14, fontSize: 11 }}>
            Channel links can be added anytime from the Admin Panel.
          </p>
        )}

        {page.customLinks.length > 0 && (
          <div className="list-grid" style={{ maxWidth: 720, margin: "24px auto 0", textAlign: "left" }}>
            {page.customLinks.map((item) => {
              const url = item.url.trim();
              const isInternal = url.startsWith("/");
              if (!url) {
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="list-item"
                    onClick={() => ysToast("Link will be added soon.")}
                  >
                    <span className="list-icon">{icon}</span>
                    <span>
                      <strong>{item.label}</strong>
                      {item.description && <small>{item.description}</small>}
                    </span>
                    <span className="arrow">→</span>
                  </button>
                );
              }
              if (isInternal) {
                return (
                  <Link key={item.id} href={url} className="list-item">
                    <span className="list-icon">{icon}</span>
                    <span>
                      <strong>{item.label}</strong>
                      {item.description && <small>{item.description}</small>}
                    </span>
                    <span className="arrow">→</span>
                  </Link>
                );
              }
              return (
                <a
                  key={item.id}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="list-item"
                >
                  <span className="list-icon">{icon}</span>
                  <span>
                    <strong>{item.label}</strong>
                    {item.description && <small>{item.description}</small>}
                  </span>
                  <span className="arrow">→</span>
                </a>
              );
            })}
          </div>
        )}
      </div>
    </Layout>
  );
}

export function CommunityPage() {
  return <ManagedSection pageId="community" />;
}

export function ContactPage() {
  return <ManagedSection pageId="contact" />;
}
