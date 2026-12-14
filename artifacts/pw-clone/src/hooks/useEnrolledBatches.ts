import { useState, useCallback } from "react";
import type { Batch } from "./usePWApi";

const STORAGE_KEY = "pwx_enrolled_batches";

function loadFromStorage(): Batch[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((b): b is Batch => Boolean(b && typeof b === "object" && typeof b._id === "string"))
      .map((b) => ({
        ...b,
        name: typeof b.name === "string" ? b.name : "Batch",
        byName: typeof b.byName === "string" ? b.byName : "",
      }));
  } catch {
    return [];
  }
}

function saveToStorage(batches: Batch[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(batches));
  } catch {
    // ignore
  }
}

export function useEnrolledBatches() {
  const [enrolled, setEnrolled] = useState<Batch[]>(loadFromStorage);

  const enroll = useCallback((batch: Batch) => {
    if (!batch || typeof batch._id !== "string") return;
    const normalized: Batch = {
      ...batch,
      name: typeof batch.name === "string" ? batch.name : "Batch",
      byName: typeof batch.byName === "string" ? batch.byName : "",
    };
    setEnrolled((prev) => {
      if (prev.some((b) => b._id === normalized._id)) return prev;
      const next = [normalized, ...prev];
      saveToStorage(next);
      return next;
    });
  }, []);

  const unenroll = useCallback((batchId: string) => {
    setEnrolled((prev) => {
      const next = prev.filter((b) => b._id !== batchId);
      saveToStorage(next);
      return next;
    });
  }, []);

  const isEnrolled = useCallback(
    (batchId: string) => enrolled.some((b) => b._id === batchId),
    [enrolled]
  );

  return { enrolled, enroll, unenroll, isEnrolled };
}
