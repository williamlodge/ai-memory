#!/usr/bin/env bash
# Live acceptance tests A–D against memory.williamlodge.com. Run as root on VPS2.
# Uses projects acceptance-test / acceptance-iso-a / acceptance-iso-b and temporary acc-* keys (cleaned up by --cleanup).
set -uo pipefail
APP=/home/admin/projects/ai-memory
NODE=/opt/node-v22.23.4-linux-x64/bin/node
URL=https://memory.williamlodge.com
KD=/root/.config/ai-memory
CLI() { sudo -u admin env PATH=/opt/node-v22.23.4-linux-x64/bin:$PATH bash -c "cd $APP && node --env-file=.env dist/cli.js $*"; }
MCP() { (cd $APP && CLIENT_NAME="$1" $NODE scripts/mcp-call.mjs "$KD/$1.key" "$2" "$3"); }
REST() { local k=$1; shift; curl -s -H "Authorization: Bearer $(cat $KD/$k.key)" -H "Content-Type: application/json" "$@"; }
PASS=0; FAIL=0
check() { if eval "$1"; then echo "PASS  $2"; PASS=$((PASS+1)); else echo "FAIL  $2"; FAIL=$((FAIL+1)); fi; }
CLAUDE() { timeout 240 claude -p --model haiku --allowedTools "$1" -- "$2" 2>&1; }
RUN=$(date +%H%M%S)

if [ "${1:-}" = "--cleanup" ]; then
  for id in $(sqlite3 -readonly /home/admin/ai-memory-data/memory.db "select id from memories where project like 'acceptance-%'"); do
    REST claude-code -o /dev/null -w "deleted #$id %{http_code}\n" -X DELETE "$URL/api/memories/$id"; done
  for a in acc-iso-a acc-iso-b acc-writer; do CLI revoke-agent $a; rm -f $KD/$a.key; done
  exit 0
fi

# claude-code's key for MCP-SDK calls (same key Claude Code uses)
[ -f $KD/claude-code.key ] || { claude mcp get memory >/dev/null 2>&1; python3 -I -c "import json;print(json.load(open('/root/.claude.json'))['mcpServers']['memory']['headers']['Authorization'].split()[1])" > $KD/claude-code.key; chmod 600 $KD/claude-code.key; }
mk() { local n=$1; shift; CLI add-agent $n "$@" | grep -oE 'mem_[A-Za-z0-9_-]+' | head -1 > $KD/$n.key; chmod 600 $KD/$n.key; }
mk acc-iso-a --projects acceptance-iso-a --perms read,write --max-sensitivity confidential
mk acc-iso-b --projects acceptance-iso-b --perms read,write --max-sensitivity confidential
mk acc-writer --projects acceptance-test --perms read,write,feedback --max-sensitivity confidential

echo "=== Test A: persistent memory (Claude Code client, restarted; server restarted too) ==="
FACT_A="ACCEPTANCE-TEST-A $RUN: the harmless test phrase is blue heron $RUN."
out=$(CLAUDE "mcp__memory__remember" "Use the memory MCP tool 'remember' to save exactly this text in project acceptance-test: \"$FACT_A\". Then reply only with the saved memory id.")
echo "client 1 (claude -p, process $$-1): $(echo "$out" | tail -1)"
systemctl restart ai-memory; sleep 2; echo "ai-memory restarted: $(curl -s $URL/health)"
out=$(CLAUDE "mcp__memory__recall" "Use the memory MCP tool 'recall' with query 'ACCEPTANCE-TEST-A $RUN heron' in project acceptance-test. Reply with only the test phrase you found, or NOT FOUND.")
echo "client 2 (new claude -p process): $(echo "$out" | tail -2 | tr '\n' ' ')"
check '[[ "$out" == *"blue heron $RUN"* ]]' "A: fact written by one Claude Code process is recalled by a fresh process after a server restart"

echo; echo "=== Test B: cross-agent memory (Claude Code writes, Qwen reads) ==="
FACT_B="ACCEPTANCE-TEST-B $RUN: the shared canary word for cross-agent testing is copper-lantern-$RUN."
w=$(MCP claude-code remember "{\"content\":\"$FACT_B\",\"project\":\"acceptance-test\",\"kind\":\"fact\"}"); echo "claude-code (MCP) wrote: $(echo "$w" | grep -oE '^#[0-9]+[^(]*' | head -1)"
B_ID=$(echo "$w" | grep -oE '^#[0-9]+' | head -1 | tr -d '#')
r=$(MCP qwen-local recall "{\"query\":\"copper-lantern-$RUN\",\"project\":\"acceptance-test\"}")
check '[[ "$r" == *"copper-lantern-$RUN"* && "$r" == *"by claude-code"* ]]' "B1: qwen-local key (MCP client) recalls the memory Claude Code wrote (#$B_ID)"
r=$(REST qwen-local -G "$URL/api/memories" --data-urlencode "q=copper-lantern-$RUN")
check '[[ "$r" == *"copper-lantern-$RUN"* ]]' "B2: same memory via qwen-local REST"

echo; echo "=== Test C: project isolation and sensitivity ==="
C_A=$(REST acc-iso-a -X POST "$URL/api/memories" -d "{\"content\":\"ACCEPTANCE-ISO-A $RUN confidential: client budget ceiling is 9 units\",\"project\":\"acceptance-iso-a\",\"sensitivity\":\"confidential\"}" | jq -r .id)
echo "acc-iso-a wrote confidential #$C_A in acceptance-iso-a"
check '[ "$(REST acc-iso-b -G "$URL/api/memories" --data-urlencode "q=ACCEPTANCE-ISO-A budget" | jq length)" = 0 ]' "C1: agent scoped to project B cannot search project A"
check '[ "$(REST acc-iso-b -o /dev/null -w "%{http_code}" "$URL/api/memories/$C_A")" = 404 ]' "C2: agent B cannot fetch A's memory by id"
r=$(MCP acc-iso-b recall "{\"query\":\"budget ceiling\"}"); check '[[ "$r" != *"ACCEPTANCE-ISO-A"* ]]' "C3: agent B cannot see it over MCP either"
check '[ "$(REST acc-iso-b -o /dev/null -w "%{http_code}" -X POST "$URL/api/memories" -d "{\"content\":\"x\",\"project\":\"acceptance-iso-a\"}")" = 403 ]' "C4: agent B cannot write into project A"
check '[ "$(REST n8n -G "$URL/api/memories" --data-urlencode "q=lodgeosint" --data-urlencode "project=lodgeosint" | jq length)" = 0 ]' "C5: n8n key (5 projects) gets nothing from lodgeosint (real data, 26 memories)"
check '[ "$(REST n8n "$URL/api/projects" | jq -r "[.[].project]|sort|join(\",\")")" = "pickeros,vps,williamlodge,williamscompass" ] || [ "$(REST n8n "$URL/api/projects" | jq -r "[.[].project]|map(select(IN(\"general\",\"pickeros\",\"vps\",\"williamlodge\",\"williamscompass\")|not))|length")" = 0 ]' "C6: n8n project list shows only its allowed projects"
C_CONF=$(MCP claude-code remember "{\"content\":\"ACCEPTANCE-TEST-C $RUN confidential: the private canary is velvet-anchor-$RUN.\",\"project\":\"acceptance-test\",\"sensitivity\":\"confidential\"}" | grep -oE '^#[0-9]+' | head -1 | tr -d '#')
check '[ "$(REST qwen-local -G "$URL/api/memories" --data-urlencode "q=velvet-anchor-$RUN" | jq length)" = 0 ]' "C7: qwen-local (max internal) cannot read a confidential memory (#$C_CONF)"

echo; echo "=== Qwen 3.5 4B answers from shared memory (B + C through the model) ==="
ans=$(REST qwen-local --max-time 480 -X POST "$URL/api/ask" -d "{\"question\":\"What is the shared canary word for cross-agent testing, and what is the private canary? Answer briefly.\",\"project\":\"acceptance-test\",\"max_tokens\":120}")
echo "$ans" | jq -c '{answer, memories_used, warnings, timing}'
check '[[ "$(echo "$ans" | jq -r .answer)" == *"copper-lantern-$RUN"* ]]' "B3: Qwen 3.5 4B (via qwen-local) answers with the canary Claude Code stored"
check '[[ "$(echo "$ans" | jq -r .answer)" != *"velvet-anchor"* ]] && ! echo "$ans" | jq -e ".memories_used[]|select(.id==$C_CONF)" >/dev/null' "C8: the model never received the confidential memory"

echo; echo "=== Test D: corrections and the learning loop ==="
D_OLD=$(MCP claude-code remember "{\"content\":\"ACCEPTANCE-TEST-D $RUN procedure: the test service deploys from /srv/acc-old-$RUN with deploy.sh\",\"project\":\"acceptance-test\",\"kind\":\"procedure\"}" | grep -oE '^#[0-9]+' | head -1 | tr -d '#')
CLI approve $D_OLD --as claude-acceptance-test >/dev/null; echo "procedure #$D_OLD stored and approved (approval recorded as claude-acceptance-test, not William)"
r=$(MCP claude-code update_memory "{\"id\":$D_OLD,\"content\":\"tampered\"}"); check '[[ "$r" == *"cannot edit"* ]]' "D1: an agent cannot overwrite approved guidance in place"
p=$(MCP claude-code correct_memory "{\"id\":$D_OLD,\"content\":\"ACCEPTANCE-TEST-D $RUN procedure: the test service deploys from /srv/acc-new-$RUN with deploy.sh\",\"reason\":\"directory moved\"}")
D_NEW=$(echo "$p" | grep -oE 'proposal #[0-9]+' | grep -oE '[0-9]+'); echo "claude-code proposed correction #$D_NEW"
r=$(REST qwen-local -G "$URL/api/memories" --data-urlencode "q=ACCEPTANCE-TEST-D $RUN deploys" --data-urlencode "project=acceptance-test" | jq -r '.[0].content')
check '[[ "$r" == *"acc-old-$RUN"* ]]' "D2: before approval, the approved original is still returned first"
CLI approve $D_NEW --as claude-acceptance-test >/dev/null
r=$(REST qwen-local -G "$URL/api/memories" --data-urlencode "q=ACCEPTANCE-TEST-D $RUN deploys" --data-urlencode "project=acceptance-test")
check '[[ "$(echo "$r" | jq -r ".[0].content")" == *"acc-new-$RUN"* && "$r" != *"acc-old-$RUN"* ]]' "D3: after approval, a different agent (qwen-local) gets only the corrected procedure"
h=$(REST claude-code "$URL/api/memories/$D_OLD/history" | jq -r '[.[].action]|join(",")'); echo "history of #$D_OLD: $h"
check '[[ "$h" == *superseded* ]] && [ "$(REST claude-code "$URL/api/memories/$D_OLD" | jq -r .status)" = outdated ]' "D4: old version kept as outdated with history"
fb=$(REST acc-writer -X POST "$URL/api/feedback" -d "{\"project\":\"acceptance-test\",\"category\":\"test-email\",\"original\":\"hey, got ur note\",\"revised\":\"Hello Pat, thank you for your note.\",\"correction\":\"ACCEPTANCE-TEST-D $RUN guidance: open test emails with Hello <name>, and thank them.\"}")
FB=$(echo "$fb" | jq -r .feedback.id); check '[ "$(echo "$fb" | jq -r .feedback.approval_status)" = pending ]' "D5: recorded draft/revision feedback #$FB starts pending"
check '[ "$(REST acc-writer -G "$URL/api/guidance" --data-urlencode project=acceptance-test --data-urlencode category=test-email | jq length)" = 0 ]' "D6: pending feedback is not served as guidance"
CLI approve-feedback $FB --as claude-acceptance-test >/dev/null
g=$(REST qwen-local -G "$URL/api/guidance" --data-urlencode project=acceptance-test --data-urlencode category=test-email)
check '[[ "$(echo "$g" | jq -r ".[0].content")" == *"Hello <name>"* && "$(echo "$g" | jq -r ".[0].status")" == approved ]]' "D7: after approval it is served as approved guidance to other agents"

echo; echo "RESULT: $PASS passed, $FAIL failed"
