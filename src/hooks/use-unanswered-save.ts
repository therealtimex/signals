"use client";

import { useState } from "react";

/**
 * The last save of a page's form when it got no answer (#938), so that the form has what was typed when it is opened again. It has the
 * fields of those before it, too. It ends when a later save is stored, or when the page is read again after the failure.
 */
export function useUnansweredSave<Save>(page: unknown) {
  const [seen, setSeen] = useState(page);
  const [unanswered, setUnanswered] = useState<Save | null>(null);
  if (seen !== page) {
    setSeen(page);
    setUnanswered(null);
  }
  return [unanswered, setUnanswered] as const;
}
