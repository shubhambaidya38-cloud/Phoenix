# Infinity Practice (Standalone Module)

Self-contained source code for the **Infinite Practice** JEE & NEET question practice system.
You can copy/download this folder directly into any React + Vite + Tailwind CSS project to run a standalone Infinity Practice website.

## Contents

- `config.ts` — Runtime API base URL configuration (`VITE_PW_API_URL` env variable or `setPracticeApiBase(url)`).
- `hooks/useInfinitePractice.ts` — React Query hooks & TypeScript interfaces for subjects, chapters, test creation, submission, and solutions.
- `pages/InfinitePracticeHub.tsx` — Exam & class selection landing page (11th/12th JEE & NEET).
- `pages/InfinitePractice.tsx` — Interactive practice room with KaTeX/MathML rendering, difficulty/question-count selector, live timer, and full step-by-step solutions.
- `components/PracticeSkeleton.tsx` — Lightweight standalone loading skeleton.
- `lib/pageMeta.ts` — Standalone document title/meta updater.
- `index.ts` — Clean barrel export of all pages, hooks, and types.

## Required Peer Dependencies for Standalone Use

```bash
npm install react react-dom wouter @tanstack/react-query framer-motion lucide-react katex
```

## Example Standalone Router Setup

```tsx
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Switch } from "wouter";
import { InfinitePracticeHub, InfinitePractice, setPracticeApiBase } from "./Infinity Practice";

setPracticeApiBase(import.meta.env.VITE_PW_API_URL || "https://your-pw-proxy.example.com");

const queryClient = new QueryClient();

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <Switch>
        <Route path="/" component={InfinitePracticeHub} />
        <Route path="/batch/infinite-practice" component={InfinitePracticeHub} />
        <Route path="/batch/:batchId/infinite-practice" component={InfinitePractice} />
      </Switch>
    </QueryClientProvider>
  );
}
```
