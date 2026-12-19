import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { resolveSignalsDataDir } from "@/lib/signals-data-dir";

export function unavatarCooldownPath() {
  return join(resolveSignalsDataDir(), "unavatar-cooldown");
}

// Next.js can load this module more than once in one server (separate server bundles), and the
// data-dir lock already keeps one server per install, so the flag lives on the process.
const resolver = globalThis as typeof globalThis & { __signalsUnavatarInFlight?: boolean };

/** One resolver request at a time. All workers and subsequent app sessions see the last refusal. */
export function withUnavatarCooldown(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "unavatar.io") return fetchImpl(input, init);

    const path = unavatarCooldownPath();
    const marker = statSync(path, { throwIfNoEntry: false });
    if (resolver.__signalsUnavatarInFlight || (marker && Date.now() < marker.mtimeMs + AVATAR_THROTTLE_COOLDOWN_SECONDS * 1000)) {
      return new Response(null, { status: 429 });
    }

    resolver.__signalsUnavatarInFlight = true;
    // A deadline already spent on earlier candidates says nothing about the resolver.
    const abortedBefore = init?.signal?.aborted === true;
    try {
      const response = await fetchImpl(input, init);
      if (response.status === 429 || response.status >= 500) writeFileSync(path, "");
      return response;
    } catch (error) {
      // Timeouts and network failures back off install-wide too, like a refusal.
      if (!abortedBefore) writeFileSync(path, "");
      throw error;
    } finally {
      resolver.__signalsUnavatarInFlight = false;
    }
  };
}
