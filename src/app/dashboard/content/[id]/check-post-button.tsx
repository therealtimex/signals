"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, SearchCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FeedbackBanner } from "@/components/feedback-banner";
import type { PostCheck } from "@/lib/publish/check-published-post";
import { unsavedMessage } from "./check-outcome";

interface CheckPostButtonProps {
  contentItemId: string;
  platformPostId: string;
}

export function CheckPostButton({ contentItemId, platformPostId }: CheckPostButtonProps) {
  const router = useRouter();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function check() {
    setChecking(true);
    setError(null);
    try {
      const res = await fetch(`/api/content/${encodeURIComponent(contentItemId)}/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platformPostId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error ?? "The check failed.");
        return;
      }
      const { check: result } = (await res.json()) as { check: PostCheck };
      setError(unsavedMessage(result));
      router.refresh();
    } catch {
      setError("Signals didn't answer. Reload the page to see whether the check was saved.");
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="space-y-3">
      <Button variant="outline" size="sm" disabled={checking} onClick={check}>
        {checking ? (
          <Loader2 className="mr-1 h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          <SearchCheck className="mr-1 h-4 w-4" aria-hidden="true" />
        )}
        {checking ? "Checking…" : "Check post now"}
      </Button>
      {error && <FeedbackBanner tone="danger">{error}</FeedbackBanner>}
    </div>
  );
}
