import { defaultTargetCapabilities } from "@/lib/platforms/target-identity";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import {
  assertLinkedInMemberReadable,
  isSameLinkedInMember,
  readLinkedInMember,
} from "@/lib/platforms/linkedin-member";
import { getBrowserConnectionById } from "@/lib/db/queries/platform-targets";
import { targetLabel } from "@/lib/platforms/target-adapters/shared";
import type { PlatformTargetAdapter } from "@/lib/platforms/target-adapters/types";

export const linkedinTargetAdapter: PlatformTargetAdapter = {
  async discover(page) {
    const identity = await readLinkedInMember(page);
    assertLinkedInMemberReadable(identity);
    const handle = identity.detectedHandle;
    if (!handle) return [];
    return [
      {
        platform: "linkedin",
        kind: "profile",
        name: handle,
        handle,
        canonicalUrl: `https://www.linkedin.com${handle}`,
        capabilities: defaultTargetCapabilities("linkedin"),
      },
    ];
  },

  async verify(page, target) {
    const { loggedIn, detectedHandle } = await readLinkedInMember(page);
    return {
      loggedIn,
      detectedHandle,
      active: loggedIn && isSameLinkedInMember(target.handleNormalized, detectedHandle),
    };
  },

  async activate(page, target) {
    const identity = await readLinkedInMember(page);
    assertLinkedInMemberReadable(identity, { targetId: target.id, expectedHandle: target.handle });
    const { loggedIn, detectedHandle } = identity;
    if (!loggedIn) return { loggedIn, detectedHandle, active: false, switched: false };
    if (isSameLinkedInMember(target.handleNormalized, detectedHandle)) {
      return { loggedIn, detectedHandle, active: true, switched: false };
    }
    const expected = targetLabel(target);
    if (target.handleNormalized === null) {
      throw new PlatformTargetError(
        "TARGET_ACTIVATION_UNSUPPORTED",
        `The LinkedIn account "${expected}" was saved without a member name, so Signals can't tell whether it is the one signed in (${detectedHandle}). In Settings → Platform connections, choose Discover for LinkedIn, then Set default for the account that is found, and use that one.`,
        { targetId: target.id, expectedHandle: null, detectedHandle }
      );
    }
    const connection = getBrowserConnectionById(target.connectionId);
    throw new PlatformTargetError(
      "TARGET_ACTIVATION_UNSUPPORTED",
      connection?.kind === "dedicated"
        ? `LinkedIn is signed in as ${detectedHandle}, not as ${expected}. Signals doesn't switch LinkedIn accounts. This account has a browser session of its own ("${connection.sessionName}"): sign in as ${expected} there.`
        : `LinkedIn is signed in as ${detectedHandle}, not as ${expected}. Signals doesn't switch LinkedIn accounts in a shared browser session. Sign in as ${expected} there, or use a dedicated connection for it.`,
      { targetId: target.id, expectedHandle: target.handle, detectedHandle }
    );
  },
};
