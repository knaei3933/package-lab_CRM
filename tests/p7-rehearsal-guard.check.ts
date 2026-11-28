/**
 * p7/seven fix1 (p7-seven-accept1 H-1): the rehearsal refuses to start when one of its database names
 * already exists — and then drops nothing. A sentinel database with one row is made under the names of
 * the label REHEARSAL_DB_LABEL + "x" (default p7rhx) — one at the main name and one at the verify
 * name (the backup's own name, which a careless clean-up drops "because the backup made it") — the
 * rehearsal is run on that label in a child vitest, and both must still be there afterwards with their
 * row. Only the sentinels are dropped, by name, at the end. Runs with the rehearsal (vitest.rehearsal.config.ts), never in `vitest run`.
 */
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const label = `${process.env.REHEARSAL_DB_LABEL ?? 'p7rh'}x`;
const date = process.env.REHEARSAL_DB_DATE ?? '20261128';
if (!/^[a-z0-9]{2,16}$/.test(label) || !/^[0-9]{8}$/.test(date)) throw new Error('REHEARSAL_DB_LABEL (+x) must be 2–16 of [a-z0-9] and REHEARSAL_DB_DATE 8 digits');
const SENTINEL = `kanei_crm_${label}_${date}`;
const VERIFY_SENTINEL = `kanei_backup_verify_${label}_${date}`;
const SENTINELS = [SENTINEL, VERIFY_SENTINEL];
const OTHERS = [`kanei_crm_${label}_restore_${date}`];
const tmpRoot = process.env.REHEARSAL_TMPDIR;
if (typeof tmpRoot !== 'string' || !path.isAbsolute(tmpRoot) || tmpRoot.length > 36) throw new Error('REHEARSAL_TMPDIR: an absolute private directory, at most 36 characters');

async function psql(database: string, sql: string) {
  if (database !== 'postgres' && !SENTINELS.includes(database)) throw new Error(`refusing database target: ${database}`);
  const answer = await execFileAsync('docker', ['exec', 'kanei-crm-mvp-postgres', 'psql', '-U', 'kanei', '-d', database, '-v', 'ON_ERROR_STOP=1', '-Atc', sql], { timeout: 20_000 });
  return answer.stdout.trim();
}
const exists = async (name: string) => (await psql('postgres', `select count(*) from pg_database where datname = '${name}'`)) === '1';

const made: string[] = [];
beforeAll(async () => {
  for (const name of [...SENTINELS, ...OTHERS]) {
    if (await exists(name)) throw new Error(`refusing to start: ${name} already exists (drop it by name first)`);
  }
  for (const name of SENTINELS) {
    await psql('postgres', `create database "${name}" template template0 encoding 'UTF8'`);
    made.push(name);
    await psql(name, "create table sentinel (note text not null); insert into sentinel values ('someone else''s database')");
  }
});

afterAll(async () => {
  for (const name of made) await psql('postgres', `drop database if exists "${name}" with (force)`);
});

describe('the rehearsal refuses an existing database name and leaves it alone', () => {
  it('sentinels under the rehearsal names (main and verify): the rehearsal is refused (rc≠0, "already exists"), both sentinels and their rows stay, nothing else is created', async () => {
    const childTmp = path.join(tmpRoot as string, 'guard');
    await mkdir(childTmp, { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = { ...process.env, REHEARSAL_DB_LABEL: label, REHEARSAL_DB_DATE: date, REHEARSAL_TMPDIR: childTmp };
    let code = 0;
    let output = '';
    try {
      const answer = await execFileAsync('npx', ['vitest', 'run', '-c', 'vitest.rehearsal.config.ts', 'tests/p7-rehearsal.check.ts'], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 180_000 });
      output = `${answer.stdout}\n${answer.stderr}`;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      code = typeof failure.code === 'number' ? failure.code : -1;
      output = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    }
    expect(code, output.slice(-600)).not.toBe(0);
    expect(output).toContain(`refusing to start: ${SENTINEL} already exists`);
    for (const name of SENTINELS) {
      expect(await exists(name), name).toBe(true);
      expect(await psql(name, 'select note from sentinel'), name).toBe("someone else's database");
    }
    for (const name of OTHERS) expect(await exists(name), name).toBe(false);
  });
});
