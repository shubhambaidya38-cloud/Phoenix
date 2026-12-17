import { ReactNode, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { ChevronRight, KeyRound } from "lucide-react";
import { BRAND_NAME, LOGO_DATA } from "@/lib/brand";
import { useTheme, YS_THEMES } from "@/hooks/useTheme";
import { useStudyXp } from "@/hooks/useStudyXp";
import { useVerifiedAccess } from "@/hooks/useAdmin";
import { useAdminAccess } from "@/lib/adminTrigger";
import { clearStoredAccessKey } from "@/lib/access-key";
import { ysToast } from "@/lib/ysFeedback";
import { InstallBanner } from "@/components/install-banner";
import { OfflineBanner } from "@/components/offline-banner";

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

interface LayoutProps {
  children: ReactNode;
  breadcrumbs?: BreadcrumbItem[];
}

export function Layout({ children, breadcrumbs }: LayoutProps) {
  const [location, setLocation] = useLocation();
  const { themeId, mode, setThemeId, setThemeMode } = useTheme();
  const { xp } = useStudyXp();
  const { accessGateEnabled } = useVerifiedAccess();
  const { handleLogoClick } = useAdminAccess();

  const [mobileOpen, setMobileOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [xpModalOpen, setXpModalOpen] = useState(false);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const themeWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMobileOpen(false);
  }, [location]);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (themeWrapRef.current && !themeWrapRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    }
    document.addEventListener("click", handleOutside);
    return () => document.removeEventListener("click", handleOutside);
  }, []);

  const isMyBatches = location.startsWith("/my-batches");
  const isCommunity = location.startsWith("/community");
  const isContact = location.startsWith("/contact");
  const isBlueprint = location.startsWith("/stream-blueprint");
  const isBatches = !isMyBatches && !isCommunity && !isContact && !isBlueprint;

  function handleClearAccessKey() {
    clearStoredAccessKey();
    setLocation("/access");
  }

  return (
    <div className="app">
      {/* Left Sidebar */}
      <aside className={`sidebar ${mobileOpen ? "open" : ""}`} id="sidebar">
        <Link href="/pw" className="brand" onClick={handleLogoClick} data-testid="logo-sidebar">
          <img src={LOGO_DATA} alt={`${BRAND_NAME} logo`} />
          <div className="brand-name">
            YOUR <span>STUDY</span>
          </div>
        </Link>

        <nav className="nav" id="nav" aria-label="Main navigation">
          <button
            type="button"
            className={isBatches ? "active" : ""}
            onClick={() => {
              setMobileOpen(false);
              setLocation("/pw");
            }}
          >
            <span className="ico">▦</span>
            Batches
          </button>

          <button
            type="button"
            className={isMyBatches ? "active" : ""}
            onClick={() => {
              setMobileOpen(false);
              setLocation("/my-batches");
            }}
          >
            <span className="ico">🎓</span>
            My Batches
          </button>

          <button
            type="button"
            className={isCommunity ? "active" : ""}
            onClick={() => {
              setMobileOpen(false);
              setLocation("/community");
            }}
          >
            <span className="ico" aria-hidden="true">➤</span>
            Community
          </button>

          <button
            type="button"
            className={isContact ? "active" : ""}
            onClick={() => {
              setMobileOpen(false);
              setLocation("/contact");
            }}
          >
            <span className="ico">✉</span>
            Contact Us
          </button>

          <button
            type="button"
            className={isBlueprint ? "active" : ""}
            onClick={() => {
              setMobileOpen(false);
              setLocation("/stream-blueprint");
            }}
          >
            <span className="ico">▶</span>
            Stream Blueprint
          </button>
        </nav>

        <div className="side-foot">
          <div className="side-foot-row">
            <span>Learn · Practice · Grow</span>
            <span>© 2026 {BRAND_NAME}</span>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer Overlay */}
      <div
        className={`mobile-overlay ${mobileOpen ? "show" : ""}`}
        onClick={() => setMobileOpen(false)}
      />

      {/* Main Column */}
      <div className="main">
        <header className="topbar">
          <div className="top-left">
            <button
              type="button"
              className="menu-btn"
              aria-label="Open menu"
              onClick={() => setMobileOpen(true)}
            >
              ☰
            </button>
            <img
              className="topbar-brand"
              src={LOGO_DATA}
              alt={BRAND_NAME}
              onClick={(e) => {
                handleLogoClick(e);
                if (!e.defaultPrevented) setLocation("/pw");
              }}
              style={{ cursor: "pointer" }}
            />
            <Link href="/pw" className="crumb" onClick={handleLogoClick} data-testid="logo-topbar">
              {BRAND_NAME}
            </Link>
          </div>

          <div className="top-actions">
            {accessGateEnabled && (
              <button
                type="button"
                className="theme-trigger"
                onClick={handleClearAccessKey}
                title="Access Key"
                aria-label="Manage access key"
              >
                <KeyRound className="w-3.5 h-3.5" />
              </button>
            )}

            <button
              type="button"
              className="xp"
              onClick={() => setXpModalOpen(true)}
              title="Study XP"
            >
              🔥 <span>{xp}</span> XP
            </button>

            <div className="theme-wrap" ref={themeWrapRef}>
              <button
                type="button"
                className="theme-trigger"
                aria-label="Choose theme"
                title="Choose theme"
                onClick={(e) => {
                  e.stopPropagation();
                  setThemeMenuOpen((prev) => !prev);
                }}
              >
                🎨
              </button>

              <div className={`theme-menu ${themeMenuOpen ? "open" : ""}`}>
                <h4>Choose your theme</h4>
                <div className="theme-options">
                  {YS_THEMES.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`theme-choice ${themeId === t.id ? "active" : ""}`}
                      onClick={() => setThemeId(t.id)}
                    >
                      <i
                        className="theme-dot"
                        style={{ "--dot": t.dot } as React.CSSProperties}
                      />
                      {t.name}
                    </button>
                  ))}
                </div>
                <div className="theme-mode-row">
                  <button
                    type="button"
                    className={mode === "dark" ? "active" : ""}
                    onClick={() => setThemeMode("dark")}
                  >
                    🌙 Dark mode
                  </button>
                  <button
                    type="button"
                    className={mode === "light" ? "active" : ""}
                    onClick={() => setThemeMode("light")}
                  >
                    ☀️ Light mode
                  </button>
                </div>
              </div>
            </div>

            <button
              type="button"
              className="profile-btn"
              onClick={() => setProfileModalOpen(true)}
              aria-label="Student profile"
            >
              <span className="avatar">YS</span>
            </button>
          </div>
        </header>

        <main className="content" id="content">
          {breadcrumbs && breadcrumbs.length > 0 && (
            <nav className="flex items-center gap-1.5 text-xs sm:text-sm text-muted-foreground mb-5 overflow-x-auto whitespace-nowrap pb-2">
              {breadcrumbs.map((item, index) => {
                const isLast = index === breadcrumbs.length - 1;
                return (
                  <div key={`${item.label}-${index}`} className="flex items-center gap-1.5">
                    {item.href && !isLast ? (
                      <Link href={item.href} className="hover:text-foreground transition-colors duration-150">
                        {item.label}
                      </Link>
                    ) : (
                      <span className={isLast ? "text-foreground font-medium" : ""}>
                        {item.label}
                      </span>
                    )}
                    {!isLast && <ChevronRight className="w-3.5 h-3.5 text-muted-foreground/50 flex-shrink-0" />}
                  </div>
                );
              })}
            </nav>
          )}

          {children}
        </main>
      </div>

      {/* Study XP Leaderboard Modal */}
      <div
        className={`modal-bg ${xpModalOpen ? "show" : ""}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) setXpModalOpen(false);
        }}
      >
        <div className="modal">
          <div className="modal-head">
            <h2>Study XP Leaderboard</h2>
            <button
              type="button"
              className="close"
              onClick={() => setXpModalOpen(false)}
              aria-label="Close modal"
            >
              ×
            </button>
          </div>
          <p>Your learning activity.</p>
          <div className="list-item">
            <span className="list-icon">🔥</span>
            <div>
              <strong>Student</strong>
              <small>
                {xp} XP · {xp > 0 ? "Learning activity" : "Keep learning to earn XP"}
              </small>
            </div>
            <b className="arrow">#1</b>
          </div>
        </div>
      </div>

      {/* Student Profile Modal */}
      <div
        className={`modal-bg ${profileModalOpen ? "show" : ""}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) setProfileModalOpen(false);
        }}
      >
        <div className="modal">
          <div className="modal-head">
            <h2>Student Profile</h2>
            <button
              type="button"
              className="close"
              onClick={() => setProfileModalOpen(false)}
              aria-label="Close modal"
            >
              ×
            </button>
          </div>
          <div className="list-item">
            <span className="list-icon">YS</span>
            <div>
              <strong>Student</strong>
              <small>{BRAND_NAME} account</small>
            </div>
          </div>
          <p>This profile is stored only in this browser session.</p>
          <button
            type="button"
            className="ys-secondary"
            onClick={() => ysToast("Profile settings updated")}
          >
            Profile Settings
          </button>
        </div>
      </div>

      <OfflineBanner />
      <InstallBanner />
    </div>
  );
}
