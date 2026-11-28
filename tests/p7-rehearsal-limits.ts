/**
 * p7/seven fix3 (p7-seven-accept3 L-3): the one place that holds the go-live rehearsal's input limits.
 *
 * tests/p7-rehearsal.check.ts and tests/p7-rehearsal-guard.check.ts both read these, so the two files
 * cannot drift apart. The numbers are the checklist's (docs/operations/GO_LIVE_REHEARSAL_CHECKLIST.md
 * 「試験で通す」: label 2–16 of [a-z0-9], REHEARSAL_TMPDIR at most 40 characters). The guard test checks
 * the checklist against these numbers and loads the main test at the boundaries (`vitest list`, no DB),
 * on any label, so a main test that stops reading this file is caught on an ordinary run.
 */
export const LABEL_MIN = 2;
export const LABEL_MAX = 16;
/** gpg-agent and tsx put sockets under REHEARSAL_TMPDIR; Unix socket paths are short. */
export const TMPDIR_MAX = 40;

export const LABEL_PATTERN = new RegExp(`^[a-z0-9]{${LABEL_MIN},${LABEL_MAX}}$`);
export const DATE_PATTERN = /^[0-9]{8}$/;
