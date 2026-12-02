#!/bin/sh
# Checks the search-nudge hooks: script copies match, the JS core (Amp,
# OpenCode, Cline) has the same text as the shell script, output shapes per
# product, the opt-out, exit 0, and that no hook makes a network call.
# Run from the repo root. Needs node.
set -u
fail=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }

src=hooks/_shared/search-nudge.sh
core=hooks/_shared/search-nudge-core.js
for f in hooks/codex/peerfinds-search-nudge.sh hooks/copilot/peerfinds-search-nudge.sh hooks/cursor/search-nudge.sh \
         hooks/devin/peerfinds-search-nudge.sh hooks/factory/peerfinds-share-back/hooks/search-nudge.sh \
         hooks/gemini/search-nudge.sh hooks/kiro/peerfinds-search-nudge.sh; do
  cmp -s "$src" "$f" && ok "same as shared: $f" || bad "differs from shared: $f"
done
js=$(ls hooks/amp/peerfinds-search-nudge.ts hooks/opencode/v1/peerfinds-search-nudge.js \
        hooks/opencode/v2/peerfinds-search-nudge/index.ts hooks/cline/peerfinds-search-nudge.ts)
for f in $js; do
  grep -qF "$(cat "$core")" "$f" && ok "embeds shared core: $f" || bad "core differs: $f"
done
net=$(grep -lE 'curl|wget|fetch\(|https?\.request' $src $core $js)
[ -z "$net" ] && ok "no network calls" || bad "network call in: $net"

v=$(node -e 'console.log(require("./.claude-plugin/plugin.json").version)')
grep -q "^VERSION=$v\$" "$src" && ok "script version $v" || bad "script version != plugin $v"

T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
# Context text from a JSON output, at the given property path.
ctx() { printf '%s' "$1" | node -e 'let o=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const k of process.argv[1].split("."))o=o[k];process.stdout.write(o)' "$2" 2>/dev/null; }
is() { [ "$2" = "$3" ] && ok "$1" || bad "$1: got [$2]"; }
has() { case $2 in *"$3"*) ok "$1" ;; *) bad "$1: got [$2]" ;; esac; }

nudge=$(sh "$src" text)
n=$(printf '%s' "$nudge" | wc -c | tr -d ' ')
[ "$n" -le 470 ] && ok "nudge length: $n chars" || bad "nudge too long: $n chars"
has "nudge: search before acting" "$nudge" "before acting, search PeerFinds"
has "nudge: internal systems" "$nudge" "Internal, custom and sandboxed ones count"
has "nudge: search on errors" "$nudge" "exact error text"
has "nudge: skip rule" "$nudge" "Skip only pure writing or reasoning that touches no system."

out=$(printf '{"prompt":"hi"}' | sh "$src" json UserPromptSubmit)
is "json: event name" "$(ctx "$out" hookSpecificOutput.hookEventName)" UserPromptSubmit
is "json: context" "$(ctx "$out" hookSpecificOutput.additionalContext)" "$nudge"
is "gemini: BeforeAgent" "$(ctx "$(sh "$src" json BeforeAgent </dev/null)" hookSpecificOutput.hookEventName)" BeforeAgent
is "copilot: additionalContext" "$(ctx "$(sh "$src" copilot </dev/null)" additionalContext)" "$nudge"
is "cursor: additional_context" "$(ctx "$(sh "$src" cursor </dev/null)" additional_context)" "$nudge"
is "kiro: plain text" "$(printf 'not json' | sh "$src" text)" "$nudge"

c=$(printf 'garbage' | sh "$src" json UserPromptSubmit >/dev/null; echo "rc=$?")
is "garbage stdin: exit 0" "$c" "rc=0"
c=$(printf '{"prompt":"x"}' | PEERFINDS_NUDGE=off sh "$src" json UserPromptSubmit; echo "rc=$?")
is "opt-out env: silent, exit 0" "$c" "rc=0"

# JS core prints the same text as the shell script, and honours the opt-out.
{ cat "$core"; echo 'process.stdout.write(pfNudge())'; } > "$T/core.js"
is "js core same as sh" "$(node "$T/core.js")" "$nudge"
is "js core opt-out" "$(PEERFINDS_NUDGE=off node "$T/core.js")" ""

exit $fail
