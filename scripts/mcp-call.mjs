// Minimal MCP client: call one tool on the memory server with a key file.
//   node scripts/mcp-call.mjs <key-file> <tool> '<json-args>'      (list tools: tool = --list)
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [keyFile, tool, args = "{}"] = process.argv.slice(2);
const url = process.env.AI_MEMORY_URL || "https://memory.williamlodge.com";
const key = fs.readFileSync(keyFile, "utf8").trim();
const c = new Client({ name: process.env.CLIENT_NAME || "mcp-call", version: "1" });
await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
if (tool === "--list") console.log((await c.listTools()).tools.map((t) => t.name).join(", "));
else {
  const r = await c.callTool({ name: tool, arguments: JSON.parse(args) });
  console.log((r.isError ? "TOOL ERROR: " : "") + r.content.map((x) => x.text).join("\n"));
}
await c.close();
