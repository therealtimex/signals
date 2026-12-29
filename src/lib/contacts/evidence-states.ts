/** What `audit_contact_evidence` looks at, and what it says about it (#746). */
export const EVIDENCE_KINDS = ["identity", "company", "title", "niche", "org_profile"] as const;
export const EVIDENCE_STATES = ["self_declared", "agent_verified", "inferred", "page", "not_recorded"] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
/** `not_recorded`: nothing is stored that counts as evidence for all of the value. That says nothing about why: no stored date tells. */
export type EvidenceState = (typeof EVIDENCE_STATES)[number];
