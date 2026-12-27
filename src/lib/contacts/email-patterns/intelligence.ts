import { and, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  contactChannels,
  contactEmailCandidates,
  contactEmployments,
  orgDomains,
  orgEmailPatterns,
} from "@/lib/db/schema";
import { getContactsByIds } from "@/lib/db/queries/contacts";
import { getOrgById } from "@/lib/db/queries/orgs";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { normalizeChannelValue } from "@/lib/db/channel-types";
import { deriveNameParts } from "./name-parts";
import { EMAIL_PATTERNS, isValidEmailPattern, matchPattern, renderPattern } from "./patterns";
import { listOrgEmailCandidates, withoutPrivateCandidates } from "@/lib/contacts/email-verification/candidates";
import { isFreemailDomain } from "@/lib/platforms/gmail/email-domain";
import { resolveEmailVerificationSettings } from "@/lib/settings/email-verification-settings";

const ROLE_ACCOUNTS = new Set([
  "admin", "billing", "contact", "hello", "hr", "info", "jobs", "sales", "support", "team",
]);

function emailDomain(address: string): string {
  return address.toLowerCase().split("@").at(-1) ?? "";
}

function emailLocal(address: string): string {
  return address.toLowerCase().split("@")[0] ?? "";
}

function confidence(matchCount: number, score: number): "high" | "medium" | "low" {
  if (matchCount >= 3 && score >= 0.6) return "high";
  if (matchCount >= 2 && score >= 0.4) return "medium";
  return "low";
}

function refreshProtectedEvidence(
  existingEvidence: string | null,
  samples: { contactId: string; address: string }[],
): string {
  try {
    const parsed: unknown = JSON.parse(existingEvidence ?? "[]");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({ ...parsed, samples });
    }
  } catch {
    // Replace malformed legacy evidence with the current valid sample list.
  }
  return JSON.stringify(samples);
}

type EvidenceSample = { contactId: string; address: string };

/** The evidence of a pattern without the addresses that are private channels of their contact. */
function withoutPrivateSamples<T extends { evidence: string | null }>(patterns: T[]): T[] {
  const read = patterns.map((pattern) => {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(pattern.evidence ?? "[]");
    } catch {
      // Not readable, so it can't be shown either.
    }
    const samples: EvidenceSample[] = Array.isArray(parsed)
      ? parsed
      : (parsed as { samples?: EvidenceSample[] } | null)?.samples ?? [];
    return { pattern, parsed, samples };
  });
  const contactIds = [...new Set(read.flatMap(({ samples }) => samples.map((sample) => sample.contactId)))];
  const hidden = new Set(
    db.select({ contactId: contactChannels.contactId, address: contactChannels.valueNormalized })
      .from(contactChannels)
      .where(and(
        sql`${contactChannels.contactId} IN (SELECT value FROM json_each(${JSON.stringify(contactIds)}))`,
        eq(contactChannels.channelType, "email"),
        eq(contactChannels.scope, "local_only"),
      ))
      .all()
      .map((row) => `${row.contactId} ${row.address}`),
  );
  return read.map(({ pattern, parsed, samples }) => {
    const shown = samples.filter((sample) => !hidden.has(`${sample.contactId} ${sample.address}`));
    const evidence = parsed && !Array.isArray(parsed) ? { ...parsed, samples: shown } : shown;
    return shown.length === samples.length && parsed ? pattern : { ...pattern, evidence: JSON.stringify(evidence) };
  });
}

function orgDomainRows(orgId: string) {
  const org = getOrgById(orgId);
  const rows = db.select().from(orgDomains).where(eq(orgDomains.orgId, orgId)).all();
  if (rows.length || !org?.domain) return rows;
  return [{
    id: "legacy",
    orgId,
    domain: org.domain,
    kind: "primary" as const,
    source: "legacy",
    mxStatus: "unknown" as const,
    catchAll: "unknown" as const,
    mailCheckedAt: null,
    mailEvidence: "{}",
    createdAt: org.createdAt,
    updatedAt: org.updatedAt,
  }];
}

export function inferOrgEmailPatterns(orgId: string) {
  const org = getOrgById(orgId);
  if (!org?.domain) return { canInfer: false as const, reason: "missing_domain" as const, patterns: [] };
  const domains = new Set(orgDomainRows(orgId).map((row) => row.domain));
  const employments = db.select().from(contactEmployments).where(eq(contactEmployments.orgId, orgId)).all();
  const ids = [...new Set(employments.map((row) => row.contactId))];
  const contacts = getContactsByIds(ids);
  const contactById = new Map(contacts.map((contact) => [contact.id, contact]));
  const channels = ids.length
    ? db.select().from(contactChannels).where(and(inArray(contactChannels.contactId, ids), eq(contactChannels.channelType, "email"))).all()
    : [];
  const evidence = channels.filter((channel) => {
    const local = emailLocal(channel.valueNormalized);
    return (
      domains.has(emailDomain(channel.valueNormalized)) &&
      !ROLE_ACCOUNTS.has(local) &&
      (channel.isVerified || channel.source.startsWith("sync:") || channel.source.startsWith("import:"))
    );
  });

  const counts = new Map<string, { matchCount: number; evidence: { contactId: string; address: string }[] }>();
  for (const pattern of EMAIL_PATTERNS) counts.set(pattern, { matchCount: 0, evidence: [] });
  for (const channel of evidence) {
    const contact = contactById.get(channel.contactId);
    if (!contact) continue;
    const parts = deriveNameParts(contact);
    if (!parts.ok) continue;
    for (const pattern of matchPattern(emailLocal(channel.valueNormalized), parts)) {
      const row = counts.get(pattern)!;
      row.matchCount++;
      row.evidence.push({ contactId: contact.id, address: channel.valueNormalized });
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const ranked: {
    pattern: string;
    order: number;
    matchCount: number;
    sampleCount: number;
    score: number;
    evidence: { contactId: string; address: string }[];
  }[] = [];
  for (const [order, pattern] of EMAIL_PATTERNS.entries()) {
    const row = counts.get(pattern)!;
    if (row.matchCount === 0) continue;
    const score = evidence.length ? row.matchCount / evidence.length : 0;
    ranked.push({ pattern, order, matchCount: row.matchCount, sampleCount: evidence.length, score, evidence: row.evidence });
  }
  ranked.sort((a, b) => b.score - a.score || a.order - b.order);
  const existingPatterns = db.select().from(orgEmailPatterns)
    .where(eq(orgEmailPatterns.orgId, orgId)).all();
  const override = existingPatterns.find((row) => row.isSelected && row.source !== "inferred");
  const protectedPatterns = new Map<string, (typeof existingPatterns)[number]>();
  for (const row of existingPatterns) {
    if (row.source !== "inferred") protectedPatterns.set(row.pattern, row);
  }
  const rankedPatterns = new Set(ranked.map((row) => row.pattern));

  db.transaction((tx) => {
    tx.delete(orgEmailPatterns).where(
      and(eq(orgEmailPatterns.orgId, orgId), eq(orgEmailPatterns.source, "inferred")),
    ).run();
    ranked.forEach((row, index) => {
      const protectedPattern = protectedPatterns.get(row.pattern);
      if (protectedPattern) {
        tx.update(orgEmailPatterns).set({
          rank: index + 1,
          confidence: confidence(row.matchCount, row.score),
          score: row.score,
          matchCount: row.matchCount,
          sampleCount: row.sampleCount,
          evidence: refreshProtectedEvidence(protectedPattern.evidence, row.evidence),
          evaluatedAt: now,
          updatedAt: now,
        }).where(eq(orgEmailPatterns.id, protectedPattern.id)).run();
        return;
      }
      tx.insert(orgEmailPatterns).values({
        id: nanoid(),
        orgId,
        pattern: row.pattern,
        rank: index + 1,
        confidence: confidence(row.matchCount, row.score),
        score: row.score,
        matchCount: row.matchCount,
        sampleCount: row.sampleCount,
        evidence: JSON.stringify(row.evidence),
        isSelected: !override && index === 0,
        source: "inferred",
        evaluatedAt: now,
      }).run();
    });
    for (const protectedPattern of protectedPatterns.values()) {
      if (rankedPatterns.has(protectedPattern.pattern)) continue;
      tx.update(orgEmailPatterns).set({
        confidence: "low",
        score: 0,
        matchCount: 0,
        sampleCount: evidence.length,
        evidence: refreshProtectedEvidence(protectedPattern.evidence, []),
        evaluatedAt: now,
        updatedAt: now,
      }).where(eq(orgEmailPatterns.id, protectedPattern.id)).run();
    }
  });

  logOrgActivity({
    orgId,
    activityType: "email_pattern_inferred",
    title: ranked.length ? "Company email pattern inferred" : "Email pattern inference completed",
    summary: ranked[0]
      ? `${ranked[0].pattern} matched ${ranked[0].matchCount} of ${ranked[0].sampleCount} samples.`
      : "No usable company email samples were found.",
    source: "agent:infer_org_email_pattern",
    dedupeKey: `email_pattern_inferred:${orgId}:${now}:${ranked[0]?.pattern ?? "none"}`,
  });

  return {
    canInfer: true as const,
    patterns: db.select().from(orgEmailPatterns).where(eq(orgEmailPatterns.orgId, orgId)).all(),
    ...(evidence.length === 0 ? { reason: "no_samples" as const } : {}),
  };
}

export function setOrgEmailPattern(
  orgId: string,
  input: { pattern?: string; clear?: boolean; source?: string; evidenceUrl?: string },
) {
  if (!getOrgById(orgId)) return undefined;
  if (input.clear) {
    const patterns = db.select().from(orgEmailPatterns).where(eq(orgEmailPatterns.orgId, orgId)).all();
    let inferred: (typeof patterns)[number] | undefined;
    for (const row of patterns) {
      if (row.source !== "inferred") {
        db.delete(orgEmailPatterns).where(eq(orgEmailPatterns.id, row.id)).run();
      } else if (!inferred || row.rank < inferred.rank) {
        inferred = row;
      }
    }
    if (inferred) {
      db.update(orgEmailPatterns).set({ isSelected: true }).where(eq(orgEmailPatterns.id, inferred.id)).run();
    }
    return getOrgEmailIntelligence(orgId);
  }
  if (!input.pattern || !isValidEmailPattern(input.pattern)) {
    throw new Error("Invalid email pattern");
  }
  const now = Math.floor(Date.now() / 1000);
  const source = input.source ?? "manual:override";
  db.transaction((tx) => {
    tx.update(orgEmailPatterns).set({ isSelected: false }).where(eq(orgEmailPatterns.orgId, orgId)).run();
    const existing = tx.select().from(orgEmailPatterns).where(
      and(eq(orgEmailPatterns.orgId, orgId), eq(orgEmailPatterns.pattern, input.pattern!)),
    ).get();
    const evidence = input.evidenceUrl ? JSON.stringify({ evidenceUrl: input.evidenceUrl }) : undefined;
    if (existing) {
      tx.update(orgEmailPatterns).set({
        isSelected: true,
        source,
        ...(evidence ? { evidence } : {}),
        evaluatedAt: now,
        updatedAt: now,
      }).where(eq(orgEmailPatterns.id, existing.id)).run();
    } else {
      tx.insert(orgEmailPatterns).values({
        id: nanoid(), orgId, pattern: input.pattern!, rank: 1, confidence: "low", score: 0,
        isSelected: true, source, evidence: evidence ?? "[]", evaluatedAt: now,
      }).run();
    }
  });
  return getOrgEmailIntelligence(orgId);
}

function downgrade(value: "high" | "medium" | "low") {
  return value === "high" ? "medium" : "low";
}

/** `sharedOnly`: for agents, only the person's shared jobs and shared addresses count. The company page works from every entry. */
export function generateOrgEmailCandidates(orgId: string, options?: { contactIds?: string[]; sharedOnly?: boolean }) {
  const org = getOrgById(orgId);
  if (!org?.domain) return { created: 0, updated: 0, skipped: [{ contactId: "", reason: "missing_domain" }] };
  const selected = db.select().from(orgEmailPatterns).where(
    and(eq(orgEmailPatterns.orgId, orgId), eq(orgEmailPatterns.isSelected, true)),
  ).get();
  const employmentRows = db.select().from(contactEmployments).where(and(
    eq(contactEmployments.orgId, orgId),
    eq(contactEmployments.isCurrent, true),
    options?.sharedOnly ? eq(contactEmployments.scope, "shared") : undefined,
  )).all();
  const contactFilter = options?.contactIds ? new Set(options.contactIds) : null;
  const employments = contactFilter
    ? employmentRows.filter((row) => contactFilter.has(row.contactId))
    : employmentRows;
  const contacts = getContactsByIds(
    [...new Set(employments.map((row) => row.contactId))],
    { sharedOnly: options?.sharedOnly },
  );
  const domains = new Set(orgDomainRows(orgId).map((row) => row.domain));
  let created = 0;
  let updated = 0;
  const skipped: { contactId: string; reason: string }[] = [];

  for (const contact of contacts) {
    const channels = [];
    let verifiedEmailExists = false;
    for (const channel of contact.channels) {
      if (channel.channelType !== "email") continue;
      channels.push(channel);
      if (channel.isVerified && domains.has(emailDomain(channel.valueNormalized))) {
        verifiedEmailExists = true;
      }
    }
    if (verifiedEmailExists) {
      skipped.push({ contactId: contact.id, reason: "verified_email_exists" });
      continue;
    }
    const parts = deriveNameParts(contact);
    if (!parts.ok) {
      skipped.push({ contactId: contact.id, reason: `name_unusable:${parts.reason}` });
      continue;
    }
    if (!selected) {
      skipped.push({ contactId: contact.id, reason: "no_pattern" });
      continue;
    }
    if (parts.firstIsInitial && selected.pattern.includes("{first}")) {
      skipped.push({ contactId: contact.id, reason: "name_unusable:first_initial" });
      continue;
    }
    const address = `${renderPattern(selected.pattern, parts)}@${org.domain}`;
    const normalized = normalizeChannelValue("email", address);
    let alreadyOnRecord = false;
    for (const channel of channels) {
      if (channel.valueNormalized === normalized) {
        alreadyOnRecord = true;
        break;
      }
    }
    if (alreadyOnRecord) {
      skipped.push({ contactId: contact.id, reason: "already_on_record" });
      continue;
    }
    const confidenceValue = parts.firstIsInitial || parts.particlesJoined || parts.ambiguous.length
      ? downgrade(selected.confidence)
      : selected.confidence;
    const evidence = JSON.stringify({
      pattern: selected.pattern,
      parts,
      patternConfidence: selected.confidence,
      sampleCount: selected.sampleCount,
      generatedAt: Math.floor(Date.now() / 1000),
    });
    const existing = db.select().from(contactEmailCandidates).where(
      and(eq(contactEmailCandidates.contactId, contact.id), eq(contactEmailCandidates.addressNormalized, normalized)),
    ).get();
    if (!existing) {
      db.insert(contactEmailCandidates).values({
        id: nanoid(), contactId: contact.id, orgId, address, addressNormalized: normalized,
        pattern: selected.pattern, confidence: confidenceValue, evidence,
        source: "enrich:email_pattern",
      }).run();
      created++;
    } else if (existing.status === "predicted") {
      db.update(contactEmailCandidates).set({
        pattern: selected.pattern,
        confidence: confidenceValue,
        evidence,
        updatedAt: Math.floor(Date.now() / 1000),
      }).where(eq(contactEmailCandidates.id, existing.id)).run();
      updated++;
    }
  }
  return { created, updated, skipped };
}

/** `sharedOnly`: for agents, private addresses, and candidates of a person whose job there is private, are left out. The company page shows the person their own data. */
export function getOrgEmailIntelligence(orgId: string, opts?: { sharedOnly?: boolean }) {
  const org = getOrgById(orgId);
  const domains = orgDomainRows(orgId);
  const knownDomains = new Set(domains.map((row) => row.domain));
  const stored = db.select().from(orgEmailPatterns).where(eq(orgEmailPatterns.orgId, orgId)).all();
  const patterns = opts?.sharedOnly ? withoutPrivateSamples(stored) : stored;
  const selected = patterns.find((pattern) => pattern.isSelected) ?? null;
  const allCandidates = listOrgEmailCandidates(orgId);
  const candidates = opts?.sharedOnly ? withoutPrivateCandidates(allCandidates) : allCandidates;
  const candidateCounts = { predicted: 0, uncertain: 0, verified: 0, invalid: 0 };
  for (const candidate of candidates) candidateCounts[candidate.status]++;
  const mismatchDomains = new Set<string>();
  for (const candidate of candidates) {
    const domain = emailDomain(candidate.addressNormalized);
    if (
      candidate.status !== "invalid" &&
      domain &&
      !knownDomains.has(domain) &&
      !isFreemailDomain(domain)
    ) {
      mismatchDomains.add(domain);
    }
  }
  const domainMismatches = [...mismatchDomains].sort();
  const linkedContactRows = db.select({ contactId: contactEmployments.contactId })
    .from(contactEmployments)
    .where(eq(contactEmployments.orgId, orgId))
    .all();
  const linkedContactIdSet = new Set<string>();
  for (const row of linkedContactRows) linkedContactIdSet.add(row.contactId);
  const linkedContactIds = [...linkedContactIdSet];
  const verifiedContactIds = new Set<string>();
  for (const candidate of candidates) {
    if (
      candidate.status === "verified" &&
      knownDomains.has(emailDomain(candidate.addressNormalized))
    ) {
      verifiedContactIds.add(candidate.contactId);
    }
  }
  if (linkedContactIds.length) {
    const verifiedChannels = db.select().from(contactChannels).where(and(
      inArray(contactChannels.contactId, linkedContactIds),
      eq(contactChannels.channelType, "email"),
      eq(contactChannels.isVerified, true),
      opts?.sharedOnly ? eq(contactChannels.scope, "shared") : undefined,
    )).all();
    for (const channel of verifiedChannels) {
      if (knownDomains.has(emailDomain(channel.valueNormalized))) {
        verifiedContactIds.add(channel.contactId);
      }
    }
  }
  const verifiedAnchorCount = verifiedContactIds.size;
  const primaryDomain = domains.find((row) => row.kind === "primary") ?? domains[0];
  const ladder = (() => {
    if (!org?.domain) {
      return {
        level: "L0" as const,
        label: "L0 · Needs domain",
        description: "Add a primary domain or alias before pattern work.",
      };
    }
    if (verifiedAnchorCount > 0) {
      return {
        level: "L3" as const,
        label: "L3 · Anchored",
        description: `${verifiedAnchorCount} verified · pattern ${selected?.pattern ?? "not selected"}.`,
      };
    }
    if (primaryDomain && (primaryDomain.mxStatus === "none" || primaryDomain.mxStatus === "error")) {
      return {
        level: "L1" as const,
        label: "L1 · MX issue",
        description: "This domain did not pass MX check; fix the alias or DNS before generating addresses.",
      };
    }
    if (!selected) {
      return {
        level: "L1" as const,
        label: "L1 · No pattern",
        description: "Infer a pattern or set one manually.",
      };
    }
    return {
      level: "L2" as const,
      label: "L2 · Predictions only",
      description: `${candidateCounts.predicted + candidateCounts.uncertain} predicted · 0 verified anchors. Verify 1–2 addresses before trusting the rest.`,
    };
  })();
  return {
    canInfer: Boolean(org?.domain),
    ...(!org?.domain ? { reason: "missing_domain" as const } : {}),
    domain: org?.domain ?? null,
    domains,
    domainMismatches,
    patterns,
    selected,
    candidates,
    ladder,
    verifiedAnchorCount,
    automationEligibility: resolveEmailVerificationSettings().allowPredictedInAutomation,
    candidateCounts,
    evaluatedAt: patterns.length ? Math.max(...patterns.map((pattern) => pattern.evaluatedAt)) : null,
  };
}
