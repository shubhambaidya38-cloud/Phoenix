import { useState, useEffect, useCallback } from "react";

const XP_KEY = "ys_study_xp";
const listeners = new Set<() => void>();

function readXp(): number {
  try {
    const val = Number(localStorage.getItem(XP_KEY) || "0");
    return Number.isFinite(val) && val >= 0 ? val : 0;
  } catch {
    return 0;
  }
}

export function addStudyXp(points: number) {
  if (!Number.isFinite(points) || points <= 0) return;
  try {
    const next = readXp() + Math.round(points);
    localStorage.setItem(XP_KEY, String(next));
  } catch {}
  for (const fn of listeners) fn();
}

export function useStudyXp() {
  const [xp, setXp] = useState<number>(readXp);

  useEffect(() => {
    const sync = () => setXp(readXp());
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);

  const addXp = useCallback((points: number) => {
    addStudyXp(points);
  }, []);

  return { xp, addXp };
}
