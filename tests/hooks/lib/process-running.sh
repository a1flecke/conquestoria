# shellcheck shell=sh
# process_running <pid>: whether the process still executes. A killed orphan is a zombie until PID 1 reaps it, which can
# take seconds in a container or VM; `kill -0` and a bare `ps -p` both report that corpse as alive.
process_running() {
  process_state="$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' ')"
  case "$process_state" in
    ''|Z*) return 1 ;;
  esac
}
