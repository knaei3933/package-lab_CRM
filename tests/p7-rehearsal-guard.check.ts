/**
 * p7/seven fix1 (p7-seven-accept1 H-1), fix2 (p7-seven-accept2 N-2, N-3): the rehearsal refuses to start
 * when one of its three database names already exists — and then drops nothing.
 *
 * For each of the three names (main, restore, verify) on its own, a sentinel database with one row is
 * made under that name only, the rehearsal is run in a child vitest on the sentinel label, and the child
 * must be refused naming exactly that database, the sentinel and its row must still be there, and the
 * other two names must not have been created. One sentinel per run, so every one of the three "already
 * exists" checks is exercised by itself (with two sentinels at once, the first refusal hid the others).
 * The sentinel is dropped by name after its case. Runs with the rehearsal (vitest.rehearsal.config.ts),
 * never in `vitest run`.
 *
 * Limits are the checklist's (docs/operations/GO_LIVE_REHEARSAL_CHECKLIST.md 「試験で通す」): label 2–16 of
 * [a-z0-9], REHEARSAL_TMPDIR at most 40 characters — the same as tests/p7-rehearsal.check.ts, so any
 * setting the checklist allows runs both files. The sentinel label is the label + "x"; a 16-character
 * label has its last character replaced instead ("x", or "y" when it already ends in "x").
 *
 * fix3 (p7-seven-accept3 L-3): both files read the limits from tests/p7-rehearsal-limits.ts, and this file
 * proves on every run, whatever the label: the checklist states those numbers, and each of the two files
 * loads (`vitest list`: module top level only, no hooks, no database) with a label and a REHEARSAL_TMPDIR
 * exactly at the limits and refuses one character past them. So a file that stops reading the shared
 * limits is caught without a hand-made boundary run.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DATE_PATTERN, LABEL_MAX, LABEL_MIN, LABEL_PATTERN, TMPDIR_MAX, tmpdirTooLong } from './p7-rehearsal-limits.js';

const execFileAsync = promisify(execFile);
const rehearsalLabel = process.env.REHEARSAL_DB_LABEL ?? 'p7rh';
const date = process.env.REHEARSAL_DB_DATE ?? '20261128';
if (!LABEL_PATTERN.test(rehearsalLabel) || !DATE_PATTERN.test(date)) {
  throw new Error(`REHEARSAL_DB_LABEL must be ${LABEL_MIN}–${LABEL_MAX} of [a-z0-9] and REHEARSAL_DB_DATE 8 digits`);
}
function sentinelLabelOf(label: string): string {
  if (label.length < LABEL_MAX) return `${label}x`;
  return `${label.slice(0, LABEL_MAX - 1)}${label.endsWith('x') ? 'y' : 'x'}`;
}
const label = sentinelLabelOf(rehearsalLabel);
const NAMES = {
  main: `kanei_crm_${label}_${date}`,
  restore: `kanei_crm_${label}_restore_${date}`,
  verify: `kanei_backup_verify_${label}_${date}`
} as const;
const ALL = Object.values(NAMES);
const tmpRoot = process.env.REHEARSAL_TMPDIR;
if (typeof tmpRoot !== 'string' || !path.isAbsolute(tmpRoot) || tmpdirTooLong(tmpRoot)) {
  throw new Error(`REHEARSAL_TMPDIR: an absolute private directory, at most ${TMPDIR_MAX} characters`);
}

async function psql(database: string, sql: string) {
  if (database !== 'postgres' && !ALL.includes(database as (typeof ALL)[number])) throw new Error(`refusing database target: ${database}`);
  const answer = await execFileAsync('docker', ['exec', 'kanei-crm-mvp-postgres', 'psql', '-U', 'kanei', '-d', database, '-v', 'ON_ERROR_STOP=1', '-Atc', sql], { timeout: 20_000 });
  return answer.stdout.trim();
}
const exists = async (name: string) => (await psql('postgres', `select count(*) from pg_database where datname = '${name}'`)) === '1';

/** Only names this file created are dropped (never a name that was there before it started). */
const made = new Set<string>();
let claimed = false;
beforeAll(async () => {
  for (const name of ALL) {
    if (await exists(name)) throw new Error(`refusing to start: ${name} already exists (drop it by name first)`);
  }
  claimed = true;
});
async function dropMade() {
  for (const name of [...made]) {
    await psql('postgres', `drop database if exists "${name}" with (force)`);
    made.delete(name);
  }
}
afterEach(async () => { if (claimed) await dropMade(); });
afterAll(async () => { if (claimed) await dropMade(); });

/** The rehearsal on the sentinel label, in a child vitest (same REHEARSAL_TMPDIR: a refused run creates nothing there). */
async function runRehearsal(): Promise<{ code: number; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, REHEARSAL_DB_LABEL: label, REHEARSAL_DB_DATE: date, REHEARSAL_TMPDIR: tmpRoot };
  try {
    const answer = await execFileAsync('npx', ['vitest', 'run', '-c', 'vitest.rehearsal.config.ts', 'tests/p7-rehearsal.check.ts'], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 180_000 });
    return { code: 0, output: `${answer.stdout}\n${answer.stderr}` };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failure.code === 'number' ? failure.code : -1, output: `${failure.stdout ?? ''}\n${failure.stderr ?? ''}` };
  }
}

describe('the rehearsal refuses an existing database name and leaves it alone', () => {
  it('the sentinel label differs from the rehearsal label, stays within the label limit and keeps its first characters', () => {
    expect(label).not.toBe(rehearsalLabel);
    expect(label.length).toBeLessThanOrEqual(LABEL_MAX);
    expect(label.startsWith(rehearsalLabel.slice(0, LABEL_MAX - 1))).toBe(true);
    expect(sentinelLabelOf('p7sevenfix2')).toBe('p7sevenfix2x');
    expect(sentinelLabelOf('p7sevenfix2edge1')).toBe('p7sevenfix2edgex');
    expect(sentinelLabelOf('p7sevenfix2edgex')).toBe('p7sevenfix2edgey');
  });

  it.each(Object.entries(NAMES))('a sentinel at the %s name only: refused naming it, the sentinel and its row stay, the other two names are not created', async (_which, name) => {
    await psql('postgres', `create database "${name}" template template0 encoding 'UTF8'`);
    made.add(name);
    await psql(name, "create table sentinel (note text not null); insert into sentinel values ('someone else''s database')");
    const { code, output } = await runRehearsal();
    expect(code, output.slice(-600)).not.toBe(0);
    expect(output).toContain(`refusing to start: ${name} already exists`);
    expect(await exists(name), name).toBe(true);
    expect(await psql(name, 'select note from sentinel'), name).toBe("someone else's database");
    for (const other of ALL.filter((candidate) => candidate !== name)) expect(await exists(other), other).toBe(false);
  });
});

/**
 * One rehearsal file loaded in a child `vitest list`: only its module top level runs (the label and
 * REHEARSAL_TMPDIR checks), no hook, so no database is touched and no directory is made.
 */
async function listFile(file: string, overrides: { label: string; tmpdir: string }): Promise<{ code: number; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, REHEARSAL_DB_LABEL: overrides.label, REHEARSAL_DB_DATE: date, REHEARSAL_TMPDIR: overrides.tmpdir };
  try {
    const answer = await execFileAsync('npx', ['vitest', 'list', '-c', 'vitest.rehearsal.config.ts', file], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 90_000 });
    return { code: 0, output: `${answer.stdout}\n${answer.stderr}` };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failure.code === 'number' ? failure.code : -1, output: `${failure.stdout ?? ''}\n${failure.stderr ?? ''}` };
  }
}

describe('the two rehearsal files share the checklist limits (fix3, p7-seven-accept3 L-3)', () => {
  // Boundary values made from the rehearsal label; used only by `vitest list` (never a database name).
  const labelAtMax = rehearsalLabel.padEnd(LABEL_MAX, 'l').slice(0, LABEL_MAX);
  const labelAtMin = rehearsalLabel.slice(0, LABEL_MIN);
  // Absolute paths that are never created (`vitest list` runs no hook).
  const tmpAtMax = `/${'r'.repeat(TMPDIR_MAX - 1)}`;
  const shortTmp = '/rh';

  it('the checklist states the limits of tests/p7-rehearsal-limits.ts', async () => {
    const checklist = await readFile(path.resolve('docs/operations/GO_LIVE_REHEARSAL_CHECKLIST.md'), 'utf8');
    const labelRange = /英小文字と数字 (\d+)〜(\d+)/.exec(checklist);
    const both = /名札 (\d+)〜(\d+) 字・`REHEARSAL_TMPDIR` (\d+) 字以内は、2 つの試験で同じ上限/.exec(checklist);
    const command = /REHEARSAL_TMPDIR=<(\d+) 文字以内/.exec(checklist);
    expect(labelRange?.slice(1).map(Number)).toEqual([LABEL_MIN, LABEL_MAX]);
    expect(both?.slice(1).map(Number)).toEqual([LABEL_MIN, LABEL_MAX, TMPDIR_MAX]);
    expect(command?.slice(1).map(Number)).toEqual([TMPDIR_MAX]);
  });

  it('the boundary values have the lengths they claim', () => {
    expect(labelAtMax).toHaveLength(LABEL_MAX);
    expect(labelAtMin).toHaveLength(LABEL_MIN);
    expect(tmpAtMax).toHaveLength(TMPDIR_MAX);
    expect(LABEL_PATTERN.test(labelAtMax) && LABEL_PATTERN.test(labelAtMin)).toBe(true);
  });

  const files = ['tests/p7-rehearsal.check.ts', 'tests/p7-rehearsal-guard.check.ts'] as const;

  it.each(files)('%s loads with a label of the maximum and of the minimum length and a REHEARSAL_TMPDIR of the maximum length', async (file) => {
    const atMax = await listFile(file, { label: labelAtMax, tmpdir: tmpAtMax });
    expect(atMax.code, atMax.output.slice(-600)).toBe(0);
    const atMin = await listFile(file, { label: labelAtMin, tmpdir: shortTmp });
    expect(atMin.code, atMin.output.slice(-600)).toBe(0);
  });

  it.each(files)('%s refuses a label one character too long or too short, and a REHEARSAL_TMPDIR one character too long', async (file) => {
    const labelOver = await listFile(file, { label: `${labelAtMax}l`, tmpdir: shortTmp });
    expect(labelOver.code, labelOver.output.slice(-600)).not.toBe(0);
    expect(labelOver.output).toContain(`REHEARSAL_DB_LABEL must be ${LABEL_MIN}–${LABEL_MAX} of [a-z0-9]`);
    const labelUnder = await listFile(file, { label: labelAtMin.slice(0, LABEL_MIN - 1), tmpdir: shortTmp });
    expect(labelUnder.code, labelUnder.output.slice(-600)).not.toBe(0);
    expect(labelUnder.output).toContain(`REHEARSAL_DB_LABEL must be ${LABEL_MIN}–${LABEL_MAX} of [a-z0-9]`);
    const tmpOver = await listFile(file, { label: rehearsalLabel, tmpdir: `${tmpAtMax}r` });
    expect(tmpOver.code, tmpOver.output.slice(-600)).not.toBe(0);
    expect(tmpOver.output).toContain(`at most ${TMPDIR_MAX} characters`);
  });

  /**
   * p7-seven-accept4 N-1: the label's character set, not only its length. The label goes into SQL
   * text by name (this file's psql calls, and the main test's database names), and the limits file's
   * pattern is the only thing that keeps it to the checklist's 「英小文字と数字」 (pinned by the
   * checklist test above). Every lowercase letter and digit must load, and labels of an allowed length
   * that hold any other character (upper case, quotes, `;`, blank, `-`, `_`, `.`, a line break, a
   * full-width digit) or nothing at all must be refused with the same sentence, in both files.
   */
  const allowedCharacters = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const allowedLabels: string[] = [];
  for (let start = 0; start < allowedCharacters.length; start += LABEL_MAX) {
    allowedLabels.push(allowedCharacters.slice(start, start + LABEL_MAX).padEnd(LABEL_MIN, 'a'));
  }
  const otherCharacterLabels = ['P7RH', 'p7"rh', "p7'rh", 'p7;rh', 'p7 rh', 'p7-rh', 'p7_rh', 'p7.rh', 'p7\nrh', 'p７rh', ''];

  it('the character-set cases are what they claim: every allowed label is within the length limits, every other label (but the empty one) too', () => {
    expect([...new Set(allowedLabels.join(''))].sort().join('')).toBe([...allowedCharacters].sort().join(''));
    for (const candidate of allowedLabels) {
      expect(candidate.length, candidate).toBeGreaterThanOrEqual(LABEL_MIN);
      expect(candidate.length, candidate).toBeLessThanOrEqual(LABEL_MAX);
    }
    for (const candidate of otherCharacterLabels.filter((value) => value !== '')) {
      expect(candidate.length, JSON.stringify(candidate)).toBeGreaterThanOrEqual(LABEL_MIN);
      expect(candidate.length, JSON.stringify(candidate)).toBeLessThanOrEqual(LABEL_MAX);
    }
  });

  it.each(files)('%s loads with labels that hold every lowercase letter and digit', async (file) => {
    for (const candidate of allowedLabels) {
      const loaded = await listFile(file, { label: candidate, tmpdir: shortTmp });
      expect(loaded.code, `${candidate}: ${loaded.output.slice(-600)}`).toBe(0);
    }
  }, 240_000);

  it.each(files)('%s refuses a label of an allowed length with any character outside [a-z0-9], and an empty label', async (file) => {
    for (const candidate of otherCharacterLabels) {
      const refused = await listFile(file, { label: candidate, tmpdir: shortTmp });
      expect(refused.code, `${JSON.stringify(candidate)}: ${refused.output.slice(-600)}`).not.toBe(0);
      expect(refused.output, JSON.stringify(candidate)).toContain(`REHEARSAL_DB_LABEL must be ${LABEL_MIN}–${LABEL_MAX} of [a-z0-9]`);
    }
  }, 480_000);
});
