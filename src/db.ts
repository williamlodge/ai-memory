import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// ---------- Vocabulary ----------
// Sensitivity: who may read it. An agent sees rows up to its max_sensitivity.
export const SENSITIVITIES = ["public", "internal", "confidential", "personal"] as const;
// Status: how far to trust it. approved = a human signed off; verified = checked against the system;
// unverified = AI-written or not reviewed; outdated = superseded by a correction.
export const STATUSES = ["verified", "approved", "unverified", "outdated"] as const;
export const KINDS = ["fact", "decision", "procedure", "guidance", "correction", "status", "note"] as const;
export const PERMS = ["read", "write", "update", "delete", "approve", "feedback", "ask", "export"] as const;

export type Sensitivity = (typeof SENSITIVITIES)[number];
export type Status = (typeof STATUSES)[number];
export type Kind = (typeof KINDS)[number];

export type Memory = {
  id: number;
  content: string;
  project: string;
  tags: string;
  source: string;
  kind: string;
  status: string;
  sensitivity: string;
  supersedes: number | null;
  superseded_by: number | null;
  content_hash: string | null;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
};

export type Feedback = {
  id: number;
  project: string;
  category: string;
  original: string;
  revised: string;
  correction: string | null;
  source: string;
  submitted_by: string;
  approval_status: string;
  approved_by: string | null;
  approved_at: string | null;
  guidance_memory_id: number | null;
  sensitivity: string;
  created_at: string;
};

/** What one authenticated caller may do. */
export type Scope = {
  name: string;
  projects: string[] | "*";
  perms: Set<string>;
  maxSens: number; // index into SENSITIVITIES
};

export class AccessError extends Error { status = 403; }
export class NotFoundError extends Error { status = 404; }
export class InputError extends Error { status = 400; }

// ---------- Open + migrate (additive only; safe to run on the live DB) ----------
const DB_PATH = process.env.MEMORY_DB || path.resolve("data/memory.db");
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

db.exec(`
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT 'general',
  tags TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mem_project ON memories(project);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  content, project, tags, content='memories', content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS mem_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, project, tags) VALUES (new.id, new.content, new.project, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS mem_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, project, tags) VALUES ('delete', old.id, old.content, old.project, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS mem_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, project, tags) VALUES ('delete', old.id, old.content, old.project, old.tags);
  INSERT INTO memories_fts(rowid, content, project, tags) VALUES (new.id, new.content, new.project, new.tags);
END;

CREATE TABLE IF NOT EXISTS agents (
  name TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS memory_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  content TEXT, project TEXT, tags TEXT, kind TEXT, status TEXT, sensitivity TEXT,
  changed_by TEXT NOT NULL,
  changed_at TEXT NOT NULL DEFAULT (datetime('now')),
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_hist_mem ON memory_history(memory_id);

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  category TEXT NOT NULL,
  original TEXT NOT NULL,
  revised TEXT NOT NULL,
  correction TEXT,
  source TEXT NOT NULL,
  submitted_by TEXT NOT NULL,
  approval_status TEXT NOT NULL DEFAULT 'pending',
  approved_by TEXT,
  approved_at TEXT,
  guidance_memory_id INTEGER,
  sensitivity TEXT NOT NULL DEFAULT 'confidential',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_fb_project ON feedback(project, category);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  agent TEXT NOT NULL,
  action TEXT NOT NULL,
  memory_id INTEGER,
  project TEXT,
  detail TEXT
);
`);

function addCol(table: string, col: string, def: string) {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addCol("memories", "kind", "TEXT NOT NULL DEFAULT 'note'");
addCol("memories", "status", "TEXT NOT NULL DEFAULT 'unverified'");
addCol("memories", "sensitivity", "TEXT NOT NULL DEFAULT 'internal'");
addCol("memories", "supersedes", "INTEGER");
addCol("memories", "superseded_by", "INTEGER");
addCol("memories", "content_hash", "TEXT");
addCol("memories", "approved_by", "TEXT");
addCol("memories", "approved_at", "TEXT");
// Existing agents keep exactly the access they had before v2 (everything).
addCol("agents", "projects", "TEXT NOT NULL DEFAULT '*'");
addCol("agents", "perms", "TEXT NOT NULL DEFAULT 'read,write,update,delete,export'");
addCol("agents", "max_sensitivity", "TEXT NOT NULL DEFAULT 'personal'");
db.exec(`
CREATE INDEX IF NOT EXISTS idx_mem_hash ON memories(project, content_hash);
CREATE INDEX IF NOT EXISTS idx_mem_status ON memories(status);
`);

// ---------- Helpers ----------
export const norm = (s?: string) => (s || "general").trim().toLowerCase().replace(/\s+/g, "-");
const normTags = (t?: string[]) => (t || []).map((x) => x.trim().toLowerCase()).filter(Boolean).join(",");
export const hashContent = (content: string, project: string) =>
  crypto.createHash("sha256").update(project + "\n" + content.toLowerCase().replace(/\s+/g, " ").trim()).digest("hex");

// Backfill hashes for rows written before v2.
{
  const rows = db.prepare("SELECT id, content, project FROM memories WHERE content_hash IS NULL").all() as Memory[];
  const upd = db.prepare("UPDATE memories SET content_hash = ? WHERE id = ?");
  // Plain column update would bump FTS through the trigger; that is fine (content unchanged).
  db.transaction(() => rows.forEach((r) => upd.run(hashContent(r.content, r.project), r.id)))();
}

const sensRank = (s: string) => {
  const i = SENSITIVITIES.indexOf(s as Sensitivity);
  if (i < 0) throw new InputError(`sensitivity must be one of ${SENSITIVITIES.join(", ")}`);
  return i;
};
const checkEnum = <T extends readonly string[]>(v: string, list: T, field: string) => {
  if (!list.includes(v)) throw new InputError(`${field} must be one of ${list.join(", ")}`);
  return v as T[number];
};

const MAX_CONTENT = 20000;

// Credentials must never be stored. Values that look like secrets are refused.
const SECRET_PATTERNS: [string, RegExp][] = [
  ["Stripe key", /\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}/],
  ["ai-memory token", /\bmem_[A-Za-z0-9_-]{24,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/],
  ["API key (sk-…)", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/],
  ["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{30,}/],
  // "password: hunter22" — but not "password = LO_OPS_PASSWORD" (an env var name is fine).
  // Value must mix letters and digits, so prose like "secret: configured" is not refused.
  ["password value", /(?:password|passwd|pwd|secret|api[_-]?key|token)\s*[:=]\s*(?![A-Z][A-Z0-9_]{2,}\b)["']?(?=[^\s"']*\d)(?=[^\s"']*[A-Za-z])[^\s"']{8,}/i],
];
export function findSecret(...texts: (string | undefined | null)[]): string | null {
  for (const t of texts) {
    if (!t) continue;
    for (const [label, rx] of SECRET_PATTERNS) if (rx.test(t)) return label;
  }
  return null;
}
function refuseSecrets(...texts: (string | undefined | null)[]) {
  const hit = findSecret(...texts);
  if (hit) throw new InputError(`Refused: content looks like it contains a credential (${hit}). Never store secrets in memory; store where the secret lives (e.g. "in backend/.env as STRIPE_KEY") instead.`);
}

// ---------- Access control ----------
export const can = (s: Scope, perm: string) => s.perms.has(perm);
function need(s: Scope, perm: string) {
  if (!can(s, perm)) throw new AccessError(`Agent "${s.name}" lacks the "${perm}" permission.`);
}
export const projectAllowed = (s: Scope, project: string) => s.projects === "*" || s.projects.includes(project);
function needProject(s: Scope, project: string) {
  if (!projectAllowed(s, project)) throw new AccessError(`Agent "${s.name}" has no access to project "${project}".`);
}
function needSens(s: Scope, sens: string) {
  if (sensRank(sens) > s.maxSens)
    throw new AccessError(`Agent "${s.name}" may not use sensitivity "${sens}" (max ${SENSITIVITIES[s.maxSens]}).`);
}
const SENS_SQL = (a: string) =>
  `(CASE ${a}.sensitivity WHEN 'public' THEN 0 WHEN 'internal' THEN 1 WHEN 'confidential' THEN 2 ELSE 3 END)`;

/** SQL fragment + args restricting rows to what this scope may see. */
function scopeWhere(s: Scope, a = "m"): { sql: string; args: unknown[] } {
  const parts: string[] = [];
  const args: unknown[] = [];
  if (s.projects !== "*") {
    if (s.projects.length === 0) parts.push("0");
    else { parts.push(`${a}.project IN (${s.projects.map(() => "?").join(",")})`); args.push(...s.projects); }
  }
  parts.push(`${SENS_SQL(a)} <= ?`);
  args.push(s.maxSens);
  return { sql: parts.join(" AND "), args };
}

export function audit(agent: string, action: string, memoryId: number | null, project: string | null, detail?: string) {
  db.prepare("INSERT INTO audit_log (agent, action, memory_id, project, detail) VALUES (?, ?, ?, ?, ?)")
    .run(agent, action, memoryId, project, detail ?? null);
  console.log(JSON.stringify({ at: new Date().toISOString(), agent, action, memory_id: memoryId, project, detail }));
}

function snapshot(m: Memory, action: string, by: string, note?: string) {
  db.prepare(`INSERT INTO memory_history (memory_id, action, content, project, tags, kind, status, sensitivity, changed_by, note)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(m.id, action, m.content, m.project, m.tags, m.kind, m.status, m.sensitivity, by, note ?? null);
}

// ---------- Reads ----------
const raw = (id: number) => db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Memory | undefined;

export function getMemory(s: Scope, id: number): Memory | undefined {
  need(s, "read");
  const w = scopeWhere(s);
  return db.prepare(`SELECT m.* FROM memories m WHERE m.id = ? AND ${w.sql}`).get(id, ...w.args) as Memory | undefined;
}
function mustGet(s: Scope, id: number) {
  const m = getMemory(s, id);
  if (!m) throw new NotFoundError(`No memory #${id} (or not visible to "${s.name}").`);
  return m;
}

const STOP = new Set("a an and are as at be by can did do does for from has have how i in is it its me my of on or our should that the their this to was we what when where which who why will with you your".split(" "));
function ftsQuery(q: string) {
  let words = (q.match(/[\p{L}\p{N}_.-]+/gu) || []).map((w) => w.replace(/^[.-]+|[.-]+$/g, "")).filter(Boolean);
  if (words.length > 3) words = words.filter((w) => !STOP.has(w.toLowerCase()));
  return words.map((w) => `"${w.replace(/"/g, "")}"`).join(" OR ");
}

export type SearchOpts = { project?: string; limit?: number; kind?: string; status?: string; includeOutdated?: boolean };

function filters(o: SearchOpts, args: unknown[]) {
  const f: string[] = [];
  if (o.project) { f.push("m.project = ?"); args.push(norm(o.project)); }
  if (o.kind) { f.push("m.kind = ?"); args.push(o.kind); }
  if (o.status) { f.push("m.status = ?"); args.push(o.status); }
  else if (!o.includeOutdated) f.push("m.status <> 'outdated'");
  return f.length ? " AND " + f.join(" AND ") : "";
}

export function searchMemories(s: Scope, query: string, o: SearchOpts = {}): Memory[] {
  need(s, "read");
  const fq = ftsQuery(query);
  if (!fq) return listMemories(s, o);
  const w = scopeWhere(s);
  const args: unknown[] = [fq, ...w.args];
  const extra = filters(o, args);
  args.push(Math.min(o.limit ?? 10, 100));
  // bm25 is negative (lower = better); human-approved rows get a 1.5x boost.
  return db.prepare(`
    SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.rowid
    WHERE memories_fts MATCH ? AND ${w.sql}${extra}
    ORDER BY bm25(memories_fts) * (CASE WHEN m.status IN ('approved','verified') THEN 1.5 ELSE 1.0 END)
    LIMIT ?`).all(...args) as Memory[];
}

export function listMemories(s: Scope, o: SearchOpts = {}): Memory[] {
  need(s, "read");
  const w = scopeWhere(s);
  const args: unknown[] = [...w.args];
  const extra = filters(o, args);
  args.push(Math.min(o.limit ?? 20, 200));
  return db.prepare(`SELECT m.* FROM memories m WHERE ${w.sql}${extra} ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`)
    .all(...args) as Memory[];
}

export function listProjects(s: Scope): { project: string; count: number; last_updated: string }[] {
  need(s, "read");
  const w = scopeWhere(s);
  return db.prepare(`SELECT m.project, COUNT(*) AS count, MAX(m.updated_at) AS last_updated FROM memories m
    WHERE ${w.sql} AND m.status <> 'outdated' GROUP BY m.project ORDER BY last_updated DESC`).all(...w.args) as any;
}

export function exportAll(s: Scope): Memory[] {
  need(s, "export");
  const w = scopeWhere(s);
  return db.prepare(`SELECT m.* FROM memories m WHERE ${w.sql} ORDER BY m.id`).all(...w.args) as Memory[];
}

export function history(s: Scope, id: number) {
  const m = getMemory(s, id);
  // History of a deleted row is still readable if the agent could see its project.
  if (!m) {
    const h = db.prepare("SELECT project, sensitivity FROM memory_history WHERE memory_id = ? ORDER BY id DESC LIMIT 1").get(id) as any;
    if (!h || !projectAllowed(s, h.project) || sensRank(h.sensitivity) > s.maxSens) throw new NotFoundError(`No memory #${id}.`);
  }
  return db.prepare("SELECT * FROM memory_history WHERE memory_id = ? ORDER BY id").all(id);
}

// ---------- Writes ----------
const words = (t: string) => new Set((t.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []));
function jaccard(a: string, b: string) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let i = 0; for (const x of A) if (B.has(x)) i++;
  return i / (A.size + B.size - i);
}

export type AddInput = {
  content: string; project?: string; tags?: string[]; kind?: string; sensitivity?: string; status?: string;
  force?: boolean; sourceSuffix?: string; supersedes?: number;
};
export type AddResult = { memory: Memory; created: boolean; note?: string };

export function addMemory(s: Scope, i: AddInput): AddResult {
  need(s, "write");
  const content = (i.content || "").trim();
  if (!content) throw new InputError("content required");
  if (content.length > MAX_CONTENT) throw new InputError(`content too long (max ${MAX_CONTENT} chars)`);
  const project = norm(i.project);
  needProject(s, project);
  const sensitivity = i.sensitivity ? checkEnum(i.sensitivity, SENSITIVITIES, "sensitivity") : "internal";
  needSens(s, sensitivity);
  const kind = i.kind ? checkEnum(i.kind, KINDS, "kind") : "note";
  let status = i.status ? checkEnum(i.status, STATUSES, "status") : "unverified";
  let note: string | undefined;
  if ((status === "approved" || status === "verified") && !can(s, "approve")) {
    status = "unverified";
    note = `Saved as unverified: "${s.name}" cannot mark memories approved/verified (a human must approve).`;
  }
  if (status === "outdated") throw new InputError("New memories cannot be outdated.");
  refuseSecrets(content, (i.tags || []).join(" "));

  const hash = hashContent(content, project);
  const dup = db.prepare("SELECT * FROM memories WHERE project = ? AND content_hash = ? AND status <> 'outdated'").get(project, hash) as Memory | undefined;
  if (dup && projectAllowed(s, dup.project) && sensRank(dup.sensitivity) <= s.maxSens)
    return { memory: dup, created: false, note: `Exact duplicate of #${dup.id}; nothing saved.` };

  if (!i.force && !i.supersedes && can(s, "read")) {
    for (const c of searchMemories(s, content, { project, limit: 5 })) {
      if (jaccard(c.content, content) >= 0.85)
        return { memory: c, created: false, note: `Near-duplicate of #${c.id}; nothing saved. Use update_memory/correct_memory on #${c.id}, or pass force=true if it is genuinely different.` };
    }
  }

  const source = s.name + (i.sourceSuffix ? ` ${i.sourceSuffix}` : "");
  const approved = status === "approved" || status === "verified";
  const info = db.prepare(`INSERT INTO memories (content, project, tags, source, kind, status, sensitivity, content_hash, supersedes, approved_by, approved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${approved ? "datetime('now')" : "NULL"})`)
    .run(content, project, normTags(i.tags), source, kind, status, sensitivity, hash, i.supersedes ?? null, approved ? s.name : null);
  const m = raw(Number(info.lastInsertRowid))!;
  audit(s.name, "remember", m.id, project, `${kind}/${status}/${sensitivity}`);
  return { memory: m, created: true, note };
}

export type UpdateInput = { content?: string; project?: string; tags?: string[]; kind?: string; sensitivity?: string; status?: string };

export function updateMemory(s: Scope, id: number, f: UpdateInput): Memory {
  need(s, "update");
  const cur = mustGet(s, id);
  const trusted = cur.status === "approved" || cur.status === "verified";
  if (trusted && !can(s, "approve"))
    throw new AccessError(`#${id} is ${cur.status} by a human; "${s.name}" cannot edit it. Use correct_memory to propose a correction.`);
  const content = f.content?.trim() ?? cur.content;
  if (content.length > MAX_CONTENT) throw new InputError(`content too long (max ${MAX_CONTENT} chars)`);
  const project = f.project !== undefined ? norm(f.project) : cur.project;
  needProject(s, project);
  const sensitivity = f.sensitivity ? checkEnum(f.sensitivity, SENSITIVITIES, "sensitivity") : cur.sensitivity;
  needSens(s, sensitivity);
  const kind = f.kind ? checkEnum(f.kind, KINDS, "kind") : cur.kind;
  let status = f.status ? checkEnum(f.status, STATUSES, "status") : cur.status;
  if ((status === "approved" || status === "verified") && status !== cur.status && !can(s, "approve"))
    throw new AccessError(`"${s.name}" cannot mark memories ${status}.`);
  if (f.content !== undefined && content !== cur.content && !can(s, "approve") && status !== "outdated") status = "unverified";
  refuseSecrets(f.content, (f.tags || []).join(" "));

  snapshot(cur, "update", s.name);
  const nowApproved = (status === "approved" || status === "verified") && status !== cur.status;
  db.prepare(`UPDATE memories SET content = ?, project = ?, tags = ?, kind = ?, status = ?, sensitivity = ?, source = ?,
      content_hash = ?, updated_at = datetime('now')${nowApproved ? ", approved_by = ?, approved_at = datetime('now')" : ""} WHERE id = ?`)
    .run(content, project, f.tags !== undefined ? normTags(f.tags) : cur.tags, kind, status, sensitivity, s.name,
      hashContent(content, project), ...(nowApproved ? [s.name] : []), id);
  audit(s.name, "update", id, project, f.status ? `status=${status}` : undefined);
  return raw(id)!;
}

export function deleteMemory(s: Scope, id: number): boolean {
  need(s, "delete");
  const cur = getMemory(s, id);
  if (!cur) return false;
  if ((cur.status === "approved" || cur.status === "verified") && !can(s, "approve"))
    throw new AccessError(`#${id} is human-${cur.status}; "${s.name}" cannot delete it.`);
  snapshot(cur, "delete", s.name); // recoverable from memory_history
  db.prepare("DELETE FROM memories WHERE id = ?").run(id);
  audit(s.name, "forget", id, cur.project);
  return true;
}

/** Make `newId` replace `oldId`: old becomes outdated and points at the new one. */
function supersede(by: string, oldId: number, newId: number) {
  const old = raw(oldId);
  if (!old || old.status === "outdated") return;
  snapshot(old, "superseded", by, `by #${newId}`);
  db.prepare("UPDATE memories SET status = 'outdated', superseded_by = ?, updated_at = datetime('now') WHERE id = ?").run(newId, oldId);
}

/**
 * Record a correction. From an agent with "approve" it takes effect at once (old -> outdated).
 * From anyone else it is saved as an unverified proposal linked to the original until a human approves it.
 */
export function correctMemory(s: Scope, id: number, content: string, reason?: string): AddResult {
  need(s, "write");
  const cur = mustGet(s, id);
  if (cur.status === "outdated") throw new InputError(`#${id} is already outdated (superseded by #${cur.superseded_by}). Correct that one instead.`);
  const r = addMemory(s, {
    content, project: cur.project, tags: cur.tags ? cur.tags.split(",") : [], kind: cur.kind,
    sensitivity: cur.sensitivity, status: can(s, "approve") ? "approved" : "unverified", supersedes: id,
  });
  if (!r.created) return r;
  if (reason) db.prepare("INSERT INTO memory_history (memory_id, action, changed_by, note) VALUES (?, 'correction-reason', ?, ?)").run(r.memory.id, s.name, reason);
  if (r.memory.status === "approved") supersede(s.name, id, r.memory.id);
  audit(s.name, "correct", r.memory.id, cur.project, `supersedes #${id}${r.memory.status === "approved" ? "" : " (pending approval)"}`);
  return { ...r, note: r.memory.status === "approved"
      ? `Correction #${r.memory.id} approved; #${id} is now outdated.`
      : `Correction saved as unverified proposal #${r.memory.id}; #${id} stays current until a human approves it.` };
}

export function approveMemory(s: Scope, id: number, status: "approved" | "verified" = "approved"): Memory {
  need(s, "approve");
  const cur = mustGet(s, id);
  snapshot(cur, "approve", s.name);
  db.prepare("UPDATE memories SET status = ?, approved_by = ?, approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
    .run(status, s.name, id);
  if (cur.supersedes) supersede(s.name, cur.supersedes, id);
  audit(s.name, "approve", id, cur.project, status);
  return raw(id)!;
}

export function markOutdated(s: Scope, id: number): Memory {
  need(s, "update");
  const cur = mustGet(s, id);
  if ((cur.status === "approved" || cur.status === "verified") && !can(s, "approve"))
    throw new AccessError(`#${id} is human-${cur.status}; only an approver can retire it.`);
  snapshot(cur, "outdated", s.name);
  db.prepare("UPDATE memories SET status = 'outdated', updated_at = datetime('now') WHERE id = ?").run(id);
  audit(s.name, "outdated", id, cur.project);
  return raw(id)!;
}

// ---------- Feedback / learning loop ----------
export type FeedbackInput = {
  project: string; category: string; original: string; revised: string; correction?: string;
  source?: string; sensitivity?: string; approved?: boolean; guidance?: string;
};

export function addFeedback(s: Scope, i: FeedbackInput): { feedback: Feedback; guidance?: AddResult; note?: string } {
  need(s, "feedback");
  const project = norm(i.project);
  needProject(s, project);
  const sensitivity = i.sensitivity ? checkEnum(i.sensitivity, SENSITIVITIES, "sensitivity") : "confidential";
  needSens(s, sensitivity);
  if (!i.category?.trim() || !i.original?.trim() || !i.revised?.trim()) throw new InputError("category, original and revised are required");
  for (const t of [i.original, i.revised, i.correction ?? ""]) if (t.length > MAX_CONTENT) throw new InputError("field too long");
  refuseSecrets(i.original, i.revised, i.correction, i.guidance);
  const info = db.prepare(`INSERT INTO feedback (project, category, original, revised, correction, source, submitted_by, sensitivity)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(project, norm(i.category), i.original.trim(), i.revised.trim(), i.correction?.trim() || null, i.source || s.name, s.name, sensitivity);
  const id = Number(info.lastInsertRowid);
  audit(s.name, "feedback", null, project, `#${id} ${norm(i.category)}`);
  if (i.approved) {
    if (!can(s, "approve"))
      return { feedback: getFeedbackRaw(id)!, note: `Recorded as pending: "${s.name}" cannot approve; a human must approve feedback #${id}.` };
    return approveFeedback(s, id, i.guidance);
  }
  return { feedback: getFeedbackRaw(id)!, note: `Feedback #${id} recorded as pending approval.` };
}

const getFeedbackRaw = (id: number) => db.prepare("SELECT * FROM feedback WHERE id = ?").get(id) as Feedback | undefined;

export function approveFeedback(s: Scope, id: number, guidanceText?: string) {
  need(s, "approve");
  const fb = getFeedbackRaw(id);
  if (!fb || !projectAllowed(s, fb.project)) throw new NotFoundError(`No feedback #${id}.`);
  db.prepare("UPDATE feedback SET approval_status = 'approved', approved_by = ?, approved_at = datetime('now') WHERE id = ?").run(s.name, id);
  audit(s.name, "approve-feedback", null, fb.project, `#${id}`);
  const text = (guidanceText || fb.correction || "").trim();
  let guidance: AddResult | undefined;
  if (text) {
    // Guidance is a generalised rule, so it is stored as internal (not the raw, possibly personal, email).
    guidance = addMemory(s, {
      content: text, project: fb.project, kind: "guidance", status: "approved",
      sensitivity: "internal", tags: [fb.category, "feedback"], sourceSuffix: `(feedback #${id})`,
    });
    db.prepare("UPDATE feedback SET guidance_memory_id = ? WHERE id = ?").run(guidance.memory.id, id);
  }
  return { feedback: getFeedbackRaw(id)!, guidance, note: text ? undefined : "Approved. No guidance text given, so no guidance memory was created." };
}

export function rejectFeedback(s: Scope, id: number) {
  need(s, "approve");
  const fb = getFeedbackRaw(id);
  if (!fb || !projectAllowed(s, fb.project)) throw new NotFoundError(`No feedback #${id}.`);
  db.prepare("UPDATE feedback SET approval_status = 'rejected', approved_by = ?, approved_at = datetime('now') WHERE id = ?").run(s.name, id);
  audit(s.name, "reject-feedback", null, fb.project, `#${id}`);
  return getFeedbackRaw(id)!;
}

export function listFeedback(s: Scope, o: { project?: string; category?: string; status?: string; limit?: number } = {}): Feedback[] {
  need(s, "feedback");
  const w = scopeWhere(s, "f");
  const args: unknown[] = [...w.args];
  let extra = "";
  if (o.project) { extra += " AND f.project = ?"; args.push(norm(o.project)); }
  if (o.category) { extra += " AND f.category = ?"; args.push(norm(o.category)); }
  if (o.status) { extra += " AND f.approval_status = ?"; args.push(o.status); }
  args.push(Math.min(o.limit ?? 20, 100));
  return db.prepare(`SELECT f.* FROM feedback f WHERE ${w.sql}${extra} ORDER BY f.id DESC LIMIT ?`).all(...args) as Feedback[];
}

/** Human-approved guidance for a project (and optionally a task category, matched by tag). */
export function getGuidance(s: Scope, o: { project?: string; category?: string; limit?: number } = {}): Memory[] {
  need(s, "read");
  const w = scopeWhere(s);
  const args: unknown[] = [...w.args];
  let extra = "";
  if (o.project) { extra += " AND m.project = ?"; args.push(norm(o.project)); }
  if (o.category) { extra += " AND (',' || m.tags || ',') LIKE ?"; args.push(`%,${norm(o.category)},%`); }
  args.push(Math.min(o.limit ?? 10, 50));
  return db.prepare(`SELECT m.* FROM memories m WHERE ${w.sql} AND m.kind = 'guidance' AND m.status IN ('approved','verified')${extra}
    ORDER BY m.updated_at DESC LIMIT ?`).all(...args) as Memory[];
}
