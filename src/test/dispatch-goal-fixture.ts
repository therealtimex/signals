import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import {
  ensureBrowserConnection,
  registerPlatformTarget,
  setDefaultTarget,
} from "@/lib/db/queries/platform-targets";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { setTargetRepresentation } from "@/lib/personality/use-cases";
import type { PersonalityCapabilityState } from "@/lib/rtx/capabilities";
import {
  createReplacementVoiceDraft,
  installPersonalityBinding,
  personalityWorkspace,
} from "@/test/personality-writing-fixture";

export const dispatchFixtureCapability: PersonalityCapabilityState = {
  state: "available",
  version: 1,
  ref: {
    key: "workspace.personality.transactions",
    version: 1,
    schemaVersion: 1,
    fileHash: "sha256-hex",
  },
  maxFiles: 16,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
};

/**
 * The #593 setup: a bound Personality, a `backfill:platform-targets-v1` LinkedIn target with no
 * handle next to a verified self-bound one on the same `signals-publish` connection, and a voice
 * profile that is either approved or only a draft. Pick which target is the default.
 */
export function seedIncompatibleXDefaultTarget() {
  const connection = ensureBrowserConnection({
    sessionName: "signals-publish-x-test",
    kind: "shared",
    source: "test",
  });
  const target = registerPlatformTarget({
    connectionId: connection.id,
    platform: "x",
    kind: "account",
    name: "X",
    handle: "incompatible-x",
    capabilities: ["browse", "publish"],
    source: "test",
  });
  setDefaultTarget(target.id);
  return target;
}

export async function seedDispatchFixture(
  storageDir: string,
  options: {
    voice: "approved" | "draft";
    defaultTarget: "backfill" | "verified";
    platform?: "linkedin" | "x";
  },
) {
  const platform = options.platform ?? "linkedin";
  const workspace = personalityWorkspace(storageDir);
  const authority = await installPersonalityBinding(workspace, { voice: options.voice === "approved" });
  const personality: PersonalityStatusDependencies = {
    ...authority.dependencies,
    probeCapability: async () => dispatchFixtureCapability,
  };
  const draft = options.voice === "draft"
    ? await createReplacementVoiceDraft({ ownerContactId: authority.self.id, label: "Draft voice" })
    : null;
  const connection = ensureBrowserConnection({
    sessionName: "signals-publish",
    kind: "shared",
    source: "backfill:platform-targets-v1",
  });
  const kind = platform === "x" ? "account" : "profile";
  const backfill = registerPlatformTarget({
    connectionId: connection.id,
    platform,
    kind,
    name: platform === "x" ? "X" : "LinkedIn",
    handle: null,
    capabilities: ["browse", "publish"],
    source: "backfill:platform-targets-v1",
  });
  const verified = registerPlatformTarget({
    connectionId: connection.id,
    platform,
    kind,
    name: "Owner",
    handle: platform === "x" ? "@owner" : "/in/owner",
    capabilities: ["browse", "publish"],
    source: "test",
    verifiedAt: 1_700_000_000,
  });
  await setTargetRepresentation({
    targetId: verified.id,
    bindingId: authority.binding.id,
    represents: { kind: "self", contactId: authority.self.id },
    evidence: { kind: "ui", route: "/settings/personality" },
  }, authority.dependencies);
  setDefaultTarget(options.defaultTarget === "backfill" ? backfill.id : verified.id);
  return { authority, personality, draft, backfill, verified };
}

let dispatchContactCount = 0;

/** A contact whose primary identity is on `platform`, the platform a dispatch targets. */
export function createDispatchContact(name: string, platform: "linkedin" | "x" = "linkedin") {
  const contact = createContact({ name });
  dispatchContactCount += 1;
  // The slug is lossy ("Lee Probe" and "lee  PROBE" share one, a CJK name has none), so the
  // identity's unique id carries a counter.
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const handle = /[a-z0-9]/.test(slug) ? slug : `contact-${dispatchContactCount}`;
  createIdentity({
    contactId: contact.id,
    platform,
    platformUserId: `${platform}-${handle}-${dispatchContactCount}`,
    platformHandle: handle,
    platformUrl: platform === "linkedin" ? `https://www.linkedin.com/in/${handle}` : `https://x.com/${handle}`,
  });
  return contact;
}
