// Synthetic boot benchmark fixture. Run only in an isolated test-farm data dir.
const { resolve } = require("node:path");
const Database = require("better-sqlite3");

const { farmDataDirectory } = require("./boot-health-farm-dir.cjs");
const data = farmDataDirectory(process.env);
const dbFile = resolve(data, "data.db");
if (require("node:fs").realpathSync(dbFile) !== dbFile) throw new Error("Synthetic fixture requires a database inside its data directory");
const sqlite = new Database(dbFile, { fileMustExist: true });
const payload = JSON.stringify({ fixture: "x".repeat(700) });
const addOrg = sqlite.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)");
const addContact = sqlite.prepare("INSERT INTO contacts (id, name) VALUES (?, ?)");
const addEmployment = sqlite.prepare("INSERT INTO contact_employments (id, contact_id, org_id, title, source) VALUES (?, ?, ?, ?, ?)");
const addIdentity = sqlite.prepare("INSERT INTO contact_identities (id, contact_id, platform, platform_user_id) VALUES (?, ?, ?, ?)");
const addContent = sqlite.prepare("INSERT INTO content_items (id, content_type, body) VALUES (?, ?, ?)");
const addInteraction = sqlite.prepare("INSERT INTO interactions (id, contact_id, interaction_type, occurred_at, scope, source, content_item_id) VALUES (?, ?, 'like', ?, 'shared', 'fixture', ?)");
const addEdge = sqlite.prepare("INSERT INTO graph_edges (id, src_type, src_id, dst_type, dst_id, edge_type, properties) VALUES (?, ?, ?, ?, ?, ?, ?)");
const seed = sqlite.transaction(() => {
  for (let i = 0; i < 800; i++) addOrg.run(`fixture-org-${i}`, `Fixture Org ${i}`);
  for (let i = 0; i < 8_000; i++) {
    const contact = `fixture-contact-${i}`;
    addContact.run(contact, `Fixture Contact ${i}`);
    addEmployment.run(`fixture-employment-${i}`, contact, `fixture-org-${i % 800}`, `Role ${i % 20}`, "fixture");
    addIdentity.run(`fixture-identity-${i}`, contact, "x", `fixture-x-${i}`);
  }
  for (let i = 0; i < 24_000; i++) addContent.run(`fixture-content-${i}`, "post", `Synthetic post ${i}`);
  for (let i = 0; i < 8_000; i++) {
    for (let item = 0; item < 2; item++) {
      for (let event = 0; event < 2; event++) {
        addInteraction.run(`fixture-interaction-${i}-${item}-${event}`, `fixture-contact-${i}`,
          1_700_000_000 + event, `fixture-content-${(i + item * 571) % 4_000}`);
      }
    }
  }
  for (let i = 4_000; i < 24_000; i++) {
    addInteraction.run(`fixture-wide-interaction-${i}`, "fixture-contact-0",
      1_700_000_000 + i, `fixture-content-${i}`);
  }
  for (let i = 0; i < 55_800; i++) {
    addEdge.run(`fixture-edge-${i}`, "contact", `fixture-contact-${i % 8_000}`, "content", `fixture-content-${(Math.floor(i / 8_000) * 571 + i % 4_000) % 4_000}`, "mentioned_in", payload);
  }
});
seed();
const sizeMiB = Math.round(sqlite.pragma("page_count", { simple: true }) * sqlite.pragma("page_size", { simple: true }) / 1048576);
// Counted, not typed: contact 0 has the 20,000 wide items and its own two.
const count = sql => sqlite.prepare(sql).pluck().get();
const rows = ["orgs", "contacts", "contact_employments", "contact_identities", "content_items", "interactions", "graph_edges"]
  .map(table => `${table}=${count(`SELECT count(*) FROM ${table}`)}`).join(" ");
const wide = count("SELECT count(DISTINCT content_item_id) FROM interactions WHERE contact_id = 'fixture-contact-0'");
console.log(`[boot-fixture] ${rows} wide_contact_groups=${wide} db_mib=${sizeMiB}`);
sqlite.close();
