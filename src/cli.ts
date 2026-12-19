import fs from "node:fs";
import { createAgent, revokeAgent, listAgents, setScope, ADMIN_SCOPE, DEFAULT_PERMS, DEFAULT_MAX_SENS } from "./auth.js";
import {
  db, exportAll, addMemory, approveMemory, deleteMemory, approveFeedback, rejectFeedback, listFeedback, history, markOutdated, PERMS, SENSITIVITIES,
} from "./db.js";

if (process.getuid?.() === 0) {
  console.error("Don't run this as root (it would create root-owned DB files the service can't write).\nUse: sudo -u admin npm run cli -- <command>");
  process.exit(1);
}

const argv = process.argv.slice(2);
const flags: Record<string, string> = {};
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) { const [k, v] = a.slice(2).split("="); flags[k] = v ?? argv[++i]; } else pos.push(a);
}
const [cmd, arg, ...rest] = pos;
const BASE = process.env.PUBLIC_URL || "https://memory.williamlodge.com";
const scopeOpts = () => ({ projects: flags.projects, perms: flags.perms, maxSensitivity: flags["max-sensitivity"] });
const S = { ...ADMIN_SCOPE, name: flags.as || "william" }; // CLI actions are the human's own

switch (cmd) {
  case "add-agent": {
    if (!arg) { console.error("Usage: npm run cli -- add-agent <name> [--projects a,b|*] [--perms read,write] [--max-sensitivity internal]"); process.exit(1); }
    const token = createAgent(arg, scopeOpts());
    console.log(`\nAgent "${arg}" key (shown ONCE, store it in your password manager):\n\n  ${token}\n`);
    console.log(`MCP URL (header auth):  ${BASE}/mcp   + header  Authorization: Bearer ${token}`);
    console.log(`MCP URL (no headers):   ${BASE}/mcp/${token}`);
    console.log(`REST API:               ${BASE}/api/memories?q=...\n`);
    console.table(listAgents().filter((a: any) => a.name === arg.toLowerCase()));
    break;
  }
  case "set-scope":
    console.log(setScope(arg, scopeOpts()) ? "Updated." : `No agent ${arg} (or nothing to change)`);
    console.table(listAgents().filter((a: any) => a.name === arg?.toLowerCase()));
    break;
  case "revoke-agent":
    console.log(revokeAgent(arg) ? `Revoked ${arg}` : `No agent ${arg}`);
    break;
  case "list-agents":
    console.table(listAgents());
    break;
  case "approve":
    console.log(approveMemory(S, Number(arg), (flags.status as any) || "approved"));
    break;
  case "forget":
    console.log(deleteMemory(S, Number(arg)) ? `Deleted #${arg} (copy kept in memory_history).` : `No memory #${arg}`);
    break;
  case "outdated":
    console.log(markOutdated(S, Number(arg)));
    break;
  case "history":
    console.table(history(S, Number(arg)));
    break;
  case "feedback":
    console.table(listFeedback(S, { status: arg || "pending", limit: 50 }).map((f) => ({ id: f.id, project: f.project, category: f.category, status: f.approval_status, by: f.submitted_by, correction: (f.correction || "").slice(0, 60) })));
    break;
  case "approve-feedback": {
    const r = approveFeedback(S, Number(arg), rest.join(" ") || undefined);
    console.log(`Approved feedback #${arg}.`, r.guidance ? `Guidance memory #${r.guidance.memory.id}.` : r.note);
    break;
  }
  case "reject-feedback":
    console.log(rejectFeedback(S, Number(arg)));
    break;
  case "audit":
    console.table(db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(Number(arg) || 30));
    break;
  case "export": {
    const out = arg || `memory-export-${new Date().toISOString().slice(0, 10)}.json`;
    fs.writeFileSync(out, JSON.stringify(exportAll(S), null, 2), { mode: 0o600 });
    console.log(`Exported to ${out}`);
    break;
  }
  case "import": {
    // JSON array of { content, project?, tags?: string[] | "a,b", kind?, sensitivity?, status? }
    const rows = JSON.parse(fs.readFileSync(arg, "utf8"));
    let n = 0;
    for (const r of rows) {
      const res = addMemory({ ...S, name: r.source || "import" }, {
        content: r.content, project: r.project, kind: r.kind, sensitivity: r.sensitivity, status: r.status,
        tags: Array.isArray(r.tags) ? r.tags : r.tags ? String(r.tags).split(",") : [],
      });
      if (res.created) n++;
    }
    console.log(`Imported ${n} of ${rows.length} memories (the rest were duplicates)`);
    break;
  }
  default:
    console.log(`Commands:
  add-agent <name> [--projects a,b|*] [--perms ${DEFAULT_PERMS}] [--max-sensitivity ${DEFAULT_MAX_SENS}]
  set-scope <name> [--projects ...] [--perms ...] [--max-sensitivity ...]
  revoke-agent <name> | list-agents
  approve <memory-id> [--status verified] | outdated <memory-id> | forget <memory-id> | history <memory-id>
  feedback [pending|approved|rejected] | approve-feedback <id> [guidance text] | reject-feedback <id>
  audit [n] | export [file] | import <file>
Permissions: ${PERMS.join(", ")}    Sensitivity: ${SENSITIVITIES.join(" < ")}`);
}
