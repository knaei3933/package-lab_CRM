#!/usr/bin/env bash
# Run one verification command and leave its command, start time, output and exit
# code in one evidence log. The exit code is the command's exit code, so an
# empty successful stdout still carries rc=0 evidence.
set -uo pipefail
if [ "$#" -lt 2 ] || [ -z "${1:-}" ]; then
  echo "usage: run-logged.sh <logfile> <command> [args...]" >&2
  exit 64
fi
log=$1
shift
{
  printf 'command:'
  printf ' %q' "$@"
  printf '\nstarted=%s\n' "$(date '+%F %T %z')"
} > "$log"
"$@" >> "$log" 2>&1
rc=$?
printf '\nrc=%s\nfinished=%s\n' "$rc" "$(date '+%F %T %z')" >> "$log"
cat "$log"
exit "$rc"
