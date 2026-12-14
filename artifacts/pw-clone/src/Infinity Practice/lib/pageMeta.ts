import { useEffect } from "react";

interface PracticeMetaOptions {
  title: string;
  description?: string;
  canonical?: string;
}

export function usePracticePageMeta({ title, description }: PracticeMetaOptions) {
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = title;
    if (description) {
      let meta = document.querySelector('meta[name="description"]');
      if (!meta) {
        meta = document.createElement("meta");
        meta.setAttribute("name", "description");
        document.head.appendChild(meta);
      }
      meta.setAttribute("content", description);
    }
  }, [title, description]);
}
