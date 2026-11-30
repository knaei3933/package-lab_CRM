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
# p7/sigterm3 Low-4: a group is not taken for this script's job by its number alone (the number is free again once every process
# of the group has ended, and another process may then lead a new group with it). Per group:
#   stop_group_leader  the start time of the leader (the process whose pid is the group id) when the group was remembered; empty
#                      when the leader had already ended then
#   stop_group_anchors "pid:starttime" of the processes known to be the job's: the leader and the job pid at first, then the members
#                      found at each look. While one of them still runs (same start time, still in the group), the group cannot have
#                      been freed: its members are the job's.
#   stop_group_seen    when (1/100 s since boot, /proc/uptime) an anchor was last seen running
# A group none of whose anchors runs any more is still taken for the job's for STOP_GROUP_GRACE_CS (2 s) after an anchor was last
# seen, unless the pid of the group id is now a process with another start time (a new leader): a process forked at the TERM by a
# job member that then ended (p7-sigterm2-accept Low-1) is in no anchor. A number freed and taken again inside 2 s would need the pid
# numbers to go round once in that time (pid_max). After that the group is dropped (never looked at again by this run).
declare -gA stop_group_leader=() stop_group_anchors=() stop_group_seen=()
STOP_GROUP_GRACE_CS=200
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

# p7/sigterm4 Low-4: the limit of a bounded cleanup step (run_bounded, wait_bounded) from an operator setting. limit_seconds <NAME>
# <default>: the value of the variable NAME when it is whole seconds from 1 to 3600 written with 1 to 4 digits (leading zeros count
# as digits and are read as decimal: 0045 is 45, 00045 is refused), the
# default when it is unset or empty; anything else is ignored (one line on stderr says so) and the default is used. Read once at the
# start of a script, so the line comes before any work.
limit_seconds() {
  local name=$1 default=$2 raw
  raw=${!name-}
  if [[ -z "$raw" ]]; then
    printf '%s\n' "$default"
  elif [[ "$raw" =~ ^[0-9]{1,4}$ ]] && (( 10#$raw >= 1 && 10#$raw <= 3600 )); then
    printf '%s\n' "$(( 10#$raw ))"
  else
    echo "${name} must be whole seconds from 1 to 3600 (digits only); using the default ${default}" >&2
    printf '%s\n' "$default"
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
  proc_session=${fields[3]-}
  proc_start=${fields[19]-}
  [[ "$proc_ppid" =~ ^[0-9]+$ && "$proc_start" =~ ^[0-9]+$ ]]
}

# Sets stop_now_cs to the time since boot in 1/100 s (/proc/uptime, a builtin read: no helper process), or to empty.
read_uptime_cs() {
  local up rest
  stop_now_cs=
  { read -r up rest < /proc/uptime; } 2>/dev/null || return 0
  [[ "$up" =~ ^([0-9]+)\.([0-9]{2})$ ]] || return 0
  stop_now_cs=$(( 10#${BASH_REMATCH[1]} * 100 + 10#${BASH_REMATCH[2]} ))
}

# $1 = "pid:starttime", $2 = group: the very process that was recorded (same start time), not a zombie, still in that group.
anchor_in_group() {
  local proc_state proc_ppid proc_pgrp proc_start
  proc_fields "${1%%:*}" || return 1
  [[ "$proc_start" == "${1#*:}" && "$proc_state" != Z && "$proc_pgrp" == "$2" ]]
}

# 0 when the pid of the group id $1 is now a process that leads group $1 and is not the leader that was remembered (another start
# time, or the leader had already ended when the group was remembered): the number was freed and is used by a new group.
group_has_new_leader() {
  local proc_state proc_ppid proc_pgrp proc_start
  proc_fields "$1" || return 1
  [[ "$proc_pgrp" == "$1" && "$proc_state" != Z ]] || return 1
  [[ "$proc_start" != "${stop_group_leader[$1]-}" ]]
}

drop_job_group() {
  local job group
  local -a kept=()
  for group in "${stop_groups[@]}"; do [[ "$group" == "$1" ]] || kept+=("$group"); done
  stop_groups=("${kept[@]}")
  unset 'stop_group_leader[$1]' 'stop_group_anchors[$1]' 'stop_group_seen[$1]'
  for job in "${!stop_job_group[@]}"; do [[ "${stop_job_group[$job]}" != "$1" ]] || unset 'stop_job_group[$job]'; done
}

# Every descendant of $1 is appended to stop_pids as "pid:starttime" (shell builtins only: no helper process joins the tree), and
# then every other process of a group in stop_groups (this script's running jobs: set -m gave each a group of its own), as long as
# that group is still the job's (see stop_group_anchors above).
# p7/sigterm4 Low-4: a group member is taken only when it is in this script's own session too (the session field of
# /proc/<pid>/stat). A job started with set -m is always in the script's session (setpgid does not change it); a group of another
# session with the same number (its number freed and taken again by a setsid process while the 2 s grace still runs) is not the
# job's, and nothing of it is listed or signalled.
collect_descendants() {
  local -A children=() listed=() found=()
  local entry pid proc_state proc_ppid proc_pgrp proc_session proc_start child queue head=0 group anchor ours seen stop_now_cs own_session
  local groups=" ${stop_groups[*]-} "
  own_session=
  if proc_fields "$$"; then own_session=$proc_session; fi
  for entry in /proc/[0-9]*/stat; do
    pid=${entry#/proc/}; pid=${pid%/stat}
    proc_fields "$pid" || continue
    children[$proc_ppid]+="$pid:$proc_start "
    if [[ "$groups" == *" $proc_pgrp "* && "$pid" != "$$" && -n "$own_session" && "$proc_session" == "$own_session" ]]; then
      found[$proc_pgrp]+="$pid:$proc_start "
    fi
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
  read_uptime_cs
  for group in "${stop_groups[@]}"; do
    ours=
    for anchor in ${stop_group_anchors[$group]-}; do
      if anchor_in_group "$anchor" "$group"; then ours=anchor; break; fi
    done
    seen=${stop_group_seen[$group]-}
    if [[ -z "$ours" && -n "$stop_now_cs" && "$seen" =~ ^[0-9]+$ ]] \
      && (( stop_now_cs - seen <= STOP_GROUP_GRACE_CS )) && ! group_has_new_leader "$group"; then
      ours=grace
    fi
    if [[ -z "$ours" ]]; then
      drop_job_group "$group"
      continue
    fi
    if [[ -n "${found[$group]-}" ]]; then
      stop_group_anchors[$group]=${found[$group]}
      [[ -z "$stop_now_cs" ]] || stop_group_seen[$group]=$stop_now_cs
    fi
    for entry in ${found[$group]-}; do
      [[ -n "${listed[$entry]-}" ]] || stop_pids+=("$entry")
    done
  done
}

# Called with a pid of the job just started (set -m): remembers its process group (not this script's own group), next to the groups
# of the other jobs that are running.
remember_job_group() {
  local proc_state proc_ppid proc_pgrp proc_start own group job_anchor stop_now_cs
  proc_fields "$$" || return 0
  own=$proc_pgrp
  proc_fields "$1" || return 0
  [[ "$proc_pgrp" =~ ^[0-9]+$ && "$proc_pgrp" != "$own" ]] || return 0
  group=$proc_pgrp
  job_anchor="$1:$proc_start"
  stop_job_group[$1]=$group
  read_uptime_cs
  [[ -z "$stop_now_cs" ]] || stop_group_seen[$group]=$stop_now_cs
  if [[ " ${stop_groups[*]-} " == *" $group "* ]]; then
    stop_group_anchors[$group]+=" $job_anchor"
    return 0
  fi
  stop_groups+=("$group")
  stop_group_anchors[$group]=$job_anchor
  stop_group_leader[$group]=
  # the leader (pid = group id): the first member of a pipeline, which may be another process than $1 (the last member)
  if proc_fields "$group" && [[ "$proc_pgrp" == "$group" ]]; then
    stop_group_leader[$group]=$proc_start
    [[ "$group" == "$1" ]] || stop_group_anchors[$group]+=" $group:$proc_start"
  fi
}

# Called once a job has ended (its `wait` returned): its group id may be used again by another process later. With a pid, the group
# of that job only (unless another running job shares it); without one, every remembered group.
forget_job_group() {
  local job group
  if (( $# == 0 )); then
    stop_groups=()
    stop_job_group=()
    stop_group_leader=()
    stop_group_anchors=()
    stop_group_seen=()
    return 0
  fi
  group=${stop_job_group[$1]-}
  unset 'stop_job_group[$1]'
  [[ -n "$group" ]] || return 0
  for job in "${!stop_job_group[@]}"; do [[ "${stop_job_group[$job]}" != "$group" ]] || return 0; done
  drop_job_group "$group"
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

# /proc unreadable (hidepid): nothing is found by the tree walk, but the shell knows its own jobs, each in its own process group
# (set -m), so one TERM to that group reaches every member and descendant of the job (if the group is gone or was never made, the
# leader alone gets it). Only the jobs that are still running (-r): `jobs -p` also names a job that has ended and has not been
# reported yet (p7/sigterm3 Low-4), whose pid and group id may belong to another process by then.
signal_own_jobs() {
  local pid
  for pid in $(jobs -rp); do
    [[ "$pid" =~ ^[0-9]+$ && "$pid" != "$$" ]] || continue
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  done
}

stop_tree() {
  local seconds limit tenth pid entry running
  seconds=$(stop_wait_seconds)
  limit=$(( seconds * 10 ))
  stop_pids=()
  collect_descendants "$$"
  if (( ${#stop_pids[@]} == 0 )); then
    signal_own_jobs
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

# p7/sigterm3 Low-3: the EXIT cleanups ignore TERM, INT and HUP (`trap ''`, inherited by what they start), so a signal no longer cuts
# them short; a step of a cleanup that waits on something outside (a database, an alert command) must then end by itself in bounded
# time. wait_bounded <pid> <seconds>: waits for that child of this shell for at most <seconds> (polling; no signal is sent); its
# status when it has ended, 124 when it still runs.
wait_bounded() {
  local pid=$1 tenth limit=$(( $2 * 10 )) status=0
  for (( tenth = 0; tenth < limit; tenth += 1 )); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$pid" 2>/dev/null; then return 124; fi
  wait "$pid" 2>/dev/null || status=$?
  return "$status"
}

# run_bounded <seconds> <label> <command...>: the command as a child of its own, waited for at most <seconds>. Past that it is named
# on stderr ("<label> still running after <seconds>s (pid <pid>); it was left running") and left as it is (no KILL, as for the stop
# wait), and 124 is returned. Otherwise the command's status.
# p7/sigterm4 Medium-1: a shell FUNCTION given as <command> runs in a subshell of the script (`"$@" &` forks and does not exec). That
# subshell holds every fd the script has open at the call, including the copies bash keeps (above fd 10, close-on-exec) of the fds
# closed by `N>&-` on the call: backup-kanei.sh's run lock. So when you pass a function, that function must END BY exec'ing its
# command (`exec dropdb …`, `exec bash -c …`): the exec closes those copies, and the process left past the limit, the one named on
# stderr, is the command itself. A function that forks and waits would keep the lock for as long as its command runs.
run_bounded() {
  local seconds=$1 label=$2 pid status=0
  shift 2
  "$@" &
  pid=$!
  wait_bounded "$pid" "$seconds" || status=$?
  if (( status == 124 )) && kill -0 "$pid" 2>/dev/null; then
    echo "${label} still running after ${seconds}s (pid ${pid}); it was left running" >&2
  fi
  return "$status"
}

# p7/sigterm4 Low-2: the EXIT cleanup, run once, whichever way the script ends. Each script defines `cleanup <status>` (its steps,
# ending with `exit <status>`) and sets `trap 'cleanup_once $?' EXIT`; the signal traps call cleanup_once too, after the stop.
# Before, the signal trap ended with `exit <code>`: a signal that came after the script's own `exit` and before the EXIT trap had
# reached its `trap ''` ran that trap first (bash runs a pending trap before the first command of the EXIT trap), and its `exit`
# inside the EXIT trap ended the script there: no line of the cleanup ran (p7-sigterm3-accept Low-2). Now the signal trap does not
# exit; it runs the cleanup itself, which then ends the script, so the cleanup runs to its end whenever the signal comes. The first
# step ignores TERM, INT and HUP (inherited by what the cleanup starts), as before; a second call (the EXIT trap after the cleanup's
# own exit) only ends the script with that status.
stop_cleanup_ran=0
cleanup_once() {
  trap '' TERM INT HUP
  if (( stop_cleanup_ran != 0 )); then exit "$1"; fi
  stop_cleanup_ran=1
  cleanup "$1"
  exit "$1"
}

# p7/sigterm4 Low-3: the first step of a stop trap. From here on TERM, INT and HUP are only recorded (stop_late_signal, an arithmetic
# command as in defer_signals: it starts and waits for nothing), so the code and failure_reason stay the first signal's and the stop
# wait is not run a second time inside the first (p7-sigterm3-accept Low-3: TERM, then HUP 0.5 s later, ended 129 after two stop
# waits). The same signal as the first is set too (bash does not run a trap inside itself, so that changes nothing). The stop itself
# still sends TERM again to the tree every half second. Left open: a second signal in the moment between the first signal's trap
# starting and this step (bash runs a pending trap between two commands of a trap) still runs its own trap.
stop_late_signal=0
record_late_signals() {
  trap '(( stop_late_signal = stop_late_signal ? stop_late_signal : 15 ))' TERM
  trap '(( stop_late_signal = stop_late_signal ? stop_late_signal : 2 ))' INT
  trap '(( stop_late_signal = stop_late_signal ? stop_late_signal : 1 ))' HUP
}

on_stop_signal() {
  record_late_signals
  local code=$1
  stop_tree
  cleanup_once "$code"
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
