import { useState, useEffect, useCallback } from "react";

export type YsThemeId =
  | "default"
  | "blue-light"
  | "purple"
  | "green"
  | "amber"
  | "rose"
  | "ocean"
  | "indigo";

export type YsThemeMode = "dark" | "light";

export const YS_THEMES: { id: YsThemeId; name: string; dot: string }[] = [
  { id: "default", name: "Midnight Pink", dot: "#ff4da6" },
  { id: "blue-light", name: "Blue", dot: "#2563eb" },
  { id: "purple", name: "Royal Purple", dot: "#a78bfa" },
  { id: "green", name: "Emerald", dot: "#34d399" },
  { id: "amber", name: "Golden", dot: "#fbbf24" },
  { id: "rose", name: "Rose", dot: "#fb7185" },
  { id: "ocean", name: "Ocean Cyan", dot: "#22d3ee" },
  { id: "indigo", name: "Indigo", dot: "#818cf8" },
];

const THEME_ID_KEY = "ys_theme_id";
const THEME_MODE_KEY = "ys_theme_mode";

const listeners = new Set<() => void>();
function notifyThemeListeners() {
  for (const fn of listeners) fn();
}

export function getSavedThemeId(): YsThemeId {
  try {
    const raw = localStorage.getItem(THEME_ID_KEY) as YsThemeId | null;
    if (raw && YS_THEMES.some((t) => t.id === raw)) return raw;
  } catch {}
  return "default";
}

export function getSavedThemeMode(): YsThemeMode {
  try {
    const raw = localStorage.getItem(THEME_MODE_KEY);
    if (raw === "light" || raw === "dark") return raw;
    if (localStorage.getItem("pwx_theme") === "light") return "light";
  } catch {}
  return "dark";
}

export function applyThemeToDom(themeId: YsThemeId, mode: YsThemeMode) {
  if (typeof document === "undefined") return;
  const html = document.documentElement;
  html.dataset.theme = themeId;
  html.classList.toggle("light-mode", mode === "light");
  html.classList.toggle("light", mode === "light");
  html.classList.toggle("dark", mode === "dark");
  html.style.colorScheme = mode;
}

export function useTheme() {
  const [themeId, setThemeIdState] = useState<YsThemeId>(getSavedThemeId);
  const [mode, setModeState] = useState<YsThemeMode>(getSavedThemeMode);

  useEffect(() => {
    applyThemeToDom(themeId, mode);
  }, [themeId, mode]);

  useEffect(() => {
    const sync = () => {
      setThemeIdState(getSavedThemeId());
      setModeState(getSavedThemeMode());
    };
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);

  const setThemeId = useCallback((nextId: YsThemeId) => {
    try {
      localStorage.setItem(THEME_ID_KEY, nextId);
    } catch {}
    applyThemeToDom(nextId, getSavedThemeMode());
    notifyThemeListeners();
  }, []);

  const setThemeMode = useCallback((nextMode: YsThemeMode) => {
    try {
      localStorage.setItem(THEME_MODE_KEY, nextMode);
      localStorage.setItem("pwx_theme", nextMode);
    } catch {}
    applyThemeToDom(getSavedThemeId(), nextMode);
    notifyThemeListeners();
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeMode(getSavedThemeMode() === "dark" ? "light" : "dark");
  }, [setThemeMode]);

  return {
    themeId,
    theme: mode,
    mode,
    isDark: mode === "dark",
    setThemeId,
    setThemeMode,
    toggleTheme,
  };
}
