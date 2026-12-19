import crypto from "node:crypto";
import { db, PERMS, SENSITIVITIES, norm, type Scope } from "./db.js";

export const hashToken = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

export type AgentOpts = { projects?: string; perms?: string; maxSensitivity?: string };

// New agents get a modest default; widen explicitly with --projects/--perms/--max-sensitivity.
export const DEFAULT_PERMS = "read,write,update,feedback";
export const DEFAULT_MAX_SENS = "confidential";

function clean(o: AgentOpts) {
  const out: { projects?: string; perms?: string; max?: string } = {};
  if (o.projects !== undefined)
    out.projects = o.projects.trim() === "*" ? "*" : o.projects.split(",").map((p) => norm(p)).filter(Boolean).join(",");
  if (o.perms !== undefined) {
    const p = o.perms.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    const bad = p.filter((x) => !(PERMS as readonly string[]).includes(x));
    if (bad.length) throw new Error(`Unknown permission(s): ${bad.join(", ")}. Valid: ${PERMS.join(", ")}`);
    out.perms = p.join(",");
  }
  if (o.maxSensitivity !== undefined) {
    if (!(SENSITIVITIES as readonly string[]).includes(o.maxSensitivity)) throw new Error(`max sensitivity must be one of ${SENSITIVITIES.join(", ")}`);
    out.max = o.maxSensitivity;
  }
  return out;
}

export function createAgent(name: string, o: AgentOpts = {}): string {
  const c = clean(o);
  const token = "mem_" + crypto.randomBytes(24).toString("base64url");
  const n = name.toLowerCase();
  const exists = db.prepare("SELECT 1 FROM agents WHERE name = ?").get(n);
  if (exists) {
    // Re-keying keeps the agent's scope unless new scope options were given.
    db.prepare("UPDATE agents SET token_hash = ? WHERE name = ?").run(hashToken(token), n);
    if (Object.keys(c).length) setScope(n, o);
  } else {
    db.prepare("INSERT INTO agents (name, token_hash, projects, perms, max_sensitivity) VALUES (?, ?, ?, ?, ?)")
      .run(n, hashToken(token), c.projects ?? "*", c.perms ?? DEFAULT_PERMS, c.max ?? DEFAULT_MAX_SENS);
  }
  return token;
}

export function setScope(name: string, o: AgentOpts): boolean {
  const c = clean(o);
  const n = name.toLowerCase();
  const sets: string[] = [], args: unknown[] = [];
  if (c.projects !== undefined) { sets.push("projects = ?"); args.push(c.projects); }
  if (c.perms !== undefined) { sets.push("perms = ?"); args.push(c.perms); }
  if (c.max !== undefined) { sets.push("max_sensitivity = ?"); args.push(c.max); }
  if (!sets.length) return false;
  return db.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE name = ?`).run(...args, n).changes > 0;
}

export function revokeAgent(name: string): boolean {
  return db.prepare("DELETE FROM agents WHERE name = ?").run(name.toLowerCase()).changes > 0;
}

export function listAgents() {
  return db.prepare("SELECT name, projects, perms, max_sensitivity, created_at, last_used_at FROM agents ORDER BY name").all();
}

type AgentRow = { name: string; projects: string; perms: string; max_sensitivity: string };

export function scopeFromRow(r: AgentRow): Scope {
  return {
    name: r.name,
    projects: r.projects.trim() === "*" ? "*" : r.projects.split(",").map((p) => p.trim()).filter(Boolean),
    perms: new Set(r.perms.split(",").map((p) => p.trim()).filter(Boolean)),
    maxSens: Math.max(0, SENSITIVITIES.indexOf(r.max_sensitivity as any)),
  };
}

/** The server-side CLI acts with full rights. */
export const ADMIN_SCOPE: Scope = { name: "cli-admin", projects: "*", perms: new Set(PERMS), maxSens: SENSITIVITIES.length - 1 };

/** Returns the caller's scope for a valid token, or null. */
export function scopeForToken(token?: string | null): Scope | null {
  if (!token) return null;
  const row = db.prepare("SELECT name, projects, perms, max_sensitivity FROM agents WHERE token_hash = ?").get(hashToken(token)) as AgentRow | undefined;
  if (!row) return null;
  db.prepare("UPDATE agents SET last_used_at = datetime('now') WHERE name = ?").run(row.name);
  return scopeFromRow(row);
}
