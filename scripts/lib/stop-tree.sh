# shellcheck shell=bash
# p7/sigterm2 (Low-4, Low-5): how run-restore-drill.sh and restore-verification.sh stop on TERM, INT and HUP. Sourced, not run.
# p7/sigterm3 Low-1: backup-kanei.sh sources it too (its own copy of these functions is gone), so the three scripts stop the same way
# and tests/ops-backup-stop-tree.test.ts tests these very functions. Each script finds it next to itself (scripts/lib/) and refuses
# to start without it. The form:
#   - the work is started as a background job in its own process group (set -m) and the script `wait`s for it: bash runs a trap
#     at once during `wait`, while a FOREGROUND command (or pipeline) makes the trap wait until that command has ended (for a
#     restore: until pg_restore is done, or for ever when the trap runs while a pipeline is being started, p7-stack4-accept M-1);
#   - a signal that comes while the job is being started is only recorded (an arithmetic command, which starts and waits for
#     nothing) and sent again to this shell once the job has started (defer_signals / resume_signals);
#   - the trap sends TERM to the whole process tree (children and their descendants, read from /proc), sends it again every half
#     second (a child forked but not yet exec'd drops the first one), waits up to BACKUP_STOP_WAIT_SECONDS (default 10, 0-3600)
#     and then exits 143 / 130 / 129, so the EXIT trap (cleanup) runs only after the tree has stopped. A process that does not
#     end at TERM is not killed: it is named on stderr and left.
# The caller sets stop_tree_label (the first words of the stderr line; stop_tree_left_text, the end of it, may be set too) and calls
# install_stop_traps after its EXIT trap (backup-kanei.sh has traps of its own, which call stop_tree).

stop_pids=()
# The process groups of this script's jobs that are running now (remember_job_group). A process of a job whose parent ended between
# the list and the TERM is adopted by init and no longer in the tree, but it is still in the job's group: it is found there.
stop_groups=()
# job pid -> the group remembered for it (forget_job_group <pid> forgets that one; backup-kanei.sh runs two jobs at once).
declare -gA stop_job_group=()
deferred_signal=0
saved_signal_traps=

# BACKUP_STOP_WAIT_SECONDS checked before any arithmetic (operator input), as in backup-kanei.sh.
stop_wait_seconds() {
  local raw=${BACKUP_STOP_WAIT_SECONDS-}
  if [[ -z "$raw" ]]; then
    printf '10\n'
  elif [[ "$raw" =~ ^[0-9]{1,4}$ ]] && (( 10#$raw <= 3600 )); then
    printf '%s\n' "$(( 10#$raw ))"
  else
    echo 'BACKUP_STOP_WAIT_SECONDS must be whole seconds from 0 to 3600 (digits only); using the default 10' >&2
    printf '10\n'
  fi
}

# $1 = pid; sets proc_state, proc_ppid, proc_start from /proc/<pid>/stat; 1 when gone or not in the expected form.
proc_fields() {
  local line rest
  local -a fields
  { IFS= read -r line < "/proc/$1/stat"; } 2>/dev/null || return 1
  rest=${line##*) }
  fields=($rest)
  proc_state=${fields[0]-}
  proc_ppid=${fields[1]-}
  proc_pgrp=${fields[2]-}
  proc_start=${fields[19]-}
  [[ "$proc_ppid" =~ ^[0-9]+$ && "$proc_start" =~ ^[0-9]+$ ]]
}

# Every descendant of $1 is appended to stop_pids as "pid:starttime" (shell builtins only: no helper process joins the tree), and
# then every other process of a group in stop_groups (this script's running job: set -m gave it a group of its own).
collect_descendants() {
  local -A children=() listed=()
  local entry pid proc_state proc_ppid proc_pgrp proc_start child queue head=0 group
  local -a members=()
  local groups=" ${stop_groups[*]-} "
  for entry in /proc/[0-9]*/stat; do
    pid=${entry#/proc/}; pid=${pid%/stat}
    proc_fields "$pid" || continue
    children[$proc_ppid]+="$pid:$proc_start "
    if [[ "$groups" == *" $proc_pgrp "* && "$pid" != "$$" ]]; then members+=("$pid:$proc_start"); fi
  done
  queue=("$1")
  while (( head < ${#queue[@]} )); do
    for child in ${children[${queue[head]}]-}; do
      stop_pids+=("$child")
      listed[$child]=1
      queue+=("${child%%:*}")
    done
    head=$(( head + 1 ))
  done
  for group in "${members[@]}"; do
    [[ -n "${listed[$group]-}" ]] || stop_pids+=("$group")
  done
}

# Called with a pid of the job just started (set -m): remembers its process group (not this script's own group), next to the groups
# of the other jobs that are running.
remember_job_group() {
  local proc_state proc_ppid proc_pgrp proc_start own group
  proc_fields "$$" || return 0
  own=$proc_pgrp
  proc_fields "$1" || return 0
  [[ "$proc_pgrp" =~ ^[0-9]+$ && "$proc_pgrp" != "$own" ]] || return 0
  stop_job_group[$1]=$proc_pgrp
  for group in "${stop_groups[@]}"; do [[ "$group" != "$proc_pgrp" ]] || return 0; done
  stop_groups+=("$proc_pgrp")
}

# Called once a job has ended (its `wait` returned): its group id may be used again by another process later. With a pid, the group
# of that job only (unless another running job shares it); without one, every remembered group.
forget_job_group() {
  local job group
  local -a kept=()
  if (( $# == 0 )); then
    stop_groups=()
    stop_job_group=()
    return 0
  fi
  group=${stop_job_group[$1]-}
  unset 'stop_job_group[$1]'
  [[ -n "$group" ]] || return 0
  for job in "${!stop_job_group[@]}"; do [[ "${stop_job_group[$job]}" != "$group" ]] || return 0; done
  for job in "${stop_groups[@]}"; do [[ "$job" == "$group" ]] || kept+=("$job"); done
  stop_groups=("${kept[@]}")
}

# The same process that was listed (pid AND start time) and not a zombie.
pid_is_running() {
  local entry=$1 proc_state proc_ppid proc_start
  proc_fields "${entry%%:*}" || return 1
  [[ "$proc_start" == "${entry#*:}" && "$proc_state" != Z ]]
}

# TERM only to the very process that was listed (a pid reused by another process since is skipped).
signal_listed_process() {
  local entry=$1 proc_state proc_ppid proc_start
  proc_fields "${entry%%:*}" || return 0
  [[ "$proc_start" == "${entry#*:}" ]] || return 0
  kill -TERM "${entry%%:*}" 2>/dev/null || true
}

# TERM again to every listed process still running and to the processes that joined the tree since the list was made.
resignal_tree() {
  local entry known
  local -a listed=("${stop_pids[@]}")
  known=" ${stop_pids[*]} "
  stop_pids=()
  collect_descendants "$$"
  local -a now=("${stop_pids[@]}")
  stop_pids=("${listed[@]}")
  for entry in "${now[@]}"; do
    [[ "$known" == *" $entry "* ]] || stop_pids+=("$entry")
  done
  for entry in "${stop_pids[@]}"; do
    if pid_is_running "$entry"; then signal_listed_process "$entry"; fi
  done
}

stop_tree() {
  local seconds limit tenth pid entry running
  seconds=$(stop_wait_seconds)
  limit=$(( seconds * 10 ))
  stop_pids=()
  collect_descendants "$$"
  if (( ${#stop_pids[@]} == 0 )); then
    # /proc unreadable (hidepid): the shell's own jobs, each in its own process group (set -m), get TERM by group.
    for pid in $(jobs -p); do
      [[ "$pid" =~ ^[0-9]+$ && "$pid" != "$$" ]] || continue
      kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    done
    return 0
  fi
  for entry in "${stop_pids[@]}"; do signal_listed_process "$entry"; done
  for (( tenth = 0; tenth <= limit; tenth += 1 )); do
    running=
    for entry in "${stop_pids[@]}"; do
      if pid_is_running "$entry"; then running+="${entry%%:*} "; fi
    done
    if [[ -z "$running" ]]; then
      # Nothing listed runs any more. Read the tree and the job's group once again before ending: a process forked after the last
      # list (by a child that then ended at TERM) is in neither list, and would be left running.
      resignal_tree
      for entry in "${stop_pids[@]}"; do
        if pid_is_running "$entry"; then running+="${entry%%:*} "; fi
      done
      [[ -n "$running" ]] || return 0
    fi
    (( tenth < limit )) && sleep 0.1
    if (( tenth < limit && tenth % 5 == 4 )); then resignal_tree; fi
  done
  echo "${stop_tree_label:-process tree} (children and descendants) still running after ${seconds}s: ${running}; ${stop_tree_left_text:-they were left running}" >&2
}

on_stop_signal() {
  local code=$1
  stop_tree
  exit "$code"
}

install_stop_traps() {
  trap 'on_stop_signal 143' TERM
  trap 'on_stop_signal 130' INT
  trap 'on_stop_signal 129' HUP
}

# A signal while a job is being started is recorded only (see the head of this file and backup-kanei.sh defer_signals).
defer_signals() {
  deferred_signal=0
  saved_signal_traps=$(trap -p TERM INT HUP)
  trap '(( deferred_signal = deferred_signal ? deferred_signal : 15 ))' TERM
  trap '(( deferred_signal = deferred_signal ? deferred_signal : 2 ))' INT
  trap '(( deferred_signal = deferred_signal ? deferred_signal : 1 ))' HUP
}

# The saved traps are put back by `eval` alone, over the recording traps: at no moment is a signal without a trap (p7/sigterm2
# Low-1: a `trap -` first left a short window in which a signal took bash's own action and skipped the stop). A signal that had
# no trap before gets its default back only after that.
resume_signals() {
  local name
  eval "$saved_signal_traps"
  for name in TERM INT HUP; do
    [[ $'\n'"$saved_signal_traps"$'\n' == *" SIG${name}"$'\n'* ]] || trap - "$name"
  done
  if (( deferred_signal != 0 )); then
    kill -s "$deferred_signal" "$$"
  fi
}

# run_job <command> [args...]: the command as a background job in its own process group, a signal during its start recorded and
# handled once it has started, then `wait` (a trap runs at once during it). Returns the command's status.
run_job() {
  local job_pid
  defer_signals
  set -m
  "$@" &
  job_pid=$!
  set +m
  remember_job_group "$job_pid"
  resume_signals
  local status=0
  wait "$job_pid" || status=$?
  forget_job_group "$job_pid"
  return "$status"
}
