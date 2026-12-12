#!/usr/bin/env bash
# Smoke test (#2008): block-mise-activate.sh blocks running `mise activate` and allows mentioning it.
set -u
HOOK="$(cd "$(dirname "$0")/../.." && pwd)/.claude/hooks/block-mise-activate.sh"
fail=0

check() { # check <expected rc> <command>
  local out rc
  out=$(jq -n --arg c "$2" '{tool_name:"Bash",tool_input:{command:$c}}' | bash "$HOOK" 2>&1); rc=$?
  if [ "$rc" != "$1" ]; then echo "FAIL: expected exit $1 for: $2 (got $rc: $out)"; fail=1; fi
}

check 2 'eval "$(mise activate bash)" && yarn test'
check 2 "eval \"\$(mise activate zsh)\""
check 2 'mise activate bash'
check 2 'cd src && mise activate bash'
check 2 'echo hi; eval `mise activate bash`'

check 0 './scripts/run-with-mise.sh yarn test'
check 0 'mise trust mise.toml'
check 0 'mise exec -- node -v'
check 0 'rg "mise activate" docs'
check 0 "grep -rn 'mise activate' CLAUDE.md"
check 0 'git commit -m "docs: never use mise activate"'
check 0 'echo hello'

out=$(printf '{"tool_name":"Edit","tool_input":{"file_path":"/x"}}' | bash "$HOOK" 2>&1) || { echo "FAIL: payload without a command: $out"; fail=1; }

[ "$fail" = 0 ] && echo "ok block-mise-activate"
exit "$fail"
