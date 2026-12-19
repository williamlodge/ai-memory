#!/usr/bin/env bash
# Talk to the local Qwen model through the ai-memory service (scoped key, REST API).
# The model never touches the database: the server retrieves memories within this key's scope.
#
#   qwen-mem ask "How is Ollama deployed?" [--project vps] [--model qwen3:1.7b] [--save] [--task "..."]
#   qwen-mem recall "ollama" [--project vps]
#   qwen-mem remember "fact text" --project vps
#   qwen-mem whoami
#
# Key: $AI_MEMORY_KEY, or the file in $AI_MEMORY_KEY_FILE (default /root/.config/ai-memory/qwen-local.key)
set -euo pipefail
URL=${AI_MEMORY_URL:-https://memory.williamlodge.com}
KEY=${AI_MEMORY_KEY:-$(cat "${AI_MEMORY_KEY_FILE:-/root/.config/ai-memory/qwen-local.key}")}
cmd=${1:-}; shift || true
text=${1:-}; shift || true
project="" model="" save=false task=""
while [ $# -gt 0 ]; do
  case $1 in
    --project) project=$2; shift 2;;
    --model) model=$2; shift 2;;
    --task) task=$2; shift 2;;
    --save) save=true; shift;;
    *) echo "unknown option $1" >&2; exit 2;;
  esac
done
H=(-H "Authorization: Bearer $KEY" -H "Content-Type: application/json")
case $cmd in
  ask)
    jq -n --arg q "$text" --arg p "$project" --arg m "$model" --arg t "$task" --argjson s $save \
      '{question:$q, save:$s} + (if $p!="" then {project:$p} else {} end) + (if $m!="" then {model:$m} else {} end) + (if $t!="" then {task:$t} else {} end)' |
      curl -sS --max-time 480 "${H[@]}" -X POST "$URL/api/ask" --data-binary @- |
      jq -r 'if .error then "error: \(.error)" else "\(.answer)\n\(if (.warnings|length)>0 then "\n⚠ " + (.warnings|join("; ")) + "\n" else "" end)\n— \(.model), memories used: \([.memories_used[].id]|join(",")), \(.timing.total_s)s, \(.timing.output_tok_per_s) tok/s\(if .saved_memory_id then ", saved as unverified #\(.saved_memory_id)" else "" end)" end';;
  recall)
    curl -sS -G "${H[@]}" "$URL/api/memories" --data-urlencode "q=$text" ${project:+--data-urlencode "project=$project"} |
      jq -r 'if type=="object" then "error: \(.error)" else .[] | "#\(.id) [\(.project)] \(.kind)/\(.status): \(.content[0:300])\n" end';;
  remember)
    jq -n --arg c "$text" --arg p "$project" '{content:$c} + (if $p!="" then {project:$p} else {} end)' |
      curl -sS "${H[@]}" -X POST "$URL/api/memories" --data-binary @- | jq -r 'if .error then "error: \(.error)" else "#\(.id) [\(.project)] \(.status) \(._note // "saved")" end';;
  whoami) curl -sS "${H[@]}" "$URL/api/whoami" | jq .;;
  *) sed -n 2,11p "$0"; exit 2;;
esac
