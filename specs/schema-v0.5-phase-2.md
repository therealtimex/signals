# Schema v0.5 — Phase 2 Design Addendum

**Status:** Proposed (System Design deliverable for [#22](https://github.com/therealtimex/signals/issues/22), Phase 2)
**Date:** 2026-08-14
**Base:** `main` @ `fab534e` (Phase 1 merged via PR #31)
**Extends:** [`specs/schema-v0.5.md`](./schema-v0.5.md) — its §4 Migration Rules and §6 Privacy Boundary apply verbatim to everything below.

---

## 1. Scope & Constraints

Phase 1 delivered the graph overlay: `orgs`, `graph_edges`, `interactions`, explore-card tables (`identity_metrics`, `contact_personas`), backfills, six new agent tools, engagement→interaction dual-write, and the `graph-integrity` job. This addendum designs the remaining schema-v0.5 nodes and the read-side retirement of `engagements`:

1. **`niches` + `belongs_to_niche` edges** — graduate persona `interests` JSON to graph membership (§4.1)
2. **`launches` / `variants`** — GTM launch and creative-variant nodes (§4.2)
3. **`embeddings`** — `(node_type, node_id)` vector storage for semantic search (§4.3, ADR-022-4)
4. **`org_identities`** — org-level platform identities (§4.4, ADR-022-5)
5. **Engagements read retirement** — migrate all product reads to `interactions` (§6)
6. **Sync adapter stubs** — instagram / facebook / threads (§7)

Constraints unchanged from Phase 1 (quoted in every PR): **additive-only DDL** (new tables, new indexes, new nullable/defaulted columns; enum *widening* is the only permitted column mutation), **agent-tools API frozen** (new capabilities are new tools), **`contacts` remains a projection**, **SQLite + Drizzle, no graph/vector database**, **privacy defaults conservative** (scope filtering in the query layer, `properties_private` never serialized outward).

Out of scope for Phase 2 design: encryption-at-rest (Phase 4, ADR-022-2), full Wind Tunnel UI and simulation-run storage (§9 boundary), persona *generation* workflow (§9 boundary), breaking any of the 19 registered agent tools.

---

## 2. Target ERD — Phase 2 additions

Existing tables are context; **new tables are `niches`, `launches`, `variants`, `embeddings`, `org_identities`, `org_identity_metrics`**. Connectivity still lives in `graph_edges` (ADR-022-1); typed FKs are used only *inside* an aggregate (variant → launch).

```mermaid
erDiagram
    NICHES {
        text id PK
        text name
        text slug UK "normalized dedup key"
        text niche_type "interest|firmographic|behavioral|custom"
        text status "candidate|active|merged|archived"
        text merged_into_niche_id "self-ref, migration-managed"
        text source "backfill:persona-interests|clustering:<run>|manual|agent"
    }
    LAUNCHES {
        text id PK
        text name
        text brief "single creative brief"
        text status "draft|generating|simulating|ready|live|completed|archived"
        text primary_platform
        text audience_spec "JSON targeting snapshot"
        text workflow_template_id FK "nullable provenance"
    }
    VARIANTS {
        text id PK
        text launch_id FK
        text label
        text variant_type "open text: post|thread|email|visual|..."
        text body "creative copy"
        text content_item_id FK "nullable, set when materialized"
        text status "draft|simulated|selected|published|rejected"
        real predicted_score "Wind Tunnel hook"
        real prediction_confidence
    }
    EMBEDDINGS {
        text id PK
        text node_type "contact|org|niche|content|launch|variant|..."
        text node_id
        text kind "profile|persona|body|description"
        text model
        int dims
        blob vector "Float32Array LE"
        text content_hash "sha256 of embedded text"
        text scope "shared|local_only"
    }
    ORG_IDENTITIES {
        text id PK
        text org_id FK
        text platform
        text platform_user_id
        int followers_count
        int is_verified
    }
    ORG_IDENTITY_METRICS {
        text id PK
        text org_identity_id FK
        int snapshot_at
        int followers_count
    }

    LAUNCHES ||--o{ VARIANTS : "has variants"
    ORGS ||--o{ ORG_IDENTITIES : "has identity"
    ORG_IDENTITIES ||--o{ ORG_IDENTITY_METRICS : "stat snapshots"

    CONTACTS ||..o{ GRAPH_EDGES : "belongs_to_niche → NICHES"
    ORGS ||..o{ GRAPH_EDGES : "belongs_to_niche → NICHES"
    LAUNCHES ||..o{ GRAPH_EDGES : "targets → niche|org|contact; contributes_to → goal"
    GOALS ||..o| GRAPH_EDGES : "targets → niche (#565, at most one)"
    VARIANTS ||..o{ GRAPH_EDGES : "published_as → content"
```

### Node type registry (delta)

| Node type | Table | Status |
|---|---|---|
| `niche` | `niches` | **Phase 2 (new)** — enum value already present in `graph_edges` since Phase 1 |
| `launch` | `launches` | **Phase 2 (new)** — enum value already present |
| `variant` | `variants` | **Phase 2 (new)** — enum value already present |
| `org_identity` | `org_identities` | **Phase 2 (new)** — requires one additive enum widen on `graph_edges.src_type`/`dst_type` (§4 rule 4) |

`embeddings` rows are *not* graph nodes — they are per-node derived artifacts, addressed by `(node_type, node_id)`, never edge endpoints.

### Edge catalog additions

| edge_type | src → dst | Key properties | Scope default |
|---|---|---|---|
| `belongs_to_niche` | contact\|org → niche | `weight` = confidence 0–1 | shared *(catalogued in Phase 1, live now)* |
| `targets` | launch\|variant → niche\|org\|contact; goal → niche (#565: the cohort a goal is about, at most one per goal) | `priority` | shared |
| `published_as` | variant → content | `platform`, `published_at` | shared |
| `contributes_to` | launch → goal | `contribution`, `delta_rule` | shared *(src widened per Phase 1 catalog)* |

Edge multiplicity rule unchanged: one edge per `(edge_type, src, dst)`; repeated events are `interactions`.

*#565:* `upsert_goal` writes the goal → niche `targets` edge (`nicheId`) and the launch → goal
`contributes_to` edge (`launchId`); `upsert_edge` can write both too, but refuses a goal → niche
`targets` edge when the goal already targets another niche (`CONFLICT`). Neither edge moves goal
progress yet: the `delta_rule` evaluation of `contributes_to` was never implemented, and goal
progress is recorded through direct `currentValue` writes: **Add Progress** adds the entered increment, while `upsert_goal.currentValue` replaces the value with the new absolute total. Changing `currentValue` never changes
`status`; ask the agent to set `status: "achieved"` explicitly with `upsert_goal`. Workflow template links are informational.

---

## 3. Gap Matrix — current `main` vs Phase 2 target

| Spec v0.5 concept | Current `main` (post-PR #31) | Gap | Resolution |
|---|---|---|---|
| Niche node + clustering membership | ❌ `niche` only as enum value; interests live in `contact_personas.interests` JSON | Not queryable across contacts; no org membership; no confidence; explore-card chip reads JSON | **`niches` table + `belongs_to_niche` edges + interests backfill** (§4.1). Persona `interests` JSON becomes a projection (kept, additive rule) |
| Launch (Campaign) node | ❌ `workflow_templates` ("formerly campaigns") approximates but is an automation config, not a GTM launch | Brief → variants → publish → outcomes flow unrepresentable; no goal linkage for launches | **`launches` table** (§4.2); optional `workflow_template_id` provenance link; `contributes_to` edges to goals |
| Variant node (generated creative) | ❌ generated content goes straight to `content_items` with no launch/variant grouping | Cannot compare variants, hold predictions, or map outcomes back to a launch | **`variants` table** FK'd to launch, linked to `content_items` on materialization, `published_as` edge on publish |
| Embeddings / semantic search | ❌ nothing | Graph Engine spec §4.A requires embeddings; niche clustering and audience search need vectors | **`embeddings` table** + query-layer brute-force search (§4.3, ADR-022-4) |
| Org PlatformIdentity | ❌ `contact_identities` is contact-only | Org X/LinkedIn accounts unstorable; org explore-card impossible | **`org_identities` (+ `org_identity_metrics`)** mirroring the contact pattern (§4.4, ADR-022-5) |
| Interactions as sole read model | ⚠️ dual-write live; `interactions` lacks `content_post_id` / `platform` / `workflow_run_id`, so analytics, goals, and content-detail still read `engagements` | Two read models drift; `engagements` enum-locked types leak into product surfaces | **Additive parity columns + reader ports with parity tests** (§6); `engagements` demoted to sync-provenance ledger |
| Multi-network sync (instagram/facebook/threads) | ⚠️ `PLATFORMS` registry widened in Phase 1, but `PlatformAdapter.platform` is hard-locked to `"x"\|"linkedin"\|"gmail"\|"substack"` and no adapters exist | Cannot even register the new platforms in the sync layer | **Adapter type widening + capability-flagged stubs** (§7) |
| Persona generation workflow | ❌ storage exists (`contact_personas`), generation doesn't | — | **Out of scope; follow-on epic** (§9) |

---

## 4. Phase 2 Drizzle Sketch

Additions to `src/lib/db/schema.ts`, matching existing style (text PKs, unixepoch timestamps, JSON-as-text, `...timestamps`).

### 4.1 Niches

```ts
// --- Niches (derived interest / firmographic clusters; spec §3 Niche node) ---
// The table stores clustering RESULTS with provenance. The clustering computation
// itself is workflow-owned (ADR-022-6) — this schema is neutral about the algorithm.

export const niches = sqliteTable("niches", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),            // display name, e.g. "Startup Operators"
  slug: text("slug").notNull(),            // normalized dedup key (casefold, kebab)
  description: text("description"),
  nicheType: text("niche_type", {
    enum: ["interest", "firmographic", "behavioral", "custom"],
  }).notNull().default("interest"),
  status: text("status", { enum: ["candidate", "active", "merged", "archived"] })
    .notNull().default("active"),
  mergedIntoNicheId: text("merged_into_niche_id"), // self-ref FK managed via migration SQL (sourceTemplateId pattern)
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull().default("shared"),
  source: text("source"), // "backfill:persona-interests" | "clustering:<workflow_run_id>" | "manual" | "agent"
  metadata: text("metadata").default("{}"), // JSON — cluster stats, naming rationale
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_niches_slug").on(table.slug),
  index("idx_niches_status").on(table.status),
]);
```

Membership is **only** `belongs_to_niche` edges in `graph_edges` (`weight` = confidence 0–1). No junction table — the edge overlay is the junction, and it already gives us scope, provenance, and the `idx_edge_dst` index for "who is in this niche".

**Backfill `backfill-niches-from-interests`** (idempotent, provenance-tagged, §4 rules 5–6):
for each **active** `contact_personas` row, for each entry in `interests` JSON → normalize to slug → `INSERT OR IGNORE` into `niches` (`source = 'backfill:persona-interests'`, `nicheType = 'interest'`) → upsert edge `(belongs_to_niche, contact, …, niche, …)` with `weight = contact_personas.confidence ?? null`, `source = 'backfill:persona-interests'`. Re-running after persona regeneration adds new memberships; it never deletes (pruning stale interest edges belongs to the clustering workflow). `contact_personas.interests` stays populated (projection rule) — the explore card keeps rendering from it until Phase 3 UI reads edges.

### 4.2 Launches & Variants

```ts
// --- Launches (GTM campaign node; spec §3 Launch, modules C/D/E) ---

export const launches = sqliteTable("launches", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  brief: text("brief"),                    // the single creative brief (module C input)
  status: text("status", {
    enum: ["draft", "generating", "simulating", "ready", "live", "completed", "archived"],
  }).notNull().default("draft"),
  primaryPlatform: text("primary_platform"), // open text, validated against PLATFORMS
  audienceSpec: text("audience_spec").default("{}"), // JSON — targeting snapshot (niche ids, org ids, filters) at brief time
  workflowTemplateId: text("workflow_template_id")
    .references(() => workflowTemplates.id), // provenance link to the automation that runs it, if any
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull().default("shared"),
  source: text("source"),                  // "manual" | "agent"
  metadata: text("metadata").default("{}"),
  launchedAt: integer("launched_at"),
  completedAt: integer("completed_at"),
  ...timestamps,
}, (table) => [
  index("idx_launches_status").on(table.status),
]);

// --- Variants (generated creatives under a launch; spec §3 Variant) ---
// variant → launch is a real FK (intra-aggregate); variant → content/niche/goal
// connectivity goes through graph_edges like every other cross-node relation.

export const variants = sqliteTable("variants", {
  id: text("id").primaryKey(),
  launchId: text("launch_id")
    .notNull()
    .references(() => launches.id, { onDelete: "cascade" }),
  label: text("label"),                    // "A", "Thread v2", …
  variantType: text("variant_type").notNull().default("post"),
    // open vocabulary: "post" | "thread" | "email" | "visual" | ... (formats grow; §5 rule)
  body: text("body"),                      // creative copy; media via content pipeline
  contentItemId: text("content_item_id")
    .references(() => contentItems.id),    // set when materialized into the content pipeline
  status: text("status", {
    enum: ["draft", "simulated", "selected", "published", "rejected"],
  }).notNull().default("draft"),
  // Wind Tunnel hooks (simulation-run storage itself is Phase 3 — §9):
  predictedScore: real("predicted_score"),         // 0–100 predicted engagement
  predictionConfidence: real("prediction_confidence"), // 0–1
  predictedMetrics: text("predicted_metrics").default("{}"), // JSON per-metric breakdown
  predictionModel: text("prediction_model"),
  simulatedAt: integer("simulated_at"),
  generationModel: text("generation_model"),
  generationMetadata: text("generation_metadata").default("{}"), // JSON — prompt ref, brief version
  metadata: text("metadata").default("{}"),
  ...timestamps,
}, (table) => [
  index("idx_variants_launch").on(table.launchId),
  index("idx_variants_content_item").on(table.contentItemId),
]);
```

Design notes:

- **Launch outcomes flow through existing pipes.** Publishing a selected variant creates a `content_items` row (existing pipeline) + `published_as` edge; real engagement arrives as `interactions` against that content; goal advancement was to use `contributes_to` (launch → goal) edges evaluated by the existing goal-progress machinery. *(Superseded, #565: that evaluation was never built. `contributes_to` edges are links only and don't move goal progress; see the note under the §2 edge catalog.)* No new metrics tables — `engagement_metrics` already snapshots content performance.
- **`workflow_templates` is not retired.** It remains the automation-config store; a launch may reference the template that executes it. The two concepts stop being conflated.
- **Prediction fields live on the variant** as *latest-value* columns so "compare variants" is one indexed read. Full simulation-run history (per-agent transcripts, populations) is deliberately deferred (§9) — when it lands, runs will reference `variant_id` and these columns become a projection of the latest run, consistent with the `contacts` projection rule.

#### §4.2 Amendment B — slice 2.2 publish-flow boundaries (2026-08-15, kickoff for #34)

The DDL sketch above is approved verbatim. This amendment pins down the publish-flow
integration and edge-endpoint wiring that the sketch left implicit, so Dev has one
unambiguous boundary per deliverable.

**Publish flow — one choke point, two triggers.**

- `publishVariant(variantId, { platform?, publishedAt? })` in the launches/variants
  query layer is the *only* writer of `published_as` edges and the only path that sets
  `variants.status = 'published'`. Steps (single synchronous flow on the shared
  better-sqlite3 client):
  1. Load variant + parent launch; resolve `platform ?? launch.primaryPlatform`
     (validated against `PLATFORMS`).
  2. **Materialize if needed:** when `contentItemId` is null, `createContentItem()`
     with `origin: 'authored'`, `aiGenerated: true`, body from `variants.body`,
     `platformTarget` = resolved platform, status `'published'` when the variant was
     published externally via the agent-tool path, `'approved'` when materializing
     ahead of an in-app platform publish; set `variants.contentItemId`.
  3. Upsert `published_as` edge (variant → content) with properties
     `{ platform, published_at }` via `upsertGraphEdge` — edge multiplicity rule makes
     re-publish idempotent (same edge, refreshed properties).
  4. Set `variants.status = 'published'`.
- **Trigger 1 (agent tools, this slice's primary surface):** `upsert_variant` with
  `status: 'published'` must delegate to `publishVariant()` rather than writing the
  status column directly; direct status writes to `'published'` outside the choke
  point are an architectural smell.
- **Trigger 2 (existing in-app publisher):** `/api/content/publish` success path gains
  a small hook — after `updateContentItem(status: 'published')`, look up a variant by
  `contentItemId` (`idx_variants_content_item`) and, if found, call `publishVariant()`
  to write the edge and flip variant status. The browser publishers themselves are
  untouched.
- A standalone `materializeVariant(variantId)` (steps 1–2 only, content item
  `'draft'`) is optional in this slice; add it only if a test or tool needs
  pre-publish materialization.

**Edge-endpoint wiring (load-bearing, easy to miss).** `graph.ts`'s private
`nodeTable()` switch and the `graph-integrity` node resolution currently have no
`launch`/`variant` cases, so `upsertGraphEdge` would reject the new endpoints and the
integrity job would sweep their edges as orphans. Slice 2.2 must add both cases (the
enum values were reserved in Phase 1; no DDL change). `targets` and `published_as`
default to `shared` scope — no `LOCAL_ONLY_EDGE_TYPES` change.

**No dedicated edge tools.** `targets` (launch|variant → niche|org|contact) and
`contributes_to` (launch → goal) edges are written through the existing `upsert_edge`
tool, mirroring slice 2.1's `belongs_to_niche` precedent. The three new tools are
`query_launches` / `upsert_launch` / `upsert_variant` only; `query_launches` returns
variant summaries (id, label, status, predicted_score) and goal links from
`contributes_to` edges, scope-filtered by default (`includeLocalOnly` default false).
`upsert_launch` updates by explicit `id`, otherwise inserts (launch names are not
unique — no natural-key dedup, unlike niche slugs); handlers hardcode
`source: 'agent'`. `variant_type` is open text validated in the write path against a
small code-level registry (§5 rule); prediction fields are writable via
`upsert_variant` for future simulation agents.

### 4.3 Embeddings

```ts
// --- Embeddings (per-node derived vectors; ADR-022-4) ---
// Source of truth is this plain table. Search is app-side brute force at
// local-first scale; sqlite-vec may later ACCELERATE reads but never owns data.

export const embeddings = sqliteTable("embeddings", {
  id: text("id").primaryKey(),
  nodeType: text("node_type").notNull(),   // open text validated against the node registry
  nodeId: text("node_id").notNull(),
  kind: text("kind").notNull().default("profile"),
    // which facet was embedded: "profile" (contact/org synthesis) | "persona" |
    // "description" (niche/launch) | "body" (content/variant) — open vocabulary
  model: text("model").notNull(),          // embedding model id, e.g. "text-embedding-3-small"
  dims: integer("dims").notNull(),
  vector: blob("vector", { mode: "buffer" }).notNull(), // Float32Array, little-endian
  contentHash: text("content_hash").notNull(), // sha256 of the exact embedded text → staleness + idempotency
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull().default("shared"),          // inherits the MOST RESTRICTIVE scope of any source field (§5)
  createdAt: integer("created_at").notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at").notNull().default(sql`(unixepoch())`),
}, (table) => [
  uniqueIndex("idx_embeddings_node_kind_model").on(
    table.nodeType, table.nodeId, table.kind, table.model,
  ),
  index("idx_embeddings_model_kind").on(table.model, table.kind),
]);
```

Query layer (`src/lib/db/queries/embeddings.ts`):

- `upsertEmbedding(nodeType, nodeId, kind, model, vector, contentHash)` — no-op when `contentHash` matches (skip re-embedding unchanged text); polymorphic endpoint validated like edge endpoints (write-path check + `graph-integrity` orphan sweep).
- `semanticSearch({ nodeTypes, kind, model, queryVector, k, includeLocalOnly = false })` — loads candidate vectors filtered by `(model, kind, node_type)`, computes cosine in JS over `Float32Array` views, returns top-k `(nodeType, nodeId, score)`. At the target scale (≤ tens of thousands of nodes × ≤1536 dims ≈ tens of MB, worst case) a full scan is well under interactive latency; measured regression test guards this assumption so we know when ADR-022-4's revisit trigger fires.
- **Embedding-source rule (privacy):** the text assembled for embedding may only draw from `shared`-scoped rows and must never read `properties_private` or `local_only` interactions unless the caller explicitly builds a `local_only` embedding — in which case the row is stored `scope = 'local_only'` and excluded from GTM/simulation/export search by the same central filter as every other scoped read (§6 of the Phase 1 doc). The §6 zero-private-bytes invariant test extends to `semantic_search`.

Embedding *generation* (which model, batching, cost, refresh cadence) is a pipeline concern configured where personas are generated; this doc only fixes storage and the read interface. Slice 2.3 ships the table, the search, and an on-demand embed helper — not a bulk backfill of every node.

#### §4.3 Amendment C — slice 2.3 RTX-first embedding boundaries (2026-08-15, kickoff for #35)

The §4.3 DDL sketch and query-layer contract above are approved verbatim (additive
migration `0010`). This amendment fixes the embedding-*generation* boundary that §4.3
deliberately left open, per the product decision that Signals is a RealtimeX Local
App: **all LLM compute is delegated to the RealtimeX SDK proxy — no provider API keys
in Signals** (ADR-022-9). Vector storage and search stay Signals-owned per ADR-022-4
(now Accepted); RTX `/sdk/llm/vectors/*` is explicitly not used — vectors never leave
`~/.signals/`.

**RTX embed client (`src/lib/rtx/llm.ts`).**

- `rtx-manifest.json` `permissions` gains `llm.embed`; `RTX_SDK_PERMISSIONS` derives
  from the manifest, so `/sdk/register` picks it up with no register-path change.
- `rtxEmbed(inputs: string[])` follows the `sdk.ts` conventions (injectable
  `fetchImpl`/`env`, `x-app-id` header, result-object errors). It calls
  `POST /sdk/llm/embed` with `input` only — **no `provider`/`model` override in v1**:
  the proxy currently always uses the system default engine and treats overrides as
  planned, so sending them only invites `VALIDATION_ERROR`/`INVALID_MODEL`.
- Proxy payload limits are the client's contract: ≤100 inputs, ≤8,000 chars each.
  `assembleEmbedText` truncates to the limit, and `content_hash` is the sha256 of the
  exact (post-truncation) text sent.
- Failure is explicit, never silent: missing RTX env (`RTX_APP_ID`/API base),
  `PERMISSION_REQUIRED`, `PROVIDER_UNAVAILABLE`, and `EMBED_ERROR` each surface a
  typed result whose message says what to do (run inside RealtimeX / approve
  `llm.embed` in the Admin UI). There is no fallback provider path.
- Chat/content/workflow migration onto this module is a follow-up issue (#TBD, filed
  at PR time); this slice establishes the pattern with embed only.

**Model identity rule.** The stored `model` column is provider-qualified from the
response: `${provider}:${model}` (e.g. `native:default`,
`openai:text-embedding-3-large`). Rationale: the proxy may report the bare model as
literally `"default"`, and bare model names can collide across providers — the unique
key `(node_type, node_id, kind, model)` needs an unambiguous engine identity. `dims`
is stored from the response `dimensions`.

**Search follows the query's engine.** The `semantic_search` handler derives its model
filter from its own query-embed response, never from a constant: embed the query via
`rtxEmbed`, then search rows carrying that model key. After a system-default engine
swap, searches see only rows re-embedded under the new key — results shrink
gracefully instead of mixing incompatible vector spaces. As defense in depth (the
`"default"` alias can hide an engine change), `semanticSearch()` skips candidate rows
whose `dims` ≠ the query vector's length.

**Staleness semantics — `embedNodeIfStale(nodeType, nodeId, kind, { force? })`.**

- Assemble via `assembleEmbedText` → sha256 → compare against the *latest* row for
  `(node_type, node_id, kind)`; on match, skip with no RTX call; otherwise
  `rtxEmbed` → `upsertEmbedding`.
- Accepted gap: an engine swap the proxy reports under an unchanged
  `provider:model` string is invisible to the hash check; `force: true` exists for
  maintenance re-embeds. Revisit together with ADR-022-4's latency tripwire.
- v1 kind coverage (write-path validated per §5): `description` (niche, launch),
  `body` (content, variant), `profile` (contact, org). `persona` stays reserved for
  the persona epic.
- v1 assembles from `shared`-scope fields only, so every row lands
  `scope = 'shared'`; the `local_only` embedding path in §4.3's privacy rule stays
  dormant until a caller needs it. The §6 zero-private-bytes invariant test still
  extends to `semantic_search`.

**Integrity & latency tripwire.** `graph-integrity` gains an embeddings orphan sweep
(resolve `(node_type, node_id)` the same way edge endpoints are resolved; report
orphaned rows). The §4.3 latency regression test is pinned: synthetic corpus of
20,000 × 1536-dim vectors, `semanticSearch` top-10 under 250 ms — generous against
the interactive budget, but it trips on accidental quadratic work or per-row
deserialization mistakes, which is what fires ADR-022-4's revisit trigger.

**Agent tool.** `semantic_search({ query, nodeTypes?, kind?, k = 10, includeLocalOnly = false })`
per §8: embed query → `semanticSearch` → top-k `(nodeType, nodeId, score)` hydrated
with a display label via existing node lookups. `includeLocalOnly` is future-proofing
in v1 (no `local_only` rows are written yet) and stays for parity with `query_graph`.
When embeddings are unavailable (outside the RTX runtime, permission not granted),
the tool returns the client's actionable error verbatim rather than empty results.

**Out of scope confirmed:** bulk backfill, persona/clustering workflows, sqlite-vec,
UI, and migrating chat/content/workflows off `ANTHROPIC_API_KEY` (follow-up issue).

### 4.4 Org Identities

```ts
// --- Org Identities (org-level platform accounts; ADR-022-5) ---
// Deliberately mirrors contact_identities (typed table, real FK) rather than
// generalizing into a polymorphic identity table.

export const orgIdentities = sqliteTable("org_identities", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => orgs.id, { onDelete: "cascade" }),
  platform: text("platform").notNull(),    // open text validated against PLATFORMS (new-table rule, Phase 1 §5)
  platformUserId: text("platform_user_id").notNull(),
  platformHandle: text("platform_handle"),
  platformUrl: text("platform_url"),
  platformData: text("platform_data").default("{}"), // JSON raw-sync catch-all
  displayName: text("display_name"),
  bio: text("bio"),
  avatarUrl: text("avatar_url"),
  location: text("location"),
  websiteUrl: text("website_url"),
  isVerified: integer("is_verified", { mode: "boolean" }),
  followersCount: integer("followers_count"),
  followingCount: integer("following_count"),
  postsCount: integer("posts_count"),
  listedCount: integer("listed_count"),
  platformCreatedAt: integer("platform_created_at"),
  statsUpdatedAt: integer("stats_updated_at"),
  isPrimary: integer("is_primary").notNull().default(0),
  isActive: integer("is_active").notNull().default(1),
  lastSyncedAt: integer("last_synced_at"),
  syncErrors: text("sync_errors"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_org_identity_platform_user").on(table.platform, table.platformUserId),
  index("idx_org_identity_org").on(table.orgId),
]);

// --- Org Identity Metrics (snapshot pattern, mirrors identity_metrics) ---
// Separate table because identity_metrics.contact_identity_id is NOT NULL and
// relaxing it would be a forbidden mutation (§4 rule 1).

export const orgIdentityMetrics = sqliteTable("org_identity_metrics", {
  id: text("id").primaryKey(),
  orgIdentityId: text("org_identity_id")
    .notNull()
    .references(() => orgIdentities.id, { onDelete: "cascade" }),
  snapshotAt: integer("snapshot_at").notNull().default(sql`(unixepoch())`),
  followersCount: integer("followers_count"),
  followingCount: integer("following_count"),
  postsCount: integer("posts_count"),
  listedCount: integer("listed_count"),
  engagementRate: real("engagement_rate"),
  metadata: text("metadata").default("{}"),
}, (table) => [
  index("idx_org_identity_metrics_identity_time").on(table.orgIdentityId, table.snapshotAt),
]);
```

Cross-table ambiguity guard: the same platform account must not be claimed as both a contact identity and an org identity. The write path checks `contact_identities` for `(platform, platform_user_id)` before creating an org identity (and vice versa) and rejects with a "reassign, don't duplicate" error; `graph-integrity` reports any duplicates that slip through sync races. `graph_edges.src_type`/`dst_type` gain the `org_identity` value via the permitted one-time enum widen.

#### §4.4 Amendment D — slice 2.4 boundaries (2026-08-15, kickoff for #36)

The DDL sketch above is approved verbatim: one additive migration (next in sequence,
`0012`) containing exactly the two CREATE TABLEs and three indexes. **No backfill in
this slice** — there is no pre-existing org platform data to lift, so §4 rules 5–6
are not triggered; N-1 safety is by construction (rule 8: new tables are invisible to
old binaries) and the standard old-binary test covers it. Everything below pins down
what the sketch left implicit, corrected against a code audit of `main` @ `c6dcd14`.

**1. The enum widen is code-only — no DDL.** `graph_edges.src_type`/`dst_type` are
plain `text NOT NULL` in SQLite (verified: migration `0005` emits no CHECK
constraint; Drizzle text enums are TypeScript-level). The permitted §4-rule-4 widen
is therefore three code edits and zero migrations: add `org_identity` to both enum
arrays in `schema.ts` (which widens `GraphNodeType` automatically), to `NODE_TYPES`
in `agent-tools/graph-schemas.ts`, and a `case "org_identity": return orgIdentities`
in `graph.ts`'s `nodeTable()`. That single switch case is load-bearing twice over:
`validateEdgeEndpoints` (write path) and the `graph-integrity` edge/embedding orphan
sweeps all resolve endpoints through `nodeExists` → `nodeTable()`, so no separate
integrity-resolution change exists. `drizzle-kit generate` must emit nothing for the
enum edit — if it proposes a table rebuild, stop and escalate rather than commit it.
Accepted naming asymmetry: the existing `platform_identity` value continues to mean
*contact* identities (renaming an enum value in place is a forbidden mutation);
`org_identity` is its org counterpart. Extending `node-labels.ts` is optional (it has
a `default` branch), but any exhaustive `GraphNodeType` switch the compiler flags
must gain the new case.

**2. Dedup guard (ADR-022-5): one shared module, one typed error.** A shared helper
(suggested `src/lib/db/identity-claims.ts`) exports
`assertPlatformAccountUnclaimed(platform, platformUserId, { claimant: "contact" | "org", excludeId? })`
and a typed `PlatformAccountConflictError` carrying
`{ platform, platformUserId, claimedBy: { kind, id } }` with the
"reassign, don't duplicate" message. It is wired into all four write paths:
`createIdentity`/`updateIdentity` in `queries/identities.ts` (checks
`org_identities`) and `createOrgIdentity`/`updateOrgIdentity` (checks
`contact_identities`); update calls exclude the row's own claim. Sync callers treat
the throw like any other per-item sync error — no special casing. The check-then-
insert on the shared synchronous better-sqlite3 client is race-free within one
process; residual cross-process races are exactly what the integrity check (below)
is for.

**3. `graph-integrity` duplicate report is report-only.** New check: join the two
identity tables on `(platform, platform_user_id)` and report each pair under a new
issue kind (`duplicate_platform_account`, both row ids included), extending
`GraphIntegrityReport` additively the same way embedding issues were.
`repairGraphIntegrity` never touches these — ownership is a human/agent decision.

**4. Query layer mirrors `queries/identities.ts`; the lift helper is shared, and the
snapshot table must not be born dormant.** `src/lib/db/queries/org-identities.ts`
mirrors the contact file (`listOrgIdentitiesByOrg`, `getOrgIdentityById`,
`createOrgIdentity`, `updateOrgIdentity`, `deleteOrgIdentityForOrg`). The "stats
population hook" is the contact pattern: `liftIdentityStatsFromPlatformData` applied
on create/update — retype its stat-fields shape structurally so both identity tables
share the one helper (ADR-022-5's "shared TS helpers"). Platform is validated against
the `PLATFORMS` registry via `assertPlatform` (new-table rule, §5) — not the legacy
four-platform zod enum still used by the contact identities API route. Audit fact:
`identity_metrics` has **no production writer** on `main` — the contact snapshot
table is dormant pending sync epics. Do not mirror the dormancy:
`createOrgIdentity`/`updateOrgIdentity` append one `org_identity_metrics` row
whenever the write changes any of `followers_count` / `following_count` /
`posts_count` / `listed_count` (from explicit input or the lift), plus a
`listOrgIdentityMetrics(orgIdentityId, { limit? })` read helper. This write-path
append is the only population point available before Phase 3 needs history.
Populating `identity_metrics` the same way on the contact side is a follow-up issue
(file at PR time), not this slice.

**5. Agent tools: exactly two, and §8 is extended accordingly.** Audit facts: no
contact-identity agent tools exist (the "contact-identity tool precedent" for tools
is vacuous — contact identities are written by platform sync and REST routes only),
and there are no `/api/orgs` routes at all. Without tools, `org_identities` would be
write-unreachable until Phase 3. Slice 2.4 therefore ships (registry + schemas +
handlers + `realtimex-signals` skill docs; 25 → 27 tools):

- `query_org_identities({ orgId?, platform?, page?, pageSize? })` → `{ total,
  identities: [...] }` with the profile/stat columns. No `includeLocalOnly`
  parameter: identity rows carry no scope column (public platform facts, matching
  `contact_identities`); org-level scope filtering stays where it lives today
  (`query_orgs`, central export boundary).
- `upsert_org_identity({ id?, orgId, platform, platformUserId, ...profile/stat
  fields, platformData?, isPrimary?, isActive? })` — update by explicit `id`;
  otherwise, if `(platform, platformUserId)` already exists on the **same** org,
  update that row; if it exists on a different org or is claimed by a contact,
  surface `PlatformAccountConflictError` verbatim (reassignment must be deliberate:
  delete/repoint first, or pass the explicit `id`). Insert otherwise. Platform
  validated against `PLATFORMS`.
- These tools write no graph edges: org → org_identity connectivity is the typed FK
  (intra-aggregate); cross-node edges use the existing `upsert_edge` with the widened
  node type, per the slice 2.1/2.2 precedent.

**6. Tests.** Query-layer CRUD + lift; dedup guard in all four write paths including
self-exclusion on update and the typed error shape; snapshot-append on stat change
and no-append otherwise; integrity `duplicate_platform_account` report;
`org_identity` edge endpoints (valid upsert succeeds, orphan sweep flags a deleted
org identity); both tool handlers including conflict surfacing; migration/old-binary
test per repo convention; `npm run check` green.

**Out of scope confirmed:** polymorphic `platform_identities`, org explore-card UI,
sync adapter stubs (2.6, #37), contact-side `identity_metrics` population, and any
`/api/orgs` REST surface.

---

## 5. Vocabulary & Validation Rules (recap applied to Phase 2)

- `edge_type`, `interaction_type`, `variant_type`, `kind` (embeddings), and `platform` on **new** tables are open text validated in the write path against their registries/catalogs — adding a value is a code edit, not a migration.
- Status columns on new tables use Drizzle enums (widening later is the permitted rebuild).
- Polymorphic endpoints (`graph_edges`, `embeddings.node_*`) are validated on write and swept by `graph-integrity`, which gains two checks: orphaned `embeddings` rows and orphaned niche-membership edges after niche merge/archive (merge repoints `belongs_to_niche` edges to `merged_into_niche_id`, then archives the source niche).

---

## 6. Engagements Read Retirement

Phase 1 established `interactions` as the canonical event log with dual-write and a 1:1 `engagement_id` provenance link. Phase 2 moves **all product reads** to `interactions`; `engagements` is demoted to a write-side sync-provenance ledger (dedup by `platform_engagement_id`, raw `platform_data`). The table is **not** dropped in v0.5 — that would violate rule 1 and is at earliest a Phase 4 decision.

Current direct readers on `main` (audit 2026-08-14):

| Reader | What it reads | Port target |
|---|---|---|
| `src/lib/db/queries/analytics.ts` | engagement trends, inbound/outbound by week, top engaged contacts | same functions over `interactions` |
| `src/lib/db/queries/goals.ts` (historical auto-progress proposal; no production caller) | proposed engagement counts per goal window / workflow run | `interactions` (needs `workflow_run_id`) |
| `src/lib/db/queries/engagements.ts` | list by content post; dedup lookup; record | reads → `interactions` (needs `content_post_id`); `record` + dedup lookup **stay** (write path) |
| `src/app/dashboard/content/[id]/page.tsx` | per-post engagement list | via ported query |
| `src/app/dashboard/goals/goal-dialog.tsx`, `workflows/activate-dialog.tsx` | engagement-derived counts via API | via ported queries |
| `src/app/api/platforms/x/engage/route.ts` | **write** path | unchanged (dual-write continues) |

### 6.1 Additive parity columns on `interactions`

The blockers are three fields that only exist on `engagements`. All nullable — rule 1:

```ts
// interactions — Phase 2 additive columns
contentPostId: text("content_post_id").references(() => contentPosts.id),
platform: text("platform"),              // open text validated against PLATFORMS
workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
// + index("idx_interactions_content_post").on(table.contentPostId)
```

Dual-write starts populating them immediately; **`backfill-interaction-read-parity`** (idempotent `UPDATE … WHERE content_post_id IS NULL AND engagement_id IS NOT NULL`, provenance implied by the existing `engagement_id` link) copies them onto every already-backfilled row from its source engagement.

### 6.2 Port protocol (per reader)

1. Re-implement the query over `interactions` **behind the same exported signature**.
2. **Parity test**: seeded fixture written through the dual-write path; assert old and new implementations return equal results before the swap lands. (Sync-derived interactions are `scope = 'shared'`, so parity holds; manual `local_only` interactions appearing in *local* analytics is correct behavior for a local-first app — the export/simulation boundary is enforced centrally per Phase 1 §6, not in these dashboards.)
3. Delete the old read implementation in the same PR (dead code, not schema — rule 1 doesn't protect it) and mark `queries/engagements.ts` module-doc as "sync-provenance writes only".

End state: grep for `from(engagements)` / `FROM engagements` outside the write path and migrations returns nothing; enforced by a lint-style test so regressions can't sneak in.

### 6.3 Actor-only platform events — Amendment A (2026-08-14, ADR-022-8)

*Added after Review pass 3 on PR #38 escalated a contract conflict: slice 2.5 implementation relaxed `interactions.contact_id` to nullable (migration 0008 table rebuild) to represent contactless platform actions — owner outbound likes/replies via `x/engage`, anonymous inbound engagements — because `engagements.contact_id` is nullable but `interactions.contact_id` is not.*

**Ruling: the NOT NULL relaxation is rejected; contactless events get their own additive table.** Relaxing an existing NOT NULL is data-preserving DDL but violates rule 8, not just on paper: the shipped N-1 binary's `backfillEngagedWithEdges()` passes a NULL `contact_id` to `upsertGraphEdge()`, which throws `Graph edge source not found: contact:null` and aborts the startup backfill chain — a demonstrated rollback crash we cannot retroactively patch. The deeper issue is a category error: `interactions` is the **contact-relationship event log** (it feeds timelines, health scoring, `lastInteractionAt`); an action with no counterparty is **content activity**, not a relationship event. Model it where it belongs:

```ts
// --- Content Activities (contactless platform actions on content; ADR-022-8) ---
// Owner outbound actions (like/reply/share via engage routes) and anonymous
// inbound engagements. NOT a relationship event: no contact FK, never touches
// timelines, health, lastInteractionAt, or top-engaged analytics.

export const contentActivities = sqliteTable("content_activities", {
  id: text("id").primaryKey(),
  activityType: text("activity_type").notNull(), // same open vocabulary + mapping as interaction_type
  direction: text("direction", { enum: ["inbound", "outbound", "mutual"] }),
    // outbound = the workspace owner acting; inbound = anonymous counterparty
  summary: text("summary"),
  occurredAt: integer("occurred_at").notNull(),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull().default("shared"),          // platform-derived, like sync interactions
  source: text("source").notNull(),        // "sync:<platform>" | "backfill:engagements" | "agent"
  engagementId: text("engagement_id").references(() => engagements.id), // 1:1 provenance
  contentItemId: text("content_item_id").references(() => contentItems.id, { onDelete: "set null" }),
  contentPostId: text("content_post_id").references(() => contentPosts.id),
  platform: text("platform"),              // open text validated against PLATFORMS
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
  metadata: text("metadata").default("{}"),
  createdAt: integer("created_at").notNull().default(sql`(unixepoch())`),
}, (table) => [
  index("idx_content_activities_post").on(table.contentPostId),
  index("idx_content_activities_item_time").on(table.contentItemId, table.occurredAt),
  uniqueIndex("idx_content_activities_engagement").on(table.engagementId),
]);
```

Rules:

- **Routing at write time.** `syncInteractionFromEngagement` becomes a router: resolve the counterparty (direct `contact_id`, else content-post author via `resolveEngagementTargetContact`) — resolved → `interactions` row (with `contact_id` NOT NULL intact), unresolved → `content_activities` row. Idempotency: an engagement lands in exactly one table, checked by `engagement_id` in both before insert. `backfill-interactions` routes identically, which lands legacy contactless X actions in `content_activities` (keeps them visible in content history, per Review). Write-time resolution is final in Phase 2; promoting a later-identified counterparty from `content_activities` to `interactions` is optional `graph-integrity` future work, not a slice requirement.
- **Reader rules.** Contact-centric readers (relationship timeline, top-engaged contacts, `lastInteractionAt` projection, `engaged_with` edge aggregation) read `interactions` only — the exclusion of actor-only rows is now structural, not a WHERE clause. Content history and volume analytics (per-post activity list, inbound/outbound trends, goal engagement counts) read the **union** of both tables. Parity property: `interactions ∪ content_activities` reproduces the legacy `engagements` read set exactly, so the §6.2 parity tests need no NULL special-casing.
- **Migration mechanics.** PR #38 is unmerged, so migration 0008 never reached `main`: regenerate it as the `content_activities` CREATE TABLE, revert `interactions.contact_id` to `.notNull()` in `schema.ts`, and drop the table rebuild entirely. N-1 safety is restored by construction — old binaries can't see the new table (rule 8's design), and `interactions` is byte-identical to what they expect.
- Preserved from the pass-3 implementation: no synthetic self-contact, no CRM/top-contact pollution, counterparty resolution from content-post authorship, legacy contactless actions in content history.

---

## 7. Sync Adapter Stubs (instagram / facebook / threads)

The Phase 1 `PLATFORMS` registry already carries the new networks, but `PlatformAdapter.platform` in `src/lib/platforms/adapter.ts` is still typed `"x" | "linkedin" | "gmail" | "substack"`. Phase 2:

1. Widen `PlatformAdapter.platform` to the registry `Platform` type (type-level change, no behavior).
2. Add `capabilities` to the adapter contract (e.g. `{ oauth, contactSync, contentSync, engagementSync, statsSync }`) so the UI and sync scheduler gate features per platform instead of assuming full parity.
3. Ship `instagram/`, `facebook/`, `threads/` adapter stubs registered in `src/lib/platforms/index.ts` with all capabilities `false` and clearly-typed `NotImplementedError`s. This makes "add a network" a per-capability implementation task in follow-on epics, with connect-UI showing honest "coming soon" states, and lets manual/agent enrichment create identities for those platforms today (identities tables already accept them).

No schema change in this slice. Real API/browser sync implementations are separate epics per platform.

#### §7.1 Amendment E — slice 2.6 boundaries (2026-08-15, kickoff for #37)

The sketch above is confirmed: type widen, capabilities contract, three stubs, connect-UI
gating, tests; no schema change. The rulings below pin down what it left implicit,
corrected against a code audit of `main` @ `ecf377f`.

**1. Capabilities are static implementation facts in a dependency-free module — not
adapter state.** The connect UI (`src/app/dashboard/settings/page.tsx`) is a
`"use client"` component, while `getPlatformAdapter` is a server-only `require()`
factory whose adapters pull in DB and crypto concerns — capabilities therefore cannot
be read off adapter instances in the browser. New `src/lib/platforms/capabilities.ts`
(imports nothing beyond the `Platform` type) exports:

```ts
export interface PlatformCapabilities {
  oauth: boolean;          // connect/disconnect via OAuth from settings
  contactSync: boolean;    // import contacts/connections into the CRM
  contentSync: boolean;    // import the user's own posts/content items
  engagementSync: boolean; // import engagement events/metrics (incl. message-metadata interactions)
  statsSync: boolean;      // import profile/audience stats (incl. browser-scrape enrichment)
}
export const PLATFORM_CAPABILITIES: Partial<Record<Platform, PlatformCapabilities>>;
```

The map is keyed **only for platforms with a registered adapter** (x, linkedin, gmail,
instagram, facebook, threads). Absence from the map means "no adapter exists" (substack,
tiktok, youtube, bluesky, telegram, whatsapp) — a different fact from all-false, and
those platforms stay unmapped until their own slices. `PlatformAdapter` gains
`readonly capabilities: PlatformCapabilities`, and each adapter's value must be the map
entry itself — a test asserts referential identity, keeping one source of truth.

Semantic rule: a flag is `true` iff a shipped end-to-end code path exists behind it for
that platform *today*; when in doubt, `false` — the contract's entire value is honesty.
Capabilities are static per platform. Per-account/runtime entitlements (X Basic-tier
`syncCapable`, granted scopes) stay in account state and never leak into capabilities.

Proposed matrix, to be verified against code at implementation time (bias false):

| Platform | oauth | contactSync | contentSync | engagementSync | statsSync |
|---|---|---|---|---|---|
| x | ✓ | ✓ | ✓ | ✓ (tweet metrics) | ✓ (browser enrichment) |
| linkedin | ✓ | ✓ | ✗ | ✗ | ✗ |
| gmail | ✓ | ✓ | ✗ | ✓ (message metadata) | ✗ |
| instagram / facebook / threads | ✗ | ✗ | ✗ | ✗ | ✗ |

**2. Type widen + one typed error.** `PlatformAdapter.platform` becomes the registry
`Platform` type (type-only import from `@/lib/db/platforms`; adds no runtime
dependency). `NotImplementedError extends Error` lives beside the contract in
`src/lib/platforms/adapter.ts`, carries `{ platform: Platform; method: string }`, and
sets `name = "NotImplementedError"`. The factory's `default` case also throws it
(method `"getPlatformAdapter"`) so "no adapter registered" (substack et al. — the
current generic `Error`) and "stub method called" share one typed contract for callers,
with distinct messages.

**3. One stub implementation, three registrations.** A single `StubPlatformAdapter`
(suggested `src/lib/platforms/stub-adapter.ts`) implements the full contract with every
method throwing `NotImplementedError(platform, method)` — including
`getRateLimitState`: throw, don't fake empty state. `instagram/`, `facebook/`,
`threads/` directories each hold a one-class `adapter.ts` extending it (the directory
is the landing zone for the future real implementation, per §7's per-capability
follow-on framing); all three are registered in `getPlatformAdapter`. Do not copy the
stub body three times.

**4. Connect-UI gating is additive — no page refactor.** The settings page renders
three additional cards driven by the `PLATFORM_CAPABILITIES` entries with
`oauth: false` (derived from the map, not hardcoded names, not the whole registry).
`PlatformConnectionCard`'s `ConnectionStatus` union gains `"coming_soon"`: a secondary
"Coming soon" badge, an explanatory line noting identities for these platforms can
already be added manually or by agents, and **no Connect button or any click path** —
stub platforms must trigger zero network calls (no `/api/platforms/instagram|facebook|threads`
routes exist; do not add fetches that 404). Do not refactor the page's per-platform
state hooks into a generic loop in this slice — that cleanup rides with the first real
adapter implementation.

**5. Corrective, in scope: stale platform enums in dashboard API routes.** §7's premise
that manual enrichment "can create identities today" is currently false through the web
API: `api/contacts/route.ts`, `api/contacts/[id]/route.ts`,
`api/contacts/[id]/identities/route.ts`, `api/workflows/templates/route.ts`, and
`api/workflows/templates/[id]/route.ts` hard-code
`z.enum(["x", "linkedin", "gmail", "substack"])` and reject platforms the identity
tables (and the agent tools, via `PLATFORM_ENUM`) already accept. Replace those
literals with `z.enum(PLATFORM_ENUM)`. Validation-level only, no schema change; a
regression test creates an instagram identity through the API.

**6. Tests.** (a) factory returns an adapter for all six mapped platforms and throws
the typed error otherwise; (b) every mapped platform's adapter `capabilities` is
referentially the map entry; (c) stub methods throw `NotImplementedError` with correct
`platform`/`method`; (d) the three stub entries are all-false; (e) settings page shows
coming-soon cards for exactly the `oauth: false` map entries, with no connect
affordance; (f) API routes accept registry platforms (ruling 5). `npm run check` green.

No new ADR: nothing here changes schema or ownership; the capability-contract rationale
is recorded in this amendment.

---

## 8. Agent-Tool Impact (additive only)

The 19 registered tools are untouched. New tools (registry + schemas + handlers + `realtimex-signals` skill docs):

| Tool | Purpose | Notes |
|---|---|---|
| `query_niches` | list/search niches with member counts | scope-filtered by default |
| `upsert_niche` | create/update a niche (manual/agent curation) | membership itself via existing `upsert_edge` (`belongs_to_niche`) |
| `query_launches` | list launches with variant summaries + goal links | |
| `upsert_launch` | create/update a launch (brief, status, audience spec) | |
| `upsert_variant` | add/update a variant under a launch | prediction fields writable by simulation agents |
| `semantic_search` | top-k nodes by embedding similarity | `includeLocalOnly?: boolean` default `false`, same auditability rationale as `query_graph` |
| `query_org_identities` | list org platform identities with profile/stat fields | *(Amendment D)* no scope param — identity rows are unscoped public platform facts |
| `upsert_org_identity` | create/update an org platform identity | *(Amendment D)* natural-key update within same org; cross-claim conflicts surface the reassign error |

`query_graph` / `upsert_edge` need no signature change — new node types and edge types are new *values* through existing open-text parameters, which is additive for callers.

---

## 9. Follow-On Boundaries (documented, not designed here)

- **Persona generation workflow** (separate epic): inputs = identities + content + shared-scope interactions; outputs = new `contact_personas` version + `belongs_to_niche` edges + `embeddings(kind='persona')` row. All storage hooks exist after slices 2.1/2.3; the epic owns prompting, cadence, cost, and supersede orchestration.
- **Niche clustering workflow** (separate epic, ADR-022-6): consumes `embeddings` + graph; writes `niches` (`source = 'clustering:<run>'`) and membership edges; owns merge/prune decisions. Schema is algorithm-neutral.
- **Wind Tunnel simulation-run storage** (Phase 3): per-run populations, transcripts, calibration. Will FK to `variants`; the prediction columns in §4.2 then become a latest-run projection.
- **Org explore card UI**, full multi-network sync implementations: separate epics; schema stops being the blocker after 2.4/2.6.

---

## 10. Sequenced Implementation Slices

Each slice = one Dev child issue = DDL (if any) + query layer + tests + agent tools, honoring the §4 rules (DDL and backfill separate, backfills idempotent + provenance-tagged, old-binary test).

| Slice | Content | Depends on | Parallel group |
|---|---|---|---|
| **2.1 Niches** | `niches` DDL; `belongs_to_niche` write/read in graph query layer; `backfill-niches-from-interests`; `query_niches` / `upsert_niche` tools; integrity-job niche checks | — | A |
| **2.2 Launches & variants** | `launches` + `variants` DDL; `targets` / `published_as` edge support; publish flow creates content link + edge; `query_launches` / `upsert_launch` / `upsert_variant` tools | — | A |
| **2.3 Embeddings** | `embeddings` DDL; RTX embed client (`src/lib/rtx/llm.ts` + `llm.embed` permission, Amendment C); vector query layer + cosine search + latency regression test; embed-on-demand helper; `semantic_search` tool; §6 privacy invariant extension | — (embeds niches too if 2.1 landed) | B |
| **2.4 Org identities** | `org_identities` + `org_identity_metrics` DDL; `org_identity` enum widen on `graph_edges`; dedup-vs-contact guard; query layer; stats population hook in sync/enrichment | — | B |
| **2.5 Engagements read retirement** | `interactions` parity columns DDL; `content_activities` DDL for contactless events (§6.3, Amendment A); routed dual-write + `backfill-interaction-read-parity`; port analytics/goals/content readers (union reads per §6.3) with parity tests; no-direct-reads lint test | — | A |
| **2.6 Adapter stubs** | adapter `platform` type widen + `capabilities` contract; instagram/facebook/threads stubs; connect-UI gating | — | B |

All six slices are mutually independent at the schema level (Phase 1 already reserved the node-type enum values), so ordering is a review-bandwidth choice; the suggested sequence is 2.1 → 2.5 → 2.2 → 2.4 → 2.3 → 2.6, front-loading the two slices that unblock follow-on epics (clustering needs 2.1; single read model de-risks everything else). Recommended: land 2.1 and 2.5 first (group A), then the rest in any order.

---

## ADR Summary (Phase 2)

**ADR-022-4: Embeddings in a plain SQLite table with app-side search; extensions may accelerate, never own.** — Accepted (confirmed unchanged by Amendment C for slice 2.3). Context: spec requires embeddings + semantic search; stack is SQLite + Drizzle, local-first, no vector DB; native extensions (sqlite-vec) complicate the `npx signals` install matrix. Decision: `embeddings` table keyed `(node_type, node_id, kind, model)` with Float32 BLOB vectors and `content_hash` staleness; brute-force cosine in the query layer behind `semanticSearch()`; if scale outgrows it (regression test is the tripwire), adopt sqlite-vec as a derived index behind the same interface. Consequences: zero install risk, trivially correct, easy re-embedding; cost is O(n) scans — acceptable at tens of thousands of nodes, and the revisit path is contained to one module.

**ADR-022-5: Separate typed `org_identities` table, not a generalized polymorphic identity table.** — Accepted (Amendment D, slice 2.4 kickoff). Context: orgs need platform identities; options were (a) new `org_identities` mirroring `contact_identities`, (b) generalized `platform_identities(owner_type, owner_id)`, (c) widening `contact_identities` with a nullable org FK. Decision: (a), consistent with ADR-022-1's typed-node philosophy — real FK with cascade, no polymorphic endpoints to integrity-sweep, `contact_identities` and its heavy read paths untouched; (b) would re-introduce app-enforced integrity for the highest-churn sync surface and force a risky migration of existing identities; (c) muddies NOT NULL semantics (forbidden mutation). Consequences: some column-shape duplication (mitigated by shared TS helpers) and a mirrored `org_identity_metrics` snapshot table; cross-table account-claim ambiguity handled by a write-path guard + integrity check.

**ADR-022-6: Niche membership as graph edges; clustering computation is workflow-owned.** — Proposed. Context: niches must be queryable across contacts *and* orgs with confidence and provenance; clustering algorithms/models will change frequently. Decision: `niches` stores results with provenance (`source`), membership is `belongs_to_niche` edges (edge overlay is the junction — scope, weight, provenance, indexes for free); the clustering job is a workflow (`workflow_runs`-tracked) outside this schema, and persona `interests` JSON becomes a maintained projection seeded backward via backfill. Consequences: schema survives algorithm churn; bad clustering runs are surgically deletable by `source` tag; cost is that "interests" exist in two places until Phase 3 UI reads edges, governed by the projection rule.

**ADR-022-7: Launches/variants as typed nodes joined to the existing content pipeline; simulation storage deferred.** — Proposed. Context: GTM flow needs brief → variants → publish → outcomes with goal linkage; `workflow_templates` conflates automation config with campaign identity; full Wind Tunnel storage is not in scope. Decision: `launches` (with optional `workflow_template_id` provenance) and `variants` (FK to launch — intra-aggregate, so a real FK, not an edge); publishing materializes a variant into `content_items` + `published_as` edge so real outcomes flow through existing interactions/metrics/goal machinery; latest prediction values live on the variant row as a projection-in-waiting for Phase 3 simulation runs. Consequences: variant comparison is one indexed read and no metrics duplication; cost is prediction history absent until simulation-run storage lands, and the launch/template split must be explained in docs.

**ADR-022-8: Contactless platform events in a separate `content_activities` table; `interactions.contact_id` stays NOT NULL.** — Accepted (Amendment A, resolves Review pass-3 escalation on PR #38). Context: owner outbound actions and anonymous engagements have no counterparty contact; `engagements.contact_id` is nullable but `interactions.contact_id` is not, and slice 2.5 needs these events in the product read model. Options: (a) relax `interactions.contact_id` to nullable — rejected: the table rebuild violates rule 1's spirit and rule 8's letter, with a demonstrated N-1 rollback crash (`backfillEngagedWithEdges` → `upsertGraphEdge('contact:null')` aborts the shipped binary's startup backfill chain, unpatchable retroactively); (b) synthetic self-contact — rejected in review pass 2: pollutes CRM lists and top-engaged analytics; (c) permanent read carve-out on `engagements` — rejected: makes the enum-locked sync ledger load-bearing forever and forecloses its Phase 4+ drop. Decision: (d) additive `content_activities` table; write path routes each engagement by counterparty resolution; contact-centric readers stay `interactions`-only (structural exclusion), content/volume readers union both tables. Consequences: N-1 safe by construction (new tables are invisible to old binaries); legacy parity is exact (`interactions ∪ content_activities` = legacy `engagements` reads); the domain distinction relationship-event vs content-activity is now in the schema, not in WHERE clauses; cost is a second event table and a routed write path with two-table idempotency checks.

**ADR-022-9: All LLM compute via the RealtimeX SDK proxy; no provider API keys in Signals; vectors stay local.** — Accepted (Amendment C, product decision 2026-08-15). Context: Signals ships as a RealtimeX Local App; direct provider keys (`ANTHROPIC_API_KEY` today, OpenAI/Serper/Tavily prospectively) mean per-user key management, duplicate spend controls, and a second trust surface, while the RTX SDK proxy already exposes permission-gated `llm.chat` / `llm.embed` / `llm.providers`. Options: (a) keep direct provider SDKs per feature — rejected: key sprawl and non-uniform failure modes across features; (b) RTX proxy for all LLM compute, Signals SQLite for vector storage — chosen; (c) RTX proxy plus RTX-managed vector storage (`/sdk/llm/vectors/*`) — rejected: embeddings are derived from scoped CRM data, and ADR-022-4's ownership model plus the §6 scope filter only hold if vectors stay in `~/.signals/`. Decision: (b), starting with embeddings in slice 2.3 (`src/lib/rtx/llm.ts`, `llm.embed` permission); chat/content/workflow migration is a follow-up issue reusing the same module. Consequences: zero key management and user-visible permission grants; embedding features fail clearly outside the RTX runtime instead of degrading silently; model selection is deferred to the system default engine until the proxy implements overrides — which forces Amendment C's provider-qualified model identity rule and search-follows-query semantics.
