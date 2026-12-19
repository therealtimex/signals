import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AVATAR_THROTTLE_COOLDOWN_SECONDS } from "@/lib/db/queries/profile-pipeline-backlog";
import { resolveSignalsDataDir } from "@/lib/signals-data-dir";

export function unavatarCooldownPath() {
  return join(resolveSignalsDataDir(), "unavatar-cooldown");
}

let inFlight = false;

/** One resolver request at a time. All workers and subsequent app sessions see the last refusal. */
export function withUnavatarCooldown(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "unavatar.io") return fetchImpl(input, init);

    const path = unavatarCooldownPath();
    const marker = statSync(path, { throwIfNoEntry: false });
    if (inFlight || (marker && Date.now() < marker.mtimeMs + AVATAR_THROTTLE_COOLDOWN_SECONDS * 1000)) {
      return new Response(null, { status: 429 });
    }

    inFlight = true;
    try {
      const response = await fetchImpl(input, init);
      if (response.status === 429 || response.status >= 500) writeFileSync(path, "");
      return response;
    } finally {
      inFlight = false;
    }
  };
}
