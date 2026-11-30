#!/bin/sh
# Checks the share-back hooks: JSON parses, script copies match, and the script
# nudges once per session and respects loop guards. Run from the repo root.
set -u
fail=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }

for f in $(find .claude-plugin .cursor-plugin hooks -name '*.json'); do
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$f" 2>/dev/null && ok "parses $f" || bad "parses $f"
done

src=hooks/_shared/share-back.sh
for f in hooks/codex/peerfinds-share-back.sh hooks/copilot/peerfinds-share-back.sh hooks/cursor/share-back.sh \
         hooks/devin/peerfinds-share-back.sh hooks/factory/peerfinds-share-back/hooks/share-back.sh \
         hooks/goose/share-back.sh hooks/kiro/peerfinds-share-back.sh; do
  cmp -s "$src" "$f" && ok "same as shared: $f" || bad "differs from shared: $f"
done

TMPDIR=$(mktemp -d); export TMPDIR
run() { printf '%s' "$2" | sh "$src" "$1"; }
expect() { # name, output, want (nudge|silent), mode
  case $3 in
    nudge) printf '%s' "$2" | grep -q "Before you finish" && printf '%s' "$2" | node -e 'JSON.parse(require("fs").readFileSync(0,"utf8"))' && ok "$1" || bad "$1: got [$2]" ;;
    silent) [ -z "$2" ] && ok "$1" || bad "$1: got [$2]" ;;
  esac
}
expect "block: first call nudges" "$(run block '{"session_id":"a","stop_hook_active":false,"last_assistant_message":"done \"session_id\":\"x\""}')" nudge
expect "block: same session silent" "$(run block '{"session_id":"a","stop_hook_active":false}')" silent
expect "block: stop_hook_active silent" "$(run block '{"session_id":"b","stop_hook_active":true}')" silent
expect "copilot camelCase: nudges" "$(run block '{"sessionId":"c","stopReason":"end_turn","stop_hook_active":false}')" nudge
expect "deny: nudges" "$(run deny '{"session_id":"d","prompt_response":"ok","stop_hook_active":false}')" nudge
expect "followup: nudges" "$(run followup '{"conversation_id":"e","status":"completed","loop_count":0}')" nudge
expect "followup: loop_count>0 silent" "$(run followup '{"conversation_id":"f","status":"completed","loop_count":1}')" silent
expect "followup: aborted silent" "$(run followup '{"conversation_id":"g","status":"aborted","loop_count":0}')" silent
expect "factory: few tool calls silent" "$(run block '{"session_id":"h","stop_hook_active":false,"tool_execution_count":1}')" silent
expect "factory: enough tool calls nudges" "$(run block '{"session_id":"h","stop_hook_active":false,"tool_execution_count":7}')" nudge
expect "opt-out env silent" "$(printf '{"session_id":"i"}' | PEERFINDS_SHARE_BACK=off sh "$src")" silent
rm -rf "$TMPDIR"
exit $fail
