"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { WorkflowRun } from "@/lib/db/types";
import { readRunSummary } from "@/lib/workflows/run-summary";

/** Plain text, cut after ten lines on the screen, with a button for the rest. */
function LongText({ text }: { text: string }) {
  const id = useId();
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [isCut, setIsCut] = useState(false);

  useEffect(() => {
    const element = paragraph.current;
    if (!element || isOpen) return;
    // How much fits depends on the width, so it is measured again when that changes.
    const observer = new ResizeObserver(() => setIsCut(element.scrollHeight > element.clientHeight + 1));
    observer.observe(element);
    return () => observer.disconnect();
  }, [isOpen]);

  return (
    <div className="space-y-2">
      <p
        id={id}
        ref={paragraph}
        className={`whitespace-pre-wrap text-sm wrap-anywhere ${isOpen ? "" : "line-clamp-10"}`}
        data-testid="run-summary-reported"
      >
        {text}
      </p>
      {isCut || isOpen ? (
        <Button
          variant="outline"
          size="sm"
          aria-expanded={isOpen}
          aria-controls={id}
          onClick={() => setIsOpen(!isOpen)}
        >
          {isOpen ? "Show less" : "Show all"}
        </Button>
      ) : null}
    </div>
  );
}

/** What the agent said at the end of its run (#553). Numbers that Signals added stand apart. */
export function WorkflowRunSummarySection({ run }: { run: Pick<WorkflowRun, "config" | "result"> }) {
  const summary = readRunSummary(run);
  if (!summary) return null;
  return (
    <section className="space-y-3" data-testid="run-summary">
      <h2 className="text-sm font-medium text-muted-foreground">
        {summary.reported ? "What the agent reported" : "Summary"}
      </h2>
      <Card className="space-y-2 p-4">
        {summary.reported ? <LongText key={summary.reported} text={summary.reported} /> : null}
        {summary.counted ? (
          <p className="text-xs text-muted-foreground" data-testid="run-summary-counted">
            {`Counted by Signals: ${summary.counted}`}
          </p>
        ) : null}
      </Card>
    </section>
  );
}
