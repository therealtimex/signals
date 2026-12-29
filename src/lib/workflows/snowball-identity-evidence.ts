import { randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Page } from "playwright";
import { db, type DbRunner } from "@/lib/db/client";
import { getContactById } from "@/lib/db/queries/contacts";
import { getWorkflowRun, listWorkflowRuns, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import type { WorkflowRunWithSteps } from "@/lib/db/types";
import {
  getPlatformHomeUrl,
  isLinkedInLoggedOutUrl,
  probeAuthenticatedPlatformIdentity,
  urlMatchesPlatformHost,
  withPlatformBrowserPage,
} from "@/lib/platforms/browser-connection";
import {
  isLinkedInNavbarThumbnailUrl,
  linkedInProfilePhotosCollide,
} from "@/lib/platforms/linkedin/profile-photo-url";
import { isSameLinkedInMember } from "@/lib/platforms/linkedin-member";
import { normalizePlatformTargetIdentity } from "@/lib/platforms/target-identity";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import { sha256 } from "@/lib/writing/hash";
import { foldLatinLetters } from "@/lib/contacts/dedupe/normalize";
import { isNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import {
  PAGE_READ_REASONS,
  readUnavailableStreaks,
} from "@/lib/workflows/snowball-candidates";
import { SNOWBALL_CHECKS_STOPPED_RESULT_KEY } from "@/lib/workflows/snowball-stop";
import { isKnownContactWithOnlyX } from "@/lib/workflows/snowball-x-only-record";
import {
  assertNetworkSnowballTargetLeaseCurrent,
  getNetworkSnowballTargetFromRunConfig,
  renewNetworkSnowballTargetLease,
  type NetworkSnowballPreparedTarget,
} from "@/lib/workflows/network-snowball-target";

export const SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY =
  "_snowballIdentityScopeTokenHash";
export const SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY =
  "_snowballIdentityEvidence";
export const SNOWBALL_IDENTITY_PLATFORM_DATA_KEY =
  "signalsIdentityEvidence";
export const SNOWBALL_HUMAN_QUARANTINE_PROMOTION_KEY =
  "signalsHumanQuarantinePromotion";

const EVIDENCE_TTL_SECONDS = 15 * 60;
const MAX_UNBOUND_EVIDENCE_RECORDS = 100;

export type SnowballIdentityScopeToken = {
  token: string;
  tokenHash: string;
};

export type LinkedInExperiencePreview = {
  roleTitle: string;
  roleCompany: string;
  snippet: string;
};

export type LinkedInObservedProfileSnapshot = {
  headline: string;
  affiliationLine: string | null;
  experience: LinkedInExperiencePreview | null;
};

export type LinkedInProfileObservation = {
  finalUrl: string;
  authenticated: boolean;
  visibleName: string;
  headline: string;
  topCardText: string;
  affiliationLine: string;
  experiencePreview: LinkedInExperiencePreview | null;
  unavailable?: boolean;
  wrongOwner?: boolean;
  avatarUrl?: string | null;
  sessionViewerAvatarUrl?: string | null;
};

export function buildSnowballObservedProfileDetails(
  observation: Pick<
    LinkedInProfileObservation,
    "headline" | "affiliationLine" | "experiencePreview" | "visibleName"
  >,
): { observedProfile: LinkedInObservedProfileSnapshot } {
  const headline = observation.headline.trim();
  const affiliationLine = observation.affiliationLine.trim() || null;
  return {
    observedProfile: {
      headline,
      affiliationLine,
      experience: observation.experiencePreview,
    },
  };
}

type SnowballIdentityEvidenceRecord = {
  id: string;
  tokenHash: string;
  workflowRunId: string;
  templateId: string | null;
  candidateName: string;
  candidateNameKey: string;
  candidateCompany: string | null;
  candidateTitle: string | null;
  proposedProfileUrl?: string;
  platform: "linkedin";
  platformUserId: string;
  platformHandle: string;
  platformUrl: string;
  displayName: string;
  headline: string | null;
  avatarUrl?: string | null;
  sessionViewerAvatarUrl?: string | null;
  matchedSignals: string[];
  browserSessionName: string;
  pageDigest: string;
  observedAt: number;
  expiresAt: number;
  consumedAt: number | null;
  contactId: string | null;
  identityId: string | null;
};

export type ClaimedSnowballLinkedInEvidence = Omit<
  SnowballIdentityEvidenceRecord,
  "tokenHash"
>;

export type SnowballEvidenceAudit = {
  errors: string[];
  auditedIdentityIds: string[];
};

type SnowballCandidateContext = {
  candidateName: string;
  candidateCompany?: string | null;
  candidateTitle?: string | null;
};

type SnowballCandidateContextMismatch = {
  field: "name" | "company" | "title";
  attestedValue: string;
  candidateValue: string | null;
};

export type SnowballIdentityEvidenceErrorReason =
  | "scope_invalid"
  | "run_not_found"
  | "run_not_active"
  | "run_not_snowball"
  | "browser_target_unavailable"
  | "profile_url_invalid"
  | "profile_not_authenticated"
  | "profile_unavailable"
  | "check_paused"
  | "profile_name_missing"
  | "profile_name_mismatch"
  | "profile_corroboration_missing"
  | "evidence_invalid"
  | "evidence_expired"
  | "evidence_replayed"
  | "evidence_candidate_mismatch"
  | "evidence_run_mismatch"
  | "evidence_template_mismatch";

/** A picture that a check saw on a profile page, and the profile it saw it on. */
export type ObservedProfilePicture = { url: string; profileUrl: string };

export class SnowballIdentityEvidenceError extends Error {
  /**
   * Null when the check read the profile page and found no usable picture, undefined when it never
   * read one. Not part of `details`: those go back to the agent, and this profile isn't confirmed.
   */
  observedPicture?: ObservedProfilePicture | null;

  constructor(
    public readonly reason: SnowballIdentityEvidenceErrorReason,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SnowballIdentityEvidenceError";
  }
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeEqualHash(token: string, expectedHash: unknown): boolean {
  if (typeof expectedHash !== "string" || !expectedHash) return false;
  const actual = Buffer.from(sha256(token), "utf8");
  const expected = Buffer.from(expectedHash, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function mintSnowballIdentityScopeToken(
  workflowRunId: string,
): SnowballIdentityScopeToken {
  const token = `${workflowRunId}.${randomBytes(24).toString("base64url")}`;
  return { token, tokenHash: sha256(token) };
}

function parseScopeToken(value: unknown): { workflowRunId: string; token: string } | null {
  if (typeof value !== "string") return null;
  const separator = value.lastIndexOf(".");
  if (separator <= 0 || separator === value.length - 1) return null;
  return { workflowRunId: value.slice(0, separator), token: value };
}

function parseEvidenceToken(
  value: unknown,
): { workflowRunId: string; evidenceId: string; token: string } | null {
  if (typeof value !== "string") return null;
  const secretSeparator = value.lastIndexOf(".");
  if (secretSeparator <= 0 || secretSeparator === value.length - 1) return null;
  const evidenceSeparator = value.lastIndexOf(".", secretSeparator - 1);
  if (evidenceSeparator <= 0 || evidenceSeparator === secretSeparator - 1) return null;
  return {
    workflowRunId: value.slice(0, evidenceSeparator),
    evidenceId: value.slice(evidenceSeparator + 1, secretSeparator),
    token: value,
  };
}

function normalizeHumanText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

const UNAMBIGUOUS_POST_NOMINAL_CREDENTIALS = new Set([
  "phd",
  "dphil",
  "cpa",
  "cfa",
  "edd",
  "psyd",
  "pharmd",
  "dds",
  "dvm",
  "cfp",
  "pmp",
  "esq",
]);
const SHORT_POST_NOMINAL_CREDENTIALS = new Set(["md", "pe", "do", "rn", "jd"]);
const DPHIL_CREDENTIAL_TAIL = /(,\s*|\s+)d\.?\s*phil\.?\s*$/i;
const POST_NOMINAL_TOKEN_TAIL = /(,\s*|\s+)([\p{L}][\p{L}.]*)\s*$/iu;

function stripParentheticalNameParts(value: string): string {
  let result = value;
  for (;;) {
    const stripped = result.replace(/\s*\([^()]*\)\s*/g, " ");
    if (stripped === result) return result;
    result = stripped;
  }
}

function stripPostNominalCredentials(value: string): string {
  let result = value;
  for (;;) {
    const dphil = DPHIL_CREDENTIAL_TAIL.exec(result);
    if (dphil) {
      result = result.slice(0, dphil.index).trimEnd();
      continue;
    }
    const match = POST_NOMINAL_TOKEN_TAIL.exec(result);
    if (!match) return result;
    const token = match[2];
    // Classify on the original token, never the Latin-folded one: folding
    // turns the Vietnamese surname Đỗ into "do", and only plain ASCII letters
    // can spell these credentials, so a non-ASCII token is always a name part.
    const key = token.toLocaleLowerCase("en-US").replace(/[^a-z]/g, "");
    const lettersOnly = token.replace(/[.\s]/g, "");
    const asciiLetters = /^[A-Za-z.]+$/.test(token);
    const uppercaseShortCredential = asciiLetters &&
      lettersOnly === lettersOnly.toUpperCase() &&
      lettersOnly !== lettersOnly.toLowerCase() &&
      /[\p{Ll}]/u.test(result.slice(0, match.index));
    const commaOrDottedMarker = match[1].startsWith(",") || token.includes(".");
    const explicitCredentialMarker = commaOrDottedMarker || uppercaseShortCredential;
    const mbaCredentialEvidence = key === "mba" &&
      (commaOrDottedMarker || token === "MBA");
    // DO is a common Vietnamese and Chinese surname, so capitalization alone
    // never strips it: only a comma or a dotted degree (D.O.) is unambiguous.
    const shortCredentialEvidence = key === "do"
      ? commaOrDottedMarker
      : explicitCredentialMarker;
    const isCredential = asciiLetters && key.length > 0 &&
      (UNAMBIGUOUS_POST_NOMINAL_CREDENTIALS.has(key) ||
        mbaCredentialEvidence ||
        (shortCredentialEvidence && SHORT_POST_NOMINAL_CREDENTIALS.has(key)));
    if (!isCredential) return result;
    const stripped = result.slice(0, match.index).trimEnd();
    if (!stripped || stripped === result) return result;
    result = stripped;
  }
}

function normalizeExactPersonName(value: string): string {
  return foldLatinLetters(value)
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function stripLinkedInConnectionDegreeSuffix(value: string): string {
  return value.replace(/\s*[·•∙]\s*(?:1st|2nd|3rd\+?)\s*$/iu, "").trimEnd();
}

function normalizeAttestedPersonName(value: string): string {
  return normalizeExactPersonName(
    stripPostNominalCredentials(
      stripParentheticalNameParts(stripLinkedInConnectionDegreeSuffix(value)),
    ),
  );
}

function attestedPersonNamesMatch(proposedName: string, observedName: string): boolean {
  // Exact path first, before any lossy transformation: identical normalized
  // names match even when they are a mononym, a single-script CJK name or an
  // exact-cased short surname such as "Alex DO".
  const proposedExact = normalizeExactPersonName(proposedName);
  const observedExact = normalizeExactPersonName(observedName);
  if (proposedExact && observedExact && proposedExact === observedExact) return true;
  const proposed = normalizeAttestedPersonName(proposedName);
  const observed = normalizeAttestedPersonName(observedName);
  if (!proposed || !observed) return false;
  // The safety floor applies only to the lossy path: stripping credentials or
  // parentheticals must never reduce the comparison to a shared first name.
  if (proposed.split(" ").length < 2 || observed.split(" ").length < 2) return false;
  return proposed === observed;
}

function findCandidateContextMismatch(
  evidence: Pick<
    SnowballIdentityEvidenceRecord,
    "candidateName" | "candidateNameKey" | "candidateCompany" | "candidateTitle"
  >,
  candidate: SnowballCandidateContext,
  options: { allowMissingCorroboratedFields?: boolean } = {},
): SnowballCandidateContextMismatch | null {
  if (normalizeHumanText(candidate.candidateName) !== evidence.candidateNameKey) {
    return {
      field: "name",
      attestedValue: evidence.candidateName,
      candidateValue: candidate.candidateName.trim() || null,
    };
  }

  for (const [field, attestedValue, candidateValue] of [
    ["company", evidence.candidateCompany, candidate.candidateCompany],
    ["title", evidence.candidateTitle, candidate.candidateTitle],
  ] as const) {
    if (!attestedValue) continue;
    const normalizedCandidate = normalizeHumanText(candidateValue ?? "");
    if (options.allowMissingCorroboratedFields && !normalizedCandidate) continue;
    if (normalizedCandidate !== normalizeHumanText(attestedValue)) {
      return {
        field,
        attestedValue,
        candidateValue: candidateValue?.trim() || null,
      };
    }
  }
  return null;
}

export function assertSnowballLinkedInEvidenceMatchesCandidate(
  evidence: ClaimedSnowballLinkedInEvidence,
  candidate: SnowballCandidateContext,
  options: { allowMissingCorroboratedFields?: boolean } = {},
): void {
  const mismatch = findCandidateContextMismatch(evidence, candidate, options);
  if (!mismatch) return;
  throw new SnowballIdentityEvidenceError(
    "evidence_candidate_mismatch",
    `LinkedIn identity evidence cannot be transferred to a candidate with a different ${mismatch.field}.`,
    {
      evidenceId: evidence.id,
      candidateField: mismatch.field,
      attestedValue: mismatch.attestedValue,
      candidateValue: mismatch.candidateValue,
    },
  );
}

const COMPANY_SUFFIXES = new Set([
  "co",
  "company",
  "corp",
  "corporation",
  "inc",
  "incorporated",
  "llc",
  "ltd",
  "limited",
]);

function corroboratingSignalMatches(signal: string, observedText: string): boolean {
  const normalizedSignal = normalizeHumanText(signal);
  const normalizedObserved = normalizeHumanText(observedText);
  if (!normalizedSignal || !normalizedObserved) return false;
  if (normalizedObserved.includes(normalizedSignal)) return true;
  const significantTokens = normalizedSignal
    .split(" ")
    .filter((token) => token.length > 1 && !COMPANY_SUFFIXES.has(token));
  const observedTokens = new Set(normalizedObserved.split(" "));
  return significantTokens.length > 0 && significantTokens.every((token) =>
    observedTokens.has(token),
  );
}

export function canonicalLinkedInProfile(rawUrl: string): {
  platformUserId: string;
  platformHandle: string;
  platformUrl: string;
} | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || !urlMatchesPlatformHost(rawUrl, "linkedin.com")) {
      return null;
    }
    const match = /^\/in\/([A-Za-z0-9][A-Za-z0-9_-]*)\/?$/.exec(url.pathname);
    if (!match) return null;
    const vanity = match[1];
    return {
      platformUserId: vanity,
      platformHandle: vanity,
      platformUrl: `https://www.linkedin.com/in/${vanity}/`,
    };
  } catch {
    return null;
  }
}

function readEvidenceLedger(run: Pick<WorkflowRunWithSteps, "result">): SnowballIdentityEvidenceRecord[] {
  const raw = parseJsonObject(run.result)[SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter((record): record is SnowballIdentityEvidenceRecord => {
    if (!record || typeof record !== "object" || Array.isArray(record)) return false;
    const value = record as Partial<SnowballIdentityEvidenceRecord>;
    return (
      typeof value.id === "string" &&
      typeof value.tokenHash === "string" &&
      typeof value.workflowRunId === "string" &&
      (value.templateId === null || typeof value.templateId === "string") &&
      typeof value.candidateName === "string" &&
      typeof value.candidateNameKey === "string" &&
      (value.candidateCompany === null || typeof value.candidateCompany === "string") &&
      (value.candidateTitle === null || typeof value.candidateTitle === "string") &&
      (value.proposedProfileUrl === undefined || typeof value.proposedProfileUrl === "string") &&
      value.platform === "linkedin" &&
      typeof value.platformUserId === "string" &&
      typeof value.platformHandle === "string" &&
      typeof value.platformUrl === "string" &&
      typeof value.displayName === "string" &&
      (value.headline === null || typeof value.headline === "string") &&
      (value.avatarUrl === undefined || value.avatarUrl === null || typeof value.avatarUrl === "string") &&
      (value.sessionViewerAvatarUrl === undefined ||
        value.sessionViewerAvatarUrl === null ||
        typeof value.sessionViewerAvatarUrl === "string") &&
      Array.isArray(value.matchedSignals) &&
      value.matchedSignals.every((signal) => typeof signal === "string") &&
      typeof value.browserSessionName === "string" &&
      typeof value.pageDigest === "string" &&
      typeof value.observedAt === "number" && Number.isFinite(value.observedAt) &&
      typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) &&
      (value.consumedAt === null ||
        (typeof value.consumedAt === "number" && Number.isFinite(value.consumedAt))) &&
      (value.contactId === null ||
        (typeof value.contactId === "string" && value.contactId.length > 0)) &&
      (value.identityId === null ||
        (typeof value.identityId === "string" && value.identityId.length > 0))
    );
  });
}

function isAvailableEvidenceRecord(
  record: Pick<SnowballIdentityEvidenceRecord, "consumedAt" | "contactId" | "identityId">,
): boolean {
  return record.consumedAt === null && record.contactId === null && record.identityId === null;
}

function isBoundEvidenceRecord(
  record: Pick<SnowballIdentityEvidenceRecord, "consumedAt" | "contactId" | "identityId">,
): boolean {
  return Number.isFinite(record.consumedAt) &&
    typeof record.contactId === "string" && record.contactId.length > 0 &&
    typeof record.identityId === "string" && record.identityId.length > 0;
}

export function getSnowballLinkedInEvidenceBinding(
  evidence: ClaimedSnowballLinkedInEvidence,
): { contactId: string; identityId: string } | null {
  if (isAvailableEvidenceRecord(evidence)) return null;
  if (isBoundEvidenceRecord(evidence)) {
    return { contactId: evidence.contactId!, identityId: evidence.identityId! };
  }
  throw new SnowballIdentityEvidenceError(
    "evidence_invalid",
    "LinkedIn identity evidence has an incomplete persisted binding.",
    { evidenceId: evidence.id },
  );
}

function retainedEvidenceLedger(
  ledger: SnowballIdentityEvidenceRecord[],
): SnowballIdentityEvidenceRecord[] {
  const retainedUnboundIds = new Set(
    ledger
      .filter((record) => !isBoundEvidenceRecord(record))
      .slice(-MAX_UNBOUND_EVIDENCE_RECORDS)
      .map((record) => record.id),
  );
  return ledger.filter((record) =>
    isBoundEvidenceRecord(record) || retainedUnboundIds.has(record.id),
  );
}

function writeEvidenceLedger(
  run: Pick<WorkflowRunWithSteps, "id" | "result">,
  ledger: SnowballIdentityEvidenceRecord[],
  runner: DbRunner = db,
): void {
  updateWorkflowRun(run.id, {
    result: JSON.stringify({
      ...parseJsonObject(run.result),
      [SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY]: retainedEvidenceLedger(ledger),
    }),
  }, runner);
}

/**
 * Read only identity evidence that is visibly attached to the canonical profile
 * currently open in LinkedIn. Keep this function self-contained because
 * Playwright serializes it into the browser context.
 */
export function extractLinkedInProfileDomObservation(): Pick<
  LinkedInProfileObservation,
  | "visibleName"
  | "headline"
  | "topCardText"
  | "affiliationLine"
  | "experiencePreview"
  | "unavailable"
  | "avatarUrl"
  | "sessionViewerAvatarUrl"
> {
  const text = (element: Element | null): string =>
    element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  const firstText = (selectors: string[]): string => {
    for (const selector of selectors) {
      const value = text(document.querySelector(selector));
      if (value) return value;
    }
    return "";
  };
  const linkedInProfilePath = (value: string): string => {
    try {
      const url = new URL(value, window.location.href);
      if (
        url.hostname.toLocaleLowerCase("en-US") !==
        window.location.hostname.toLocaleLowerCase("en-US")
      ) {
        return "";
      }
      const match = url.pathname.match(/^\/in\/([^/]+)/i);
      return match ? `/in/${decodeURIComponent(match[1]).toLocaleLowerCase("en-US")}` : "";
    } catch {
      return "";
    }
  };
  const isInsideAuthenticatedNav = (element: Element | null): boolean => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (
        node.tagName === "NAV" ||
        node.classList.contains("global-nav") ||
        node.classList.contains("global-nav__me")
      ) {
        return true;
      }
    }
    return false;
  };
  const absoluteUrl = (value: string): string => {
    try {
      return new URL(value, window.location.href).toString();
    } catch {
      return "";
    }
  };
  const imageCandidateUrls = (img: HTMLImageElement): string[] => {
    const urls: string[] = [];
    for (const raw of [img.currentSrc, img.src, img.getAttribute("data-delayed-url")]) {
      if (raw) urls.push(absoluteUrl(raw));
    }
    const srcset = img.getAttribute("srcset") ?? img.getAttribute("data-delayed-srcset") ?? "";
    for (const part of srcset.split(",")) {
      const candidate = part.trim().split(/\s+/)[0];
      if (candidate) urls.push(absoluteUrl(candidate));
    }
    return urls.filter(Boolean);
  };
  const isProfilePhotoUrl = (url: string): boolean =>
    /media\.licdn\.com/i.test(url) && /profile-(?:displayphoto|framedphoto)/i.test(url);
  const isNavbarThumb = (url: string): boolean =>
    /profile-(?:displayphoto|framedphoto)-(?:shrink|scale|crop)_(?:50_50|100_100)/i.test(url);
  const photoScore = (url: string): number => {
    const lower = url.toLowerCase();
    const dim = lower.match(/(?:shrink|crop|scale)_(\d+)_(\d+)/);
    const size = dim ? Number(dim[1]) : 150;
    return lower.includes("profile-framedphoto") ? size + 50 : size;
  };
  const pickBestPhoto = (urls: string[], allowNavbarThumbs = false): string | null => {
    let best: string | null = null;
    let bestScore = -1;
    for (const url of urls) {
      if (!isProfilePhotoUrl(url)) continue;
      if (!allowNavbarThumbs && isNavbarThumb(url)) continue;
      const score = photoScore(url);
      if (score > bestScore) {
        best = url;
        bestScore = score;
      }
    }
    return best;
  };
  const stripEmploymentSuffix = (value: string): string =>
    value
      .replace(/\s+(Full-time|Part-time|Contract|Self-employed|Freelance)\b.*$/i, "")
      .trim();
  const parseExperienceEntity = (entity: Element | null): LinkedInExperiencePreview | null => {
    if (!entity) return null;
    const rawLines = (entity.textContent ?? "")
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (!rawLines.length || rawLines[0].length < 2) return null;
    const snippet = rawLines.join(" · ").slice(0, 500);
    const inlineParts = rawLines[0]
      .split(/·|\|/)
      .map((part) => part.trim())
      .filter(Boolean);
    const roleTitle = inlineParts[0] ?? rawLines[0];
    const roleCompany = stripEmploymentSuffix(
      inlineParts.length >= 2 ? inlineParts[1] : (rawLines[1] ?? ""),
    );
    if (!roleTitle) return null;
    return { roleTitle, roleCompany, snippet };
  };
  const extractExperiencePreview = (root: Element | null): LinkedInExperiencePreview | null => {
    if (!root) return null;
    let experienceRoot: Element | null =
      root.querySelector("#experience")?.closest("section") ?? null;
    if (!experienceRoot) {
      for (const heading of root.querySelectorAll("h2, h3, [role='heading']")) {
        const label = text(heading).toLocaleLowerCase("en-US");
        if (label === "experience" || label.startsWith("experience ")) {
          experienceRoot = heading.closest("section") ?? heading.parentElement;
          break;
        }
      }
    }
    if (!experienceRoot) return null;
    const entity =
      experienceRoot.querySelector("[data-view-name='profile-component-entity']") ??
      experienceRoot.querySelector("li.pvs-list__paged-list-item") ??
      experienceRoot.querySelector("ul li");
    return parseExperienceEntity(entity);
  };

  const main = document.querySelector("main");
  const currentProfilePath = linkedInProfilePath(window.location.href);
  const headingSelector = "h1,h2,h3,[role='heading']";
  const rejectedNamePattern =
    /reposted|commented|followers|connections|contact info|view profile|view all|show all|message|connect|follow\b|about|experience|notifications|messaging/i;
  const rejectedExactNamePattern =
    /^(?:get advice(?: from me)?|show all|view all|open to(?: work)?|add section|enhance profile|verify now|more|services|save|share|send(?: a)? message|connect|follow(?:ing)?|book(?: an)? appointment|schedule(?: an)? appointment|request services|view services|book now|open(?: full)? profile|view(?: full)? profile|visit profile)$/i;
  const rejectedEmbeddedNamePattern =
    /\b(?:get advice(?: from me)?|show all|view all|open to(?: work)?|add section|enhance profile|verify now|book(?: an)? appointment|schedule(?: an)? appointment|request services|view services|book now)\b/i;
  const rejectedAudienceCountPattern = /\+\s*\d+\s+more\s*$/i;
  const pronounTokenPattern = "(?:he|him|his|she|her|hers|they|them|theirs)";
  const pronounsLinePattern = new RegExp(
    `^\\(?\\s*${pronounTokenPattern}\\s*/\\s*${pronounTokenPattern}(?:\\s*/\\s*${pronounTokenPattern})?\\s*\\)?$`,
    "i",
  );
  const plausibleVisibleName = (value: string): string => {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (!normalized || normalized.length > 80) return "";
    if (rejectedNamePattern.test(normalized)) return "";
    if (rejectedExactNamePattern.test(normalized)) return "";
    if (rejectedAudienceCountPattern.test(normalized)) return "";
    if (pronounsLinePattern.test(normalized)) return "";
    if (/^[·•]?\s*\d+(st|nd|rd|th)\s*$/i.test(normalized)) return "";
    if (normalized.split(" ").length > 6) return "";
    if (!/\p{L}/u.test(normalized)) return "";
    return normalized;
  };
  const firstPlausibleVisibleNameMatch = (
    selectors: string[],
  ): { name: string; element: Element } | null => {
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      const name = plausibleVisibleName(text(element));
      if (element && name) return { name, element };
    }
    return null;
  };
  const headingText = (element: Element | null): string => {
    if (!element) return "";
    return plausibleVisibleName(text(element.querySelector(headingSelector)));
  };
  const enclosingHeading = (element: Element | null): Element | null => {
    for (let node: Element | null = element; node && node !== main; node = node.parentElement) {
      if (node.matches(headingSelector)) return node;
    }
    return null;
  };
  const matchingProfileAnchors = main && currentProfilePath
    ? Array.from(main.querySelectorAll<HTMLAnchorElement>("a[href]")).filter(
        (anchor) => linkedInProfilePath(anchor.href) === currentProfilePath,
      )
    : [];
  const inlineNameText = (element: Element | null): string => {
    if (!element) return "";
    for (const node of element.querySelectorAll("span, strong, [data-anonymize='person-name']")) {
      if (node.children.length > 0) continue;
      const value = plausibleVisibleName(text(node));
      if (value) return value;
    }
    return "";
  };
  const anchorNameEvidence = (
    anchor: HTMLAnchorElement | null,
  ): { name: string; priority: number } | null => {
    if (!anchor) return null;
    const anchorText = text(anchor);
    const directHeading = headingText(anchor);
    if (directHeading) return { name: directHeading, priority: 60 };
    const enclosing = plausibleVisibleName(text(enclosingHeading(anchor)));
    if (enclosing) return { name: enclosing, priority: 50 };
    const wholeAnchorName = plausibleVisibleName(anchorText);
    if (wholeAnchorName && !rejectedEmbeddedNamePattern.test(wholeAnchorName)) {
      return { name: wholeAnchorName, priority: 20 };
    }
    if (rejectedEmbeddedNamePattern.test(anchorText)) {
      const inlineName = inlineNameText(anchor);
      if (inlineName) return { name: inlineName, priority: 10 };
    }
    return null;
  };
  const anchorNameText = (anchor: HTMLAnchorElement | null): string =>
    anchorNameEvidence(anchor)?.name ?? "";
  const isVerificationTrigger = (anchor: HTMLAnchorElement): boolean =>
    (anchor.getAttribute("componentkey") ?? "").startsWith("ProfileVerificationTriggerRef-");
  const isActionControlAnchor = (anchor: HTMLAnchorElement): boolean =>
    !isVerificationTrigger(anchor) &&
    ((anchor.getAttribute("role") ?? "").toLocaleLowerCase("en-US") === "button" ||
      anchor.hasAttribute("aria-haspopup") ||
      anchor.querySelector("button") !== null);
  const evidenceStrength = (priority: number): number => (priority >= 50 ? 50 : priority);
  const isBetterProfileAnchor = (
    evidence: { priority: number },
    isTrigger: boolean,
    currentEvidence: { priority: number } | null,
    currentIsTrigger: boolean,
  ): boolean => {
    if (!currentEvidence) return true;
    const strength = evidenceStrength(evidence.priority);
    const currentStrength = evidenceStrength(currentEvidence.priority);
    if (strength !== currentStrength) return strength > currentStrength;
    if (isTrigger !== currentIsTrigger) return isTrigger;
    return evidence.priority > currentEvidence.priority;
  };
  let profileAnchor: HTMLAnchorElement | null = null;
  let profileAnchorEvidence: { name: string; priority: number } | null = null;
  let profileAnchorIsVerificationTrigger = false;
  for (const anchor of matchingProfileAnchors) {
    if (isActionControlAnchor(anchor)) continue;
    const evidence = anchorNameEvidence(anchor);
    if (!evidence) continue;
    const isTrigger = isVerificationTrigger(anchor);
    if (
      isBetterProfileAnchor(
        evidence,
        isTrigger,
        profileAnchorEvidence,
        profileAnchorIsVerificationTrigger,
      )
    ) {
      profileAnchor = anchor;
      profileAnchorEvidence = evidence;
      profileAnchorIsVerificationTrigger = isTrigger;
    }
  }
  const profileAnchorPriority = profileAnchorEvidence?.priority ?? -1;

  const degreeLinePattern = /^[·•]?\s*\d+(st|nd|rd|th)\s*$/i;
  const leadingPronounsPattern = new RegExp(
    `^\\(?\\s*${pronounTokenPattern}\\s*/\\s*${pronounTokenPattern}(?:\\s*/\\s*${pronounTokenPattern})?\\s*\\)?\\s*(?:[·•|,-]\\s*)?`,
    "i",
  );
  const textWithoutLeadingPronouns = (element: Element | null): string =>
    text(element).replace(leadingPronounsPattern, "").trim();
  const topCardContentParagraphs = (paragraphs: Element[]): Element[] =>
    paragraphs.filter((paragraph) => {
      const value = text(paragraph);
      return value &&
        !degreeLinePattern.test(value) &&
        !pronounsLinePattern.test(value) &&
        textWithoutLeadingPronouns(paragraph);
    });

  const profileAnchorName = anchorNameText(profileAnchor);
  const profileHeadingMatch = firstPlausibleVisibleNameMatch([
    "main [data-view-name='profile-card'] h1",
    "main [data-view-name='profile-card'] [role='heading']",
    "main [data-field='name']",
    "main h1",
    "h1.text-heading-xlarge",
  ]);
  const profileHeadingName = profileHeadingMatch?.name ?? "";
  const fallbackVisibleName = firstPlausibleVisibleNameMatch([
    '[data-anonymize="person-name"]',
  ])?.name ?? "";
  const visibleName =
    (profileAnchorPriority >= 50 ? profileAnchorName : "") ||
    profileHeadingName ||
    profileAnchorName ||
    fallbackVisibleName;
  const structuralNameRoot =
    profileAnchor && (profileAnchorPriority >= 50 || !profileHeadingMatch)
      ? profileAnchor
      : (profileHeadingMatch?.element ?? profileAnchor);

  let structuralTopCard: Element | null = null;
  let structuralParagraphs: Element[] = [];
  for (
    let candidate: Element | null = structuralNameRoot;
    candidate && candidate !== main;
    candidate = candidate.parentElement
  ) {
    const directParagraphs = Array.from(candidate.children).filter(
      (child) => child.tagName === "P" && text(child),
    );
    // The current LinkedIn top card has separate direct paragraphs for the
    // headline and affiliation. Requiring both avoids mistaking a connection
    // degree badge (for example, "· 2nd") for the headline.
    if (directParagraphs.length >= 2) {
      structuralTopCard = candidate;
      structuralParagraphs = topCardContentParagraphs(directParagraphs);
      break;
    }
  }

  if (!structuralTopCard && structuralNameRoot) {
    const nameRoot = enclosingHeading(structuralNameRoot) ?? structuralNameRoot;
    for (
      let candidate: Element | null = nameRoot.parentElement;
      candidate && candidate !== main;
      candidate = candidate.parentElement
    ) {
      const blob = text(candidate);
      if (candidate.tagName === "SECTION" || (candidate.getAttribute("data-view-name") ?? "").includes("profile")) {
        structuralTopCard = candidate;
        break;
      }
      if (
        visibleName &&
        blob.length >= visibleName.length + 12 &&
        blob.length <= 800
      ) {
        structuralTopCard = candidate;
        break;
      }
    }
  }
  const fallbackHeadline = [
    "main .text-body-medium.break-words",
    ".pv-text-details__left-panel .text-body-medium",
    '[data-generated-suggestion-target*="headline"]',
  ].map((selector) => text(document.querySelector(selector)).replace(leadingPronounsPattern, "").trim())
    .find((value) => value && !pronounsLinePattern.test(value)) ?? "";
  const headline = textWithoutLeadingPronouns(structuralParagraphs[0] ?? null) || fallbackHeadline;
  const topCardText = (text(structuralTopCard) || firstText([
    "main section:first-of-type",
    ".pv-top-card",
    ".scaffold-layout__main",
  ])).slice(0, 2_000);
  const pageText = text(document.body).slice(0, 8_000).toLocaleLowerCase();
  const unavailable = [
    "this page doesn’t exist",
    "this page doesn't exist",
    "profile not found",
    "page not found",
  ].some((marker) => pageText.includes(marker));

  const sessionViewerUrls: string[] = [];
  for (const img of document.querySelectorAll<HTMLImageElement>(
    "nav img, header img, .global-nav img, .global-nav__me img",
  )) {
    sessionViewerUrls.push(...imageCandidateUrls(img));
  }
  const sessionViewerAvatarUrl = pickBestPhoto(sessionViewerUrls, true);

  const enclosingProfilePath = (element: Element | null): string => {
    for (let node: Element | null = element; node && node !== main; node = node.parentElement) {
      if (node.tagName !== "A") continue;
      const path = linkedInProfilePath((node as HTMLAnchorElement).href);
      if (path) return path;
    }
    return "";
  };
  const belongsToCurrentProfile = (element: Element): boolean => {
    const enclosed = enclosingProfilePath(element);
    return !enclosed || enclosed === currentProfilePath;
  };
  const isKeyedTopCardPhoto = (element: Element): boolean => {
    // Live SDUI uses topcard-logo-image-referencekey. Prefix-match only:
    // a contains/suffix match would also hit the outer …Topcard card (banner + facepile).
    return (element.getAttribute("componentkey") ?? "").startsWith("topcard-");
  };
  const topCardUrls: string[] = [];
  const collectPhotoUrlsFrom = (root: Element | null): void => {
    if (!root) return;
    const images = root.tagName === "IMG"
      ? [root as HTMLImageElement]
      : Array.from(root.querySelectorAll<HTMLImageElement>("img"));
    for (const img of images) {
      if (isInsideAuthenticatedNav(img)) continue;
      if (!belongsToCurrentProfile(img)) continue;
      topCardUrls.push(...imageCandidateUrls(img));
    }
  };
  const findKeyedTopCard = (start: Element | null): Element | null => {
    for (let node: Element | null = start; node && node !== main; node = node.parentElement) {
      const keyedCandidates: Element[] = [];
      if (isKeyedTopCardPhoto(node)) keyedCandidates.push(node);
      keyedCandidates.push(...Array.from(node.querySelectorAll('[componentkey^="topcard-"]')));
      for (const keyed of keyedCandidates) {
        if (belongsToCurrentProfile(keyed)) return keyed;
      }
    }
    return null;
  };

  // Proven photo roots only. Do not scan a wide ancestor of the text card:
  // the same SDUI section also holds mutual-connection facepile chips and
  // adjacent recommendation photos that belong to other profiles.
  collectPhotoUrlsFrom(document.querySelector("main .pv-top-card"));
  collectPhotoUrlsFrom(document.querySelector('main [data-view-name="profile-card"]'));
  for (const img of document.querySelectorAll<HTMLImageElement>(
    "main img.pv-top-card-profile-picture__image",
  )) {
    collectPhotoUrlsFrom(img);
  }
  collectPhotoUrlsFrom(structuralTopCard);
  collectPhotoUrlsFrom(
    findKeyedTopCard(structuralTopCard) ?? findKeyedTopCard(profileAnchor),
  );
  const avatarUrl = pickBestPhoto(topCardUrls);
  const affiliationLine = textWithoutLeadingPronouns(structuralParagraphs[1] ?? null);
  const experiencePreview = extractExperiencePreview(main);

  return {
    visibleName,
    headline,
    topCardText,
    affiliationLine,
    experiencePreview,
    unavailable,
    avatarUrl,
    sessionViewerAvatarUrl,
  };
}

const LINKEDIN_TOP_CARD_POLL_INTERVAL_MS = 150;
const LINKEDIN_TOP_CARD_POLL_ATTEMPTS = 54;

/**
 * The Signals CLI gives up after 60 seconds and then asks again. A second look at a profile starts
 * only when it can end before that, counted from the start of the check.
 */
const CHECK_TIME_LIMIT_MS = 55_000;
/** After this many different unavailable profiles in a row, a run starts no more checks. */
const UNAVAILABLE_PROFILES_LIMIT = 3;
const UNAVAILABLE_RETRY_WAIT_MS = 5_000;
const MIN_PROFILE_LOAD_MS = 5_000;

/**
 * The runs in which a check has its second look at an unavailable profile. Checks that run at the
 * same time would otherwise each take one. On globalThis because Next can load this module more
 * than once.
 */
const shared = globalThis as typeof globalThis & { __signalsSnowballSecondLooks?: Set<string> };
const secondLooks: Set<string> = (shared.__signalsSnowballSecondLooks ??= new Set());

/** How long the second load of a profile may take, or null when no time is left for one. */
function profileReloadTimeout(startedAt: number): number | null {
  const left = CHECK_TIME_LIMIT_MS - (Date.now() - startedAt) - UNAVAILABLE_RETRY_WAIT_MS -
    LINKEDIN_TOP_CARD_POLL_ATTEMPTS * LINKEDIN_TOP_CARD_POLL_INTERVAL_MS;
  return left < MIN_PROFILE_LOAD_MS ? null : Math.min(left, 30_000);
}

async function readLinkedInProfileDomWithBoundedPolling(
  page: Page,
): Promise<ReturnType<typeof extractLinkedInProfileDomObservation>> {
  let extracted = await page.evaluate(extractLinkedInProfileDomObservation);
  for (let attempt = 1; attempt < LINKEDIN_TOP_CARD_POLL_ATTEMPTS; attempt += 1) {
    if (extracted.visibleName.trim() && extracted.headline.trim()) return extracted;
    await page.waitForTimeout(LINKEDIN_TOP_CARD_POLL_INTERVAL_MS);
    extracted = await page.evaluate(extractLinkedInProfileDomObservation);
  }
  return extracted;
}

async function observeLinkedInProfileOnPage(
  page: Page,
  proposedProfileUrl: string,
  expectedHandle: string,
  options: { navigateHome: boolean; reloadTimeout?: number },
  state: { identityConfirmed: boolean },
): Promise<LinkedInProfileObservation> {
  if (options.navigateHome) {
    await page.goto(getPlatformHomeUrl("linkedin"), {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
  }
  if (!state.identityConfirmed) {
    // Verify the session owner before any candidate navigation. The probe may
    // resolve the handle through the account-owned /in/me/ redirect; that
    // lands on the owner's own profile, never the candidate's.
    const liveIdentity = await probeAuthenticatedPlatformIdentity("linkedin", page, 8_000);
    const authenticated =
      liveIdentity.loggedIn && isSameLinkedInMember(expectedHandle, liveIdentity.detectedHandle);
    if (authenticated) {
      state.identityConfirmed = true;
    } else {
      // A logged-in probe whose handle positively differs is a
      // confirmed wrong owner: durable for this session, so it must fail
      // closed without a retry and without ever visiting the candidate. A
      // logged-out or otherwise inconclusive probe is the retryable session
      // hiccup instead.
      const wrongOwner = Boolean(
        liveIdentity.loggedIn &&
        normalizePlatformTargetIdentity("linkedin", expectedHandle).handleNormalized &&
        normalizePlatformTargetIdentity("linkedin", liveIdentity.detectedHandle).handleNormalized,
      );
      return {
        finalUrl: page.url(),
        authenticated: false,
        wrongOwner,
        visibleName: "",
        headline: "",
        topCardText: "",
        affiliationLine: "",
        experiencePreview: null,
        avatarUrl: null,
        sessionViewerAvatarUrl: null,
      };
    }
  }
  const onProposedProfile = (): boolean => {
    const current = canonicalLinkedInProfile(page.url());
    const proposed = canonicalLinkedInProfile(proposedProfileUrl);
    return Boolean(
      current && proposed &&
      current.platformUserId.toLocaleLowerCase("en-US") === proposed.platformUserId.toLocaleLowerCase("en-US"),
    );
  };
  // Once the owner is confirmed on this page it stays confirmed for the one
  // bounded retry: a retry reuses an in-place candidate visit instead of
  // probing again, so the candidate is never visited twice and the retry adds
  // no destination at all when the page is already there. Only a profile that
  // LinkedIn called unavailable is loaded again: the page itself is the answer.
  if (options.reloadTimeout !== undefined || !onProposedProfile()) {
    await page.goto(proposedProfileUrl, {
      waitUntil: "domcontentloaded",
      timeout: options.reloadTimeout ?? 30_000,
    });
  }
  const extracted = await readLinkedInProfileDomWithBoundedPolling(page);
  return {
    finalUrl: page.url(),
    authenticated: true,
    ...extracted,
  };
}

function validateObservation(input: {
  candidateName: string;
  candidateCompany?: string;
  candidateTitle?: string;
  observation: LinkedInProfileObservation;
}): {
  identity: NonNullable<ReturnType<typeof canonicalLinkedInProfile>>;
  matchedSignals: string[];
} {
  const { observation } = input;
  const identity = canonicalLinkedInProfile(observation.finalUrl);
  if (isLinkedInLoggedOutUrl(observation.finalUrl) || !observation.authenticated) {
    throw new SnowballIdentityEvidenceError(
      "profile_not_authenticated",
      "LinkedIn identity attestation requires an authenticated profile page, not a login, checkpoint, or auth-wall page.",
      {
        finalUrl: observation.finalUrl,
        ...(observation.wrongOwner ? { ownerMismatch: true } : {}),
      },
    );
  }
  if (!identity) {
    throw new SnowballIdentityEvidenceError(
      "profile_url_invalid",
      "The browser did not finish on a canonical LinkedIn /in/ profile URL.",
      { finalUrl: observation.finalUrl },
    );
  }
  if (observation.unavailable) {
    throw new SnowballIdentityEvidenceError(
      "profile_unavailable",
      "LinkedIn reported that the proposed profile is unavailable.",
      { finalUrl: observation.finalUrl },
    );
  }
  if (!normalizeHumanText(observation.visibleName)) {
    throw new SnowballIdentityEvidenceError(
      "profile_name_missing",
      "No visible profile name was found in the LinkedIn top card.",
      { finalUrl: observation.finalUrl },
    );
  }
  if (!attestedPersonNamesMatch(input.candidateName, observation.visibleName)) {
    throw new SnowballIdentityEvidenceError(
      "profile_name_mismatch",
      `LinkedIn profile name "${observation.visibleName}" does not match candidate "${input.candidateName}".`,
      {
        finalUrl: observation.finalUrl,
        observedName: observation.visibleName,
        ...buildSnowballObservedProfileDetails(observation),
      },
    );
  }

  const observedText = `${observation.headline} ${observation.topCardText}`;
  const matchedSignals: string[] = [];
  if (input.candidateCompany && corroboratingSignalMatches(input.candidateCompany, observedText)) {
    matchedSignals.push(`company:${input.candidateCompany.trim()}`);
  }
  if (input.candidateTitle && corroboratingSignalMatches(input.candidateTitle, observedText)) {
    matchedSignals.push(`title:${input.candidateTitle.trim()}`);
  }
  if (matchedSignals.length === 0) {
    throw new SnowballIdentityEvidenceError(
      "profile_corroboration_missing",
      "The LinkedIn top card did not corroborate the candidate company or role.",
      {
        finalUrl: observation.finalUrl,
        candidateCompany: input.candidateCompany ?? null,
        candidateTitle: input.candidateTitle ?? null,
        ...buildSnowballObservedProfileDetails(observation),
      },
    );
  }
  return { identity, matchedSignals };
}

export type SnowballLinkedInAttestationInput = {
  snowballScopeToken: string;
  candidateName: string;
  candidateCompany?: string;
  candidateTitle?: string;
  profileUrl: string;
};

type SnowballLinkedInAttestationOptions = {
  observe?: (
    profileUrl: string,
    sessionName: string,
    expectedHandle: string,
  ) => Promise<LinkedInProfileObservation>;
  now?: () => number;
};

export type SnowballLinkedInAttestationResult = {
  identityEvidenceToken: string;
  workflowRunId: string;
  templateId: string | null;
  platform: "linkedin";
  platformUserId: string;
  platformHandle: string;
  platformUrl: string;
  displayName: string;
  headline: string | null;
  avatarUrl: string | null;
  matchedSignals: string[];
  observedAt: number;
  expiresAt: number;
};

const TRANSIENT_LINKEDIN_ATTESTATION_ERROR =
  /execution context was destroyed|timeout\s+\d+(?:\.\d+)?ms\s+exceeded|target (?:closed|crashed)|browser (?:has been )?closed|connection (?:closed|reset)|websocket|frame was detached|page crashed/i;

function isRetryableLinkedInAttestationError(error: unknown): boolean {
  if (error instanceof SnowballIdentityEvidenceError) {
    if (error.reason === "profile_not_authenticated") {
      return error.details?.ownerMismatch !== true;
    }
    return error.reason === "browser_target_unavailable" &&
      error.details?.code !== "SESSION_LEASE_HELD";
  }
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_LINKEDIN_ATTESTATION_ERROR.test(message);
}

function renewLinkedInSnowballTargetForAttestation(
  target: NetworkSnowballPreparedTarget,
  workflowRunId: string,
): NetworkSnowballPreparedTarget {
  try {
    return renewNetworkSnowballTargetLease(target, workflowRunId);
  } catch (error) {
    if (!(error instanceof PlatformTargetError)) throw error;
    throw new SnowballIdentityEvidenceError(
      "browser_target_unavailable",
      "The server-bound LinkedIn browser-session lease is no longer current. Restart Network Snowball to obtain a fresh authenticated session.",
      { code: error.code, ...(error.details ?? {}) },
    );
  }
}

function isLeaseBackedBrowserTargetError(error: unknown): boolean {
  return error instanceof SnowballIdentityEvidenceError &&
    error.reason === "browser_target_unavailable";
}

function hasStoredStop(run: Pick<WorkflowRunWithSteps, "result">): boolean {
  return parseJsonObject(run.result)[SNOWBALL_CHECKS_STOPPED_RESULT_KEY] === true;
}

function readRunUnavailability(
  run: Pick<WorkflowRunWithSteps, "id" | "result">,
): { current: number; longest: number; stopped: boolean } {
  const streaks = readUnavailableStreaks(
    run.id,
    readEvidenceLedger(run).map(({ observedAt }) => observedAt),
  );
  return {
    ...streaks,
    // A run from before the update can have the profiles, but not the stored stop.
    stopped: hasStoredStop(run) || streaks.longest >= UNAVAILABLE_PROFILES_LIMIT,
  };
}

/**
 * Call it right after a failed check is saved. Once the run has stopped, that is stored for good:
 * nothing a later check finds can lift it, neither one that was under way nor another look at a
 * confirmed person.
 */
export function storeStopAfterUnavailableProfiles(workflowRunId: string): void {
  db.transaction((tx) => {
    const run = tx.select().from(workflowRuns).where(eq(workflowRuns.id, workflowRunId)).get();
    if (run?.status !== "running" || hasStoredStop(run) || !readRunUnavailability(run).stopped) return;
    updateWorkflowRun(run.id, {
      result: JSON.stringify({
        ...parseJsonObject(run.result),
        [SNOWBALL_CHECKS_STOPPED_RESULT_KEY]: true,
      }),
    }, tx);
  }, { behavior: "immediate" });
}

/** Whether a check of this run has matched the profile, under any spelling of its address. */
function hasConfirmedProfile(
  run: Pick<WorkflowRunWithSteps, "result">,
  profileUrl: string,
): boolean {
  const handleOf = (url: string | undefined) =>
    url && canonicalLinkedInProfile(url)?.platformHandle.toLocaleLowerCase("en-US");
  const asked = handleOf(profileUrl);
  return Boolean(asked) && readEvidenceLedger(run).some((record) =>
    handleOf(record.platformUrl) === asked || handleOf(record.proposedProfileUrl) === asked
  );
}

function isProfileUnavailable(error: unknown): boolean {
  return error instanceof SnowballIdentityEvidenceError && error.reason === "profile_unavailable";
}

async function settleLinkedInPageForRetry(page: Page | null): Promise<void> {
  if (!page) return;
  await page.waitForLoadState("domcontentloaded", { timeout: 2_000 }).catch(() => undefined);
}

export async function attestSnowballLinkedInIdentity(
  input: SnowballLinkedInAttestationInput,
  options: SnowballLinkedInAttestationOptions = {},
): Promise<SnowballLinkedInAttestationResult> {
  const startedAt = Date.now();
  if (!canonicalLinkedInProfile(input.profileUrl)) {
    throw new SnowballIdentityEvidenceError(
      "profile_url_invalid",
      "Proposed LinkedIn identity must be an https://linkedin.com/in/... profile URL.",
      { profileUrl: input.profileUrl },
    );
  }
  const run = resolveSnowballIdentityScope(input.snowballScopeToken);

  const browserTarget = getNetworkSnowballTargetFromRunConfig(run.config);
  const expectedHandle = browserTarget?.verifiedHandle ?? browserTarget?.expectedHandle;
  if (!browserTarget || browserTarget.platform !== "linkedin" || !expectedHandle) {
    throw new SnowballIdentityEvidenceError(
      "browser_target_unavailable",
      "LinkedIn identity attestation requires the server-bound authenticated LinkedIn browser target for this run.",
    );
  }
  const { stopped, longest } = readRunUnavailability(run);
  // A confirmation runs out after 15 minutes; the people approved later need a fresh one.
  if (stopped && !hasConfirmedProfile(run, input.profileUrl)) {
    // That many stood in a row when the run stopped, whatever was saved in the same second since.
    const unavailableInARow = Math.max(longest, UNAVAILABLE_PROFILES_LIMIT);
    throw new SnowballIdentityEvidenceError(
      "check_paused",
      `LinkedIn answered for ${unavailableInARow} profiles in a row that there is no such page, so Signals starts no more LinkedIn checks in this run, except for people it has already confirmed. The candidate stays in quarantine. Don't ask for it again in this run; a new run can check it.`,
      { unavailableInARow },
    );
  }
  let renewedTarget = renewLinkedInSnowballTargetForAttestation(browserTarget, run.id);
  const attestationHandle = () =>
    renewedTarget.verifiedHandle ?? renewedTarget.expectedHandle ?? expectedHandle;

  const observeState = { identityConfirmed: false };
  let observedPicture: ObservedProfilePicture | null | undefined;
  const runAttempt = async (
    page: Page | null,
    navigation: { navigateHome: boolean; reloadTimeout?: number },
  ): Promise<SnowballLinkedInAttestationResult> => {
    const observation = options.observe
      ? await options.observe(
          input.profileUrl,
          renewedTarget.sessionName,
          attestationHandle(),
        )
      : await observeLinkedInProfileOnPage(
          page!,
          input.profileUrl,
          attestationHandle(),
          navigation,
          observeState,
        );
    const picture = observedProfilePicture(observation);
    if (picture !== undefined) observedPicture = picture;
    const { identity, matchedSignals } = validateObservation({
      candidateName: input.candidateName,
      candidateCompany: input.candidateCompany,
      candidateTitle: input.candidateTitle,
      observation,
    });
    const now = options.now?.() ?? Math.floor(Date.now() / 1_000);
    const evidenceId = randomBytes(12).toString("base64url");
    const identityEvidenceToken = `${run.id}.${evidenceId}.${randomBytes(24).toString("base64url")}`;
    const sessionViewerAvatarUrl = observation.sessionViewerAvatarUrl?.trim() || null;
    const avatarUrl = sanitizeAttestedLinkedInAvatarUrl(
      observation.avatarUrl,
      sessionViewerAvatarUrl,
    );
    const record: SnowballIdentityEvidenceRecord = {
      id: evidenceId,
      tokenHash: sha256(identityEvidenceToken),
      workflowRunId: run.id,
      templateId: run.templateId ?? null,
      candidateName: input.candidateName.trim(),
      candidateNameKey: normalizeHumanText(input.candidateName),
      candidateCompany: input.candidateCompany?.trim() || null,
      candidateTitle: input.candidateTitle?.trim() || null,
      proposedProfileUrl: input.profileUrl,
      platform: "linkedin",
      ...identity,
      displayName: observation.visibleName.trim(),
      headline: observation.headline.trim() || null,
      avatarUrl,
      sessionViewerAvatarUrl,
      matchedSignals,
      browserSessionName: renewedTarget.sessionName,
      pageDigest: sha256(JSON.stringify({
        finalUrl: identity.platformUrl,
        visibleName: observation.visibleName,
        headline: observation.headline,
        topCardText: observation.topCardText,
        avatarUrl,
      })),
      observedAt: now,
      expiresAt: now + EVIDENCE_TTL_SECONDS,
      consumedAt: null,
      contactId: null,
      identityId: null,
    };
    db.transaction((tx) => {
      const currentRun = tx
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.id, run.id))
        .get();
      if (!currentRun) {
        throw new SnowballIdentityEvidenceError(
          "run_not_found",
          "Snowball workflow run was not found while recording LinkedIn identity evidence.",
        );
      }
      const currentConfig = parseJsonObject(currentRun.config);
      if (
        currentRun.status !== "running" ||
        !safeEqualHash(
          input.snowballScopeToken,
          currentConfig[SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY],
        )
      ) {
        throw new SnowballIdentityEvidenceError(
          currentRun.status === "running" ? "scope_invalid" : "run_not_active",
          currentRun.status === "running"
            ? "Snowball identity scope token no longer matches this dispatch."
            : "Identity attestation is only available while the Network Snowball run is active.",
        );
      }
      try {
        assertNetworkSnowballTargetLeaseCurrent(renewedTarget, run.id, tx);
      } catch (error) {
        if (!(error instanceof PlatformTargetError)) throw error;
        throw new SnowballIdentityEvidenceError(
          "browser_target_unavailable",
          "The server-bound LinkedIn browser-session lease changed before identity evidence could be recorded.",
          { code: error.code, ...(error.details ?? {}) },
        );
      }
      writeEvidenceLedger(currentRun, [...readEvidenceLedger(currentRun), record], tx);
    });

    return {
      identityEvidenceToken,
      workflowRunId: run.id,
      templateId: run.templateId ?? null,
      platform: "linkedin",
      platformUserId: record.platformUserId,
      platformHandle: record.platformHandle,
      platformUrl: record.platformUrl,
      displayName: record.displayName,
      headline: record.headline,
      avatarUrl: record.avatarUrl ?? null,
      matchedSignals,
      observedAt: record.observedAt,
      expiresAt: record.expiresAt,
    };
  };

  // Since this check started, others can have saved their result, and the run can have ended.
  const readRunNow = () => {
    const now = getWorkflowRun(run.id);
    return now?.status === "running" ? readRunUnavailability(now) : null;
  };
  let hasSecondLook = false;
  /** One more look, because LinkedIn can call a profile unavailable that it shows a little later. */
  const retryUnavailable = async (
    page: Page | null,
    firstError: unknown,
  ): Promise<SnowballLinkedInAttestationResult> => {
    const reloadTimeout = profileReloadTimeout(startedAt);
    // A candidate without a name isn't saved, so its failure would never count.
    if (reloadTimeout === null || !input.candidateName.trim()) throw firstError;
    // After the stop, when a profile of this streak was unavailable already, or while another check
    // of the run looks again, asking twice would only add requests.
    const now = readRunNow();
    if (secondLooks.has(run.id) || !now || now.stopped || now.current > 0) throw firstError;
    secondLooks.add(run.id);
    hasSecondLook = true;
    try {
      await page?.waitForTimeout(UNAVAILABLE_RETRY_WAIT_MS);
      if (readRunNow()?.stopped !== false) throw firstError;
      return await runAttempt(page, { navigateHome: false, reloadTimeout });
    } catch (error) {
      // Unless the second look read a profile page, LinkedIn's first answer is still what we know.
      if (error instanceof SnowballIdentityEvidenceError && PAGE_READ_REASONS.includes(error.reason)) {
        throw error;
      }
      observedPicture = undefined;
      throw firstError;
    }
  };

  const runAttempts = async (page: Page | null): Promise<SnowballLinkedInAttestationResult> => {
    try {
      return await runAttempt(page, { navigateHome: true });
    } catch (error) {
      if (isProfileUnavailable(error)) return retryUnavailable(page, error);
      if (!isRetryableLinkedInAttestationError(error)) throw error;
      if (isLeaseBackedBrowserTargetError(error)) {
        renewedTarget = renewLinkedInSnowballTargetForAttestation(renewedTarget, run.id);
      } else {
        await settleLinkedInPageForRetry(page);
      }
      return runAttempt(page, { navigateHome: false });
    }
  };

  try {
    if (options.observe) return await runAttempts(null);
    return await withPlatformBrowserPage("linkedin", renewedTarget.sessionName, runAttempts);
  } catch (error) {
    if (error instanceof SnowballIdentityEvidenceError) error.observedPicture = observedPicture;
    throw error;
  } finally {
    // Only now, after the tab is closed: the caller saves this result next, and the count has it.
    if (hasSecondLook) secondLooks.delete(run.id);
  }
}

export function resolveSnowballIdentityScope(
  snowballScopeToken: string,
): WorkflowRunWithSteps {
  const parsedScope = parseScopeToken(snowballScopeToken);
  if (!parsedScope) {
    throw new SnowballIdentityEvidenceError(
      "scope_invalid",
      "Snowball identity scope token is malformed.",
    );
  }
  const run = getWorkflowRun(parsedScope.workflowRunId);
  if (!run) {
    throw new SnowballIdentityEvidenceError("run_not_found", "Snowball workflow run was not found.");
  }
  const config = parseJsonObject(run.config);
  if (!isNetworkSnowballTemplateConfig(config)) {
    throw new SnowballIdentityEvidenceError(
      "run_not_snowball",
      "Identity attestation scope is not bound to a Network Snowball run.",
    );
  }
  if (run.status !== "running") {
    throw new SnowballIdentityEvidenceError(
      "run_not_active",
      "Identity attestation is only available while the Network Snowball run is active.",
    );
  }
  if (!safeEqualHash(snowballScopeToken, config[SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY])) {
    throw new SnowballIdentityEvidenceError(
      "scope_invalid",
      "Snowball identity scope token does not match this dispatch.",
    );
  }
  return run;
}

export function isRunningNetworkSnowballRun(workflowRunId: string | null | undefined): boolean {
  if (!workflowRunId) return false;
  const run = getWorkflowRun(workflowRunId);
  return Boolean(
    run?.status === "running" &&
    isNetworkSnowballTemplateConfig(parseJsonObject(run.config)),
  );
}

/**
 * Whether an attributed contact write belongs to a live LinkedIn-backed
 * Snowball run. The browser target is server-owned, so callers cannot bypass
 * the gate by omitting `platform` from a contact payload.
 */
export function isRunningLinkedInNetworkSnowballRun(
  workflowRunId: string | null | undefined,
): boolean {
  if (!workflowRunId) return false;
  const run = getWorkflowRun(workflowRunId);
  return Boolean(
    run?.status === "running" &&
    isNetworkSnowballTemplateConfig(parseJsonObject(run.config)) &&
    getNetworkSnowballTargetFromRunConfig(run.config)?.platform === "linkedin",
  );
}

export function hasRunningNetworkSnowballRun(): boolean {
  return listWorkflowRuns({ status: "running", pageSize: 100 }).data.some((run) =>
    isNetworkSnowballTemplateConfig(parseJsonObject(run.config)),
  );
}

export function claimSnowballLinkedInEvidence(input: {
  identityEvidenceToken: string;
  candidateName: string;
  candidateCompany?: string | null;
  candidateTitle?: string | null;
  boundReplayCandidateContext?: {
    candidateCompany?: string | null;
    candidateTitle?: string | null;
  };
  workflowRunId?: string | null;
  templateId?: string | null;
  now?: number;
}): ClaimedSnowballLinkedInEvidence {
  const parsed = parseEvidenceToken(input.identityEvidenceToken);
  if (!parsed) {
    throw new SnowballIdentityEvidenceError(
      "evidence_invalid",
      "LinkedIn identity evidence token is malformed.",
    );
  }
  if (input.workflowRunId && input.workflowRunId !== parsed.workflowRunId) {
    throw new SnowballIdentityEvidenceError(
      "evidence_run_mismatch",
      "LinkedIn identity evidence is bound to a different workflow run.",
    );
  }
  const run = getWorkflowRun(parsed.workflowRunId);
  if (!run) {
    throw new SnowballIdentityEvidenceError("run_not_found", "Snowball workflow run was not found.");
  }
  if (run.status !== "running") {
    throw new SnowballIdentityEvidenceError(
      "run_not_active",
      "LinkedIn identity evidence can only be consumed while its Snowball run is active.",
    );
  }
  if (!isNetworkSnowballTemplateConfig(parseJsonObject(run.config))) {
    throw new SnowballIdentityEvidenceError(
      "run_not_snowball",
      "LinkedIn identity evidence is not bound to a Network Snowball run.",
    );
  }
  if (input.templateId && input.templateId !== run.templateId) {
    throw new SnowballIdentityEvidenceError(
      "evidence_template_mismatch",
      "LinkedIn identity evidence is bound to a different workflow template.",
    );
  }

  const ledger = readEvidenceLedger(run);
  const index = ledger.findIndex((record) => record.id === parsed.evidenceId);
  const record = index >= 0 ? ledger[index] : undefined;
  if (!record || !safeEqualHash(parsed.token, record.tokenHash)) {
    throw new SnowballIdentityEvidenceError(
      "evidence_invalid",
      "LinkedIn identity evidence token is not recognized by this workflow run.",
    );
  }
  const now = input.now ?? Math.floor(Date.now() / 1_000);
  const binding = isBoundEvidenceRecord(record)
    ? { contactId: record.contactId!, identityId: record.identityId! }
    : null;
  if (!binding && !isAvailableEvidenceRecord(record)) {
    throw new SnowballIdentityEvidenceError(
      "evidence_invalid",
      "LinkedIn identity evidence has an incomplete persisted binding.",
      { evidenceId: record.id },
    );
  }
  if (!binding && record.expiresAt < now) {
    throw new SnowballIdentityEvidenceError(
      "evidence_expired",
      "LinkedIn identity evidence token has expired; inspect the live profile again.",
      { evidenceId: record.id, expiresAt: record.expiresAt },
    );
  }
  const candidateContext = binding && input.boundReplayCandidateContext
    ? {
        candidateName: record.candidateName,
        candidateCompany: input.boundReplayCandidateContext.candidateCompany ?? record.candidateCompany,
        candidateTitle: input.boundReplayCandidateContext.candidateTitle ?? record.candidateTitle,
      }
    : input;
  assertSnowballLinkedInEvidenceMatchesCandidate(record, candidateContext);

  const { tokenHash: _tokenHash, ...claim } = record;
  return claim;
}

export function bindSnowballLinkedInEvidence(
  evidence: ClaimedSnowballLinkedInEvidence,
  contactId: string,
  identityId: string,
): void {
  const run = getWorkflowRun(evidence.workflowRunId);
  if (!run) {
    throw new SnowballIdentityEvidenceError("run_not_found", "Snowball workflow run was not found.");
  }
  const ledger = readEvidenceLedger(run);
  const index = ledger.findIndex((record) => record.id === evidence.id);
  const record = index >= 0 ? ledger[index] : undefined;
  if (!record) {
    throw new SnowballIdentityEvidenceError(
      "evidence_invalid",
      "LinkedIn identity evidence could not be bound to the persisted identity.",
    );
  }
  if (isBoundEvidenceRecord(record)) {
    if (record.contactId === contactId && record.identityId === identityId) return;
    throw new SnowballIdentityEvidenceError(
      "evidence_replayed",
      "LinkedIn identity evidence is already bound to another identity.",
      { evidenceId: record.id, contactId: record.contactId, identityId: record.identityId },
    );
  }
  if (!isAvailableEvidenceRecord(record)) {
    throw new SnowballIdentityEvidenceError(
      "evidence_invalid",
      "LinkedIn identity evidence has an incomplete persisted binding.",
      { evidenceId: record.id },
    );
  }
  ledger[index] = {
    ...record,
    consumedAt: Math.floor(Date.now() / 1_000),
    contactId,
    identityId,
  };
  writeEvidenceLedger(run, ledger);
}

export function snowballEvidencePlatformData(
  evidence: ClaimedSnowballLinkedInEvidence,
  callerData?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...(callerData ?? {}),
    [SNOWBALL_IDENTITY_PLATFORM_DATA_KEY]: {
      version: 1,
      evidenceId: evidence.id,
      workflowRunId: evidence.workflowRunId,
      browserSessionName: evidence.browserSessionName,
      observedAt: evidence.observedAt,
      pageDigest: evidence.pageDigest,
      matchedSignals: evidence.matchedSignals,
    },
  };
}

export type SnowballHumanQuarantinePromotion = {
  version: 1;
  candidateId: string;
  workflowRunId: string;
  failureReason: string;
  attemptCount: number;
  promotedAt: number;
  confirmedName: string;
  profileUrl: string;
};

export function humanQuarantinePromotionPlatformData(
  promotion: SnowballHumanQuarantinePromotion,
  callerData?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...(callerData ?? {}),
    [SNOWBALL_HUMAN_QUARANTINE_PROMOTION_KEY]: promotion,
  };
}

export function isHumanQuarantinePromotionForRun(
  platformData: Record<string, unknown>,
  workflowRunId: string,
): boolean {
  const marker = platformData[SNOWBALL_HUMAN_QUARANTINE_PROMOTION_KEY];
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
  const value = marker as Record<string, unknown>;
  return value.version === 1 &&
    value.workflowRunId === workflowRunId &&
    typeof value.candidateId === "string" &&
    value.candidateId.length > 0;
}

function sanitizeAttestedLinkedInAvatarUrl(
  avatarUrl: string | null | undefined,
  sessionViewerAvatarUrl?: string | null,
): string | null {
  const trimmed = avatarUrl?.trim() || null;
  if (!trimmed || isLinkedInNavbarThumbnailUrl(trimmed)) return null;
  if (
    sessionViewerAvatarUrl &&
    linkedInProfilePhotosCollide(trimmed, sessionViewerAvatarUrl)
  ) {
    return null;
  }
  return trimmed;
}

/** What a check can say about the picture of the profile it opened (#757). */
function observedProfilePicture(
  observation: LinkedInProfileObservation,
): ObservedProfilePicture | null | undefined {
  if (!observation.authenticated || observation.unavailable) return undefined;
  const profile = canonicalLinkedInProfile(observation.finalUrl);
  if (!profile) return undefined;
  const url = sanitizeAttestedLinkedInAvatarUrl(
    observation.avatarUrl,
    observation.sessionViewerAvatarUrl,
  );
  return url ? { url, profileUrl: profile.platformUrl } : null;
}

/**
 * Bind the avatar from browser evidence. Caller-supplied LinkedIn CDN URLs are untrusted:
 * navbar thumbs and the authenticated session viewer's photo are dropped. A server-extracted
 * top-card URL wins only when it also survives the session-viewer asset blacklist.
 */
export function resolveSnowballLinkedInAvatarUrl(
  evidence: Pick<ClaimedSnowballLinkedInEvidence, "avatarUrl" | "sessionViewerAvatarUrl">,
  candidateAvatarUrl: string | null | undefined,
): string | undefined {
  const attested = sanitizeAttestedLinkedInAvatarUrl(
    evidence.avatarUrl ?? null,
    evidence.sessionViewerAvatarUrl,
  );
  if (attested) return attested;
  return sanitizeAttestedLinkedInAvatarUrl(
    candidateAvatarUrl,
    evidence.sessionViewerAvatarUrl,
  ) ?? undefined;
}

export function assertSnowballAvatarMatchesEvidence(
  evidence: ClaimedSnowballLinkedInEvidence,
  avatarUrl: string | null | undefined,
): void {
  if (!avatarUrl) return;
  try {
    const url = new URL(avatarUrl);
    if (url.hostname.toLowerCase() !== "unavatar.io") return;
    const match = /^\/linkedin\/user:([^/?#]+)\/?$/i.exec(url.pathname);
    if (!match || match[1].toLocaleLowerCase("en-US") !== evidence.platformUserId.toLocaleLowerCase("en-US")) {
      throw new SnowballIdentityEvidenceError(
        "evidence_candidate_mismatch",
        "A LinkedIn Unavatar URL must use the exact profile slug derived from browser evidence.",
        { attestedPlatformUserId: evidence.platformUserId, avatarUrl },
      );
    }
  } catch (error) {
    if (error instanceof SnowballIdentityEvidenceError) throw error;
    // The shared avatar validator reports malformed/non-http URLs. This helper only owns
    // evidence-to-resolver binding and therefore leaves other validation to that choke point.
  }
}

export function auditSnowballLinkedInIdentityEvidence(
  run: WorkflowRunWithSteps,
  contactIds: string[],
): SnowballEvidenceAudit {
  if (!isNetworkSnowballTemplateConfig(parseJsonObject(run.config))) {
    return { errors: [], auditedIdentityIds: [] };
  }
  const ledger = readEvidenceLedger(run);
  const errors: string[] = [];
  const auditedIdentityIds: string[] = [];
  const runStartedAt = run.startedAt ?? run.createdAt;
  const requiresAttestedContact =
    getNetworkSnowballTargetFromRunConfig(run.config)?.platform === "linkedin";

  for (const contactId of contactIds) {
    const contact = getContactById(contactId);
    if (!contact) continue;
    const linkedInIdentities = contact.identities.filter(
      (identity) => identity.platform === "linkedin",
    );
    if (requiresAttestedContact && linkedInIdentities.length === 0) {
      if (isKnownContactWithOnlyX(run, contact.id)) continue;
      errors.push(`snowball_linkedin_identity_missing:${contact.id}`);
      continue;
    }

    let validAttestedIdentity = false;
    for (const identity of linkedInIdentities) {
      const createdByRun = contact.createdWorkflowRunId === run.id;
      const identityCreatedDuringRun = identity.createdAt >= runStartedAt;
      if (!requiresAttestedContact && !createdByRun && !identityCreatedDuringRun) continue;
      auditedIdentityIds.push(identity.id);
      const platformData = parseJsonObject(identity.platformData);
      const valid = ledger.some((record) =>
        isBoundEvidenceRecord(record) &&
        record.workflowRunId === run.id &&
        record.platform === "linkedin" &&
        record.contactId === contact.id &&
        record.identityId === identity.id &&
        record.platformUserId.toLocaleLowerCase("en-US") ===
          identity.platformUserId.toLocaleLowerCase("en-US") &&
        record.platformHandle.toLocaleLowerCase("en-US") ===
          (identity.platformHandle ?? identity.platformUserId).toLocaleLowerCase("en-US") &&
        record.platformUrl === identity.platformUrl
      );
      const humanPromoted = isHumanQuarantinePromotionForRun(platformData, run.id);
      if (valid || humanPromoted) {
        validAttestedIdentity = true;
      } else if (!requiresAttestedContact) {
        errors.push(`snowball_linkedin_identity_evidence_missing:${identity.id}`);
      }
    }

    if (requiresAttestedContact && !validAttestedIdentity) {
      errors.push(`snowball_linkedin_identity_evidence_missing:${contact.id}`);
    }
  }

  return { errors, auditedIdentityIds };
}
