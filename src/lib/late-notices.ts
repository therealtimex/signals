import { useSyncExternalStore } from "react";

/** What became of a save whose form was closed, or went with its page, before the answer came (#561). */
export type LateNotice = {
  id: number;
  /** What was saved, such as "New contact Ida". */
  about: string;
  /** The sentence that the form would have shown. */
  text: string;
  /** Where to go on, if the contact is there. */
  contactId?: string;
  /** What was saved, for `settleLateNotices`. */
  of?: string;
};

const NONE: LateNotice[] = [];
let notices = NONE;
let lastId = 0;
const listeners = new Set<() => void>();

function set(next: LateNotice[]): void {
  notices = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Kept outside the pages: the one with the form can be gone by now. `LateNotices` in the dashboard's layout shows them. */
export const addLateNotice = (notice: Omit<LateNotice, "id">): void => set([...notices, { ...notice, id: ++lastId }]);

export const dismissLateNotice = (id: number): void => set(notices.filter((notice) => notice.id !== id));

/** The same was saved after all, so what was said about it before is over. */
export function settleLateNotices(of: string): void {
  if (notices.some((notice) => notice.of === of)) set(notices.filter((notice) => notice.of !== of));
}

export const useLateNotices = (): LateNotice[] => useSyncExternalStore(subscribe, () => notices, () => NONE);
