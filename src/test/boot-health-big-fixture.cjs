// Synthetic boot benchmark fixture. Run only in an isolated test-farm data dir.
const { resolve, sep } = require("node:path");
const Database = require("better-sqlite3");

const root = process.env.TESTFARM_RUN_DIR && resolve(process.env.TESTFARM_RUN_DIR);
const data = process.env.SIGNALS_DATA_DIR && resolve(process.env.SIGNALS_DATA_DIR);
if (process.env.TESTFARM !== "1" || !root || !data || !data.startsWith(root + sep)) {
  throw new Error("Synthetic fixture requires a test-farm data directory");
}
const sqlite = new Database(resolve(data, "data.db"));
const payload = JSON.stringify({ fixture: "x".repeat(700) });
const addOrg = sqlite.prepare("INSERT INTO orgs (id, name) VALUES (?, ?)");
const addContact = sqlite.prepare("INSERT INTO contacts (id, name) VALUES (?, ?)");
const addEmployment = sqlite.prepare("INSERT INTO contact_employments (id, contact_id, org_id, title, source) VALUES (?, ?, ?, ?, ?)");
const addIdentity = sqlite.prepare("INSERT INTO contact_identities (id, contact_id, platform, platform_user_id) VALUES (?, ?, ?, ?)");
const addContent = sqlite.prepare("INSERT INTO content_items (id, content_type, body) VALUES (?, ?, ?)");
const addEdge = sqlite.prepare("INSERT INTO graph_edges (id, src_type, src_id, dst_type, dst_id, edge_type, properties) VALUES (?, ?, ?, ?, ?, ?, ?)");
const seed = sqlite.transaction(() => {
  for (let i = 0; i < 800; i++) addOrg.run(`fixture-org-${i}`, `Fixture Org ${i}`);
  for (let i = 0; i < 8_000; i++) {
    const contact = `fixture-contact-${i}`;
    addContact.run(contact, `Fixture Contact ${i}`);
    addEmployment.run(`fixture-employment-${i}`, contact, `fixture-org-${i % 800}`, `Role ${i % 20}`, "fixture");
    addIdentity.run(`fixture-identity-${i}`, contact, "x", `fixture-x-${i}`);
  }
  for (let i = 0; i < 4_000; i++) addContent.run(`fixture-content-${i}`, "post", `Synthetic post ${i}`);
  for (let i = 0; i < 55_800; i++) {
    addEdge.run(`fixture-edge-${i}`, "contact", `fixture-contact-${i % 8_000}`, "content", `fixture-content-${(Math.floor(i / 8_000) * 571 + i % 4_000) % 4_000}`, "mentioned_in", payload);
  }
});
seed();
const sizeMiB = Math.round(sqlite.pragma("page_count", { simple: true }) * sqlite.pragma("page_size", { simple: true }) / 1048576);
console.log(`[boot-fixture] orgs=800 contacts=8000 employments=8000 identities=8000 content_items=4000 graph_edges=55800 db_mib=${sizeMiB}`);
sqlite.close();
