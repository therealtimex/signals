// Seeds data that startup maintenance must treat the same however it is paged: records to repair,
// records to leave alone, and leftovers no step should look at. Also reads a database back in a
// form two runs can be compared in. Takes an open better-sqlite3 connection; test data only.
const OLD = 1_700_000_000;
const STAMPS = ["created_at", "updated_at", "first_seen_at", "last_seen_at", "generated_at"];

function seedBootParity(sqlite) {
  const columns = new Map();
  const add = (table, row) => {
    if (!columns.has(table)) {
      columns.set(table, new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name)));
    }
    const values = { ...Object.fromEntries(STAMPS.filter(name => columns.get(table).has(name)).map(name => [name, OLD])), ...row };
    const names = Object.keys(values);
    sqlite.prepare(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...Object.values(values));
  };
  const pad = i => String(i).padStart(3, "0");
  const contact = (id, extra) => { add("contacts", { id: `seed-${id}`, name: id, created_source: "manual", ...extra }); return `seed-${id}`; };
  const org = (id, extra) => { add("orgs", { id: `seed-${id}`, name: id, created_source: "manual", ...extra }); return `seed-${id}`; };
  let edges = 0;
  const edge = (srcType, src, type, dstType, dst, extra) => add("graph_edges", { id: `seed-edge-${pad(++edges)}`,
    src_type: srcType, src_id: src, edge_type: type, dst_type: dstType, dst_id: dst, scope: "shared", source: "manual", ...extra });
  const worksAt = (src, dst, title, extra) => edge("contact", src, "works_at", "org", dst,
    { properties: JSON.stringify({ title, is_current: true }), ...extra });
  let stints = 0;
  const stint = (contactId, orgId, title, extra) => add("contact_employments", { id: `seed-stint-${pad(999 - ++stints)}`,
    contact_id: contactId, org_id: orgId, title, is_current: 1, source: "fixture", ...extra });
  let items = 0;
  const content = extra => { const id = `seed-content-${pad(++items)}`; add("content_items", { id, content_type: "post", ...extra }); return id; };

  sqlite.transaction(() => {
    const orgs = Array.from({ length: 40 }, (_, i) => org(`org-${pad(i)}`));

    // works_at edges with no employment row: the company and title are recorded nowhere else.
    for (let i = 0; i < 30; i++) worksAt(contact(`leftover-${pad(i)}`), orgs[i], `Only here ${i}`, { source: "backfill:contacts-company" });
    const wideLeftover = contact("leftover-wide");
    for (const [i, id] of orgs.entries()) worksAt(wideLeftover, id, `Only here ${i}`);

    // Employment rows: edge missing, already right, out of date, stale beside a real one.
    for (let i = 0; i < 30; i++) stint(contact(`edge-missing-${pad(i)}`), orgs[i], `Role ${i}`);
    const same = contact("edge-same"); stint(same, orgs[0], "Same");
    worksAt(same, orgs[0], "Same", { properties: JSON.stringify({ title: "Same", is_current: true, start_date: null }), weight: 0.5 });
    const changed = contact("edge-changed"); stint(changed, orgs[0], "New title"); worksAt(changed, orgs[0], "Old title");
    const stale = contact("edge-stale"); stint(stale, orgs[0], "Real"); worksAt(stale, orgs[1], "Left");
    const hidden = contact("edge-private"); stint(hidden, orgs[2], "Private", { scope: "local_only" });

    // A narrow and a wide contact with equal stints at one org: only their order picks the title.
    for (const [name, count] of [["ties-narrow", 5], ["ties-wide", 40]]) {
      const id = contact(name);
      for (let i = 0; i < count; i++) {
        stint(id, orgs[i], "Past", { is_current: 0, started_at: OLD - 900 });
        stint(id, orgs[i], "First equal", { started_at: i % 2 ? OLD - 500 : null });
        stint(id, orgs[i], "Second equal", { started_at: i % 2 ? OLD - 500 : null });
        stint(id, orgs[i], "Private", { scope: "local_only", started_at: OLD - 100 });
      }
      stint(id, orgs[0], "Undated", { created_at: OLD + 5 });
    }
    worksAt("seed-ties-wide", org("org-stale-wide"), "Left");

    // Personas: two contacts name one new niche; the first inserted decides its name and scope.
    const persona = (id, contactId, interests, extra) => add("contact_personas", { id: `seed-persona-${id}`, contact_id: contactId,
      interests: typeof interests === "string" ? interests : JSON.stringify(interests), confidence: 0.7, ...extra });
    persona("z", contact("private-first"), ["Solar Power"], { scope: "local_only" });
    persona("a", contact("shared-second"), ["solar power"]);
    persona("y", contact("shared-first"), ["Wind Power"]);
    persona("b", contact("private-second"), ["wind power"], { scope: "local_only" });
    for (let i = 0; i < 40; i++) persona(`page-${pad(99 - i)}`, contact(`persona-${pad(i)}`), [`Topic ${i % 7}`, `TOPIC ${i % 5}`], { scope: i % 3 ? "shared" : "local_only" });
    persona("old", contact("superseded"), ["Never projected"], { status: "superseded" });
    persona("broken", contact("broken-json"), "{not json");
    const niche = (id, extra) => { add("niches", { id: `seed-niche-${id}`, name: id, slug: id, source: "manual", ...extra }); return `seed-niche-${id}`; };
    edge("contact", contact("niche-leftover"), "belongs_to_niche", "niche", niche("kept"), { weight: 0.2 });
    edge("contact", "seed-niche-leftover", "belongs_to_niche", "niche", niche("merged", { status: "merged" }));
    edge("contact", "seed-shared-first", "belongs_to_niche", "niche", niche("known"), { weight: 0.3, source: "manual" });
    persona("known", contact("known-interest"), ["known"]);

    // Engagements still to copy, already copied, and without a counterparty.
    add("platform_accounts", { id: "seed-account", platform: "x", display_name: "Fixture", auth_type: "session" });
    const fan = contact("fan");
    for (let i = 0; i < 60; i++) {
      const item = content(i % 2 ? { contact_id: "seed-edge-same" } : {});
      const post = i % 3 ? `seed-post-${pad(i)}` : null;
      if (post) add("content_posts", { id: post, content_item_id: item, platform_account_id: "seed-account" });
      const id = `seed-engagement-${pad(99 - i)}`;
      add("engagements", { id, contact_id: i % 4 ? fan : null, engagement_type: "like", direction: "inbound",
        content_post_id: post, platform: "x", source: "timeline", created_at: OLD + i });
      if (i % 5 === 0) add("interactions", { id: `seed-copied-${pad(i)}`, contact_id: fan, interaction_type: "like",
        occurred_at: OLD + i, scope: "shared", source: "fixture", engagement_id: id, content_item_id: item });
      else if (i % 7 === 0) add("content_activities", { id: `seed-activity-${pad(i)}`, activity_type: "like",
        occurred_at: OLD + i, source: "fixture", engagement_id: id });
    }

    // Shared, private and content-free interactions, plus engaged_with edges with none behind them.
    let logged = 0;
    const interaction = (contactId, item, scope = "shared") => add("interactions", { id: `seed-interaction-${pad(++logged)}`,
      contact_id: contactId, interaction_type: "like", occurred_at: OLD, scope, source: "fixture", content_item_id: item });
    const engaged = (contactId, item, count, extra) => edge("contact", contactId, "engaged_with", "content", item,
      { properties: JSON.stringify({ count, engagement_type: "aggregated" }), ...extra });
    const wideFan = contact("wide-fan");
    for (let i = 0; i < 60; i++) for (let n = 0; n <= i % 3; n++) interaction(wideFan, `seed-content-${pad(i + 1)}`);
    engaged(wideFan, "seed-content-001", 1); // already right
    engaged(wideFan, "seed-content-002", 9); // out of date
    for (let i = 0; i < 30; i++) interaction(contact(`fan-${pad(i)}`), `seed-content-${pad(i + 1)}`, i % 4 ? "shared" : "local_only");
    interaction("seed-fan-001", null);
    for (let i = 0; i < 30; i++) engaged(contact(`engaged-leftover-${pad(i)}`), `seed-content-${pad(i + 1)}`, 4);

    // Birth provenance: matched by a child record or an edge, and unmatched.
    const born = (id, source) => {
      const contactId = contact(id, { created_source: null });
      if (source) add("contact_channels", { id: `seed-channel-${id}`, contact_id: contactId, channel_type: "email",
        value: `${id}@example.test`, value_normalized: `${id}@example.test`, source });
      return contactId;
    };
    for (let i = 0; i < 30; i++) born(`born-agent-${pad(i)}`, "agent:create_contact");
    for (let i = 0; i < 30; i++) born(`born-unknown-${pad(i)}`);
    born("born-takeout", "import:gmail_takeout"); born("born-gmail", "sync:gmail_contacts");
    edge("contact", born("born-x"), "follows", "contact", same, { source: "sync:x" });
    edge("contact", born("born-archive"), "follows", "contact", same, { source: "import:x_archive" });
    for (const source of ["ui", "agent", "email_domain", "agent:create_org", "elsewhere"]) org(`org-born-${source}`, { created_source: null, source });

    // Integrity: missing ends and archived contacts go; other edge types stay.
    for (let i = 0; i < 30; i++) edge("contact", `seed-gone-${pad(i)}`, "knows", "contact", same);
    edge("contact", contact("archived", { metadata: JSON.stringify({ archived: 1 }) }), "knows", "contact", same);
    for (let i = 0; i < 30; i++) edge("contact", same, "knows", "contact", `seed-fan-${pad(i)}`, { properties: JSON.stringify({ note: i }) });
    const embedding = (id, nodeId) => add("embeddings", { id: `seed-embedding-${id}`, node_type: "contact", node_id: nodeId,
      model: "fixture", dims: 1, vector: Buffer.alloc(4), content_hash: id });
    embedding("kept", same); embedding("orphan", "seed-gone-000");
  })();
}

/**
 * Every row of every table. A row the run created gets a name instead of its random id, and any
 * time the run wrote reads "now", so a seeded row differs exactly when the run touched it.
 */
function bootParitySnapshot(sqlite) {
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name").all().map(row => row.name);
  const rows = new Map(tables.map(table => [table, sqlite.prepare(`SELECT * FROM "${table}"`).all()]));
  const names = new Map();
  for (const row of rows.get("niches")) if (!row.id.startsWith("seed-")) names.set(row.id, `new niche ${row.slug}`);
  for (const table of ["interactions", "content_activities"]) {
    for (const row of rows.get(table)) if (!row.id.startsWith("seed-")) names.set(row.id, `new ${table} for ${row.engagement_id}`);
  }
  for (const row of rows.get("graph_edges")) if (!row.id.startsWith("seed-")) names.set(row.id, "new edge");
  return Object.fromEntries(tables.map(table => [table, rows.get(table).map(row => JSON.stringify(row, (key, value) => {
    if (typeof value === "string") return names.get(value) ?? value;
    return key.endsWith("_at") && value > OLD + 50_000_000 ? "now" : value;
  })).sort()]));
}

module.exports = { seedBootParity, bootParitySnapshot };
