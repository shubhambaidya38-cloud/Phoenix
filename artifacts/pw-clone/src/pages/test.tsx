import { useMemo } from "react";
import { TestRunner } from "@/components/test-runner";
import { usePageMeta } from "@/hooks/usePageMeta";

export default function TestPage() {
  const params = useMemo(() => {
    const sp = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
    return {
      batchId: sp.get("batchId") || "",
      testId: sp.get("testId") || "",
      cohortId: sp.get("cohortId") || "",
      mappingId: sp.get("mappingId") || "",
      testSource: sp.get("testSource") || "BATCH_TEST_SERIES",
      tag: sp.get("tag") || "Start",
      title: sp.get("title") || "Mock Test",
      duration: Number(sp.get("duration") || "0") || undefined,
    };
  }, []);

  usePageMeta({
    title: `${params.title} | YOUR STUDY`,
    description: `Attempt ${params.title} online with live timer, section palette, and instant solutions on YOUR STUDY.`,
  });

  return (
    <TestRunner
      batchId={params.batchId}
      testId={params.testId}
      cohortId={params.cohortId}
      mappingId={params.mappingId}
      testSource={params.testSource}
      initialTag={params.tag}
      title={params.title}
      durationMinutes={params.duration}
      backHref={params.batchId ? `/batch/${params.batchId}?tab=tests` : "/pw"}
    />
  );
}
