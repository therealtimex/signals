import type { PersonalityStatus } from "@/lib/personality/contracts";

const SETTINGS = "Settings → Personality";

/** Signals refuses a proposal for somebody else while a Personality is connected. */
export const REPLACE_IDENTITY_STEPS =
  "choose Propose disconnect and approve it, then create and approve a new proposal. Or represent the same one as before.";

const HOST_PROBLEMS = {
  not_granted: [
    "RealTimeX hasn't allowed Signals to change the workspace Personality",
    "Allow it in the settings of RealTimeX.",
  ],
  unsupported: [
    "this RealTimeX doesn't offer what Signals needs for the workspace Personality",
    "Update RealTimeX and Signals if you can.",
  ],
  unreachable: [
    "Signals gets no usable answer from RealTimeX",
    "Check that RealTimeX is running and up to date.",
  ],
} as const;

/**
 * Why an agent may not write with the workspace Personality, and what a person can do about it: the words
 * of the warning before a nurture run and of the refusal of a goal tactic, which has its own for a
 * Personality that isn't connected. Null when it can be used.
 */
export function describePersonalityProblem(
  status: Pick<PersonalityStatus, "status" | "detail" | "host">,
): { cause: string; wayOut: string } | null {
  if (status.host.capability !== "available") {
    const [cause, wayOut] = HOST_PROBLEMS[status.host.capability];
    return { cause, wayOut };
  }
  if (status.status === "drifted") {
    return {
      cause: "the files of the workspace Personality differ from the approved ones",
      wayOut: `Review the changes in ${SETTINGS}.`,
    };
  }
  if (status.status === "unbound") {
    return { cause: "the workspace Personality isn't connected", wayOut: `Connect it in ${SETTINGS}.` };
  }
  return status.status === "unavailable" ? describeUnavailable(status.detail) : null;
}

/** The same for a Personality that is unavailable, whatever the host grants. Settings uses it too. */
export function describeUnavailable(detail: PersonalityStatus["detail"]): { cause: string; wayOut: string } {
  if (detail?.unavailable === "workspace_mismatch") {
    return {
      cause: "the workspace Personality is unavailable: it was approved for another RealTimeX workspace, or for another folder of this one",
      wayOut: detail.recoveryAvailable
        ? `Create a workspace recovery proposal in ${SETTINGS}.`
        : `Signals can't recover it. ${SETTINGS} shows the state.`,
    };
  }
  const reason = detail?.unavailable?.trim().replace(/\.$/, "");
  return {
    cause: `the workspace Personality is unavailable: ${reason || "Signals can't read the RealTimeX workspace"}`,
    wayOut: "Check that the workspace of Signals still exists in RealTimeX, then restart Signals.",
  };
}
