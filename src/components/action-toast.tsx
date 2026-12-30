"use client";

import { useEffect, useEffectEvent } from "react";
import { Button } from "@/components/ui/button";
import { X } from "lucide-react";
import { SignalsMascot } from "@/components/signals-mascot";
import {
  mascotMoodForToast,
  type SignalsMascotToastTone,
} from "@/components/signals-mascot-mood";

const AUTO_DISMISS_MS = 10_000;

/**
 * Minimal toast with one action button. The app has no global toast system
 * yet; this stays local so callers own placement and state.
 *
 * It closes itself 10 seconds after it appears, however often the parent
 * renders. Give each new toast its own `key` so it gets its own 10 seconds.
 * With `stays` it is there until the user closes it.
 */
export function ActionToast({
  message,
  detail,
  actionLabel,
  onAction,
  onDismiss,
  tone = "success",
  stays = false,
}: {
  message: string;
  /** Second line, for something the reader should know about the result. */
  detail?: string;
  /** Omit both to show no action button. */
  actionLabel?: string;
  onAction?: () => void;
  onDismiss: () => void;
  tone?: SignalsMascotToastTone;
  /** For a message with something to note down, such as line numbers. */
  stays?: boolean;
}) {
  const autoDismiss = useEffectEvent(() => onDismiss());

  useEffect(() => {
    if (stays) return;
    const timer = setTimeout(() => autoDismiss(), AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [stays]);

  return (
    <div
      role={tone === "danger" || tone === "warning" ? "alert" : "status"}
      className="fixed bottom-4 right-4 z-50 flex max-w-[calc(100vw-2rem)] items-center gap-3 sm:max-w-lg rounded-lg border bg-background p-3 pr-2 text-sm shadow-lg"
    >
      <SignalsMascot mood={mascotMoodForToast(tone)} size={28} />
      <div className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
        <p>{message}</p>
        {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
      </div>
      {actionLabel && onAction && (
        <Button
          size="sm"
          variant="outline"
          className="h-7 shrink-0 text-xs"
          onClick={onAction}
        >
          {actionLabel}
        </Button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        className="rounded p-1 text-muted-foreground hover:text-foreground"
        onClick={onDismiss}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
