const STRIKE_KEY = "pwx_dt_strikes";

let initialized = false;

export function getInspectionStrikes(): number {
  try {
    return parseInt(localStorage.getItem(STRIKE_KEY) ?? "0", 10) || 0;
  } catch {
    return 0;
  }
}

function addStrike(): number {
  const s = getInspectionStrikes() + 1;
  try {
    localStorage.setItem(STRIKE_KEY, String(s));
  } catch {}
  return s;
}

function isInCrossOriginOrIframe(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function detectAndCleanEruda(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  let found = false;

  const w = window as unknown as Record<string, any>;
  if (w.eruda || w.__eruda) {
    found = true;
    try {
      w.eruda?.destroy?.();
    } catch {}
    try {
      delete w.eruda;
      delete w.__eruda;
    } catch {
      w.eruda = undefined;
      w.__eruda = undefined;
    }
  }

  if (w.VConsole || w.__vconsole || w.vConsole) {
    found = true;
    try {
      w.vConsole?.destroy?.();
      w.__vconsole?.destroy?.();
    } catch {}
    try {
      delete w.VConsole;
      delete w.__vconsole;
      delete w.vConsole;
    } catch {
      w.VConsole = undefined;
      w.__vconsole = undefined;
      w.vConsole = undefined;
    }
  }

  const selectors = [
    "#eruda",
    "[id^='eruda']",
    ".eruda-container",
    ".eruda-entry-btn",
    "#__vconsole",
    "script[src*='eruda']",
    "script[src*='vconsole']",
  ];
  for (const sel of selectors) {
    try {
      const nodes = document.querySelectorAll(sel);
      if (nodes.length > 0) {
        found = true;
        nodes.forEach((n) => {
          try {
            n.remove();
          } catch {}
        });
      }
    } catch {}
  }

  return found;
}

export function isInspectionToolActive(): boolean {
  return detectAndCleanEruda();
}

function triggerInspectionBlock() {
  const strikes = addStrike();
  try {
    document.querySelectorAll("video, audio").forEach((el) => {
      try {
        (el as HTMLMediaElement).pause();
      } catch {}
    });
  } catch {}
  window.dispatchEvent(new CustomEvent("pwx-devtools-open", { detail: { strikes } }));
}

export function initDevToolsProtection(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  // Immediate check for pre-injected Eruda/vConsole
  if (detectAndCleanEruda()) {
    triggerInspectionBlock();
  }

  // Block F12, Ctrl+Shift+I/J/C/K, Cmd+Option+I/J/C, Ctrl+U / Cmd+U
  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      const key = (e.key || "").toUpperCase();
      const isF12 = key === "F12" || e.keyCode === 123;
      const isCtrlShiftInspect =
        e.ctrlKey && e.shiftKey && (key === "I" || key === "J" || key === "C" || key === "K");
      const isMacInspect =
        e.metaKey && e.altKey && (key === "I" || key === "J" || key === "C" || key === "U");
      const isViewSource = (e.ctrlKey || e.metaKey) && !e.shiftKey && key === "U";

      if (isF12 || isCtrlShiftInspect || isMacInspect || isViewSource) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === "function") {
          e.stopImmediatePropagation();
        }
        triggerInspectionBlock();
      }
    },
    true,
  );

  // Block right-click inspect menu
  window.addEventListener(
    "contextmenu",
    (e: MouseEvent) => {
      e.preventDefault();
    },
    true,
  );

  // Watch DOM mutations for injected Eruda / vConsole scripts or containers
  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    const observer = new MutationObserver(() => {
      if (detectAndCleanEruda()) {
        triggerInspectionBlock();
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // Periodic polling for Eruda / vConsole attached after load
  window.setInterval(() => {
    if (detectAndCleanEruda()) {
      triggerInspectionBlock();
    }
  }, 1500);

  // In top-level production windows only, also run disable-devtool's DebugLib (Eruda/vConsole) detector
  // without console-hook or window-size heuristics that false-trigger inside previews, sidebars, or mobile browsers.
  if (import.meta.env.PROD && !isInCrossOriginOrIframe()) {
    import("disable-devtool")
      .then(({ default: DisableDevtool }) => {
        try {
          DisableDevtool({
            disableMenu: true,
            clearLog: false,
            disableIframeParents: false,
            detectors: [6],
            ondevtoolopen: () => {
              detectAndCleanEruda();
              triggerInspectionBlock();
            },
          });
        } catch {}
      })
      .catch(() => {});
  }
}
