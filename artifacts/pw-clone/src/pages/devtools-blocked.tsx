import { useState } from "react";
import { isInspectionToolActive } from "@/lib/devtoolsProtection";

interface DevToolsBlockedProps {
  strikes: number;
  onDismiss: () => void;
}

export default function DevToolsBlocked({ strikes, onDismiss }: DevToolsBlockedProps) {
  const isRepeat = strikes > 1;
  const [stillOpenMsg, setStillOpenMsg] = useState("");

  function handleContinue() {
    if (isInspectionToolActive()) {
      setStillOpenMsg("Inspector / Eruda is still open. Close it completely first.");
      return;
    }
    setStillOpenMsg("");
    onDismiss();
  }

  return (
    <div className="fixed inset-0 z-[99999] bg-black flex flex-col items-center justify-center text-center px-6 select-none">
      {isRepeat ? (
        <>
          <div className="text-[110px] leading-none mb-6" role="img" aria-label="blocked">
            🚫
          </div>
          <h1 className="text-3xl font-bold text-white mb-3">Access Blocked</h1>
          <p className="text-zinc-400 text-lg max-w-md">
            Developer tools, F12, and Eruda inspection are strictly blocked on this website.
          </p>
        </>
      ) : (
        <>
          <div className="text-[100px] leading-none mb-6" role="img" aria-label="stop">
            🚫
          </div>
          <h1 className="text-3xl font-bold text-white mb-3">Inspection Blocked</h1>
          <p className="text-zinc-400 text-lg max-w-md mb-4">
            This website is protected against F12, Inspect Element, and Eruda. Close developer tools to continue studying.
          </p>
        </>
      )}

      {stillOpenMsg && (
        <p className="text-red-400 text-sm font-medium mt-3">{stillOpenMsg}</p>
      )}

      <button
        type="button"
        onClick={handleContinue}
        className="mt-6 px-5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-200 hover:bg-zinc-800 text-sm font-medium transition-colors cursor-pointer"
      >
        I Closed DevTools — Continue →
      </button>
    </div>
  );
}
