# shellcheck shell=sh
# hook_test_scripts_copy <root> <dir>: a new repository at <dir> holding a copy of <root>/scripts.
# `verify-local-status.sh` and `read-durable-test-result.sh` read the `git status` of the worktree they live in, but only
# once that worktree has a finished durable result. Run from the live worktree they therefore pass until somebody runs the
# full suite there, and then fail every push (lib/live-tree-bin/git). Run them from this copy instead.
hook_test_scripts_copy() {
  mkdir -p "$2"
  cp -R "$1/scripts" "$2/scripts"
  git -C "$2" init -q
}
