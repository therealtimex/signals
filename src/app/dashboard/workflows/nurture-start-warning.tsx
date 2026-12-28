"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { StartWarning } from "@/lib/workflows/dispatch-goal-tactic";

/**
 * What would keep the agent of a nurture run from writing (#516), shown while the run can still be put
 * off. It never holds the start up: a check that fails or is slow shows nothing.
 */
export function NurtureStartWarning({ templateId, targetId }: { templateId: string; targetId: string | null }) {
  const [answer, setAnswer] = useState<{ url: string; warnings: StartWarning[] } | null>(null);
  const url = `/api/workflows/templates/${templateId}/start-warnings?targetId=${encodeURIComponent(targetId ?? "")}`;

  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { warnings?: StartWarning[] } | null) => setAnswer({ url, warnings: body?.warnings ?? [] }))
      .catch(() => {});
    return () => controller.abort();
  }, [url]);

  // The answer for a profile that was chosen before says nothing about this one.
  const warnings = answer?.url === url ? answer.warnings : [];
  // The region is always there: a screen reader announces what comes into it, not a region that is new.
  return (
    <div role="status" className="shrink-0">
      {warnings.length > 0 && (
        <div
          data-testid="nurture-start-warning"
          className="space-y-1 break-words border-t border-amber-200 bg-amber-50 px-6 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
        >
          {warnings.map((warning) => (
            <p key={warning.code}>{warning.message}</p>
          ))}
          <Link href="/dashboard/settings?tab=personality" className="font-medium underline">
            Open Personality settings
          </Link>
        </div>
      )}
    </div>
  );
}
