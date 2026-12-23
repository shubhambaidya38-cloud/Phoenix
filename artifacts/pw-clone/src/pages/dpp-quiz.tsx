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
      topicId: sp.get("topicId") || "",
      cohortId: sp.get("cohortId") || "",
      mappingId: sp.get("mappingId") || "",
      tag: sp.get("tag") || "Start",
      title: sp.get("title") || "DPP Quiz",
      duration: Number(sp.get("duration") || 30) || 30,
      backUrl: sp.get("backUrl") || "",
    };
  }, []);

  usePageMeta({
    title: `${params.title} | YOUR STUDY`,
    description: `Practice ${params.title} interactively with instant solutions on YOUR STUDY.`,
  });

  const backHref =
    params.backUrl ||
    (params.batchId && params.subjectId && params.topicId
      ? `/batch/${params.batchId}/subject/${params.subjectId}/topic/${params.topicId}?tab=DppQuiz`
      : undefined);

  return (
    <TestRunner
      batchId={params.batchId}
      testId={params.testId}
      scheduleId={params.scheduleId}
      subjectId={params.subjectId}
      topicId={params.topicId}
      cohortId={params.cohortId}
      mappingId={params.mappingId}
      testSource="BATCH_QUIZ"
      initialTag={params.tag}
      title={params.title}
      durationMinutes={params.duration}
      backHref={backHref}
      isQuiz
    />
  );
}
