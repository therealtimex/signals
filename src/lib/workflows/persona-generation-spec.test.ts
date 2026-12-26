/**
 * The checks of specs/persona-generation-workflow.md §12 that cross module boundaries, run through
 * the real evidence, generation, persistence and tool code with a faked RealTimeX host (#67).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { POST as generatePersonaRoute } from "@/app/api/contacts/[id]/generate-persona/route";
import { POST as invokeToolRoute } from "@/app/api/agent-tools/invoke/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact, updateContact } from "@/lib/db/queries/contacts";
import { assembleEmbedText } from "@/lib/db/queries/embeddings";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { logInteraction } from "@/lib/db/queries/interactions";
import { upsertLaunch } from "@/lib/db/queries/launches";
import { ensureNicheByName, upsertNiche } from "@/lib/db/queries/niches";
import { createOrg } from "@/lib/db/queries/orgs";
import { assemblePersonaEvidence, renderPersonaEvidencePrompt } from "@/lib/db/queries/persona-evidence";
import { upsertPersona } from "@/lib/db/queries/personas";
import { createAndStartSimulationRun } from "@/lib/db/queries/simulations";
import { upsertVariant } from "@/lib/db/queries/variants";
import {
  contactChannels,
  contactEmployments,
  contactIdentities,
  contactPersonas,
  contacts,
  contentItems,
  contentPosts,
  embeddings,
  graphEdges,
  interactions,
  niches,
  orgs,
  platformAccounts,
  simulationAgents,
  workflowRuns,
} from "@/lib/db/schema";
import { truncateEmbedText } from "@/lib/embeddings/vector-utils";
import { PERSONA_PROMPT_VERSION } from "@/lib/persona/synthesis";
import { NAME_NOT_KNOWN } from "@/lib/privacy/contact-labels";
import { sha256EmbedText } from "@/lib/rtx/llm";
import { generatePersona } from "@/lib/workflows/generate-persona";
import { assertNoPrivacySentinels, PRIVACY_SENTINELS } from "@/test/privacy-sentinels";
import { resetCoreTables } from "@/test/db";
import { assertNoAddress, importTakeoutContact } from "@/test/takeout-contact";

const RTX_ENV = { RTX_APP_ID: "app-1", SERVER_URL: "http://127.0.0.1:3001" };

/** The golden model output: every field of the output contract (§4.2). */
const GOLDEN = {
  archetype: "Developer Tools Founder",
  tone: "Direct and practical",
  summary: "Builds developer tools in public and shares what each release taught them.",
  description: "Posts release notes with the trade-offs behind them, and answers questions in the replies.",
  interests: ["developer tools", "open source"],
  conversionTriggers: ["a working demo", "a public changelog"],
  engagementFormats: ["short threads", "code samples"],
  confidence: 0.75,
};

type ChatMessage = { role: string; content: string };
type FakeResponse = { status: number; body: unknown };

const chatText = (content: string): FakeResponse => ({
  status: 200,
  body: {
    success: true,
    response: { content, provider: "openai", model: "gpt-4o", metrics: { prompt_tokens: 120, completion_tokens: 60 } },
  },
});
const golden = (override: object = {}) => chatText(JSON.stringify({ ...GOLDEN, ...override }));
const EMBEDDED: FakeResponse = {
  status: 200,
  body: { success: true, embeddings: [[0.01, 0.02, 0.03, 0.04]], provider: "openai", model: "text-embedding-3-small", dimensions: 4 },
};

/** A RealTimeX host that answers chat requests in order (the last answer repeats) and records every request. */
function fakeHost(chat: FakeResponse[], embed: FakeResponse = EMBEDDED) {
  const chatRequests: ChatMessage[][] = [];
  const bodies: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    bodies.push(body);
    if (String(url).endsWith("/sdk/llm/embed")) return Response.json(embed.body, { status: embed.status });
    if (!String(url).endsWith("/sdk/llm/chat")) throw new Error(`unexpected request: ${String(url)}`);
    chatRequests.push((JSON.parse(body) as { messages: ChatMessage[] }).messages);
    const answer = chat[Math.min(chatRequests.length, chat.length) - 1]!;
    return Response.json(answer.body, { status: answer.status });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, chatRequests, bodies };
}

/** The tools and the route read the host from the process, so tests of them fake it there. */
function installHost(host: ReturnType<typeof fakeHost>) {
  for (const [name, value] of Object.entries(RTX_ENV)) vi.stubEnv(name, value);
  vi.stubGlobal("fetch", host.fetchImpl);
}

function publishPost(contactId: string, body: string, publishedAt = 1_790_000_000) {
  const accountId = nanoid();
  db.insert(platformAccounts).values({ id: accountId, platform: "x", displayName: "@brand", authType: "oauth" }).run();
  const id = nanoid();
  db.insert(contentItems).values({ id, contactId, contentType: "post", body, status: "published" }).run();
  db.insert(contentPosts)
    .values({ id: nanoid(), contentItemId: id, platformAccountId: accountId, publishedAt, status: "published" })
    .run();
  return id;
}

function seedContact(name = "Robin Sample") {
  const contact = createContact({ name });
  const identity = createIdentity({
    contactId: contact.id,
    platform: "x",
    platformUserId: nanoid(),
    platformHandle: "robin-sample",
    isActive: 1,
  });
  return { contact, identity };
}

function nicheEdges(contactId: string) {
  return db
    .select({ name: niches.name, scope: graphEdges.scope, source: graphEdges.source })
    .from(graphEdges)
    .innerJoin(niches, eq(graphEdges.dstId, niches.id))
    .where(and(eq(graphEdges.edgeType, "belongs_to_niche"), eq(graphEdges.srcId, contactId)))
    .all();
}

const personaRow = (id: string) => db.select().from(contactPersonas).where(eq(contactPersonas.id, id)).get();

describe("persona generation spec §12", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("§12.1 privacy", () => {
    /** The import stores addresses in lower case, which the sentinel scan alone would miss. */
    function assertNothingPrivate(payload: unknown) {
      assertNoPrivacySentinels(payload);
      assertNoAddress(payload, PRIVACY_SENTINELS.email);
    }

    /** Puts every sentinel in a private place of a contact that also has shared evidence of each kind. */
    function seedPrivateContact() {
      // The import stores the email address as the Google account's handle too.
      const contact = importTakeoutContact(PRIVACY_SENTINELS.email, "Robin Sample");
      updateContact(contact.id, {
        phone: PRIVACY_SENTINELS.phone,
        tags: JSON.stringify([PRIVACY_SENTINELS.tags]),
        metadata: JSON.stringify({ note: PRIVACY_SENTINELS.propertiesPrivate }),
      });
      createIdentity({
        contactId: contact.id,
        platform: "x",
        platformUserId: nanoid(),
        platformHandle: "robin-sample",
        platformData: JSON.stringify({ raw: PRIVACY_SENTINELS.platformData }),
        syncErrors: PRIVACY_SENTINELS.syncErrors,
        isActive: 1,
      });

      publishPost(contact.id, "Public release notes");
      for (const contentType of ["dm", "email"] as const) {
        const id = publishPost(contact.id, PRIVACY_SENTINELS.propertiesPrivate);
        db.update(contentItems).set({ contentType }).where(eq(contentItems.id, id)).run();
      }

      logInteraction({ contactId: contact.id, interactionType: "like", scope: "shared", summary: "Liked the launch post" });
      logInteraction({
        contactId: contact.id,
        interactionType: "note",
        scope: "local_only",
        summary: PRIVACY_SENTINELS.interactionSummary,
      });

      const employer = createOrg({ name: "Visible Corp", source: "test" });
      createContactEmployment({ contactId: contact.id, orgId: employer.id, title: "Founder", isCurrent: true, startedAt: 100, source: "test" });
      const privateOrgId = nanoid();
      db.insert(orgs)
        .values({ id: privateOrgId, name: PRIVACY_SENTINELS.privateEmployer, scope: "local_only", source: "test" })
        .run();
      createContactEmployment({
        contactId: contact.id,
        orgId: privateOrgId,
        title: PRIVACY_SENTINELS.privateEmploymentTitle,
        scope: "local_only",
        isCurrent: true,
        startedAt: 200,
        source: "test",
      });

      const link = { srcType: "contact", srcId: contact.id, dstType: "niche", edgeType: "belongs_to_niche" } as const;
      const sharedNiche = upsertNiche({ name: "Tooling", nicheType: "interest", scope: "shared" });
      const propertiesPrivate = JSON.stringify({ note: PRIVACY_SENTINELS.propertiesPrivate });
      upsertGraphEdge({ ...link, dstId: sharedNiche.id, scope: "shared", source: "manual", propertiesPrivate });
      const privateNiche = upsertNiche({ name: PRIVACY_SENTINELS.propertiesPrivate, nicheType: "interest", scope: "local_only" });
      upsertGraphEdge({ ...link, dstId: privateNiche.id, scope: "shared", source: "manual" });
      const secretMembership = upsertNiche({ name: `${PRIVACY_SENTINELS.propertiesPrivate} club`, nicheType: "interest", scope: "shared" });
      upsertGraphEdge({ ...link, dstId: secretMembership.id, scope: "local_only", source: "manual" });

      // An active private persona set by hand would refuse generation (§5.1), so it is in the history.
      upsertPersona({ contactId: contact.id, archetype: PRIVACY_SENTINELS.personaArchetype, scope: "local_only" });
      upsertPersona({ contactId: contact.id, archetype: "Founder", scope: "shared" });
      return contact;
    }

    it("§10.6 invariant: no private byte reaches the evidence, the prompt, the persona, its niche edges, its embedding or the tool outputs", async () => {
      const contact = seedPrivateContact();
      const stored = JSON.stringify(
        [contacts, contactChannels, contactIdentities, contactEmployments, contentItems, interactions, orgs, graphEdges, niches, contactPersonas]
          .map((table) => db.select().from(table).all()),
      );
      for (const sentinel of Object.values(PRIVACY_SENTINELS)) expect(stored.toLowerCase()).toContain(sentinel.toLowerCase());

      const bundle = assemblePersonaEvidence(contact.id);
      // The shared half of each surface is there, so an empty bundle can't pass.
      expect(bundle.evidence).toMatchObject({
        contact: { company: "Visible Corp", title: "Founder" },
        identities: [
          { platform: "gmail", platformHandle: null },
          { platform: "x", platformHandle: "robin-sample" },
        ],
        content: [{ body: "Public release notes" }],
        interactions: [{ summary: "Liked the launch post" }],
        org: { name: "Visible Corp" },
        niches: [{ name: "Tooling" }],
      });
      assertNothingPrivate(bundle);
      assertNothingPrivate(renderPersonaEvidencePrompt(bundle.evidence));

      const host = fakeHost([golden()]);
      installHost(host);
      const evidenceOutput = await invokeAgentTool("get_persona_evidence", { contactId: contact.id });
      const generated = (await invokeAgentTool("generate_persona", { contactId: contact.id })) as {
        embedded: boolean;
        nicheEdgesUpserted: number;
        persona: { id: string; scope: string };
      };

      expect(generated).toMatchObject({ embedded: true, nicheEdgesUpserted: 2, persona: { scope: "shared" } });
      assertNothingPrivate(evidenceOutput);
      assertNothingPrivate(generated);
      // What left Signals: the chat prompt and the text to embed.
      expect(host.bodies).toHaveLength(2);
      assertNothingPrivate(host.bodies);

      assertNothingPrivate(personaRow(generated.persona.id));
      const written = db.select().from(graphEdges).all().filter((edge) => edge.source?.startsWith("persona:"));
      expect(written).toHaveLength(2);
      assertNothingPrivate(written);
      assertNothingPrivate(db.select().from(workflowRuns).all());
    });

    it.each([
      { handle: "an address as its account's handle", name: "Robin Sample", evidenceName: "Robin Sample" },
      { handle: "an address as its name too", name: undefined, evidenceName: NAME_NOT_KNOWN },
      { handle: "an address inside its name", name: "Robin Sample <robin@example.com>", evidenceName: "Robin Sample" },
    ])("§10.6 invariant: a contact imported from Google Contacts with $handle", async ({ name, evidenceName }) => {
      const email = "robin@example.com";
      const contact = importTakeoutContact(email, name);
      expect(contact.name).toBe(name ?? email);
      expect(db.select().from(contactIdentities).all()).toMatchObject([{ platform: "gmail", platformHandle: email }]);
      createIdentity({ contactId: contact.id, platform: "x", platformUserId: "x1", platformHandle: "robin", displayName: email, isActive: 1 });
      const host = fakeHost([golden()]);
      installHost(host);

      const evidence = await invokeAgentTool("get_persona_evidence", { contactId: contact.id });
      const generated = await invokeAgentTool("generate_persona", { contactId: contact.id });

      // The accounts are still evidence, without the address.
      expect(evidence).toMatchObject({
        evidence: {
          contact: { name: evidenceName },
          identities: [
            { platform: "gmail", platformHandle: null },
            { platform: "x", platformHandle: "robin", displayName: null },
          ],
        },
      });
      expect(generated).toMatchObject({ generated: true, persona: { scope: "shared" } });
      expect(host.bodies).toHaveLength(2);
      const rows = [contactPersonas, workflowRuns, graphEdges].map((table) => db.select().from(table).all());
      for (const payload of [evidence, generated, host.bodies, rows]) assertNoAddress(payload, email);
    });

    it("§10.6 invariant: a contact whose name and WhatsApp handle are a phone number", async () => {
      const contact = createContact({ name: "+1 555 0100 222" });
      await invokeAgentTool("upsert_contact_identity", {
        contactId: contact.id,
        platform: "whatsapp",
        platformUserId: "wa1",
        platformHandle: "15550100222",
      });
      expect(db.select().from(contactIdentities).all()).toMatchObject([{ platformHandle: "15550100222" }]);
      db.update(contactIdentities).set({ displayName: "15550100222" }).run();
      createIdentity({ contactId: contact.id, platform: "facebook", platformUserId: "f1", platformHandle: "100012345678901", isActive: 1 });
      const host = fakeHost([golden()]);
      installHost(host);

      const evidence = await invokeAgentTool("get_persona_evidence", { contactId: contact.id });
      const generated = await invokeAgentTool("generate_persona", { contactId: contact.id });

      expect(evidence).toMatchObject({
        evidence: {
          contact: { name: NAME_NOT_KNOWN },
          identities: expect.arrayContaining([
            expect.objectContaining({ platform: "whatsapp", platformHandle: null, displayName: null }),
            // Digits alone can be an account id on another platform.
            expect.objectContaining({ platform: "facebook", platformHandle: "100012345678901" }),
          ]),
        },
      });
      expect(generated).toMatchObject({ generated: true });
      const rows = [contactPersonas, workflowRuns, graphEdges].map((table) => db.select().from(table).all());
      for (const payload of [evidence, generated, host.bodies, rows]) {
        expect(JSON.stringify(payload)).not.toMatch(/5550100222|555 0100 222/);
      }
    });
  });

  describe("§12.2 golden round trip", () => {
    it("stores the model's output as the new active persona, returns it from get_persona, and leaves an earlier simulation pinned to the old one", async () => {
      const { contact, identity } = seedContact();
      const postId = publishPost(contact.id, "Shipping the CLI today");
      const occurredAt = 1_790_000_100;
      logInteraction({ contactId: contact.id, interactionType: "like", scope: "shared", occurredAt });
      const prior = upsertPersona({
        contactId: contact.id,
        archetype: "Early Adopter",
        tone: "Warm",
        summary: "Tries new tools first",
        interests: ["beta programs"],
      });
      const launch = upsertLaunch({ name: "Launch", primaryPlatform: "x" });
      const variant = upsertVariant({ launchId: launch.id, body: "Copy" });
      const simulate = () =>
        createAndStartSimulationRun({ variantId: variant.id, populationSpec: { contactIds: [contact.id] } }).agents[0]!;
      const agentId = simulate().id;
      const pinned = () => db.select().from(simulationAgents).where(eq(simulationAgents.id, agentId)).get()!;
      const pinnedBefore = pinned();
      expect(pinnedBefore.contactPersonaId).toBe(prior.id);

      const { fetchImpl } = fakeHost([chatText(`\`\`\`json\n${JSON.stringify(GOLDEN, null, 2)}\n\`\`\``)]);
      const result = await generatePersona(contact.id, { fetchImpl, env: RTX_ENV });
      if (!result.generated) throw new Error("not generated");

      expect(await invokeAgentTool("get_persona", { contactId: contact.id })).toEqual({
        ...GOLDEN,
        id: result.persona.id,
        contactId: contact.id,
        scope: "shared",
        model: "openai:gpt-4o",
        workflowRunId: result.workflowRunId,
        generatedAt: expect.any(Number),
        sourceWindow: {
          promptVersion: PERSONA_PROMPT_VERSION,
          generator: "workflow",
          evidenceHash: assemblePersonaEvidence(contact.id).provenance.evidenceHash,
          identityIds: [identity.id],
          metricSnapshotAt: {},
          contentItemIds: [postId],
          interactionWindow: { sharedCount: 1, from: occurredAt, to: occurredAt },
          orgIds: [],
          nicheSlugs: [],
          assembledAt: expect.any(Number),
        },
      });
      expect(personaRow(prior.id)).toEqual({
        ...prior,
        status: "superseded",
        supersededAt: expect.any(Number),
        updatedAt: expect.any(Number),
      });
      expect(personaRow(result.persona.id)?.status).toBe("active");

      // The finished pin is a record of what was simulated; only a new run sees the new persona.
      expect(pinned()).toEqual(pinnedBefore);
      const next = simulate();
      expect(next.contactPersonaId).toBe(result.persona.id);
      expect(next.grounding.persona).toMatchObject({
        archetype: GOLDEN.archetype,
        tone: GOLDEN.tone,
        summary: GOLDEN.summary,
        interests: GOLDEN.interests,
      });
    });
  });

  describe("§12.4 repair", () => {
    it("asks once more with the validation errors, and stores the corrected output", async () => {
      const { contact } = seedContact();
      const { tone: _tone, ...withoutTone } = GOLDEN;
      const malformed = JSON.stringify(withoutTone);
      const host = fakeHost([chatText(malformed), golden()]);

      const result = await generatePersona(contact.id, { fetchImpl: host.fetchImpl, env: RTX_ENV });

      expect(result).toMatchObject({ generated: true, persona: { tone: GOLDEN.tone } });
      expect(host.chatRequests).toHaveLength(2);
      const [first, repair] = host.chatRequests;
      expect(repair).toEqual([
        ...first!,
        { role: "assistant", content: malformed },
        { role: "user", content: "Your previous output failed validation: tone: Required. Return only corrected JSON." },
      ]);
      const runs = db.select().from(workflowRuns).all();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: "completed", inputTokens: 240, outputTokens: 120, errors: "[]" });
    });
  });

  describe("§12.6 side effects", () => {
    it("adds niche edges when a persona's interests change, and never deletes one", async () => {
      const { contact } = seedContact();
      const manual = ensureNicheByName("Climbing", { source: "manual", nicheType: "interest" });
      upsertGraphEdge({
        srcType: "contact", srcId: contact.id, dstType: "niche", dstId: manual.id,
        edgeType: "belongs_to_niche", scope: "shared", source: "manual",
      });
      const generate = async (interests: string[]) => {
        const { fetchImpl } = fakeHost([golden({ interests })]);
        const result = await generatePersona(contact.id, { fetchImpl, env: RTX_ENV, force: true });
        if (!result.generated) throw new Error("not generated");
        return result;
      };

      await generate(["developer tools", "open source"]);
      const second = await generate(["open source", "databases"]);

      expect(second.nicheEdgesUpserted).toBe(2);
      expect(nicheEdges(contact.id).map((edge) => [edge.name, edge.scope]).sort()).toEqual([
        ["Climbing", "shared"],
        ["databases", "shared"],
        ["developer tools", "shared"],
        ["open source", "shared"],
      ]);
      expect(nicheEdges(contact.id).find((edge) => edge.name === "Climbing")?.source).toBe("manual");
    });

    it("embeds the active persona's text, with its hash and scope", async () => {
      const { contact } = seedContact();
      const { fetchImpl } = fakeHost([golden()]);

      await generatePersona(contact.id, { fetchImpl, env: RTX_ENV });

      const text = assembleEmbedText("contact", contact.id, "persona");
      expect(text).toContain(`Archetype: ${GOLDEN.archetype}`);
      const rows = db.select().from(embeddings).where(eq(embeddings.kind, "persona")).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        nodeType: "contact",
        nodeId: contact.id,
        contentHash: sha256EmbedText(truncateEmbedText(text)),
        scope: "shared",
      });
    });

    it("keeps the persona and completes the run, with the error noted, when embedding fails", async () => {
      const { contact } = seedContact();
      const { fetchImpl } = fakeHost([golden()], { status: 403, body: { success: false, code: "PERMISSION_REQUIRED" } });

      const result = await generatePersona(contact.id, { fetchImpl, env: RTX_ENV });

      if (!result.generated) throw new Error("not generated");
      expect(result.embedded).toBe(false);
      expect(personaRow(result.persona.id)).toMatchObject({ status: "active", archetype: GOLDEN.archetype });
      expect(db.select().from(embeddings).all()).toEqual([]);
      const run = db.select().from(workflowRuns).where(eq(workflowRuns.id, result.workflowRunId)).get()!;
      expect(run.status).toBe("completed");
      expect(JSON.parse(run.errors ?? "[]")).toEqual([
        "Embedding permission not granted. Approve llm.embed for Signals in RealtimeX Settings → Local Apps.",
      ]);
    });
  });

  describe("§12.7 error contract (§11), without mocking generation", () => {
    const CHAT_DENIED: FakeResponse = { status: 403, body: { success: false, code: "PERMISSION_REQUIRED" } };
    const cases = [
      {
        name: "too little evidence",
        seed: () => createContact({ name: "No Evidence" }).id,
        chat: golden(),
        status: 409,
        code: "PERSONA_EVIDENCE_ERROR",
        message: "Insufficient evidence to generate a persona — connect a platform identity, sync public posts, log a seen post, or log shared interactions",
        runs: [],
      },
      {
        name: "a persona scoped local_only by hand",
        seed: () => {
          const { contact } = seedContact();
          upsertPersona({ contactId: contact.id, archetype: "Hand-written", scope: "local_only" });
          return contact.id;
        },
        chat: golden(),
        status: 409,
        code: "PERSONA_SCOPE_ERROR",
        message: "The persona of this contact was made private (local_only) by hand, so generation doesn't replace it. It is the person's decision to share it: only if they want that, call upsert_persona with scope: \"shared\" and includeLocalOnly: true, then generate again.",
        runs: [],
      },
      {
        name: "chat permission denied",
        seed: () => seedContact().contact.id,
        chat: CHAT_DENIED,
        status: 503,
        code: "PERSONA_GENERATION_UNAVAILABLE",
        message: "Chat permission not granted. Approve llm.chat for Signals in RealtimeX Settings → Local Apps.",
        runs: ["failed"],
      },
      {
        name: "output that stays invalid after the repair",
        seed: () => seedContact().contact.id,
        chat: golden({ confidence: 7 }),
        status: 502,
        code: "PERSONA_SYNTHESIS_ERROR",
        message: "Persona synthesis output failed validation: confidence: Number must be less than or equal to 1",
        runs: ["failed"],
      },
    ];
    const runStatuses = () => db.select().from(workflowRuns).all().map((run) => run.status);

    it.each(cases)("dashboard route: $name", async ({ seed, chat, status, code, message, runs }) => {
      const id = seed();
      installHost(fakeHost([chat]));

      const response = await generatePersonaRoute(
        new NextRequest("http://localhost", { method: "POST", body: "{}" }),
        { params: Promise.resolve({ id }) },
      );

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: message, code });
      expect(runStatuses()).toEqual(runs);
    });

    it.each(cases)("generate_persona tool: $name", async ({ seed, chat, message, runs }) => {
      const contactId = seed();
      installHost(fakeHost([chat]));

      const response = await invokeToolRoute(
        new NextRequest("http://localhost/api/agent-tools/invoke", {
          method: "POST",
          headers: { host: "localhost" },
          body: JSON.stringify({ tool: "generate_persona", input: { contactId } }),
        }),
      );

      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ success: false, code: "EXECUTION_ERROR", error: message });
      expect(runStatuses()).toEqual(runs);
    });
  });
});
