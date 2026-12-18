import { useMemo } from "react";
import { TestRunner } from "@/components/test-runner";
import { usePageMeta } from "@/hooks/usePageMeta";

export default function DppQuiz() {
  const params = useMemo(() => {
    const sp = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
    return {
      batchId: sp.get("batchId") || "",
      scheduleId: sp.get("scheduleId") || "",
      testId: sp.get("testId") || "",
      subjectId: sp.get("subjectId") || "",
      cohortId: sp.get("cohortId") || "",
      mappingId: sp.get("mappingId") || "",
      tag: sp.get("tag") || "Start",
      title: sp.get("title") || "DPP Quiz",
    };
  }, []);

  usePageMeta({
    title: `${params.title} | YOUR STUDY`,
    description: `Practice ${params.title} interactively with instant solutions on YOUR STUDY.`,
  });

  return (
    <TestRunner
      batchId={params.batchId}
      testId={params.testId}
      scheduleId={params.scheduleId}
      subjectId={params.subjectId}
      cohortId={params.cohortId}
      mappingId={params.mappingId}
      testSource="BATCH_QUIZ"
      initialTag={params.tag}
      title={params.title}
      isQuiz
    />
  );
}
