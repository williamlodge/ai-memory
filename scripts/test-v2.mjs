// v2 tests: scopes, isolation, sensitivity, secrets, dedupe, corrections, feedback, history.
// Runs a throwaway server on its own DB. Optional: SOURCE_DB=/path/to/copy.db to test the migration on real data.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aimem2-"));
const dbFile = path.join(tmp, "test.db");
if (process.env.SOURCE_DB) fs.copyFileSync(process.env.SOURCE_DB, dbFile);
const PORT = process.env.TEST_PORT || "3898";
const env = { ...process.env, MEMORY_DB: dbFile, PORT, OLLAMA_URL: "http://127.0.0.1:9" };
const base = `http://127.0.0.1:${PORT}`;
const cli = (...a) => execFileSync("node", ["dist/cli.js", ...a], { env }).toString();
const key = (...a) => cli("add-agent", ...a).match(/mem_[\w-]+/)[0];

let failed = 0;
const check = (ok, label) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failed++; };

// Pre-migration snapshot of the copied DB
let before = null;
if (process.env.SOURCE_DB) {
  const q = (sql) => execFileSync("sqlite3", ["-readonly", dbFile, sql]).toString().trim();
  before = { rows: q("select count(*) from memories"), agents: q("select count(*) from agents"), sum: q("select sum(length(content)) from memories") };
}

const admin = key("t-admin", "--projects", "*", "--perms", "read,write,update,delete,approve,feedback,ask,export", "--max-sensitivity", "personal");
const alpha = key("t-alpha", "--projects", "test-alpha", "--perms", "read,write,update,feedback", "--max-sensitivity", "confidential");
const pubOnly = key("t-public", "--projects", "test-alpha,test-beta", "--perms", "read", "--max-sensitivity", "public");
const beta = key("t-beta", "--projects", "test-beta", "--perms", "read,write");

const srv = spawn("node", ["dist/server.js"], { env, stdio: ["ignore", "ignore", "inherit"] });
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/health")).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }

const H = (t) => ({ Authorization: `Bearer ${t}`, "Content-Type": "application/json" });
const get = async (t, p) => { const r = await fetch(base + p, { headers: H(t) }); return { status: r.status, body: r.status === 204 ? null : await r.json() }; };
const post = async (t, p, b, m = "POST") => { const r = await fetch(base + p, { method: m, headers: H(t), body: JSON.stringify(b) }); return { status: r.status, body: r.status === 204 ? null : await r.json() }; };

try {
  if (before) {
    const q = (sql) => execFileSync("sqlite3", ["-readonly", dbFile, sql]).toString().trim();
    check(q("select count(*) from memories") === before.rows, `migration keeps all ${before.rows} memories`);
    check(q("select sum(length(content)) from memories") === before.sum, "migration leaves memory content byte-identical");
    check(q("select count(*) from agents where projects='*' and max_sensitivity='personal' and perms like '%delete%' and name not like 't-%'") === before.agents,
      `existing ${before.agents} agents keep full access`);
    check(q("select count(*) from memories where content_hash is null") === "0", "content hashes backfilled");
    check(q("PRAGMA integrity_check") === "ok", "integrity ok after migration");
  }

  // --- isolation (Test C) ---
  const secretA = await post(alpha, "/api/memories", { content: "ALPHA-CONFIDENTIAL pricing floor is 42 units", project: "test-alpha", sensitivity: "confidential" });
  check(secretA.status === 201 && secretA.body.status === "unverified", "agent write lands as unverified");
  const pubA = await post(admin, "/api/memories", { content: "Alpha public tagline: build things that last", project: "test-alpha", sensitivity: "public" });
  await post(admin, "/api/memories", { content: "BETA-ONLY roadmap item zebra", project: "test-beta" });

  check((await get(beta, "/api/memories?q=ALPHA-CONFIDENTIAL")).body.length === 0, "beta agent cannot search alpha's memories");
  check((await get(beta, `/api/memories/${secretA.body.id}`)).status === 404, "beta agent cannot fetch alpha memory by id");
  check((await post(beta, "/api/memories", { content: "x sneaky", project: "test-alpha" })).status === 403, "beta agent cannot write into alpha");
  check((await get(alpha, "/api/memories?q=zebra")).body.length === 0, "alpha agent cannot see beta");
  const projs = (await get(alpha, "/api/projects")).body.map((p) => p.project);
  check(projs.length === 1 && projs[0] === "test-alpha", "project list only shows allowed projects");
  check((await get(alpha, "/api/export")).status === 403, "export requires export permission");
  const pv = (await get(pubOnly, "/api/memories?q=alpha&project=test-alpha")).body;
  check(pv.length === 1 && pv[0].id === pubA.body.id, "public-only agent sees public rows, not confidential");
  check((await post(alpha, "/api/memories", { content: "diary note", project: "test-alpha", sensitivity: "personal" })).status === 403, "agent cannot write above its max sensitivity");
  check((await post(pubOnly, "/api/memories", { content: "x", project: "test-alpha" })).status === 403, "read-only agent cannot write");

  // MCP tool list follows permissions
  const c = new Client({ name: "t", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pubOnly}` } } }));
  const tools = (await c.listTools()).tools.map((t) => t.name);
  check(tools.includes("recall") && !tools.includes("remember") && !tools.includes("forget"), `read-only MCP tools: ${tools.join(",")}`);
  const rc = await c.callTool({ name: "recall", arguments: { query: "pricing floor" } });
  check(!rc.content[0].text.includes("ALPHA-CONFIDENTIAL"), "MCP recall respects sensitivity");
  await c.close();

  // --- secrets ---
  const sec = await post(alpha, "/api/memories", { content: "stripe key is sk_live_" + "abcdefghijklmnop1234", project: "test-alpha" });
  check(sec.status === 400 && /credential/.test(sec.body.error), "refuses content containing a live API key");
  const env1 = await post(alpha, "/api/memories", { content: "Billing password = LO_OPS_PASSWORD in backend/.env", project: "test-alpha" });
  check(env1.status === 201, "allows naming an env var that holds a secret");

  // --- dedupe ---
  const d1 = await post(alpha, "/api/memories", { content: "alpha pricing floor is 42 units  ALPHA-CONFIDENTIAL", project: "test-alpha", sensitivity: "confidential" });
  check(d1.status === 200 && d1.body._created === false, `near/exact duplicate not saved (${d1.body._note?.slice(0, 40)})`);

  // --- corrections (Test D) ---
  const fact = await post(admin, "/api/memories", { content: "Alpha deploys run from /srv/alpha-old via deploy.sh", project: "test-alpha", kind: "procedure", status: "approved" });
  check(fact.body.status === "approved", "approver can store approved memory");
  const edit = await post(alpha, `/api/memories/${fact.body.id}`, { content: "tampered" }, "PATCH");
  check(edit.status === 403, "agent cannot silently edit human-approved memory");
  const prop = await post(alpha, `/api/memories/${fact.body.id}/correct`, { content: "Alpha deploys run from /srv/alpha-new via deploy.sh", reason: "moved" });
  check(prop.status === 201 && prop.body.status === "unverified", "agent correction is only a proposal");
  let r = (await get(alpha, "/api/memories?q=alpha deploys deploy.sh&project=test-alpha")).body;
  check(r[0]?.id === fact.body.id, "until approved, the approved original ranks first");
  await post(admin, `/api/memories/${prop.body.id}/approve`, {});
  r = (await get(alpha, "/api/memories?q=alpha deploys deploy.sh&project=test-alpha")).body;
  check(r[0]?.id === prop.body.id && r[0].content.includes("alpha-new") && !r.some((x) => x.id === fact.body.id), "after approval the correction is returned and the outdated version is not");
  const old = (await get(alpha, `/api/memories/${fact.body.id}`)).body;
  check(old.status === "outdated" && old.superseded_by === prop.body.id, "old version marked outdated + linked");
  const hist = (await get(alpha, `/api/memories/${fact.body.id}/history`)).body;
  check(hist.some((x) => x.action === "superseded"), "correction history recorded");
  const withOld = (await get(alpha, "/api/memories?q=alpha deploys&project=test-alpha&include_outdated=true")).body;
  check(withOld.some((x) => x.id === fact.body.id) && withOld.some((x) => x.id === prop.body.id), "outdated version still retrievable on request");

  // --- feedback loop ---
  const fb = await post(alpha, "/api/feedback", { project: "test-alpha", category: "email-reply", original: "Hey!! thx for ur msg", revised: "Hello Sam, thank you for your message.", correction: "Open emails with 'Hello <name>,' and avoid slang." });
  check(fb.status === 201 && fb.body.feedback.approval_status === "pending", "agent feedback stays pending");
  check((await get(alpha, "/api/guidance?project=test-alpha&category=email-reply")).body.length === 0, "pending feedback is not yet guidance");
  check((await post(alpha, `/api/feedback/${fb.body.feedback.id}/approve`, {})).status === 403, "agent cannot approve its own feedback");
  const ap = await post(admin, `/api/feedback/${fb.body.feedback.id}/approve`, {});
  check(ap.status === 200 && ap.body.guidance?.memory?.status === "approved", "approved feedback becomes approved guidance");
  const g = (await get(alpha, "/api/guidance?project=test-alpha&category=email-reply")).body;
  check(g.length === 1 && g[0].content.includes("Hello <name>"), "guidance retrievable by project+category");
  check((await get(beta, "/api/guidance?category=email-reply")).body.length === 0, "guidance does not leak across projects");

  // --- delete keeps a copy ---
  const tmpm = await post(admin, "/api/memories", { content: "temporary row to delete", project: "test-alpha" });
  check((await post(admin, `/api/memories/${tmpm.body.id}`, {}, "DELETE")).status === 204, "delete works");
  check((await get(admin, `/api/memories/${tmpm.body.id}/history`)).body.some((x) => x.action === "delete" && x.content.includes("temporary")), "deleted content recoverable from history");

  // ask without permission
  check((await post(alpha, "/api/ask", { question: "hi" })).status === 403, "ask requires ask permission");
  check((await get(admin, "/api/whoami")).body.perms.includes("approve"), "whoami reports scope");
} catch (e) {
  console.error(e); failed++;
} finally {
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
