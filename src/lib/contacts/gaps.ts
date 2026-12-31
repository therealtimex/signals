/** What a contact can lack (#748), without the conditions in `db/missing-values`, so that the browser can load it. */
export const CONTACT_GAPS = ["account", "current_job", "email", "profile", "fit_score", "tags"] as const;
export type ContactGap = (typeof CONTACT_GAPS)[number];

export const CONTACT_GAP_LABELS: Record<ContactGap, string> = {
  account: "Account",
  current_job: "Current job",
  email: "Email address",
  profile: "Headline and bio",
  fit_score: "Fit score",
  tags: "Tags",
};
