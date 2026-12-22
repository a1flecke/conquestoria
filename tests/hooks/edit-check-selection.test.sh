#!/usr/bin/env bash
# Smoke test (#2000): scripts/edit-check.mjs --list selects the changed test, the mirrored test, tests importing the
# changed module, and tests importing a module that imports it (one importer level, through relative paths and the
# `@/` alias); it skips tests further away and the heavy simulation files of SLOW_TEST_FILES.
set -u
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/edit-check.mjs"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fail=0
repo="$tmp/repo"
mkdir -p "$repo/scripts" "$repo/src/core" "$repo/src/systems" "$repo/tests/core" "$repo/tests/systems" "$repo/tests/far"
cp "$SCRIPT" "$repo/scripts/edit-check.mjs"
cp "${SCRIPT%/*}/verification-shards.mjs" "$repo/scripts/"
cat > "$repo/scripts/run-tests-by-local-tier.sh" <<'EOF'
SLOW_TEST_FILES="tests/far/slow.test.ts"
EOF

# src/core/a.ts <- src/systems/b.ts (relative) <- src/systems/c.ts (alias): c is two importer levels from a.
printf 'export const a = 1;\n' > "$repo/src/core/a.ts"
printf "import { a } from '../core/a';\nexport const b = a + 1;\n" > "$repo/src/systems/b.ts"
printf "import { b } from '@/systems/b';\nexport const c = b + 1;\n" > "$repo/src/systems/c.ts"
printf "import { a } from '../../src/core/a';\n" > "$repo/tests/core/a.test.ts"            # mirrored test
printf "import { a } from '@/core/a';\n" > "$repo/tests/core/direct.test.ts"               # imports a directly
printf "import { b } from '../../src/systems/b.ts';\n" > "$repo/tests/systems/b.test.ts"   # imports b, an importer of a
printf "import { c } from '@/systems/c';\n" > "$repo/tests/systems/c.test.ts"              # too far: c -> b -> a
printf "import { b } from '@/systems/b';\n" > "$repo/tests/far/slow.test.ts"              # in SLOW_TEST_FILES
printf "export const unrelated = 1;\n" > "$repo/tests/far/unrelated.test.ts"

git -c init.defaultBranch=main init -q "$repo"
git -C "$repo" add -A
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -q -m init
printf 'export const a = 2;\n' > "$repo/src/core/a.ts"

got="$(cd "$repo" && node scripts/edit-check.mjs --list)"
want="tests/core/a.test.ts
tests/core/direct.test.ts
tests/systems/b.test.ts"
[ "$got" = "$want" ] || { echo "FAIL: src change selected:"; echo "$got"; echo "expected:"; echo "$want"; fail=1; }

# A changed test file selects itself.
git -C "$repo" checkout -q -- src/core/a.ts
printf '// edited\n' >> "$repo/tests/far/unrelated.test.ts"
got="$(cd "$repo" && node scripts/edit-check.mjs --list)"
[ "$got" = "tests/far/unrelated.test.ts" ] || { echo "FAIL: test change selected: $got"; fail=1; }

# Nothing changed: nothing to check, exit 0.
git -C "$repo" checkout -q -- tests/far/unrelated.test.ts
out="$(cd "$repo" && node scripts/edit-check.mjs --list)"; rc=$?
[ "$rc" = 0 ] && printf '%s' "$out" | grep -q 'nothing to check' || { echo "FAIL: clean tree (rc=$rc): $out"; fail=1; }

# The measured-time budget (#2116). Timings in ms, like scripts/ci-test-shards.json: the mirrored test is over the
# 15 s budget on its own and still runs; the direct importers then fit only cheapest first, so the dearer one and the
# whole second level are cut, reported on stderr, and never listed.
cat > "$repo/scripts/ci-test-shards.json" <<'EOF'
{ "files": { "tests/core/a.test.ts": 70000, "tests/core/direct.test.ts": 1000, "tests/core/dear.test.ts": 9000,
             "tests/systems/b.test.ts": 500 } }
EOF
printf "import { a } from '@/core/a';\n" > "$repo/tests/core/dear.test.ts"
git -C "$repo" add -A && git -C "$repo" -c user.email=t@example.com -c user.name=t commit -q -m timings
printf 'export const a = 3;\n' > "$repo/src/core/a.ts"
got="$(cd "$repo" && node scripts/edit-check.mjs --list 2>"$tmp/cut")"
[ "$got" = "tests/core/a.test.ts" ] || { echo "FAIL: over budget, selected:"; echo "$got"; fail=1; }
want_cut="over budget: tests/core/dear.test.ts
over budget: tests/core/direct.test.ts
over budget: tests/systems/b.test.ts"
[ "$(cat "$tmp/cut")" = "$want_cut" ] || { echo "FAIL: over budget, reported:"; cat "$tmp/cut"; fail=1; }

# Within budget, direct importers go cheapest first; one that no longer fits stops the second level.
printf '{ "files": { "tests/core/a.test.ts": 10000, "tests/core/direct.test.ts": 1000, "tests/core/dear.test.ts": 9500, "tests/systems/b.test.ts": 500 } }\n' > "$repo/scripts/ci-test-shards.json"
got="$(cd "$repo" && node scripts/edit-check.mjs --list 2>"$tmp/cut")"
want="tests/core/a.test.ts
tests/core/direct.test.ts"
[ "$got" = "$want" ] || { echo "FAIL: partial budget, selected:"; echo "$got"; fail=1; }
want_cut="over budget: tests/core/dear.test.ts
over budget: tests/systems/b.test.ts"
[ "$(cat "$tmp/cut")" = "$want_cut" ] || { echo "FAIL: partial budget, reported:"; cat "$tmp/cut"; fail=1; }
git -C "$repo" checkout -q -- src/core/a.ts scripts/ci-test-shards.json

# Tiny files must still respect the count limit. Only change the source after committing the fixtures.
printf '{"files":{"tests/core/a.test.ts":1' > "$repo/scripts/ci-test-shards.json"
for i in {1..14}; do
  printf "import { a } from '@/core/a';\n" > "$repo/tests/core/tiny$i.test.ts"
  printf ',"tests/core/tiny%s.test.ts":1' "$i" >> "$repo/scripts/ci-test-shards.json"
done
printf '}}\n' >> "$repo/scripts/ci-test-shards.json"
git -C "$repo" add tests scripts && git -C "$repo" -c user.email=t@example.com -c user.name=t commit -q -m tiny
printf 'export const a = 4;\n' > "$repo/src/core/a.ts"
got="$(cd "$repo" && node scripts/edit-check.mjs --list 2>"$tmp/cut")"
[ "$(printf '%s\n' "$got" | grep -c tiny)" = 10 ] || { echo "FAIL: importer count: $got"; fail=1; }
git -C "$repo" checkout -q -- src/core/a.ts

# Publication can narrow only a clean revision with a CI-covered mirror.
git -C "$repo" update-ref refs/remotes/origin/main HEAD
printf 'export const a = 5;\n' > "$repo/src/core/a.ts"
if (cd "$repo" && node scripts/edit-check.mjs --publication-list); then echo 'FAIL: dirty publication'; fail=1; fi
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -qam publish
# Timing data alone cannot prove that CI executes the omitted work.
if (cd "$repo" && node scripts/edit-check.mjs --publication-list > "$tmp/list"); then
  echo 'FAIL: publication narrowed with timings but no shard assignments'; fail=1
fi

# Commit the manifest as part of the base, so dirty-tree and tooling fallbacks
# cannot mask a broken assignment check.
node - "$repo/scripts/ci-test-shards.json" <<'EOF'
const fs = require('node:fs');
const path = process.argv[2];
const { files } = JSON.parse(fs.readFileSync(path));
const shards = {
  'test-suite-shard-a': Object.keys(files),
  'test-suite-shard-b': ['tests/core/direct.test.ts'],
  'test-suite-shard-c': ['tests/core/dear.test.ts', 'tests/systems/b.test.ts'],
  'test-suite-shard-d': ['tests/far/slow.test.ts'],
  'test-suite-shard-corpus': ['tests/integration/state-machine-fuzzer-deep.test.ts'],
};
for (const file of Object.values(shards).flat()) files[file] = 1;
fs.writeFileSync(path, JSON.stringify({schemaVersion: 1, files, shards}));
EOF
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -qam assignments
git -C "$repo" update-ref refs/remotes/origin/main HEAD
printf 'export const a = 6;\n' > "$repo/src/core/a.ts"
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -qam covered
got="$(cd "$repo" && node scripts/edit-check.mjs --publication-list)"
[ "$(printf '%s\n' "$got" | grep -c tiny)" = 14 ] || { echo 'FAIL: publication did not expand'; fail=1; }
if printf '%s\n' "$got" | grep -qx 'tests/far/slow.test.ts'; then echo 'FAIL: ran CI-only simulation locally'; fail=1; fi
printf 'tool\n' > "$repo/scripts/tool"
git -C "$repo" add scripts/tool
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -qm tooling
if (cd "$repo" && node scripts/edit-check.mjs --publication-list); then echo 'FAIL: narrowed tooling publication'; fail=1; fi

printf 'import { a } from "@/core/a";\n' >> "$repo/tests/far/unrelated.test.ts"
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -qam importer
git -C "$repo" update-ref refs/remotes/origin/main HEAD
printf 'export const a = 7;\n' > "$repo/src/core/a.ts"
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -qam uncovered
if (cd "$repo" && node scripts/edit-check.mjs --publication-list > "$tmp/list"); then
  echo 'FAIL: narrowed despite an unassigned importer'; fail=1
fi

# An unknown flag is a usage error.
(cd "$repo" && node scripts/edit-check.mjs --all >/dev/null 2>&1); rc=$?
[ "$rc" = 2 ] || { echo "FAIL: unknown flag exited $rc, not 2"; fail=1; }

# Docs / hooks / mise-only changes narrow to tests/smoke.test.ts instead of all regular Vitest files (#2166).
printf 'export const ok = true;\n' > "$repo/tests/smoke.test.ts"
node - "$repo/scripts/ci-test-shards.json" <<'EOF'
const fs = require('node:fs');
const path = process.argv[2];
const data = JSON.parse(fs.readFileSync(path));
data.shards['test-suite-shard-a'].push('tests/smoke.test.ts');
data.files['tests/smoke.test.ts'] = 10;
fs.writeFileSync(path, JSON.stringify(data));
EOF
git -C "$repo" add tests/smoke.test.ts scripts/ci-test-shards.json
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -qm smoke
git -C "$repo" update-ref refs/remotes/origin/main HEAD
mkdir -p "$repo/docs" "$repo/.claude/hooks"
printf '# doc\n' > "$repo/docs/guide.md"
printf '#!/bin/sh\n' > "$repo/.claude/hooks/demo.sh"
git -C "$repo" add docs/guide.md .claude/hooks/demo.sh
git -C "$repo" -c user.email=t@example.com -c user.name=t commit -qm docs-and-hooks
got="$(cd "$repo" && node scripts/edit-check.mjs --publication-list)"
[ "$got" = "tests/smoke.test.ts" ] || { echo "FAIL: docs+hooks should narrow to smoke, got: $got"; fail=1; }

[ "$fail" = 0 ] && echo "ok edit-check-selection"
exit "$fail"
