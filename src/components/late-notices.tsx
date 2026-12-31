"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { AlertCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { dismissLateNotice, useLateNotices } from "@/lib/late-notices";

/** More of them would cover a phone. The oldest come first, so that each is read out once, when it is shown. */
const MOST_SHOWN = 3;

/** The page can hold the focus only now, until it is left or clicked. Otherwise a click on its text would give it the focus, and Tab would go on from its start. */
function focusPage() {
  const page = document.getElementById("page-content");
  if (!page) return;
  const release = () => page.removeAttribute("tabindex");
  page.tabIndex = -1;
  for (const event of ["blur", "pointerdown"]) page.addEventListener(event, release, { once: true });
  page.focus();
  if (document.activeElement !== page) release();
}

/**
 * The one place that says what became of a save after its form was closed. The live region is always there: a screen reader reads
 * what is added to it, and an open dialog hides everything else from it.
 */
export function LateNotices() {
  const notices = useLateNotices();
  const region = useRef<HTMLDivElement>(null);
  const hidden = notices.length - MOST_SHOWN;

  /** The place of a notice that was just dismissed. Its button went with it, so the focus moves on to the next one, or to the page. */
  const dismissedAt = useRef<number | null>(null);
  useEffect(() => {
    const index = dismissedAt.current;
    if (index === null) return;
    dismissedAt.current = null;
    const buttons = region.current?.querySelectorAll<HTMLElement>("button") ?? [];
    const next = buttons[index] ?? buttons[index - 1];
    if (next) next.focus();
    else focusPage();
  }, [notices]);

  function dismiss(id: number, index: number) {
    dismissedAt.current = index;
    dismissLateNotice(id);
  }

  return (
    <div ref={region} aria-live="polite" className="sticky top-14 z-20">
      {notices.slice(0, MOST_SHOWN).map(({ id, about, text, contactId }, index) => (
        <div
          key={id}
          data-slot="late-notice"
          className="flex items-start gap-3 border-b border-danger/25 bg-background px-6 py-3 text-sm"
        >
          <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger" />
          <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-2">
            <p className="min-w-0 flex-1 basis-60 wrap-anywhere">
              <span className="font-medium">{about}:</span> {text}
            </p>
            {contactId ? (
              <Button asChild size="sm" variant="outline">
                <Link href={`/dashboard/contacts/${contactId}`} onClick={() => dismissLateNotice(id)}>
                  Open contact
                </Link>
              </Button>
            ) : null}
          </div>
          <Button type="button" variant="ghost" size="icon-xs" aria-label={`Dismiss: ${about}`} onClick={() => dismiss(id, index)}>
            <X />
          </Button>
        </div>
      ))}
      {hidden > 0 ? (
        <p data-slot="late-notices-hidden" className="border-b bg-background px-6 py-2 text-sm text-muted-foreground">
          And {hidden} more
        </p>
      ) : null}
    </div>
  );
}
