#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

const ID_PREFIXES = new Set(["spn", "clm", "src", "vs", "vp"]);
const BLOCKER_CLASSES = new Set(["hard", "claim"]);
const VOICE_SKIPPABLE_CLASSES = new Set(["voice", "heuristic", "aesthetic"]);
const TARGETED_SURFACES = new Set(["x/post", "x/thread", "linkedin/post", "linkedin/quote", "facebook/post"]);

function newId(prefix) {
  if (!ID_PREFIXES.has(prefix)) throw new Error(`Unsupported id prefix: ${prefix}`);
  return `${prefix}_${crypto.randomBytes(12).toString("base64url")}`;
}

// Mirrors SURFACE_HARD_LIMITS in src/lib/writing/variant-writing.ts. A DM is not a post.
const SURFACE_HARD_LIMITS = {
  "x/direct_message": 10_000,
  "linkedin/comment": 1_250,
  "linkedin/direct_message": 8_000,
  "facebook/comment": 8_000,
  "facebook/direct_message": 20_000,
};

function hardLimit(surface) {
  if (SURFACE_HARD_LIMITS[surface] !== undefined) return SURFACE_HARD_LIMITS[surface];
  if (surface.startsWith("x/")) return 280;
  if (surface.startsWith("linkedin/")) return 3_000;
  if (surface.startsWith("facebook/")) return 63_206;
  if (surface.startsWith("threads/")) return 500;
  if (surface.startsWith("instagram/")) return 2_200;
  if (surface.startsWith("tiktok/")) return 4_000;
  if (surface === "youtube/title") return 100;
  return 5_000;
}

// Mirrors src/lib/writing/connection-note.ts. A LinkedIn connection request's note is drafted on
// linkedin/direct_message under a connect goal; its one unit may be exactly empty ("no note").
// Every other unit needs text.
const CONNECTION_NOTE_SURFACE = "linkedin/direct_message";

function isEmptyConnectionNote(surface, relationshipGoal, texts) {
  return surface === CONNECTION_NOTE_SURFACE && relationshipGoal === "connect" &&
    texts.length === 1 && texts[0] === "";
}

function blankUnitIndexes(surface, relationshipGoal, texts) {
  if (isEmptyConnectionNote(surface, relationshipGoal, texts)) return [];
  return texts.flatMap((text, index) => (String(text).trim() === "" ? [index] : []));
}

function deriveHard(input) {
  const text = input.units.texts.join("\n");
  return {
    units: input.units.count,
    chars: input.units.chars,
    limit: input.limit,
    hashtags: (text.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length,
    links: (text.match(/https?:\/\/\S+/g) ?? []).length,
    mediaCount: input.media?.assetIds?.length ?? 0,
  };
}

function measure(surface, input) {
  const texts = Array.isArray(input?.texts) ? input.texts : [];
  const units = { texts, count: texts.length, chars: texts.map((text) => text.length) };
  const limit = hardLimit(surface);
  const hard = deriveHard({ units, media: input?.media, limit });
  const violations = [];
  units.chars.forEach((chars, index) => {
    if (chars > limit) violations.push({ reason: "unit_over_limit", unit: index + 1 });
  });
  if ((surface === "x/thread" || surface === "threads/thread") && units.count < 2) {
    violations.push({ reason: "thread_units" });
  } else if (surface !== "x/thread" && surface !== "threads/thread" && units.count !== 1) {
    violations.push({ reason: "thread_units" });
  }
  for (const index of blankUnitIndexes(surface, input?.relationshipGoal, texts)) {
    violations.push({ reason: "unit_blank", unit: index + 1 });
  }
  return { units, hard, violations };
}

function findingApplies(finding) { return !finding.skippedForVoice || !VOICE_SKIPPABLE_CLASSES.has(finding.class); }

function deriveVerdict(audit, spine) {
  const claimById = new Map((spine?.claims ?? []).map((claim) => [claim.id, claim]));
  const blocker = (audit.findings ?? []).some(
    (finding) => finding.severity === "blocker" && findingApplies(finding),
  ) ||
    (audit.claims?.invented?.length ?? 0) > 0 ||
    (audit.claims?.altered ?? []).some((id) => claimById.get(id)?.verbatimRequired) ||
    (audit.claims?.privateIncluded ?? []).some(
      (id) => claimById.get(id)?.includeInOutput === false,
    ) ||
    Boolean(audit.hard?.chars?.some((chars) => chars > audit.hard.limit));
  if (blocker) return "block";
  return audit.voice?.status === "rules_first" ||
    (audit.findings ?? []).some(
      (finding) => finding.severity === "warning" && findingApplies(finding),
    ) ||
    (audit.claims?.missing?.length ?? 0) > 0 ||
    (audit.claims?.altered?.length ?? 0) > 0
    ? "warn"
    : "pass";
}

// The audit's claim block from the spine and the claim map. Only two parts are a judgement: which
// used claims were altered in meaning, and which spans were invented. A claim outside proofClaimIds is never
// missing, and neither is a private one that nobody approved for output.
function deriveClaims(spine, claimMap, judged) {
  const altered = Array.isArray(judged?.altered) ? judged.altered : [];
  const invented = Array.isArray(judged?.invented) ? judged.invented : [];
  const claims = spine?.claims ?? [];
  const byId = new Map(claims.map((claim) => [claim.id, claim]));
  const entries = Array.isArray(claimMap) ? claimMap : [];
  const present = new Set(
    entries.filter((entry) => entry.present && byId.has(entry.claimId)).map((entry) => entry.claimId),
  );
  const changed = new Set(altered.filter((id) => present.has(id)));
  for (const entry of entries) {
    if (present.has(entry.claimId) && entry.present && entry.verbatim === false &&
        byId.get(entry.claimId).verbatimRequired) changed.add(entry.claimId);
  }
  const isUsable = (claim) => claim.sensitivity !== "private" || claim.includeInOutput === true;
  return {
    total: claims.length,
    preserved: present.size - changed.size,
    altered: [...changed],
    missing: [...new Set(spine?.message?.proofClaimIds ?? [])].filter(
      (id) => byId.has(id) && !present.has(id) && isUsable(byId.get(id)),
    ),
    invented,
    privateIncluded: [...present].filter((id) => byId.get(id).sensitivity === "private"),
  };
}

// `verbatim: false` only says that the wording differs. Whether the meaning does too is for the agent
// to say, so the helper asks for it.
function unjudgedClaims(spine, claimMap, altered, reworded) {
  const required = new Set((spine?.claims ?? []).filter((claim) => claim.verbatimRequired).map((claim) => claim.id));
  const ids = [...new Set(
    claimMap.filter((entry) => entry.present && entry.verbatim === false).map((entry) => entry.claimId),
  )];
  return {
    unnamed: ids.filter((id) => !altered.includes(id) && !reworded.includes(id)),
    mustStayVerbatim: reworded.filter((id) => required.has(id)),
    both: reworded.filter((id) => altered.includes(id)),
  };
}

function comparable(text) { return String(text ?? "").normalize("NFC").replace(/\s+/g, " ").trim(); }

// Whether a text holds another one as whole words and whole numbers: "340 customers" isn't in
// "1340 customers", "1,340 customers" or "1 340 customers". Signals has the same function in
// src/lib/writing/fact-use.ts; one test runs both.
function holdsText(within, text) {
  const all = comparable(within);
  const part = comparable(text);
  if (!part) return false;
  const isGroup = /(?:^|[^\p{L}\p{N}])\p{N}{1,3}$/u;
  for (let at = all.indexOf(part); at >= 0; at = all.indexOf(part, at + 1)) {
    const before = all.slice(0, at);
    const after = all.slice(at + part.length);
    const startsInside = (/[\p{L}\p{M}\p{N}]$/u.test(before) && /^[\p{L}\p{M}\p{N}]/u.test(part))
      || (/\p{N}[.,'’]$/u.test(before) && /^\p{N}/u.test(part))
      || (before.endsWith(" ") && isGroup.test(before.slice(0, -1)) && /^\p{N}{3}(?!\p{N})/u.test(part));
    const endsInside = (/[\p{L}\p{M}\p{N}]$/u.test(part) && /^[\p{L}\p{M}\p{N}]/u.test(after))
      || (/\p{N}$/u.test(part) && /^[.,'’]\p{N}/u.test(after))
      || (isGroup.test(part) && /^ \p{N}{3}(?!\p{N})/u.test(after));
    if (!startsInside && !endsInside) return true;
  }
  return false;
}

// Claims whose exact words are in the draft, although the claim map doesn't mark them as used.
function unmarkedClaims(spine, claimMap, texts) {
  const used = new Set((claimMap ?? []).filter((entry) => entry.present).map((entry) => entry.claimId));
  return (spine?.claims ?? []).filter((claim) => !used.has(claim.id) && texts.some((text) => holdsText(text, claim.text)))
    .map((claim) => claim.id);
}

// An entry of `message.selection` that names no claim or source of the spine. Signals then hides every
// reason of a judgement, because nobody can tell whose text the entry repeats. A view shows it without an ID.
function unknownSelection(spine) {
  const claims = new Map((spine?.claims ?? []).map((claim) => [claim.id, claim.sourceId]));
  const sources = new Set((spine?.sources ?? []).map((source) => source.id));
  const selection = spine?.message?.selection;
  return (Array.isArray(selection) ? selection : []).flatMap((entry, index) => {
    const claimId = entry?.claimId ?? undefined;
    const sourceId = entry?.sourceId ?? undefined;
    const known = claimId !== undefined
      ? claims.has(claimId) && (sourceId === undefined || sourceId === claims.get(claimId))
      : sources.has(sourceId);
    return known ? [] : [{ reason: "selection_entry_unknown", path: ["message", "selection", index] }];
  });
}

// Texts of the launch that `get_writing_context` left out: `<field>: null` with `<field>Redacted: true`.
function hiddenTexts(value, at = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([field, inner]) => {
    const text = field.endsWith("Redacted") ? field.slice(0, -"Redacted".length) : "";
    return text && inner === true && value[text] === null ? [[...at, text].join(".")] : hiddenTexts(inner, [...at, field]);
  });
}

function isFromSkill(audit, minMinor) {
  const [major, minor] = String(audit.auditor?.skillVersion ?? "").split(".").map(Number);
  return major > 1 || (major === 1 && minor >= minMinor);
}

// The claim block of an audit by an earlier skill was written by hand. It stays accepted.
function hasComputedClaims(audit) { return isFromSkill(audit, 3); }

// The agent's own view of the text (core/judgement.md). It stands next to the audit and changes neither
// verdict, risk nor approval. Mirrors src/lib/writing/text-judgement.ts; one test compares both.
const JUDGED_POINTS = ["reader", "aim", "facts", "tone", "length", "repetition", "ask", "voice"];
const JUDGEMENT_MARKS = ["good", "could_be_better", "not_sure"];
const TEXT_PURPOSES = ["greeting", "question", "information", "proposal", "other"];
const LENGTH_GUIDES = {
  direct_message: { greeting: 300, question: 400, information: 800, proposal: 700 },
  comment: { greeting: 200, question: 300, information: 600, proposal: 400 },
  reply: { greeting: 200 },
};
const CONNECTION_NOTE_GUIDE = 200;

function lengthGuide({ surface, purpose, relationshipGoal }) {
  if (surface === CONNECTION_NOTE_SURFACE && relationshipGoal === "connect") {
    return { for: "connection_note", characters: CONNECTION_NOTE_GUIDE };
  }
  const characters = LENGTH_GUIDES[String(surface).split("/")[1]]?.[purpose];
  return characters ? { for: purpose, characters } : null;
}

function writingTexts(writing) {
  return Array.isArray(writing?.units?.texts) ? writing.units.texts.map(String) : [];
}

function judgedFingerprint(writing) {
  const ask = writing.intent?.ask;
  return crypto.createHash("sha256").update(JSON.stringify([
    writing.surface ?? null,
    writingTexts(writing),
    writing.targetId ?? null,
    writing.spine?.hash ?? null,
    writing.personality?.bindingId ?? null,
    writing.intent?.recipient?.contactId ?? null,
    writing.intent?.goal?.id ?? null,
    ask?.relation ?? null,
    typeof ask?.statement === "string" ? comparable(ask.statement) : null,
  ])).digest("hex");
}

function repeatsText(within, text) {
  const part = comparable(text);
  if (!part) return false;
  const pieces = comparable(within).split(part);
  let times = 0;
  for (let at = 0; at + 1 < pieces.length; at += 1) {
    if (holdsText(`${pieces[at].slice(-12)}${part}${pieces[at + 1].slice(0, 12)}`, part)) times += 1;
  }
  return times > 1;
}

// What can be counted before the agent judges. None of it is a mark.
function countText(writing, spine, purpose) {
  const texts = writingTexts(writing);
  const claims = spine?.claims ?? [];
  const needed = new Set(spine?.message?.proofClaimIds ?? []);
  const used = new Set((writing.claimMap ?? []).filter((entry) => entry.present).map((entry) => entry.claimId));
  return {
    characters: texts.reduce((sum, text) => sum + text.length, 0),
    lengthGuide: lengthGuide({ surface: writing.surface, purpose, relationshipGoal: writing.intent?.goal?.id }),
    repeated: claims.filter((claim) => typeof claim.text === "string" && claim.kind !== "name" && repeatsText(texts.join("\n"), claim.text))
      .map((claim) => claim.id),
    usedBeyondNeeded: claims.filter((claim) => used.has(claim.id) && !needed.has(claim.id)).map((claim) => claim.id),
  };
}

function hasText(value) { return typeof value === "string" && value.trim() !== ""; }

// `voiceText` is the text of VOICE.md, or null when the workspace has none.
function buildJudgement(writing, points, { purpose, voiceText, at }) {
  if (writingTexts(writing).every((text) => !hasText(text))) throw new Error("The draft has no text to judge. Leave textJudgement out.");
  if (!TEXT_PURPOSES.includes(purpose)) throw new Error(`--purpose must be one of ${TEXT_PURPOSES.join(", ")}`);
  const given = points && typeof points === "object" && !Array.isArray(points) ? points : {};
  const unknown = Object.keys(given).filter((point) => !JUDGED_POINTS.includes(point));
  if (unknown.length) throw new Error(`Unknown points: ${unknown.join(", ")}. Use ${JUDGED_POINTS.join(", ")}`);
  const hasVoice = hasText(voiceText);
  if (!hasVoice && given.voice) throw new Error("There is no VOICE.md with text in it, so leave out the point voice");
  const expected = JUDGED_POINTS.filter((point) => point !== "voice" || hasVoice);
  const missing = expected.filter((point) => !given[point]);
  if (missing.length) throw new Error(`Judge every point; missing: ${missing.join(", ")}. Use not_sure where you can't tell`);
  const judged = Object.fromEntries(expected.map((point) => {
    const { mark, reason } = given[point];
    if (!JUDGEMENT_MARKS.includes(mark)) throw new Error(`${point}: mark must be one of ${JUDGEMENT_MARKS.join(", ")}`);
    if (mark !== "good" && !hasText(reason)) throw new Error(`${point}: ${mark} needs a reason`);
    return [point, { mark, ...(hasText(reason) ? { reason: reason.trim() } : {}) }];
  }));
  return {
    schemaVersion: 1,
    judgedAt: at,
    of: judgedFingerprint(writing),
    purpose,
    voiceFile: hasVoice ? "read" : "none",
    points: judged,
  };
}

// Only notes: a missing or old judgement never holds a draft up.
function judgementNote(writing) {
  if (writingTexts(writing).every((text) => !hasText(text))) return [];
  const judgement = writing.textJudgement;
  if (judgement === undefined || judgement === null) {
    return writing.audit && isFromSkill(writing.audit, 4) ? [{ reason: "text_not_judged" }] : [];
  }
  if (typeof judgement.of !== "string" || !judgement.points) return [{ reason: "text_judgement_unreadable" }];
  return judgement.of === judgedFingerprint(writing) ? [] : [{ reason: "text_judgement_of_another_draft" }];
}

function sameClaims(left, right) {
  const ids = (value) => JSON.stringify([...(value ?? [])].sort());
  return left?.total === right.total && left?.preserved === right.preserved &&
    ["altered", "missing", "privateIncluded"].every((key) => ids(left?.[key]) === ids(right[key]));
}

function readSpine(payload) { return payload?.spine ?? payload?.metadata?.writing?.spine ?? payload; }

function sameHard(left, right) {
  return ["units", "limit", "hashtags", "links", "mediaCount"].every(
    (key) => left?.[key] === right?.[key],
  ) && JSON.stringify(left?.chars) === JSON.stringify(right?.chars);
}

function expectedVoiceStatus(writing) {
  if (writing.voicePrecedence === "rules_first") return "rules_first";
  return writing.voiceProfile ? "applied" : "none";
}

function exactSurfaceUnits(surface, count) {
  return surface === "x/thread" || surface === "threads/thread" ? count >= 2 : count === 1;
}

// Mirrors the objective/ask rules in assertWritingIntentAuthority
// (src/lib/writing/writing-intent-authority.ts) and the ask checks in validateCrossDocuments
// (src/lib/writing/variant-writing.ts). The composition comes from the launch file, so the
// objective rules run only when that file carries `composition` (get_writing_context
// `launch.writing` does); the spine checks always run.
function precheckObjectiveAndAsk(intent, composition, spineIds, problem) {
  const intentPath = ["metadata", "writing", "intent"];
  const ask = intent?.ask ?? null;
  if (intent && composition && typeof composition === "object") {
    const objective = composition.objective ?? null;
    if (!objective) {
      if (intent.objective) problem("objective_ref_not_permitted", [...intentPath, "objective"]);
    } else if (!intent.objective) {
      problem("objective_ref_missing", [...intentPath, "objective"]);
    } else if (intent.objective.objectiveId !== objective.objectiveId || intent.objective.hash !== objective.hash) {
      problem("objective_ref_mismatch", [...intentPath, "objective"]);
    } else if (!ask) {
      problem("ask_missing", [...intentPath, "ask"]);
    } else {
      const relationshipOnly = objective.kind === "relationship_only";
      const unknowns = Array.isArray(objective.parsed?.unknowns) ? objective.parsed.unknowns.length : 0;
      if (relationshipOnly !== (ask.relation === "relationship_only")) {
        problem("ask_relation_invalid", [...intentPath, "ask", "relation"]);
      } else if (ask.relation === "tests" && !(Number.isInteger(ask.testsUncertainty) &&
          ask.testsUncertainty >= 1 && ask.testsUncertainty <= unknowns)) {
        problem("ask_relation_invalid", [...intentPath, "ask", "testsUncertainty"]);
      } else if (ask.relation === "defers" && !(typeof ask.deferReason === "string" && ask.deferReason.trim())) {
        problem("ask_relation_invalid", [...intentPath, "ask", "deferReason"]);
      }
    }
  }
  if (ask?.customerPain?.status === "evidenced") {
    (ask.customerPain.claimIds ?? []).forEach((claimId, index) => {
      if (!spineIds.claimIds.has(claimId)) {
        problem("ask_claim_unknown", [...intentPath, "ask", "customerPain", "claimIds", index]);
      }
    });
  }
  (ask?.evidenceSourceIds ?? []).forEach((sourceId, index) => {
    if (!spineIds.sourceIds.has(sourceId)) {
      problem("ask_source_unknown", [...intentPath, "ask", "evidenceSourceIds", index]);
    }
  });
}

function precheck(payload, spinePayload, launchPayload) {
  const input = payload?.input ?? payload;
  const writing = input?.metadata?.writing;
  const generation = input?.generationMetadata;
  const spine = readSpine(spinePayload);
  const launch = launchPayload?.input?.metadata?.writing
    ?? launchPayload?.metadata?.writing
    ?? launchPayload?.launch?.writing
    ?? launchPayload;
  const problems = [];
  const problem = (reason, path = []) => problems.push({ reason, path });

  if (!writing || !spine) return { ok: false, problems: [{ reason: "writing_required", path: ["metadata", "writing"] }] };
  if (writing.spine?.id !== spine.id || writing.spine?.hash !== spine.hash) {
    problem("spine_mismatch", ["metadata", "writing", "spine"]);
  }
  if (!writing.surface?.startsWith(`${writing.platform}/`)) problem("surface_platform_mismatch");
  if (!exactSurfaceUnits(writing.surface, writing.units?.count)) {
    problem("thread_units", ["metadata", "writing", "units"]);
  }
  if (input.body !== writing.units?.texts?.[0]) problem("body_units_mismatch", ["body"]);

  const measured = measure(writing.surface, {
    texts: writing.units?.texts ?? [],
    media: writing.media,
    relationshipGoal: writing.intent?.goal?.id,
  });
  if (measured.violations.some((violation) => violation.reason === "unit_blank")) {
    problem("unit_blank", ["metadata", "writing", "units", "texts"]);
  }
  if (writing.units?.count !== measured.units.count ||
      JSON.stringify(writing.units?.chars) !== JSON.stringify(measured.units.chars)) {
    problem("audit_hard_mismatch", ["metadata", "writing", "units"]);
  }

  const claimIds = new Set((spine.claims ?? []).map((claim) => claim.id));
  (writing.claimMap ?? []).forEach((claim, index) => {
    if (!claimIds.has(claim.claimId)) {
      problem("claim_unknown", ["metadata", "writing", "claimMap", index, "claimId"]);
    }
  });
  const sourceIds = new Set((spine.sources ?? []).map((source) => source.id));
  (writing.lineage?.sourceIds ?? []).forEach((sourceId, index) => {
    if (!sourceIds.has(sourceId)) {
      problem("lineage_source_unknown", ["metadata", "writing", "lineage", "sourceIds", index]);
    }
  });
  if (writing.surface === "linkedin/quote") {
    // Mirrors src/lib/writing/repost-source.ts; whether the address is a LinkedIn post stays with the server.
    const { sourceId, url, author, opening, ...unknown } = writing.repostOf ?? {};
    const length = (value) => value.replace(/\s+/g, " ").trim().length;
    const path = ["metadata", "writing", "repostOf"];
    if (![sourceId, author].every((value) => typeof value === "string" && value.trim()) ||
        length(author) > 200 || typeof opening !== "string" || length(opening) > 200 ||
        (url !== undefined && (typeof url !== "string" || !url)) || Object.keys(unknown).length > 0) {
      problem("repost_source_required", path);
    } else if (!sourceIds.has(sourceId)) {
      problem("repost_source_unknown", [...path, "sourceId"]);
    } else if (!writing.lineage?.sourceIds?.includes(sourceId)) {
      problem("repost_source_not_in_lineage", ["metadata", "writing", "lineage", "sourceIds"]);
    }
    if (writing.media?.assetIds?.length) problem("repost_media_unsupported", ["metadata", "writing", "media"]);
  }
  if (launch?.voiceProfile && !writing.voiceProfile) {
    problem("voice_profile_required", ["metadata", "writing", "voiceProfile"]);
  }
  precheckObjectiveAndAsk(writing.intent, launch?.composition, { claimIds, sourceIds }, problem);

  if (Object.hasOwn(writing, "personality")) {
    const selector = writing.personality;
    const keys = selector && typeof selector === "object" && !Array.isArray(selector)
      ? Object.keys(selector)
      : [];
    if (keys.length !== 1 || keys[0] !== "bindingId" ||
        typeof selector?.bindingId !== "string" ||
        !/^pb_[A-Za-z0-9_-]{6,}$/.test(selector.bindingId)) {
      problem("personality_selector_invalid", ["metadata", "writing", "personality"]);
    }
  }

  const audit = writing.audit;
  if (audit) {
    if (Object.hasOwn(audit, "personality")) {
      problem("audit_personality_forbidden", ["metadata", "writing", "audit", "personality"]);
    }
    if (!sameHard(audit.hard, measured.hard)) {
      problem("audit_hard_mismatch", ["metadata", "writing", "audit", "hard"]);
    }
    if (audit.overlay?.id !== writing.overlay?.id || audit.overlay?.version !== writing.overlay?.version ||
        audit.core?.version !== writing.core?.version) {
      problem("audit_overlay_mismatch", ["metadata", "writing", "audit"]);
    }
    if (audit.voice?.status !== expectedVoiceStatus(writing)) {
      problem("audit_voice_mismatch", ["metadata", "writing", "audit", "voice", "status"]);
    }
    for (const [index, finding] of (audit.findings ?? []).entries()) {
      const encodedClass = finding.code?.split("/").at(-2);
      if (encodedClass !== finding.class ||
          (finding.severity === "blocker" && !BLOCKER_CLASSES.has(finding.class))) {
        problem("audit_severity_class", ["metadata", "writing", "audit", "findings", index]);
      }
      if (finding.skippedForVoice && BLOCKER_CLASSES.has(finding.class)) {
        problem("audit_voice_skip_class", ["metadata", "writing", "audit", "findings", index]);
      }
    }
    // Stricter than the server, which takes the block as it is sent. A connection request without a
    // note states nothing, so it is audited without claims.
    const hasNoNote = isEmptyConnectionNote(writing.surface, writing.intent?.goal?.id, writing.units?.texts ?? []);
    if (hasComputedClaims(audit) && !sameClaims(audit.claims, deriveClaims(hasNoNote ? null : spine, writing.claimMap, audit.claims))) {
      problem("audit_claims_mismatch", ["metadata", "writing", "audit", "claims"]);
    }
    if (audit.verdict !== deriveVerdict(audit, spine)) {
      problem("audit_verdict_mismatch", ["metadata", "writing", "audit", "verdict"]);
    }
  }

  const formulaVersion = Number(/@([1-9][0-9]*)$/.exec(writing.formulaId ?? "")?.[1]);
  if (!formulaVersion || formulaVersion !== writing.overlay?.version) {
    problem("formula_version_mismatch", ["metadata", "writing", "formulaId"]);
  }
  if (!generation?.requestHash) problem("request_hash_missing", ["generationMetadata", "requestHash"]);
  if (TARGETED_SURFACES.has(writing.surface) && !writing.targetId) {
    problem("target_required_for_publish_surface", ["metadata", "writing", "targetId"]);
  }
  const notes = [
    ...unmarkedClaims(spine, writing.claimMap, writing.units?.texts ?? [])
      .map((claimId) => ({ reason: "claim_text_not_marked_as_used", claimId })),
    ...judgementNote(writing),
    ...unknownSelection(spine),
    ...hiddenTexts({ message: spine.message, audience: spine.audience }).map((text) => ({ reason: "launch_text_hidden", text })),
  ];
  return { ok: problems.length === 0, problems, ...(notes.length ? { notes } : {}) };
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }

function option(args, name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; }

function options(args, name) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name) values.push(args[index + 1]);
  }
  return values;
}

function usage() {
  return [
    "writing-cli.cjs id <spn|clm|src|vs|vp>",
    "writing-cli.cjs measure --surface <surface> [--relationship-goal <goal>] (--units <file> | --text <text> [...])",
    "writing-cli.cjs claims --spine <file> --claim-map <file> [--altered <claim id> ...] [--reworded <claim id> ...]",
    "writing-cli.cjs verdict --audit <file> --spine <file>",
    "writing-cli.cjs count --variant <file> --spine <file> [--purpose <greeting|question|information|proposal|other>]",
    "writing-cli.cjs judgement --variant <file> --points <file> --purpose <purpose> (--voice-file <VOICE.md> | --no-voice-file)",
    "writing-cli.cjs precheck --variant <file> --spine <file> [--launch <file>]",
  ].join("\n");
}

function main(argv) {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "help") {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (command === "id") {
    process.stdout.write(`${JSON.stringify(newId(args[0]))}\n`);
    return 0;
  }
  if (command === "measure") {
    const surface = option(args, "--surface");
    if (!surface) throw new Error("--surface is required");
    const unitsFile = option(args, "--units");
    const source = unitsFile ? readJson(unitsFile) : { texts: options(args, "--text") };
    const relationshipGoal = option(args, "--relationship-goal");
    if (relationshipGoal) source.relationshipGoal = relationshipGoal;
    process.stdout.write(`${JSON.stringify(measure(surface, source))}\n`);
    return 0;
  }
  if (command === "claims") {
    const spineFile = option(args, "--spine");
    const claimMapFile = option(args, "--claim-map");
    if (!spineFile || !claimMapFile) throw new Error("--spine and --claim-map are required");
    const claimMap = readJson(claimMapFile);
    if (!Array.isArray(claimMap)) throw new Error("--claim-map must hold the claimMap array");
    const spine = readSpine(readJson(spineFile));
    const altered = options(args, "--altered");
    const reworded = options(args, "--reworded");
    const claims = deriveClaims(spine, claimMap, { altered });
    const used = new Set(claimMap.filter((entry) => entry.present).map((entry) => entry.claimId));
    const unused = [...altered, ...reworded].filter((id) => !used.has(id));
    if (unused.length) throw new Error(`--altered or --reworded names a claim that the draft doesn't use: ${unused.join(", ")}`);
    const { unnamed, mustStayVerbatim, both } = unjudgedClaims(spine, claimMap, altered, reworded);
    if (both.length) throw new Error(`Name each claim under --altered or --reworded, not both: ${both.join(", ")}`);
    if (mustStayVerbatim.length) throw new Error(`These claims must keep their exact words, so other words alter them; name them under --altered: ${mustStayVerbatim.join(", ")}`);
    if (unnamed.length) throw new Error(`These claims have other words in the draft (verbatim: false). Name each one under --altered if its meaning changed, or under --reworded if it didn't: ${unnamed.join(", ")}`);
    process.stdout.write(`${JSON.stringify(claims)}\n`);
    return 0;
  }
  if (command === "verdict") {
    const auditFile = option(args, "--audit");
    const spineFile = option(args, "--spine");
    if (!auditFile || !spineFile) throw new Error("--audit and --spine are required");
    const audit = readJson(auditFile);
    const spine = readJson(spineFile);
    const verdict = deriveVerdict(audit, spine);
    process.stdout.write(`${JSON.stringify({ verdict, reasons: [] })}\n`);
    return 0;
  }
  if (command === "count" || command === "judgement") {
    const variantFile = option(args, "--variant");
    const spineFile = option(args, "--spine");
    if (!variantFile) throw new Error("--variant is required");
    const payload = readJson(variantFile);
    const writing = (payload?.input ?? payload)?.metadata?.writing;
    if (!writing) throw new Error("--variant must hold the upsert_variant input with metadata.writing");
    const purpose = option(args, "--purpose");
    if (command === "count") {
      if (!spineFile) throw new Error("--spine is required");
      if (purpose && !TEXT_PURPOSES.includes(purpose)) throw new Error(`--purpose must be one of ${TEXT_PURPOSES.join(", ")}`);
      process.stdout.write(`${JSON.stringify(countText(writing, readSpine(readJson(spineFile)), purpose))}\n`);
      return 0;
    }
    const pointsFile = option(args, "--points");
    if (!pointsFile) throw new Error("--points is required");
    const voiceFile = option(args, "--voice-file");
    if (Boolean(voiceFile) === args.includes("--no-voice-file")) throw new Error("Give either --voice-file <VOICE.md> or --no-voice-file");
    const judgement = buildJudgement(writing, readJson(pointsFile), {
      purpose,
      voiceText: voiceFile ? fs.readFileSync(voiceFile, "utf8") : null,
      at: Math.floor(Date.now() / 1000),
    });
    process.stdout.write(`${JSON.stringify(judgement)}\n`);
    return 0;
  }
  if (command === "precheck") {
    const variantFile = option(args, "--variant");
    const spineFile = option(args, "--spine");
    if (!variantFile || !spineFile) throw new Error("--variant and --spine are required");
    const result = precheck(
      readJson(variantFile),
      readJson(spineFile),
      option(args, "--launch") ? readJson(option(args, "--launch")) : undefined,
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.ok ? 0 : 1;
  }
  throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  newId, hardLimit, measure, holdsText, deriveClaims, deriveVerdict, precheck,
  lengthGuide, judgedFingerprint, repeatsText, countText, buildJudgement,
};
