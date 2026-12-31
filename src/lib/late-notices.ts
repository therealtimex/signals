import { useSyncExternalStore } from "react";

/** One save, noted when it is sent: the answers can come in another order. */
export type Save = {
  /** What it is about, such as one contact. */
  of: string;
  /** The fields that were sent, or those of them that are stored or missing. */
  fields: readonly string[];
  at: number;
};

/** What became of a save whose form was closed, or went with its page, before the answer came (#561). */
export type LateNotice = {
  id: number;
  /** What was saved, such as "New contact Ida". */
  about: string;
  /** The sentence that the form would have shown. */
  text: string;
  /** Where to go on, if the contact is there. */
  contactId?: string;
  /** The save that failed. Without it, only the person takes the notice away. */
  save?: Save;
};

const NONE: LateNotice[] = [];
let notices = NONE;
let lastId = 0;
let lastSave = 0;
/** What was saved, without the saves that a later one repeats. */
let stored: Save[] = [];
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

export const startSave = (of: string, fields: readonly string[] = []): Save => ({ of, fields, at: ++lastSave });

/** Whether a save was sent after another one, with every field of it. In doubt it wasn't, and the notice stays. */
function repeats(later: Save, { of, fields, at }: Save): boolean {
  if (later.of !== of || later.at <= at) return false;
  const sent = new Set(later.fields);
  return fields.every((field) => sent.has(field));
}

/** Kept outside the pages: the one with the form can be gone by now. `LateNotices` in the dashboard's layout shows them. */
export function addLateNotice(notice: Omit<LateNotice, "id">): void {
  const { save } = notice;
  if (save && stored.some((later) => repeats(later, save))) return;
  set([...notices, { ...notice, id: ++lastId }]);
}

export const dismissLateNotice = (id: number): void => set(notices.filter((notice) => notice.id !== id));

/** This was saved, so what was or will be said about an earlier save of the same is over. */
export function settleLateNotices(save: Save): void {
  stored = [...stored.filter((earlier) => !repeats(save, earlier)), save];
  const left = notices.filter((notice) => !notice.save || !repeats(save, notice.save));
  if (left.length < notices.length) set(left);
}

export const useLateNotices = (): LateNotice[] => useSyncExternalStore(subscribe, () => notices, () => NONE);
