import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AgentToolError } from "@/lib/agent-tools/types";
import { handleCompletePersonaJob } from "@/lib/agent-tools/persona-job-handlers";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { createIdentity } from "@/lib/db/queries/identities";
import { PersonaScopeError } from "@/lib/db/queries/persona-errors";
import { assemblePersonaEvidence } from "@/lib/db/queries/persona-evidence";
import { createPersonaJob, markPersonaJobRunning } from "@/lib/db/queries/persona-jobs";
import { ensureNicheByName } from "@/lib/db/queries/niches";
import { countNicheMembers } from "@/lib/niches/niche-report";
import { getActivePersona, upsertPersona } from "@/lib/db/queries/personas";
import { assembleAgentGrounding, resolvePopulationContactIds } from "@/lib/db/queries/simulations";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { runPersonaRefreshSweep } from "@/lib/db/persona-refresh-sweep";
import { contactPersonas, embeddings, graphEdges, interactions, niches } from "@/lib/db/schema";
import { resolveEmbeddingSourceScope } from "@/lib/embeddings/source-scope";
import { PERSONA_PROMPT_VERSION, PERSONA_SYSTEM_PROMPT } from "@/lib/persona/synthesis";
import type { PersonalityStatusDependencies } from "@/lib/personality/status";
import { resetPersonalityStore } from "@/lib/personality/store-paths";
import * as personaTerminalTeardown from "@/lib/rtx/persona-terminal-teardown";
import { generatePersona } from "@/lib/workflows/generate-persona";
import { resetWritingStore } from "@/lib/writing/voice-profile-store";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact, seedDispatchFixture } from "@/test/dispatch-goal-fixture";

const state = vi.hoisted(() => ({
  rtxCalls: [] as Array<{ systemPrompt?: string }>,
  personality: {} as Record<string, unknown>,
}));

vi.mock("@/lib/agents/run-template-via-rtx", () => ({
  runTemplateViaRtx: vi.fn(async (input: { systemPrompt?: string }) => {
    state.rtxCalls.push(input);
    return { success: true, workflowRunId: "run-seen", threadPath: "Signals/Contact Relationship Nurture" };
  }),
}));

vi.mock("@/lib/personality/status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/personality/status")>();
  return {
    ...actual,
    getPersonalityBindingView: (dependencies: PersonalityStatusDependencies = {}) =>
      actual.getPersonalityBindingView({ ...dependencies, ...state.personality }),
  };
});

const PRIVATE_URL = "https://www.linkedin.com/posts/lee-probe_agents-activity-1";
const SHARED_URL = "https://www.linkedin.com/posts/lee-probe_evals-activity-2";
const PRIVATE_EXCERPT = "Agents that write back to the CRM cut our follow-up time in half.";

const citedSynthesis = {
  archetype: "Operator Founder",
  tone: "Direct",
  summary: "Ships agent tooling",
  interests: ["Agent tooling (seen post sp1)", "devtools"],
  conversionTriggers: ["Faster follow-ups (seen post sp1)"],
  engagementFormats: ["posts"],
  confidence: 0.6,
};
const plainSynthesis = { ...citedSynthesis, interests: ["devtools"], conversionTriggers: ["case studies"] };

function mockRtxFetch(chatResponses: string[]) {
  let chatIndex = 0;
  return vi.fn(async (url: string, init?: { body?: string }) => {
    if (url.includes("/sdk/llm/chat")) {
      const content = chatResponses[Math.min(chatIndex, chatResponses.length - 1)]!;
      chatIndex += 1;
      return {
        ok: true,
        json: async () => ({
          success: true,
          response: { content, provider: "openai", model: "gpt-4o", metrics: { prompt_tokens: 1, completion_tokens: 1 }, request: init?.body },
        }),
      };
    }
    if (url.includes("/sdk/llm/embed")) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          embeddings: [[0.01, 0.02, 0.03, 0.04]],
          provider: "openai",
          model: "text-embedding-3-small",
          dimensions: 4,
        }),
      };
    }
    throw new Error(`unexpected fetch url: ${url}`);
  });
}
const env = { RTX_APP_ID: "app-1", SERVER_URL: "http://127.0.0.1:3001" };

function seedContact(name = "Lee Probe") {
  const contact = createContact({ name });
  createIdentity({ contactId: contact.id, platform: "linkedin", platformUserId: nanoid(), platformHandle: "lee-probe", isActive: 1 });
  return contact;
}

async function seePost(contactId: string, url: string, scope?: "shared" | "local_only", excerpt = PRIVATE_EXCERPT) {
  return invokeAgentTool("log_seen_post", { contactId, url, excerpt, seenAt: 1_790_000_000, ...(scope ? { scope } : {}) }) as Promise<{
    seenPost: { id: string };
  }>;
}

async function generate(contactId: string, synthesis: object = citedSynthesis) {
  const fetchImpl = mockRtxFetch([JSON.stringify(synthesis)]);
  const result = await generatePersona(contactId, { fetchImpl: fetchImpl as unknown as typeof fetch, env, force: true });
  if (!result.generated) throw new Error(`not generated: ${JSON.stringify(result)}`);
  return { result, fetchImpl };
}

function activeRows(contactId: string) {
  return db.select().from(contactPersonas)
    .where(and(eq(contactPersonas.contactId, contactId), eq(contactPersonas.status, "active"))).all();
}

describe("seen posts as persona evidence (#593 decision 2, lead's option A)", () => {
  let storageDir = "";

  beforeEach(() => {
    resetCoreTables();
    resetPersonalityStore();
    resetWritingStore();
    state.rtxCalls.length = 0;
    storageDir = mkdtempSync(join(tmpdir(), "signals-seen-post-persona-"));
    vi.spyOn(personaTerminalTeardown, "releasePersonaJobTerminalSession").mockResolvedValue({
      terminalSessionTeardown: { scheduled: false },
      browserSessionTeardown: { stopped: [], failed: [] },
      completionThreadMessage: { posted: false },
      skippedSharedSession: false,
      message: "",
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(storageDir, { recursive: true, force: true });
  });

  describe("evidence", () => {
    it("adds nothing for a contact with no seen post, so its evidence hash doesn't move", () => {
      const contact = seedContact();

      const bundle = assemblePersonaEvidence(contact.id);

      expect(Object.keys(bundle.evidence).sort()).toEqual(["contact", "identities", "content", "interactions", "niches", "org"].sort());
      expect(bundle.provenance.scope).toBe("shared");
      expect(bundle.provenance.seenPosts ?? []).toEqual([]);
    });

    it("lists seen posts with a citation ref, keeps them out of interactions, and takes the most restrictive scope", async () => {
      const contact = seedContact();
      const privatePost = await seePost(contact.id, PRIVATE_URL);
      const sharedPost = await seePost(contact.id, SHARED_URL, "shared", "Evals before features.");

      const bundle = assemblePersonaEvidence(contact.id);

      expect(bundle.evidence.seenPosts).toEqual([
        { ref: "sp1", url: PRIVATE_URL, excerpt: PRIVATE_EXCERPT, seenAt: 1_790_000_000, platform: "linkedin" },
        { ref: "sp2", url: SHARED_URL, excerpt: "Evals before features.", seenAt: 1_790_000_000, platform: "linkedin" },
      ]);
      expect(bundle.evidence.interactions.map((row) => row.interactionType)).not.toContain("post_seen");
      expect(bundle.provenance.scope).toBe("local_only");
      expect(bundle.provenance.seenPosts).toEqual([
        { ref: "sp1", id: privatePost.seenPost.id, url: PRIVATE_URL, scope: "local_only" },
        { ref: "sp2", id: sharedPost.seenPost.id, url: SHARED_URL, scope: "shared" },
      ]);
    });

    it("stays shared when every seen post is shared", async () => {
      const contact = seedContact();
      await seePost(contact.id, SHARED_URL, "shared");

      expect(assemblePersonaEvidence(contact.id).provenance.scope).toBe("shared");
    });

    it("counts a seen post as enough evidence on its own", async () => {
      const contact = createContact({ name: "Only A Post" });
      await seePost(contact.id, PRIVATE_URL);

      expect(() => assemblePersonaEvidence(contact.id)).not.toThrow();
    });

    it("tells the model to cite a seen post it draws on", () => {
      expect(PERSONA_PROMPT_VERSION).toBe(2);
      expect(PERSONA_SYSTEM_PROMPT).toContain("seenPosts");
      expect(PERSONA_SYSTEM_PROMPT).toContain("(seen post sp1)");
    });
  });

  describe("generation", () => {
    it("stores a persona built from a private post as local_only and records the posts it used", async () => {
      const contact = seedContact();
      const post = await seePost(contact.id, PRIVATE_URL);

      const { result, fetchImpl } = await generate(contact.id);

      expect(result.persona.scope).toBe("local_only");
      expect(JSON.parse(result.persona.sourceWindow ?? "{}")).toMatchObject({
        evidenceScope: "local_only",
        seenPosts: [{ ref: "sp1", id: post.seenPost.id, url: PRIVATE_URL, scope: "local_only" }],
      });
      const chatBody = JSON.stringify(fetchImpl.mock.calls.find(([url]) => String(url).includes("/sdk/llm/chat")));
      expect(chatBody).toContain("Agents that write back to the CRM");
    });

    it("shared -> local_only when a private post is added, superseding the shared persona", async () => {
      const contact = seedContact();
      const first = (await generate(contact.id, plainSynthesis)).result.persona;
      expect(first.scope).toBe("shared");

      await seePost(contact.id, PRIVATE_URL);
      const second = (await generate(contact.id)).result.persona;

      expect(second.scope).toBe("local_only");
      expect(activeRows(contact.id).map((row) => row.id)).toEqual([second.id]);
      expect(db.select().from(contactPersonas).where(eq(contactPersonas.id, first.id)).get()?.status).toBe("superseded");
    });

    it.each(["re-scoped to shared", "removed"] as const)(
      "local_only -> shared when the private post is %s, superseding the private persona",
      async (change) => {
        const contact = seedContact();
        const post = await seePost(contact.id, PRIVATE_URL);
        const privatePersona = (await generate(contact.id)).result.persona;
        expect(privatePersona.scope).toBe("local_only");

        if (change === "removed") {
          db.delete(interactions).where(eq(interactions.id, post.seenPost.id)).run();
        } else {
          db.update(interactions).set({ scope: "shared" }).where(eq(interactions.id, post.seenPost.id)).run();
        }
        const sharedPersona = (await generate(contact.id, plainSynthesis)).result.persona;

        expect(sharedPersona.scope).toBe("shared");
        expect(activeRows(contact.id).map((row) => row.id)).toEqual([sharedPersona.id]);
        expect(db.select().from(contactPersonas).where(eq(contactPersonas.id, privatePersona.id)).get()?.status).toBe("superseded");
      },
    );

    it("still refuses to replace a persona someone scoped local_only by hand", async () => {
      const contact = seedContact();
      upsertPersona({ contactId: contact.id, archetype: "Hand-made", scope: "local_only" });
      await seePost(contact.id, PRIVATE_URL);

      await expect(generatePersona(contact.id, {
        fetchImpl: mockRtxFetch([JSON.stringify(citedSynthesis)]) as unknown as typeof fetch, env, force: true,
      })).rejects.toBeInstanceOf(PersonaScopeError);
      expect(activeRows(contact.id)[0]?.archetype).toBe("Hand-made");
    });

    // #610 review: upsert_persona over an evidence-private persona must not carry its evidence marker.
    it("refuses to replace a persona scoped local_only by hand over an evidence-private one", async () => {
      const contact = seedContact();
      await seePost(contact.id, PRIVATE_URL);
      expect((await generate(contact.id)).result.persona.scope).toBe("local_only");
      await invokeAgentTool("upsert_persona", { contactId: contact.id, archetype: "Hand-made", scope: "local_only", includeLocalOnly: true });

      await expect(generatePersona(contact.id, {
        fetchImpl: mockRtxFetch([JSON.stringify(citedSynthesis)]) as unknown as typeof fetch, env, force: true,
      })).rejects.toBeInstanceOf(PersonaScopeError);
      expect(activeRows(contact.id)[0]?.archetype).toBe("Hand-made");
      expect(JSON.parse(activeRows(contact.id)[0]?.sourceWindow ?? "{}")).not.toHaveProperty("evidenceScope");
    });

    // core-verify r38 R1: a hand re-scope to shared kept sourceWindow.seenPosts, private URL included.
    // #610 review: a re-scope to shared kept the summary and interests derived from the private
    // post. An agent's upsert_persona is not the operator's explicit act, so it is refused.
    it("upsert_persona refuses a shared re-scope of a persona private because of its evidence", async () => {
      const contact = seedContact();
      await seePost(contact.id, PRIVATE_URL);
      const persona = (await generate(contact.id)).result.persona;

      const error = await invokeAgentTool("upsert_persona", { contactId: contact.id, scope: "shared", includeLocalOnly: true })
        .then(() => null, (thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(AgentToolError);
      expect((error as AgentToolError).code).toBe("VALIDATION_ERROR");
      expect((error as AgentToolError).details).toMatchObject({ reason: "persona_evidence_private", contactId: contact.id, personaId: persona.id });
      expect((error as AgentToolError).message).toContain("generate_persona");
      expect(activeRows(contact.id).map((row) => [row.id, row.scope])).toEqual([[persona.id, "local_only"]]);
    });

    it("upsert_persona still re-scopes such a persona local_only by hand", async () => {
      const contact = seedContact();
      await seePost(contact.id, PRIVATE_URL);
      await generate(contact.id);

      await invokeAgentTool("upsert_persona", { contactId: contact.id, scope: "local_only" });

      expect(activeRows(contact.id)[0]?.scope).toBe("local_only");
      expect(JSON.parse(activeRows(contact.id)[0]?.sourceWindow ?? "{}")).not.toHaveProperty("evidenceScope");
      await expect(generate(contact.id)).rejects.toBeInstanceOf(PersonaScopeError);
    });

    it("a write without the flag can't let generation replace a persona someone made private", async () => {
      const contact = seedContact();
      upsertPersona({ contactId: contact.id, scope: "local_only" });
      await invokeAgentTool("upsert_persona", { contactId: contact.id, tone: "Plain", sourceWindow: { generator: "agent", evidenceScope: "local_only" } });

      expect(activeRows(contact.id)).toEqual([expect.objectContaining({ tone: "Plain", scope: "local_only", sourceWindow: '{"generator":"agent"}' })]);
      await expect(generate(contact.id)).rejects.toBeInstanceOf(PersonaScopeError);
    });

    it("an agent's refresh without the flag leaves such a persona replaceable by generation", async () => {
      const contact = seedContact();
      await seePost(contact.id, PRIVATE_URL);
      const { persona } = (await generate(contact.id)).result;

      expect(await invokeAgentTool("upsert_persona", {
        contactId: contact.id, archetype: "New", tone: "New", summary: "New", scope: "local_only",
      })).toMatchObject({ id: persona.id, scope: "local_only", kept: ["archetype", "tone", "summary"] });

      expect(activeRows(contact.id)).toEqual([persona]);
      const regenerated = (await generate(contact.id)).result.persona;
      expect(activeRows(contact.id).map((row) => row.id)).toEqual([regenerated.id]);
    });

    it("a shared re-scope without the flag leaves such a persona as it is", async () => {
      const contact = seedContact();
      await seePost(contact.id, PRIVATE_URL);
      const { persona } = (await generate(contact.id)).result;

      expect(await invokeAgentTool("upsert_persona", { contactId: contact.id, scope: "shared" }))
        .toMatchObject({ id: persona.id, scope: "local_only", kept: ["scope"] });

      expect(activeRows(contact.id)).toEqual([persona]);
    });

    // core-verify r40 R1: a first upsert_persona dropped evidenceScope (a hand re-scope, or a
    // caller's sourceWindow), and a second one then made the derived text shared.
    describe("no upsert_persona sequence makes text derived from a private post shared while any of it is kept", () => {
      const write = (input: object) => invokeAgentTool("upsert_persona", { ...input, includeLocalOnly: true });
      const refusal = (input: object) => write(input).then(() => null, (thrown: unknown) => thrown);

      it.each([
        ["a hand re-scope local_only", { scope: "local_only" }],
        ["a caller's empty sourceWindow", { sourceWindow: {} }],
        ["an edit of one field", { archetype: "Edited" }],
      ])("refuses the shared re-scope after %s, and the persona stays private", async (_label, first) => {
        const contact = seedContact();
        await seePost(contact.id, PRIVATE_URL);
        await generate(contact.id);

        await write({ contactId: contact.id, ...first });
        const before = activeRows(contact.id)[0]!;
        expect(JSON.parse(before.sourceWindow ?? "{}")).toMatchObject({ derivedFromPrivateEvidence: true });
        const error = await refusal({ contactId: contact.id, scope: "shared" });

        expect(error).toBeInstanceOf(AgentToolError);
        expect((error as AgentToolError).details).toMatchObject({ reason: "persona_evidence_private", personaId: before.id });
        expect(activeRows(contact.id).map((row) => [row.id, row.scope, row.summary])).toEqual([[before.id, "local_only", "Ships agent tooling"]]);
        expect(JSON.stringify(await invokeAgentTool("get_persona", { contactId: contact.id }))).not.toContain("Ships agent tooling");
      });

      it("allows shared once every text field is written anew, and drops the marker", async () => {
        const contact = seedContact();
        await seePost(contact.id, PRIVATE_URL);
        await generate(contact.id);
        await write({ contactId: contact.id, scope: "local_only" });

        await write({
          contactId: contact.id,
          scope: "shared",
          archetype: "Operator",
          tone: "Plain",
          summary: "Runs a devtools company",
          description: "",
          interests: ["developer tools"],
          conversionTriggers: [],
          engagementFormats: [],
        });

        const row = activeRows(contact.id)[0]!;
        expect(row).toMatchObject({ scope: "shared", summary: "Runs a devtools company" });
        expect(JSON.parse(row.sourceWindow ?? "{}")).not.toHaveProperty("derivedFromPrivateEvidence");
        expect(JSON.stringify(row)).not.toContain("seen post sp1");
      });

      // core-verify r41 R2: writing the text back word for word kept it, in one call.
      const rewrite = { archetype: "Operator", tone: "Plain", summary: "Runs a devtools company", description: "", interests: ["developer tools"], conversionTriggers: [], engagementFormats: [] };
      it.each([
        ["every field copied back", {}],
        ["the summary copied among new fields", { summary: "Ships agent tooling" }],
        ["one interest copied among new ones", { interests: ["developer tools", "Agent tooling (seen post sp1)"] }],
      ])("refuses shared when the text is repeated: %s", async (label, override) => {
        const contact = seedContact();
        await seePost(contact.id, PRIVATE_URL);
        const generated = (await generate(contact.id)).result.persona;
        const copied = label === "every field copied back"
          ? {
            archetype: generated.archetype, tone: generated.tone, summary: generated.summary, description: generated.description ?? "",
            interests: JSON.parse(generated.interests ?? "[]"), conversionTriggers: JSON.parse(generated.conversionTriggers ?? "[]"), engagementFormats: JSON.parse(generated.engagementFormats ?? "[]"),
          }
          : { ...rewrite, ...override };

        const error = await refusal({ contactId: contact.id, scope: "shared", ...copied });

        expect(error).toBeInstanceOf(AgentToolError);
        expect((error as AgentToolError).details).toMatchObject({ reason: "persona_evidence_private" });
        expect(activeRows(contact.id).map((row) => [row.id, row.scope])).toEqual([[generated.id, "local_only"]]);
      });

      // core-verify r41 R3: after a hand re-scope, generation won't replace the persona, so the
      // refusal offers only the rewrite.
      it("names only the rewrite once the persona was scoped local_only by hand", async () => {
        const contact = seedContact();
        await seePost(contact.id, PRIVATE_URL);
        await generate(contact.id);
        await write({ contactId: contact.id, scope: "local_only" });

        const error = await refusal({ contactId: contact.id, scope: "shared" }) as AgentToolError;

        expect(error.message).toContain("It was scoped local_only by hand, so generate_persona won't replace it");
        expect(error.message).not.toContain("Run generate_persona");
        const evidenceScoped = (await (async () => {
          const other = seedContact("Kim Other");
          await seePost(other.id, "https://www.linkedin.com/posts/kim-other_agents-activity-9");
          await generate(other.id);
          return refusal({ contactId: other.id, scope: "shared" });
        })()) as AgentToolError;
        expect(evidenceScoped.message).toContain("Run generate_persona with force: true to replace it");
        expect(evidenceScoped.message).not.toContain("by hand");
      });

      // #593 part 2 follow-up (rollback evidence, limitation 1): 0.2.27's upsert_persona shares a
      // persona derived from a private seen post, keeping the mark and its evidence hash. The refusal
      // must not call that shared row local_only, and its generate advice must name force: true,
      // since a plain generate_persona is skipped while the evidence is unchanged.
      it.each([
        ["with evidenceScope kept", (window: Record<string, unknown>) => window],
        ["without evidenceScope", ({ evidenceScope: _evidenceScope, ...rest }: Record<string, unknown>) => rest],
      ])("advises a forced generate_persona for a shared row that carries the mark (%s)", async (_label, reshape) => {
        const contact = seedContact();
        await seePost(contact.id, PRIVATE_URL);
        const generated = (await generate(contact.id)).result.persona;
        const window = reshape(JSON.parse(generated.sourceWindow ?? "{}") as Record<string, unknown>);
        expect(window).toMatchObject({ derivedFromPrivateEvidence: true });
        db.update(contactPersonas).set({ scope: "shared", sourceWindow: JSON.stringify(window) }).where(eq(contactPersonas.id, generated.id)).run();

        const error = await refusal({ contactId: contact.id, tone: "Edited" }) as AgentToolError;

        expect(error).toBeInstanceOf(AgentToolError);
        expect(error.code).toBe("VALIDATION_ERROR");
        expect(error.details).toMatchObject({ reason: "persona_evidence_private", personaId: generated.id });
        expect(error.message).toContain("can't be shared while it keeps any of that text");
        expect(error.message).toContain("Run generate_persona with force: true to replace it");
        expect(error.message).not.toContain("local_only by hand");
        expect(error.message).not.toContain("won't replace it");

        // The advice holds: without force generation is skipped; with force it replaces the row.
        const fetchImpl = mockRtxFetch([JSON.stringify(citedSynthesis)]) as unknown as typeof fetch;
        expect(await generatePersona(contact.id, { fetchImpl, env })).toMatchObject({ generated: false, reason: "evidence_unchanged" });
        await generatePersona(contact.id, { fetchImpl, env, force: true });
        expect(activeRows(contact.id).map((row) => row.scope)).toEqual(["local_only"]);
        expect(activeRows(contact.id)[0]?.id).not.toBe(generated.id);
      });

      it("still lets a hand-written private persona be re-scoped shared with the flag", async () => {
        const contact = seedContact();
        await invokeAgentTool("upsert_persona", { contactId: contact.id, archetype: "Hand", tone: "Plain", summary: "Written by hand", scope: "local_only" });

        await invokeAgentTool("upsert_persona", { contactId: contact.id, scope: "shared", includeLocalOnly: true });

        expect(activeRows(contact.id)[0]).toMatchObject({ scope: "shared", summary: "Written by hand" });
      });
    });

    it("a store-level re-scope to shared drops the private seen posts from the persona", async () => {
      const contact = seedContact();
      const sharedUrl = "https://www.linkedin.com/posts/lee-probe_shared-activity-2";
      upsertPersona({
        contactId: contact.id,
        archetype: "Hand",
        tone: "Plain",
        summary: "Written by hand",
        scope: "local_only",
        sourceWindow: { seenPosts: [{ ref: "sp1", url: PRIVATE_URL, scope: "local_only" }, { ref: "sp2", url: sharedUrl, scope: "shared" }] },
      });

      upsertPersona({ contactId: contact.id, scope: "shared" });

      const persona = await invokeAgentTool("get_persona", { contactId: contact.id }) as { scope: string };
      expect(persona.scope).toBe("shared");
      expect(JSON.stringify(persona)).not.toContain(PRIVATE_URL);
      const window = JSON.parse(activeRows(contact.id)[0]?.sourceWindow ?? "{}") as { seenPosts?: Array<{ url: string; scope: string }> };
      expect(window.seenPosts).toEqual([expect.objectContaining({ url: sharedUrl, scope: "shared" })]);
    });

    it("an edit that leaves the scope alone keeps an evidence-private persona replaceable", async () => {
      const contact = seedContact();
      await seePost(contact.id, PRIVATE_URL);
      await generate(contact.id);
      await invokeAgentTool("upsert_persona", { contactId: contact.id, tone: "Edited", includeLocalOnly: true });
      expect(activeRows(contact.id)[0]).toMatchObject({ scope: "local_only", tone: "Edited" });

      const regenerated = (await generate(contact.id)).result.persona;

      expect(activeRows(contact.id).map((row) => row.id)).toEqual([regenerated.id]);
    });

    it("the terminal-agent job path stores the same scope and may replace an evidence-private persona", async () => {
      const contact = seedContact();
      await seePost(contact.id, PRIVATE_URL);
      const before = (await generate(contact.id)).result.persona;
      const bundle = assemblePersonaEvidence(contact.id);
      const run = createWorkflowRun({ workflowType: "persona", status: "running", trigger: "user" });
      const queued = createPersonaJob({
        id: `pa_${nanoid()}`, contactId: contact.id, trigger: "user", force: true, promptVersion: 2, agentPromptVersion: 2,
        evidenceHash: bundle.provenance.evidenceHash, provenance: bundle.provenance, supersededPersonaId: before.id, workflowRunId: run.id,
      });
      const job = markPersonaJobRunning(queued.id, { rtxWorkspaceSlug: "signals", rtxThreadSlug: "persona", rtxRuntimeSessionId: "cli-agent:persona-test", agentModel: "codex:test" })!;

      const result = await handleCompletePersonaJob({ jobId: job.id, success: true, synthesis: citedSynthesis }) as { personaId?: string };

      const active = activeRows(contact.id);
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({ id: result.personaId, scope: "local_only" });
    });
  });

  describe("nothing derived from a private post reaches a shared surface", () => {
    async function privatePersona() {
      const contact = seedContact();
      await seePost(contact.id, PRIVATE_URL);
      const { result } = await generate(contact.id);
      return { contact, persona: result.persona };
    }

    it("niche edges: local_only, and niche names carry no citation", async () => {
      const { contact } = await privatePersona();

      const edges = db.select().from(graphEdges)
        .where(and(eq(graphEdges.srcId, contact.id), eq(graphEdges.edgeType, "belongs_to_niche"))).all();
      expect(edges.length).toBeGreaterThan(0);
      expect(edges.every((edge) => edge.scope === "local_only")).toBe(true);
      const names = db.select({ name: niches.name, scope: niches.scope }).from(niches).all();
      expect(names.map((row) => row.name)).toContain("Agent tooling");
      expect(names.some((row) => row.name.includes("seen post"))).toBe(false);
      expect(names.find((row) => row.name === "Agent tooling")?.scope).toBe("local_only");
    });

    // #610 review: the niches a private persona created stayed local_only after the persona went
    // back to shared, so the simulation grounding dropped them.
    it("niches follow the persona back to shared, and a niche made private by hand stays private", async () => {
      const { contact } = await privatePersona();
      ensureNicheByName("Case studies", { source: "manual", scope: "local_only" });
      db.delete(interactions).where(eq(interactions.contactId, contact.id)).run();

      const shared = (await generate(contact.id, { ...plainSynthesis, interests: ["devtools", "Case studies"] })).result.persona;

      expect(shared.scope).toBe("shared");
      const scopes = Object.fromEntries(db.select({ name: niches.name, scope: niches.scope }).from(niches).all().map((row) => [row.name, row.scope]));
      expect(scopes).toMatchObject({ devtools: "shared", "Agent tooling": "local_only", "Case studies": "local_only" });
      const grounding = assembleAgentGrounding(contact.id) as { niches: Array<{ name: string }> };
      expect(grounding.niches.map((niche) => niche.name)).toEqual(["devtools"]);
    });

    // #610 review: niches are global by slug, and every persona:* source counted as one owner, so a
    // shared persona on one contact promoted another contact's private niche.
    describe("a shared persona never promotes another contact's private niche", () => {
      const nicheScopes = () => Object.fromEntries(db.select({ name: niches.name, scope: niches.scope }).from(niches).all().map((row) => [row.name, row.scope]));
      const edgeScope = (contactId: string) => db.select({ scope: graphEdges.scope, dstId: graphEdges.dstId }).from(graphEdges)
        .innerJoin(niches, eq(niches.id, graphEdges.dstId))
        .where(and(eq(graphEdges.srcId, contactId), eq(graphEdges.edgeType, "belongs_to_niche"), eq(niches.name, "Agent tooling"))).get()?.scope;
      // #610 review: every shared reader of niche membership that filters on the edge's scope alone.
      async function sharedMembership(contactId: string) {
        const nicheId = db.select({ id: niches.id }).from(niches).where(eq(niches.name, "Agent tooling")).get()!.id;
        const fromContact = await invokeAgentTool("query_graph", { nodeType: "contact", nodeId: contactId }) as { edges: Array<{ dstId: string }> };
        const intoNiche = await invokeAgentTool("query_graph", { nodeType: "niche", nodeId: nicheId }) as { edges: Array<{ srcId: string }> };
        return {
          contactEdges: fromContact.edges.filter((edge) => edge.dstId === nicheId).length,
          nicheMembers: intoNiche.edges.filter((edge) => edge.srcId === contactId).length,
          population: resolvePopulationContactIds({ nicheIds: [nicheId] }).includes(contactId),
          memberCount: countNicheMembers({ nicheId }),
        };
      }
      const notShared = { contactEdges: 0, nicheMembers: 0, population: false, memberCount: 0 };

      it("when the other contact's persona was always shared", async () => {
        const { contact: privateContact } = await privatePersona();
        const other = seedContact("Kim Other");

        const shared = (await generate(other.id, { ...plainSynthesis, interests: ["devtools", "Agent tooling"] })).result.persona;

        expect(shared.scope).toBe("shared");
        expect(nicheScopes()["Agent tooling"]).toBe("local_only");
        expect(edgeScope(privateContact.id)).toBe("local_only");
        expect(edgeScope(other.id)).toBe("local_only");
        expect(await sharedMembership(other.id)).toEqual(notShared);
      });

      it("when the other contact's persona goes back to shared from private", async () => {
        const { contact: privateContact } = await privatePersona();
        const other = seedContact("Kim Other");
        await seePost(other.id, "https://www.linkedin.com/posts/kim-other_agents-activity-9");
        expect((await generate(other.id)).result.persona.scope).toBe("local_only");
        db.delete(interactions).where(eq(interactions.contactId, other.id)).run();

        const shared = (await generate(other.id, { ...plainSynthesis, interests: ["devtools", "Agent tooling"] })).result.persona;

        expect(shared.scope).toBe("shared");
        expect(nicheScopes()["Agent tooling"]).toBe("local_only");
        expect(edgeScope(privateContact.id)).toBe("local_only");
        expect(edgeScope(other.id)).toBe("local_only");
        expect(await sharedMembership(other.id)).toEqual(notShared);
      });

      it("and promotes it once no other contact holds it privately", async () => {
        const { contact } = await privatePersona();
        const other = seedContact("Kim Other");
        await generate(other.id, { ...plainSynthesis, interests: ["devtools", "Agent tooling"] });
        db.delete(interactions).where(eq(interactions.contactId, contact.id)).run();

        expect(edgeScope(other.id)).toBe("local_only");

        await generate(contact.id, { ...plainSynthesis, interests: ["devtools", "Agent tooling"] });

        // The other contact's edge was local_only only because the niche was: it doesn't hold it.
        expect(nicheScopes()["Agent tooling"]).toBe("shared");
        expect(edgeScope(contact.id)).toBe("shared");
        expect(edgeScope(other.id)).toBe("local_only");
        await generate(other.id, { ...plainSynthesis, interests: ["devtools", "Agent tooling"] });
        expect(edgeScope(other.id)).toBe("shared");
        expect((await sharedMembership(other.id)).population).toBe(true);
      });

      it("nor lists a shared persona's contact in a niche made private by hand", async () => {
        ensureNicheByName("Agent tooling", { source: "agent", nicheType: "interest", scope: "local_only" });
        const other = seedContact("Kim Other");

        await generate(other.id, { ...plainSynthesis, interests: ["devtools", "Agent tooling"] });

        expect(nicheScopes()["Agent tooling"]).toBe("local_only");
        expect(edgeScope(other.id)).toBe("local_only");
        expect(await sharedMembership(other.id)).toEqual(notShared);
      });
    });

    it("embeddings: none is made, and its source scope reads local_only", async () => {
      const { contact } = await privatePersona();

      expect(resolveEmbeddingSourceScope("contact", contact.id, "persona")).toBe("local_only");
      expect(db.select().from(embeddings).where(and(eq(embeddings.nodeId, contact.id), eq(embeddings.kind, "persona"))).all()).toEqual([]);
    });

    it("refresh sweep: skips it", async () => {
      const { contact, persona } = await privatePersona();
      const fetchImpl = mockRtxFetch([JSON.stringify(plainSynthesis)]);

      await runPersonaRefreshSweep({ now: persona.generatedAt + 400 * 24 * 3600, fetchImpl: fetchImpl as unknown as typeof fetch, env });

      expect(activeRows(contact.id).map((row) => row.id)).toEqual([persona.id]);
      expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/sdk/llm/chat"))).toBe(false);
    });

    it("simulations: the agent grounding has no persona fields and no post text", async () => {
      const { contact } = await privatePersona();

      const grounding = JSON.stringify(assembleAgentGrounding(contact.id));
      expect(grounding).not.toContain("Agent tooling");
      expect(grounding).not.toContain("Operator Founder");
      expect(grounding).not.toContain("follow-up time");
    });

    it("contact page persona and playbook card: hidden as local_only", async () => {
      const { contact } = await privatePersona();

      const card = getContactExploreCard(contact.id)!;
      expect(card.persona).toMatchObject({ visibility: "local_only", archetype: null, interests: [], conversionTriggers: [] });
    });

    it("get_persona: hidden unless includeLocalOnly", async () => {
      const { contact } = await privatePersona();

      expect(await invokeAgentTool("get_persona", { contactId: contact.id })).toMatchObject({ error: expect.stringContaining("No persona") });
      expect(await invokeAgentTool("get_persona", { contactId: contact.id, includeLocalOnly: true })).toMatchObject({ scope: "local_only" });
    });

    it("dispatch_goal_tactic gives it only to the prompt of an agent that asked for private data, and keeps the citation out of the connection note", async () => {
      const fixture = await seedDispatchFixture(storageDir, { voice: "approved", defaultTarget: "verified" });
      state.personality = fixture.personality;
      const contact = createDispatchContact("Lee Probe");
      await seePost(contact.id, PRIVATE_URL);
      await generate(contact.id);

      const result = await invokeAgentTool("dispatch_goal_tactic", { contactId: contact.id, goal: "connect", includeLocalOnly: true }) as {
        tactic: { suggestedDraft: string; agentPrompt: string };
      };

      // The response and the recorded task use the shared persona, or none (#593 H1).
      expect(result.tactic.suggestedDraft).toBe("");
      expect(state.rtxCalls[0]!.systemPrompt).toContain("I saw your post “Agents that write back to the CRM cut our follow-up time in half.”");
      expect(state.rtxCalls[0]!.systemPrompt).not.toContain("seen post");
    });
  });
});
