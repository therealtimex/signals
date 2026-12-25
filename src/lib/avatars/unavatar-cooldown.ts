import { statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { resolveSignalsDataDir } from "@/lib/signals-data-dir";

/** A file, so that a restart of Signals doesn't forget the last refusal. */
export function unavatarCooldownPath() {
  return join(resolveSignalsDataDir(), "unavatar-cooldown");
}

// Next.js can load this module more than once in one server (separate server bundles), and the
// data-dir lock already keeps one server per install, so the count lives on the process.
const resolver = globalThis as typeof globalThis & { __signalsUnavatarInFlight?: number };

function isUnavatar(input: RequestInfo | URL): boolean {
  const url = input instanceof Request ? input.url : String(input);
  return URL.canParse(url) && new URL(url).hostname === "unavatar.io";
}

function noteRefusal(): void {
  try {
    const path = unavatarCooldownPath();
    writeFileSync(path, "");
    const now = Date.now() / 1000;
    utimesSync(path, now, now);
  } catch {
    // Only the next requested lookup misses the note. The answer to this one must not change.
  }
}

/**
 * For the sweep and the pipeline: they ask as they always do, because they have rests of their own.
 * A refusal is noted, so that a lookup an agent asked for doesn't run into the same limit. Only an
 * answer of the service is one: a timeout or no network says nothing about other contacts.
 */
export function noteUnavatarRefusals(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (!isUnavatar(input)) return fetchImpl(input, init);

    resolver.__signalsUnavatarInFlight = (resolver.__signalsUnavatarInFlight ?? 0) + 1;
    try {
      const response = await fetchImpl(input, init);
      if (response.status === 429 || response.status >= 500) noteRefusal();
      return response;
    } finally {
      resolver.__signalsUnavatarInFlight -= 1;
    }
  };
}

/**
 * For a lookup an agent asked for: one resolver request at a time, and none for six hours after a
 * refusal, whoever was refused. Instead of asking, it answers like the resolver at its limit.
 */
export function withUnavatarCooldown(fetchImpl: typeof fetch): typeof fetch {
  const ask = noteUnavatarRefusals(fetchImpl);
  return async (input, init) => {
    if (isUnavatar(input)) {
      const marker = statSync(unavatarCooldownPath(), { throwIfNoEntry: false });
      const isResting = marker && Date.now() < marker.mtimeMs + AVATAR_THROTTLE_COOLDOWN_SECONDS * 1000;
      if (resolver.__signalsUnavatarInFlight || isResting) return new Response(null, { status: 429 });
    }
    return ask(input, init);
  };
}
