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
 * The sentinel label is the label + "x".
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const TMPDIR_LIMIT = 36;
const rehearsalLabel = process.env.REHEARSAL_DB_LABEL ?? 'p7rh';
const date = process.env.REHEARSAL_DB_DATE ?? '20261128';
const label = `${rehearsalLabel}x`;
if (!/^[a-z0-9]{2,16}$/.test(label) || !/^[0-9]{8}$/.test(date)) throw new Error('REHEARSAL_DB_LABEL (+x) must be 2–16 of [a-z0-9] and REHEARSAL_DB_DATE 8 digits');
const NAMES = {
  main: `kanei_crm_${label}_${date}`,
  restore: `kanei_crm_${label}_restore_${date}`,
  verify: `kanei_backup_verify_${label}_${date}`
} as const;
const ALL = Object.values(NAMES);
const tmpRoot = process.env.REHEARSAL_TMPDIR;
if (typeof tmpRoot !== 'string' || !path.isAbsolute(tmpRoot) || tmpRoot.length > TMPDIR_LIMIT) {
  throw new Error(`REHEARSAL_TMPDIR: an absolute private directory, at most ${TMPDIR_LIMIT} characters`);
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
