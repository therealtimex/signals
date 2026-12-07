import { describe, expect, it, vi } from "vitest";
import { logInteractionSchema } from "@/lib/agent-tools/graph-schemas";

// #609 review: the agent-facing description of log_interaction's interactionType is built from
// INTERACTION_TYPE_GROUPS, so a type added to a group shows up in it as well as in the enum.

vi.mock("@/lib/db/interaction-types", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/interaction-types")>();
  const groups = {
    ...actual.INTERACTION_TYPE_GROUPS,
    social: [...actual.INTERACTION_TYPE_GROUPS.social, "probe_repost"],
  };
  return {
    ...actual,
    INTERACTION_TYPE_GROUPS: groups,
    INTERACTION_TYPES: [...groups.communication, ...groups.social, ...groups.passive, ...groups.manual],
  };
});

describe("log_interaction interactionType description", () => {
  it("names every type in its group, a new one included", () => {
    const field = logInteractionSchema.shape.interactionType;
    expect(field.options).toContain("probe_repost");
    expect(field.description).toBe(
      "Communication: meeting, call, message, dm, email, reply, intro. Social: like, comment, share, follow, quote, bookmark, restack, post, connection_request, connection_accepted (the contact accepted a LinkedIn connection; marks a connect goal achieved), probe_repost. Passive: view, impression, click, open. Manual: note. A post seen on the contact is not one of these: record it with log_seen_post.",
    );
  });
});
