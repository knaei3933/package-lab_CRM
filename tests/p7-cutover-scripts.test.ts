import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const repo = process.cwd();
const cutover = path.join(repo, 'scripts/nas-cutover.sh');
const rollback = path.join(repo, 'scripts/nas-cutover-rollback.sh');
const health = path.join(repo, 'scripts/nas-cutover-health.sh');
const runSuffix = `${process.pid}_${Date.now().toString(36)}`;
const scratchDb = `kanei_crm_p7cutoverfix_${runSuffix}`;
const restoreDb = `kanei_restore_drill_p7cutoverfix_${runSuffix}`;
const expectedMigrations = (() => {
  const journal = JSON.parse(readFileSync(path.join(repo, 'packages/db/drizzle/meta/_journal.json'), 'utf8')) as { entries: unknown[] };
  return journal.entries.length;
})();
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required before test module loading');
const secretsToLeak = [new URL(process.env.DATABASE_URL).password, 'postgresql://'].filter(Boolean) as string[];

const testUrl = () => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const url = new URL(process.env.DATABASE_URL);
  if (url.search) throw new Error('DATABASE_URL must not contain a query in these tests');
  return url;
};
const databaseUrl = (name: string) => {
  const url = testUrl();
  url.pathname = `/${name}`;
  return url.toString();
};
const syntheticUrl = () => databaseUrl(scratchDb);
const identifier = (name: string) => {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`unsafe database identifier: ${name}`);
  return `"${name}"`;
};

function baseEnv(extra: Record<string, string> = {}, targetUrl = syntheticUrl()): NodeJS.ProcessEnv {
  const root = extra.__root!;
  const target = new URL(targetUrl);
  return {
    ...process.env,
    DATABASE_URL: targetUrl,
    CUTOVER_TARGET_DB: decodeURIComponent(target.pathname.slice(1)),
    DOCUMENT_STORAGE_DIR: path.join(root, 'documents'),
    BACKUP_ROOT: path.join(root, 'backup-primary'),
    BACKUP_SECONDARY_ROOT: path.join(root, 'backup-secondary'),
    BACKUP_STATE_DIR: path.join(root, 'backup-state'),
    CUTOVER_REPORT_DIR: path.join(root, 'report'),
    CUTOVER_MIN_FREE_MB: '1',
    ...extra,
    __root: undefined
  };
}

function prepareFakeCutover(root: string) {
  for (const name of ['documents', 'backup-primary', 'backup-secondary', 'backup-state', 'report']) {
    mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
  }
  writeFileSync(path.join(root, 'backup-state/last-success.json'), '{}\n', { mode: 0o600 });
}

function addStubBin(root: string, name: string, body: string) {
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const file = path.join(bin, name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o700 });
  return bin;
}

function stagesFromPlan(output: string) {
  return output.split('\n')
    .map(line => /^plan: stage=([a-z]+)/.exec(line)?.[1])
    .filter((stage): stage is string => Boolean(stage));
}

function stagesFromApply(output: string) {
  return output.split('\n')
    .map(line => /^stage: stage=([a-z]+)/.exec(line)?.[1])
    .filter((stage): stage is string => Boolean(stage));
}

async function snapshot(root: string) {
  const values: Record<string, string> = {};
  const walk = (relative = '') => {
    const absolute = path.join(root, relative);
    const entries = readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else values[child] = createHash('sha256').update(readFileSync(path.join(root, child))).digest('hex');
    }
  };
  walk();
  return values;
}

async function expectFailure(
  promise: Promise<{ stdout: string; stderr: string }>,
  messagePattern: RegExp,
  afterCatch?: (output: string, error: unknown) => void
): Promise<{ code?: unknown; stdout?: string; stderr?: string }> {
  try {
    await promise;
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    const output = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    expect(output).toMatch(messagePattern);
    afterCatch?.(output, error);
    return failure;
  }
  throw new Error(`expected command to fail with ${messagePattern.source}`);
}

function restoreEnv(root: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const current = path.join(root, 'documents');
  const backup = path.join(root, 'documents-before');
  return {
    ...process.env,
    DATABASE_URL: syntheticUrl(),
    CUTOVER_TARGET_DB: scratchDb,
    DOCUMENT_STORAGE_DIR: current,
    CUTOVER_DOCUMENT_BACKUP_DIR: backup,
    CUTOVER_ROLLBACK_REPORT_DIR: path.join(root, 'report'),
    ...extra
  };
}

function prepareRollbackFiles(root: string) {
  const current = path.join(root, 'documents');
  const backup = path.join(root, 'documents-before');
  const report = path.join(root, 'report');
  const artifacts = path.join(root, 'artifacts');
  mkdirSync(current, { recursive: true, mode: 0o700 });
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  mkdirSync(report, { recursive: true, mode: 0o700 });
  mkdirSync(artifacts, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(current, 'new.txt'), 'new');
  writeFileSync(path.join(backup, 'old.txt'), 'old');
  for (const name of ['database.gpg', 'documents.gpg', 'manifest.gpg']) {
    writeFileSync(path.join(artifacts, name), 'not-run');
  }
  mkdirSync(path.join(root, 'gpg'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(root, 'source'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(root, 'tmp'), { recursive: true, mode: 0o700 });
  return { current, backup, report, artifacts };
}

function validRestoreEnv(root: string, extra: Record<string, string> = {}) {
  const { artifacts } = prepareRollbackFiles(root);
  return restoreEnv(root, {
    RESTORE_DATABASE_URL: databaseUrl(restoreDb),
    RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
    BACKUP_DATABASE_GPG: path.join(artifacts, 'database.gpg'),
    BACKUP_DOCUMENTS_GPG: path.join(artifacts, 'documents.gpg'),
    BACKUP_MANIFEST_GPG: path.join(artifacts, 'manifest.gpg'),
    RESTORE_GPG_HOMEDIR: path.join(root, 'gpg'),
    RESTORE_SOURCE_STORAGE_DIR: path.join(root, 'source'),
    DRILL_REPORT: path.join(root, 'drill-failure.json'),
    RESTORE_DB_ADMIN_DATABASE: 'postgres',
    BACKUP_PGCONNECT_TIMEOUT: '7',
    TMPDIR: path.join(root, 'tmp'),
    ...extra
  });
}

async function createScratch() {
  const adminUrl = testUrl();
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(`drop database if exists ${identifier(scratchDb)} with (force)`);
    await client.query(`create database ${identifier(scratchDb)} template template0 encoding 'UTF8'`);
  } finally {
    await client.end();
  }
}

async function dropScratch() {
  const adminUrl = testUrl();
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(`drop database if exists ${identifier(scratchDb)} with (force)`);
  } finally {
    await client.end();
  }
}

async function ledgerRows(connectionString: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const result = await client.query('select hash, created_at::text as "createdAt" from drizzle.__drizzle_migrations order by id');
    return result.rows as Array<{ hash: string; createdAt: string }>;
  } finally {
    await client.end();
  }
}

async function testDbLedgerCount() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL! });
  await client.connect();
  try {
    const result = await client.query('select count(*)::int as n from drizzle.__drizzle_migrations');
    return result.rows[0]?.n ?? -1;
  } finally {
    await client.end();
  }
}

let root = '';

beforeAll(async () => {
  expect(await testDbLedgerCount()).toBe(expectedMigrations);
  await createScratch();
  root = await (await import('node:fs/promises')).mkdtemp(path.join(tmpdir(), 'kanei-cutover-scripts-'));
});

afterAll(async () => {
  await dropScratch();
  if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  expect(await testDbLedgerCount()).toBe(expectedMigrations);
});

describe('NAS cutover scripts', () => {
  it('keeps a full DRYRUN read-only and free of connection material', async () => {
    const work = path.join(root, 'dryrun');
    mkdirSync(work, { recursive: true, mode: 0o700 });
    prepareFakeCutover(work);
    const before = await snapshot(work);
    const result = await execFileAsync(cutover, ['full'], { cwd: repo, env: baseEnv({ __root: work }) });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.stdout).toContain('DRYRUN passed; no state was changed');
    expect(output).toContain(`target_database=${scratchDb}`);
    expect(output).toContain(`migrations=${expectedMigrations}`);
    for (const secret of secretsToLeak) expect(output).not.toContain(secret);
    expect(await snapshot(work)).toEqual(before);
  }, 15_000);

  it('plans each mode in the same stage order as apply', async () => {
    for (const mode of ['full', 'backup', 'preflight', 'migrate', 'documents'] as const) {
      const work = path.join(root, `stage-plan-${mode}`);
      prepareFakeCutover(work);
      const plan = await execFileAsync(cutover, [mode], { cwd: repo, env: baseEnv({ __root: work }) });
      const plannedStages = stagesFromPlan(plan.stdout);

      const bin = addStubBin(work, 'backup-health-check.sh', `echo stage=backup >> ${path.join(work, 'stage-calls.tsv')}\nexit 0\n`);
      const migrationBin = addStubBin(work, 'npx', `echo stage=migration >> ${path.join(work, 'stage-calls.tsv')}\nexit 97\n`);
      const applyCommand = execFileAsync(cutover, [mode, '--apply', '--confirm-db', scratchDb], {
        cwd: repo,
        env: baseEnv({
          __root: work,
          PATH: `${bin}:${migrationBin}:${process.env.PATH}`
        })
      });
      let applyOutput: string;
      if (mode === 'backup' || mode === 'preflight' || mode === 'documents') {
        const applied = await applyCommand;
        applyOutput = `${applied.stdout}\n${applied.stderr}`;
      } else {
        const applyError = await expectFailure(applyCommand, /backup health|database migration|document/);
        applyOutput = `${applyError.stdout ?? ''}\n${applyError.stderr ?? ''}`;
      }
      const appliedStages = stagesFromApply(applyOutput);
      expect(appliedStages).toEqual(plannedStages);
      if (mode === 'backup') {
        expect(readFileSync(path.join(work, 'stage-calls.tsv'), 'utf8')).toContain('stage=backup');
      }
      if (mode === 'full' || mode === 'migrate') {
        expect(appliedStages).toEqual(['documents', 'backup', 'migration']);
        expect(readFileSync(path.join(work, 'stage-calls.tsv'), 'utf8')).toContain('stage=backup');
        expect(readFileSync(path.join(work, 'stage-calls.tsv'), 'utf8')).toContain('stage=migration');
      }
      if (mode === 'documents') {
        expect(appliedStages).toEqual(['documents']);
      }
      if (mode === 'preflight') {
        expect(appliedStages).toEqual(['preflight']);
      }
    }
  }, 30_000);

  it('does not inherit PostgreSQL process environment variables in helper commands', async () => {
    const work = path.join(root, 'pg-env');
    const pgPassword = new URL(process.env.DATABASE_URL!).password;
    const bin = addStubBin(work, 'npx', `printf 'PGHOST_SET=%s PGPORT_SET=%s PGOPTIONS_SET=%s PGPASSWORD_SET=%s PGGSSENCMODE_SET=%s PGTZ_SET=%s PGCLIENTENCODING_SET=%s\\n' "\${PGHOST:+yes}" "\${PGPORT:+yes}" "\${PGOPTIONS:+yes}" "\${PGPASSWORD:+yes}" "\${PGGSSENCMODE:+yes}" "\${PGTZ:+yes}" "\${PGCLIENTENCODING:+yes}" >> ${path.join(work, 'env-calls.tsv')}\nexit 97\n`);
    prepareFakeCutover(work);
    const healthBin = addStubBin(work, 'backup-health-check.sh', 'echo "backup health: passed"\n');
    await expectFailure(execFileAsync(cutover, ['migrate', '--apply', '--confirm-db', scratchDb], {
      cwd: repo,
      env: baseEnv({
        __root: work,
        PATH: `${healthBin}:${bin}:${process.env.PATH}`,
        PGHOST: '127.0.0.1',
        PGPORT: '3299',
        PGOPTIONS: '-c statement_timeout=1',
        PGPASSWORD: pgPassword,
        PGGSSENCMODE: 'require',
        PGTZ: 'UTC',
        PGCLIENTENCODING: 'UTF8'
      })
    }), /stage=|backup health|database migration/);
    const observed = readFileSync(path.join(work, 'env-calls.tsv'), 'utf8');
    expect(observed).toContain('PGHOST_SET= PGPORT_SET= PGOPTIONS_SET= PGPASSWORD_SET= PGGSSENCMODE_SET= PGTZ_SET= PGCLIENTENCODING_SET=');
    expect(observed).not.toContain('PGHOST_SET=yes');
    expect(observed).not.toContain('PGPORT_SET=yes');
    expect(observed).not.toContain('PGOPTIONS_SET=yes');
    expect(observed).not.toContain('PGPASSWORD_SET=yes');
    expect(observed).not.toContain('PGGSSENCMODE_SET=yes');
    expect(observed).not.toContain('PGTZ_SET=yes');
    expect(observed).not.toContain('PGCLIENTENCODING_SET=yes');
  });

  it('does not inherit PostgreSQL environment in rollback restore commands', async () => {
    const work = path.join(root, 'rollback-pg-env');
    const bin = addStubBin(work, 'run-restore-drill.sh', `printf 'PGPASSWORD_SET=%s PGGSSENCMODE_SET=%s PGTZ_SET=%s PGCLIENTENCODING_SET=%s\\n' "\${PGPASSWORD:+yes}" "\${PGGSSENCMODE:+yes}" "\${PGTZ:+yes}" "\${PGCLIENTENCODING:+yes}" >> ${path.join(work, 'env-calls.tsv')}\necho 'restore drill stub failed' >&2\nexit 17\n`);
    await expectFailure(execFileAsync(rollback, ['restore-db', '--apply', '--confirm-db', restoreDb], {
      cwd: repo,
      env: {
        ...validRestoreEnv(work),
        PATH: `${bin}:${process.env.PATH}`,
        PGPASSWORD: new URL(process.env.DATABASE_URL!).password,
        PGGSSENCMODE: 'require',
        PGTZ: 'UTC',
        PGCLIENTENCODING: 'UTF8'
      }
    }), /restore drill stub failed/);
    const observed = readFileSync(path.join(work, 'env-calls.tsv'), 'utf8');
    expect(observed).toBe('PGPASSWORD_SET= PGGSSENCMODE_SET= PGTZ_SET= PGCLIENTENCODING_SET=\n');
  });

  it('does not inherit PostgreSQL environment in health node commands', async () => {
    const work = path.join(root, 'health-pg-env');
    const server: Server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ status: 'ok', db: 'ok' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server address unavailable');
    const base = `http://127.0.0.1:${address.port}`;
    const bin = addStubBin(work, 'node', `printf 'PGPASSWORD_SET=%s PGGSSENCMODE_SET=%s PGTZ_SET=%s PGCLIENTENCODING_SET=%s\\n' "\${PGPASSWORD:+yes}" "\${PGGSSENCMODE:+yes}" "\${PGTZ:+yes}" "\${PGCLIENTENCODING:+yes}" >> ${path.join(work, 'env-calls.tsv')}\nexec /usr/bin/node "$@"\n`);
    try {
      await execFileAsync(health, [], {
        cwd: repo,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          CUTOVER_API_HEALTH_URL: `${base}/api-health`,
          CUTOVER_WEB_HEALTH_URL: `${base}/web-health`,
          CUTOVER_HEALTH_TIMEOUT_MS: '2000',
          PGPASSWORD: new URL(process.env.DATABASE_URL!).password,
          PGGSSENCMODE: 'require',
          PGTZ: 'UTC',
          PGCLIENTENCODING: 'UTF8'
        }
      });
      const observed = readFileSync(path.join(work, 'env-calls.tsv'), 'utf8');
      expect(observed).toBe('PGPASSWORD_SET= PGGSSENCMODE_SET= PGTZ_SET= PGCLIENTENCODING_SET=\n');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('fails a malformed migration journal briefly with rc=2', async () => {
    const work = path.join(root, 'malformed-journal');
    const migrations = path.join(work, 'drizzle');
    mkdirSync(path.join(migrations, 'meta'), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(migrations, 'meta/_journal.json'), '{ not json\n', { mode: 0o600 });
    prepareFakeCutover(work);
    const error = await expectFailure(execFileAsync(cutover, ['full'], {
      cwd: repo,
      env: baseEnv({ __root: work, CUTOVER_MIGRATIONS_DIR: migrations })
    }), /migration journal is unreadable JSON/);
    const failure = error as { code?: unknown; stdout?: string; stderr?: string };
    expect(failure.code).toBe(2);
    const output = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    expect(output).not.toMatch(/SyntaxError|at\s+/);
    expect(output.split('\n').filter(line => line.trim().length > 0).length).toBeLessThanOrEqual(3);
  });

  // D7: clear_postgres_environment removes inherited libpq settings so no ambient default reaches a database. It also removed the
  // operator's own tool choices (PG_RESTORE_CMD, PG_DUMP_CMD) and an explicitly given PGPASSFILE, because their names start with PG.
  it('clears inherited libpq settings but keeps the operator\'s tool overrides and PGPASSFILE', async () => {
    const script = `. "${path.join(repo, 'scripts/nas-cutover-common.sh')}"; clear_postgres_environment; env | grep -E '^PG' | sort`;
    const { stdout } = await execFileAsync('bash', ['-c', script], {
      env: {
        PATH: process.env.PATH ?? '', HOME: root, NODE_ENV: 'test',
        PG_RESTORE_CMD: '/op/pg_restore', PG_DUMP_CMD: '/op/pg_dump', PGPASSFILE: '/op/.pgpass',
        // L-4: only those three exact names stay; another PG_ name, even one that starts like a kept name, is cleared.
        PG_PSQL_CMD: '/op/psql', PG_RESTORE_CMDX: '/op/other', PGPASSFILEX: '/op/other',
        PGHOST: 'ambient.example', PGDATABASE: 'ambient', PGUSER: 'ambient', PGSERVICE: 'ambient', PGPASSWORD: 'fake', PGSSLMODE: 'disable'
      }
    });
    expect(stdout.trim().split('\n').sort()).toEqual(['PGPASSFILE=/op/.pgpass', 'PG_DUMP_CMD=/op/pg_dump', 'PG_RESTORE_CMD=/op/pg_restore']);
  });

  // D6: an entry whose tag is a string but not a valid migration name (empty, wrong shape) or whose SQL file is missing
  // used to end in a Node stack trace and rc 1; it is the same kind of refusal as the cases above: one short line, rc 2.
  it.each([
    ['an empty tag', '{"entries":[{"tag":""}]}', /migration journal is invalid: invalid journal tag/],
    ['a tag of the wrong shape', '{"entries":[{"tag":"not-a-migration"}]}', /migration journal is invalid: invalid journal tag/],
    ['a tag with no SQL file', '{"entries":[{"tag":"0099_missing_sql"}]}', /migration journal is invalid: journal SQL missing: 0099_missing_sql/]
  ])('fails briefly (rc 2, no stack, no migrate call) when a journal entry has %s', async (title, journalText, expected) => {
    const work = path.join(root, `journal-tag-${title.replace(/\W+/g, '-')}`);
    const migrations = path.join(work, 'drizzle');
    mkdirSync(path.join(migrations, 'meta'), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(migrations, 'meta/_journal.json'), journalText, { mode: 0o600 });
    prepareFakeCutover(work);
    const error = await expectFailure(execFileAsync(cutover, ['full'], {
      cwd: repo,
      env: baseEnv({ __root: work, CUTOVER_MIGRATIONS_DIR: migrations })
    }), expected);
    const failure = error as { code?: unknown; stdout?: string; stderr?: string };
    expect(failure.code).toBe(2);
    const output = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    expect(output).not.toMatch(/Error:\s+invalid journal|TypeError|SyntaxError|\n\s+at\s+/);
    expect(existsSync(path.join(work, 'npx-calls.tsv'))).toBe(false);
  });

  it.each([
    ['null entry', '{"entries":[null]}'],
    ['numeric entry', '{"entries":[3]}'],
    ['entry without tag', '{"entries":[{}]}']
  ])('fails briefly when a journal has a %s', async (_title, journalText) => {
    const work = path.join(root, `journal-entry-${journalText.replace(/[^a-z]/g, '')}`);
    const migrations = path.join(work, 'drizzle');
    mkdirSync(path.join(migrations, 'meta'), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(migrations, 'meta/_journal.json'), journalText, { mode: 0o600 });
    prepareFakeCutover(work);
    const error = await expectFailure(execFileAsync(cutover, ['full'], {
      cwd: repo,
      env: baseEnv({ __root: work, CUTOVER_MIGRATIONS_DIR: migrations })
    }), /migration journal entry is invalid/);
    const failure = error as { code?: unknown; stdout?: string; stderr?: string };
    expect(failure.code).toBe(2);
    const output = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    expect(output).not.toMatch(/TypeError|SyntaxError|at\s+/);
    expect(existsSync(path.join(work, 'npx-calls.tsv'))).toBe(false);
  });

  it('documents the first-admin stage after API startup and before public exposure', () => {
    const text = readFileSync(path.join(repo, 'docs/reports/NAS_CUTOVER_RUNBOOK_20261125.md'), 'utf8');
    const migration = text.indexOf('## 6. migration');
    const api = text.indexOf('## 7. API起動と最初のadmin作成');
    const web = text.indexOf('## 8. Web起動');
    const health = text.indexOf('## 9. health確認');
    const publicTraffic = text.indexOf('## 10. traffic切替');
    expect(migration).toBeGreaterThanOrEqual(0);
    expect(api).toBeGreaterThan(migration);
    expect(web).toBeGreaterThan(api);
    expect(health).toBeGreaterThan(web);
    expect(publicTraffic).toBeGreaterThan(health);
    expect(text).toContain('docs/operations/BOOTSTRAP_ADMIN.md');
    expect(text).not.toContain('p7/bootstrap/BOOTSTRAP_ADMIN.md');
    expect(text).toContain('§6 migration成功のあと、APIコンテナ起動確認のあと、外からの通信を通す前');
    expect(text).not.toContain('docker compose exec -T');
    expect(text).toContain('| 最初の admin の作り方 |');
    expect(text).toContain('| はじめのパスワードを変える手段 |');
    expect(text).toContain('後続Web起動・traffic切替を禁止');
    expect(text).not.toContain('§7アプリ起動');
    expect(text).not.toContain('--confirm-database');
    expect(text).toContain('| 最初の admin の作り方 |');
    expect(text).toContain('| はじめのパスワードを変える手段 |');
    expect(text).toContain('後続Web起動・traffic切替を禁止');
    expect(text).not.toContain('--confirm-database');
  });

  it('rejects an inconsistent migration journal before DRYRUN', async () => {
    const work = path.join(root, 'migration-shape');
    const migrations = path.join(work, 'drizzle');
    mkdirSync(path.join(migrations, 'meta'), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(migrations, 'meta/_journal.json'), JSON.stringify({ entries: [{ tag: '0001_ok' }] }));
    writeFileSync(path.join(migrations, '0001_ok.sql'), 'select 1;');
    writeFileSync(path.join(migrations, '9999_extra.sql'), 'select 2;');
    prepareFakeCutover(work);
    await expectFailure(execFileAsync(cutover, ['full'], {
      cwd: repo,
      env: baseEnv({ __root: work, CUTOVER_MIGRATIONS_DIR: migrations })
    }), /journal\/SQL count mismatch/);
    await expectFailure(execFileAsync(cutover, ['migrate', '--apply', '--confirm-db', scratchDb], {
      cwd: repo,
      env: baseEnv({ __root: work, CUTOVER_MIGRATIONS_DIR: migrations })
    }), /test-only and may not override an apply path/);
  });

  it('fails closed on a missing destination name', async () => {
    const work = path.join(root, 'missing');
    prepareFakeCutover(work);
    const env = baseEnv({ __root: work });
    delete env.CUTOVER_TARGET_DB;
    await expectFailure(execFileAsync(cutover, ['full'], { cwd: repo, env }), /missing environment variable: CUTOVER_TARGET_DB/);
  });

  it.each([
    ['demo database', 'kanei_crm_mvp'],
    ['shared test database', 'kanei_crm_mvp_test']
  ])('refuses the %s', async (_title, database) => {
    const work = path.join(root, `protected-${database}`);
    prepareFakeCutover(work);
    await expectFailure(execFileAsync(cutover, ['full'], {
      cwd: repo,
      env: baseEnv({ __root: work }, databaseUrl(database))
    }), /refuses protected destination database/);
  });

  it('rejects database URLs that carry a query or bare query separator', async () => {
    for (const [index, suffix] of ['?sslmode=disable', '?'].entries()) {
      const work = path.join(root, `query-${index}`);
      prepareFakeCutover(work);
      await expectFailure(execFileAsync(cutover, ['full'], {
        cwd: repo,
        env: baseEnv({ __root: work }, `${syntheticUrl()}${suffix}`)
      }), /must not contain a query/);
    }
  });

  it('protects administrative names case-insensitively while allowing similarly named databases', async () => {
    const bin = addStubBin(root, 'npx', `printf '%s\\n' "$*" >> ${path.join(root, 'npx-calls.tsv')}\nexit 97\n`);
    const healthBin = addStubBin(root, 'backup-health-check.sh', `echo called >> ${path.join(root, 'health-calls.tsv')}\necho "backup health: passed"\n`);
    const combinedPath = `${healthBin}:${bin}:${process.env.PATH}`;
    for (const database of ['postgres', 'template0', 'template1', 'Kanei_CRM_MVP', 'KANEI_CRM_MVP_TEST', 'KANEI_CRM_MVP_TEST', 'POSTGRES', 'Template0']) {
      const work = path.join(root, `admin-${database}`);
      prepareFakeCutover(work);
      await expectFailure(execFileAsync(cutover, ['migrate', '--apply', '--confirm-db', database], {
        cwd: repo,
        env: baseEnv({ __root: work, PATH: combinedPath }, databaseUrl(database))
      }), /refuses protected destination database/);
      expect(existsSync(path.join(root, 'health-calls.tsv'))).toBe(false);
      expect(existsSync(path.join(root, 'npx-calls.tsv'))).toBe(false);
    }
    for (const database of ['kanei_crm_mvp2', 'kanei_crm_mvp_test_x', 'manei_crm_mvp']) {
      const work = path.join(root, `distinct-${database}`);
      prepareFakeCutover(work);
      await expectFailure(execFileAsync(cutover, ['migrate', '--apply', '--confirm-db', database], {
        cwd: repo,
        env: baseEnv({ __root: work, PATH: combinedPath }, databaseUrl(database))
      }), /refuses protected destination database|stage: stage=migration/);
      expect(readFileSync(path.join(root, 'npx-calls.tsv'), 'utf8')).toContain('drizzle-kit migrate');
      rmSync(path.join(root, 'npx-calls.tsv'), { force: true });
    }
  });

  it('applies the review URL rejection matrix through the shared validator', async () => {
    const cases: Array<{ label: string; target: string; url: string; pattern: RegExp }> = [
      { label: 'postgres scheme protected', target: 'kanei_crm_mvp', url: `postgres://probe@127.0.0.1:5499/kanei_crm_mvp`, pattern: /refuses protected destination database/ },
      { label: 'mixed case demo', target: 'Kanei_CRM_MVP', url: `postgresql://probe@127.0.0.1:5499/Kanei_CRM_MVP`, pattern: /refuses protected destination database/ },
      { label: 'uppercase shared test', target: 'KANEI_CRM_MVP_TEST', url: `postgresql://probe@127.0.0.1:5499/KANEI_CRM_MVP_TEST`, pattern: /refuses protected destination database/ },
      { label: 'uppercase admin', target: 'POSTGRES', url: `postgresql://probe@127.0.0.1:5499/POSTGRES`, pattern: /refuses protected destination database/ },
      { label: 'mixed template', target: 'Template0', url: `postgresql://probe@127.0.0.1:5499/Template0`, pattern: /refuses protected destination database/ },
      { label: 'trailing whitespace URL', target: 'kanei_crm_mvp', url: `postgresql://probe@127.0.0.1:5499/kanei_crm_mvp%20`, pattern: /whitespace or control/ },
      { label: 'newline URL', target: 'kanei_crm_mvp', url: `postgresql://probe@127.0.0.1:5499/kanei_crm_mvp%0A`, pattern: /whitespace or control/ },
      { label: 'trailing slash', target: 'kanei_crm_mvp', url: `postgresql://probe@127.0.0.1:5499/kanei_crm_mvp/`, pattern: /database name|confirmation database name does not match/ },
      { label: 'hash treated as fragment', target: 'kanei_crm_mvp', url: `postgresql://probe@127.0.0.1:5499/kanei_crm_mvp#frag`, pattern: /refuses protected destination database/ },
      { label: 'multihost', target: 'kanei_crm_mvp2', url: `postgresql://probe@a:5499,b:5498/kanei_crm_mvp2`, pattern: /invalid|shape/ },
      { label: 'database missing', target: 'x', url: `postgresql://probe@127.0.0.1:5499/`, pattern: /database name/ },
      { label: 'encoded user', target: 'kanei_crm_mvp', url: `postgresql://probe%40example@127.0.0.1:5499/kanei_crm_mvp`, pattern: /refuses protected destination database/ },
      { label: 'query value', target: 'kanei_crm_mvp2', url: `postgresql://probe@127.0.0.1:5499/kanei_crm_mvp2?sslmode=disable`, pattern: /query/ },
      { label: 'query host', target: 'kanei_crm_mvp2', url: `postgresql://probe@127.0.0.1:5499/kanei_crm_mvp2?host=bad`, pattern: /query/ },
      { label: 'bare query', target: 'kanei_crm_mvp2', url: `postgresql://probe@127.0.0.1:5499/kanei_crm_mvp2?`, pattern: /query/ },
      { label: 'http scheme', target: 'kanei_crm_mvp2', url: `http://127.0.0.1:5499/kanei_crm_mvp2`, pattern: /postgres:\/\/ or postgresql:\/\// },
      { label: 'file scheme', target: 'kanei_crm_mvp2', url: `file:///kanei_crm_mvp2`, pattern: /postgres:\/\/ or postgresql:\/\// }
    ];
    for (const [index, item] of cases.entries()) {
      const work = path.join(root, `url-${index}`);
      prepareFakeCutover(work);
      const env = baseEnv({ __root: work });
      env.CUTOVER_TARGET_DB = item.target;
      env.DATABASE_URL = item.url;
      await expectFailure(execFileAsync(cutover, ['preflight'], { cwd: repo, env }), item.pattern);
    }
  });

  it('rejects an independently typed destination that differs from the URL', async () => {
    const work = path.join(root, 'target-mismatch');
    const bin = addStubBin(work, 'npx', `printf '%s\\n' "$*" >> ${path.join(work, 'npx-calls.tsv')}\nexit 97\n`);
    prepareFakeCutover(work);
    await expectFailure(execFileAsync(cutover, ['migrate', '--apply', '--confirm-db', `${scratchDb}-wrong`], {
      cwd: repo,
      env: baseEnv({ __root: work, PATH: `${bin}:${process.env.PATH}` })
    }), /confirmation database name does not match/);
    expect(existsSync(path.join(work, 'npx-calls.tsv'))).toBe(false);
  });

  it('does not enter the apply path without --apply and matching confirmation', async () => {
    const work = path.join(root, 'confirm');
    prepareFakeCutover(work);
    await expectFailure(execFileAsync(cutover, ['full', '--apply'], { cwd: repo, env: baseEnv({ __root: work }) }), /confirmation database name does not match/);
    await expectFailure(execFileAsync(cutover, ['full', '--apply', '--confirm-db', 'not-the-target'], { cwd: repo, env: baseEnv({ __root: work }) }), /confirmation database name does not match/);
    expect(existsSync(path.join(work, 'report/schema-preflight.json'))).toBe(false);
  });

  it.each([
    ['migrate', 'migrate'],
    ['full', 'full']
  ])('requires backup health before %s changes the database', async (_title, mode) => {
    const work = path.join(root, `${mode}-backup-gate`);
    const bin = addStubBin(work, 'npx', `printf '%s\\n' "$*" >> ${path.join(work, 'npx-calls.tsv')}\nexit 97\n`);
    prepareFakeCutover(work);
    await expectFailure(execFileAsync(cutover, [mode, '--apply', '--confirm-db', scratchDb], {
      cwd: repo,
      env: baseEnv({ __root: work, PATH: `${bin}:${process.env.PATH}` })
    }), /backup health: failed/);
    expect(existsSync(path.join(work, 'npx-calls.tsv'))).toBe(false);
  });

  it('performs document preflight before backup health in a full apply', async () => {
    const work = path.join(root, 'full-read-preflight');
    const bin = addStubBin(work, 'backup-health-check.sh', `echo called >> ${path.join(work, 'health-calls.tsv')}\nexit 0\n`);
    prepareFakeCutover(work);
    writeFileSync(path.join(work, 'documents/not-empty.txt'), 'x');
    await expectFailure(execFileAsync(cutover, ['full', '--apply', '--confirm-db', scratchDb], {
      cwd: repo,
      env: baseEnv({ __root: work, PATH: `${bin}:${process.env.PATH}` })
    }), /empty private directory/);
    expect(existsSync(path.join(work, 'health-calls.tsv'))).toBe(false);
  });

  it('stops at a backup health warning until a person acknowledges it, then continues', async () => {
    const work = path.join(root, 'health-warning');
    // Same line the real backup-health-check.sh prints for retention_cleanup_failed (rc=0).
    const bin = addStubBin(work, 'backup-health-check.sh', `echo called >> ${path.join(work, 'health-calls.tsv')}\necho 'warning: latest backup cleanup failed (retention_cleanup_failed); the published backup remains' >&2\necho "backup health: passed"\n`);
    prepareFakeCutover(work);
    const env = baseEnv({ __root: work, PATH: `${bin}:${process.env.PATH}` });
    const failure = await expectFailure(
      execFileAsync(cutover, ['full', '--apply', '--confirm-db', scratchDb], { cwd: repo, env, timeout: 60_000 }),
      /backup health passed with a warning; stopping/
    );
    expect(failure.code).toBe(2);
    // The migration stage never ran: no schema report was written.
    expect(readdirSync(path.join(work, 'report')).filter(name => name.startsWith('schema-preflight-'))).toHaveLength(0);
    const acknowledged = await execFileAsync(cutover, ['backup', '--apply', '--confirm-db', scratchDb, '--ack-backup-warning'], { cwd: repo, env, timeout: 60_000 });
    expect(`${acknowledged.stdout}\n${acknowledged.stderr}`).toMatch(/warning acknowledged by --ack-backup-warning/);
    expect(readFileSync(path.join(work, 'health-calls.tsv'), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('does not let --ack-backup-warning replace the destination confirmation or hide a health failure', async () => {
    const work = path.join(root, 'health-warning-ack-limits');
    const bin = addStubBin(work, 'backup-health-check.sh', 'echo "success age is 99 hours" >&2\nexit 1\n');
    prepareFakeCutover(work);
    const env = baseEnv({ __root: work, PATH: `${bin}:${process.env.PATH}` });
    await expectFailure(
      execFileAsync(cutover, ['backup', '--apply', '--ack-backup-warning'], { cwd: repo, env }),
      /confirmation database name does not match/
    );
    const failure = await expectFailure(
      execFileAsync(cutover, ['backup', '--apply', '--confirm-db', scratchDb, '--ack-backup-warning'], { cwd: repo, env }),
      /success age is 99 hours/
    );
    expect(failure.code).toBe(1);
  });

  it('applies migrations only to the confirmed scratch destination and verifies the journal count', async () => {
    const work = path.join(root, 'apply');
    const healthBin = addStubBin(work, 'backup-health-check.sh', 'echo "backup health: passed"\n');
    prepareFakeCutover(work);
    const result = await execFileAsync(cutover, ['migrate', '--apply', '--confirm-db', scratchDb], {
      cwd: repo,
      env: baseEnv({ __root: work, PATH: `${healthBin}:${process.env.PATH}` }),
      timeout: 60_000
    });
    const output = `${result.stdout}\n${result.stderr}`;
    for (const secret of secretsToLeak) expect(output).not.toContain(secret);
    const rows = await ledgerRows(databaseUrl(scratchDb));
    expect(rows).toHaveLength(expectedMigrations);
    const reports = readdirSync(path.join(work, 'report')).filter(name => name.startsWith('schema-preflight-'));
    expect(reports).toHaveLength(1);
    const report = JSON.parse(readFileSync(path.join(work, 'report', reports[0]!), 'utf8'));
    expect(report).toMatchObject({ target: scratchDb, ok: true, applied: expectedMigrations, required: expectedMigrations });
  }, 70_000);

  it('requires API health to contain status ok and database ok', async () => {
    let wantedDown = false;
    const server: Server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api-health') {
        response.end(JSON.stringify({ status: 'ok', app: 'api', db: wantedDown ? 'down' : 'ok' }));
      } else {
        response.end(JSON.stringify({ status: 'ok', app: 'web' }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server address unavailable');
    const base = `http://127.0.0.1:${address.port}`;
    const work = path.join(root, 'health');
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const report = path.join(work, 'health.json');
    const env = {
      ...process.env,
      CUTOVER_API_HEALTH_URL: `${base}/api-health`,
      CUTOVER_WEB_HEALTH_URL: `${base}/web-health`,
      CUTOVER_PUBLIC_HEALTH_URL: `${base}/web-health`,
      CUTOVER_HEALTH_TIMEOUT_MS: '2000',
      CUTOVER_HEALTH_REPORT: report
    };
    try {
      const passed = await execFileAsync(health, [], { cwd: repo, env });
      expect(passed.stdout).toContain('health ok label=api');
      const value = JSON.parse(readFileSync(report, 'utf8'));
      expect(value.passed).toBe(true);
      expect(value.results).toHaveLength(3);
      wantedDown = true;
      await expectFailure(execFileAsync(health, [], { cwd: repo, env }), /health failed label=api/);
      const failed = JSON.parse(readFileSync(report, 'utf8'));
      expect(failed.passed).toBe(false);
      expect(failed.results[0]?.database_state).toBe('down');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it('rejects a health redirect instead of following it', async () => {
    let healthyHits = 0;
    const server: Server = createServer((request, response) => {
      if (request.url === '/redirect') {
        response.statusCode = 302;
        response.setHeader('location', '/healthy');
        response.end();
      } else {
        healthyHits += 1;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ status: 'ok' }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server address unavailable');
    try {
      await expectFailure(execFileAsync(health, [], {
        cwd: repo,
        env: {
          ...process.env,
          CUTOVER_API_HEALTH_URL: `http://127.0.0.1:${address.port}/healthy`,
          CUTOVER_WEB_HEALTH_URL: `http://127.0.0.1:${address.port}/healthy`,
          CUTOVER_PUBLIC_HEALTH_URL: `http://127.0.0.1:${address.port}/redirect`,
          CUTOVER_HEALTH_TIMEOUT_MS: '2000'
        }
      }), /http=302/);
      expect(healthyHits).toBe(2);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('rejects a missing health status field', async () => {
    const server: Server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ db: 'ok' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server address unavailable');
    try {
      await expectFailure(execFileAsync(health, [], {
        cwd: repo,
        env: {
          ...process.env,
          CUTOVER_API_HEALTH_URL: `http://127.0.0.1:${address.port}/api`,
          CUTOVER_WEB_HEALTH_URL: `http://127.0.0.1:${address.port}/web`,
          CUTOVER_HEALTH_TIMEOUT_MS: '2000'
        }
      }), /health failed/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('rejects an invalid health timeout before making requests', async () => {
    await expectFailure(execFileAsync(health, [], {
      cwd: repo,
      env: {
        ...process.env,
        CUTOVER_API_HEALTH_URL: 'http://127.0.0.1:5499/api-health',
        CUTOVER_WEB_HEALTH_URL: 'http://127.0.0.1:5499/web-health',
        CUTOVER_HEALTH_TIMEOUT_MS: '-1'
      }
    }), /positive number/);
  });

  it('keeps a documents rollback DRYRUN unchanged', async () => {
    const work = path.join(root, 'rollback-dryrun');
    prepareRollbackFiles(work);
    const before = await snapshot(work);
    const result = await execFileAsync(rollback, ['documents'], { cwd: repo, env: restoreEnv(work) });
    expect(result.stdout).toContain('DRYRUN passed; no state was changed');
    expect(await snapshot(work)).toEqual(before);
  });

  it('rejects a rollback apply when the typed document path differs', async () => {
    const work = path.join(root, 'rollback-confirm');
    prepareRollbackFiles(work);
    const before = await snapshot(work);
    await expectFailure(execFileAsync(rollback, ['documents', '--apply', '--confirm-path', `${work}/documents-wrong`], {
      cwd: repo,
      env: restoreEnv(work)
    }), /confirmation document path does not match/);
    expect(await snapshot(work)).toEqual(before);
  });

  it('swaps only the confirmed local test document paths and preserves the current copy', async () => {
    const work = path.join(root, 'rollback-apply');
    const paths = prepareRollbackFiles(work);
    const result = await execFileAsync(rollback, ['documents', '--apply', '--confirm-path', paths.current], {
      cwd: repo,
      env: restoreEnv(work)
    });
    expect(result.stdout).toContain('rollback helper mode completed: documents');
    expect(readFileSync(path.join(paths.current, 'old.txt'), 'utf8')).toBe('old');
    expect(existsSync(path.join(paths.current, 'new.txt'))).toBe(false);
    const kept = readdirSync(work).find(name => name.startsWith('documents.rollback-'));
    expect(kept).toBeTruthy();
    expect(readFileSync(path.join(work, kept!, 'new.txt'), 'utf8')).toBe('new');
    expect(readdirSync(paths.report)).toHaveLength(1);
  });

  it('reports and exits explicitly when both rollback renames fail', async () => {
    const work = path.join(root, 'rollback-double-failure');
    const paths = prepareRollbackFiles(work);
    const bin = addStubBin(work, 'mv', `count_file="$CUTOVER_MV_COUNT"\ncount=0\n[[ -f "$count_file" ]] && count=$(cat "$count_file")\ncount=$((count + 1))\nprintf '%s\\n' "$count" > "$count_file"\nif (( count == 1 )); then exec /bin/mv "$@"; fi\nexit 93\n`);
    await expectFailure(execFileAsync(rollback, ['documents', '--apply', '--confirm-path', paths.current], {
      cwd: repo,
      env: restoreEnv(work, { PATH: `${bin}:${process.env.PATH}`, CUTOVER_MV_COUNT: path.join(work, 'mv-count') })
    }), /DOUBLE-FAILURE|current documents remain/);
    expect((await readFileSync(path.join(work, 'mv-count'), 'utf8')).trim()).toBe('3');
    expect(existsSync(paths.current)).toBe(false);
    expect(readdirSync(work).some(name => name.startsWith('documents.rollback-'))).toBe(true);
    expect(existsSync(path.join(paths.report, 'documents-rollback'))).toBe(false);
  });

  it('refuses a protected production destination before rollback', async () => {
    const work = path.join(root, 'rollback-protected');
    prepareRollbackFiles(work);
    const bin = addStubBin(work, 'run-restore-drill.sh', `echo called >> ${path.join(work, 'drill-calls.tsv')}\nexit 0\n`);
    const url = databaseUrl('postgres');
    await expectFailure(execFileAsync(rollback, ['restore-db', '--apply', '--confirm-db', 'postgres'], {
      cwd: repo,
      env: restoreEnv(work, { PATH: `${bin}:${process.env.PATH}`, DATABASE_URL: url, CUTOVER_TARGET_DB: 'postgres', RESTORE_DATABASE_URL: url })
    }), /refuses protected destination database/);
    expect(existsSync(path.join(work, 'drill-calls.tsv'))).toBe(false);
  });

  it('requires the new restore drill form, prefix, and all preconditions before calling it', async () => {
    const work = path.join(root, 'restore-new-form');
    const paths = prepareRollbackFiles(work);
    const missing = { ...validRestoreEnv(work) };
    delete missing.BACKUP_MANIFEST_GPG;
    const bin = addStubBin(work, 'run-restore-drill.sh', `echo called >> ${path.join(work, 'drill-calls.tsv')}\nexit 0\n`);
    await expectFailure(execFileAsync(rollback, ['restore-db', '--apply', '--confirm-db', restoreDb], {
      cwd: repo,
      env: { ...missing, PATH: `${bin}:${process.env.PATH}` }
    }), /BACKUP_MANIFEST_GPG/);
    expect(existsSync(path.join(work, 'drill-calls.tsv'))).toBe(false);

    const wrongPrefix = { ...validRestoreEnv(work), RESTORE_DATABASE_URL: databaseUrl(`${scratchDb}_wrong_prefix`) };
    await expectFailure(execFileAsync(rollback, ['restore-db', '--apply', '--confirm-db', `${scratchDb}_wrong_prefix`], {
      cwd: repo,
      env: { ...wrongPrefix, PATH: `${bin}:${process.env.PATH}` }
    }), /restore database must start with kanei_restore_drill_/);
    expect(existsSync(path.join(work, 'drill-calls.tsv'))).toBe(false);

    const mismatch = validRestoreEnv(work);
    await expectFailure(execFileAsync(rollback, ['restore-db', '--apply', '--confirm-db', `${restoreDb}-wrong`], {
      cwd: repo,
      env: { ...mismatch, PATH: `${bin}:${process.env.PATH}` }
    }), /confirmation restore database name does not match/);
    expect(existsSync(path.join(work, 'drill-calls.tsv'))).toBe(false);
  });

  it('passes the new restore drill environment and ignores legacy target/storage inputs', async () => {
    const work = path.join(root, 'restore-new-form-passed');
    const bin = path.join(work, 'bin');
    const env = validRestoreEnv(work, { PATH: `${bin}:${process.env.PATH}` });
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(bin, 'run-restore-drill.sh'), `#!/usr/bin/env bash\n{
      echo "BACKUP_MANIFEST_GPG_SET=\${BACKUP_MANIFEST_GPG:+yes}"
      echo "RESTORE_DB_ADMIN_DATABASE_SET=\${RESTORE_DB_ADMIN_DATABASE:+yes}"
      echo "BACKUP_PGCONNECT_TIMEOUT_SET=\${BACKUP_PGCONNECT_TIMEOUT:+yes}"
      echo "TMPDIR_SET=\${TMPDIR:+yes}"
      echo "RESTORE_TARGET_DB_SET=\${RESTORE_TARGET_DB:+yes}"
      echo "RESTORED_STORAGE_DIR_SET=\${RESTORED_STORAGE_DIR:+yes}"
    } > "$CUTOVER_DRILL_STUB_OUT"\nexit 0\n`, { mode: 0o700 });
    const result = await execFileAsync(rollback, ['restore-db', '--apply', '--confirm-db', restoreDb], {
      cwd: repo,
      env: { ...env, CUTOVER_DRILL_STUB_OUT: path.join(work, 'drill-stub.env') }
    });
    const stub = readFileSync(path.join(work, 'drill-stub.env'), 'utf8');
    expect(stub).toContain('BACKUP_MANIFEST_GPG_SET=yes');
    expect(stub).toContain('RESTORE_DB_ADMIN_DATABASE_SET=yes');
    expect(stub).toContain('BACKUP_PGCONNECT_TIMEOUT_SET=yes');
    expect(stub).toContain('TMPDIR_SET=yes');
    expect(stub).not.toContain('RESTORE_TARGET_DB_SET=yes');
    expect(stub).not.toContain('RESTORED_STORAGE_DIR_SET=yes');
    expect(result.stdout).toContain('proof only');
    expect(result.stdout).toContain('dropped its scratch database');
  });

  it('fails the full rollback when the restore drill fails and makes no document swap', async () => {
    const work = path.join(root, 'restore-drill-failure');
    const paths = prepareRollbackFiles(work);
    const bin = addStubBin(work, 'run-restore-drill.sh', `echo called >> ${path.join(work, 'drill-calls.tsv')}\necho 'restore drill stub failed' >&2\nexit 17\n`);
    const before = await snapshot(work);
    await expectFailure(execFileAsync(rollback, ['full', '--apply', '--confirm-db', restoreDb, '--confirm-path', paths.current], {
      cwd: repo,
      env: { ...validRestoreEnv(work), PATH: `${bin}:${process.env.PATH}` }
    }), /restore drill stub failed/);
    expect((await readFileSync(path.join(work, 'drill-calls.tsv'), 'utf8')).trim().split('\n')).toHaveLength(1);
    rmSync(path.join(work, 'drill-calls.tsv'), { force: true });
    expect(await snapshot(work)).toEqual(before);
  });

  it('checks every full rollback confirmation before invoking the restore drill', async () => {
    const work = path.join(root, 'full-confirm-before-drill');
    const paths = prepareRollbackFiles(work);
    const bin = addStubBin(work, 'run-restore-drill.sh', `echo called >> ${path.join(work, 'drill-calls.tsv')}\nexit 0\n`);
    const before = await snapshot(work);
    await expectFailure(execFileAsync(rollback, ['full', '--apply', '--confirm-db', restoreDb], {
      cwd: repo,
      env: { ...validRestoreEnv(work), PATH: `${bin}:${process.env.PATH}` }
    }), /confirmation document path does not match/);
    expect(existsSync(path.join(work, 'drill-calls.tsv'))).toBe(false);
    expect(await snapshot(work)).toEqual(before);
  });

  it('plans a proof-only full rollback without implying production promotion', async () => {
    const work = path.join(root, 'restore-dryrun');
    const paths = prepareRollbackFiles(work);
    const before = await snapshot(work);
    const result = await execFileAsync(rollback, ['full'], { cwd: repo, env: validRestoreEnv(work) });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain(`backup-restore proof into ${restoreDb}`);
    expect(output).toContain('always drops that scratch database');
    expect(output).toContain('production database rollback/promotion is not implemented');
    expect(output).toContain('documents old while the production database remains new');
    expect(output).toContain('DRYRUN passed; no state was changed');
    expect(await snapshot(work)).toEqual(before);
    expect(existsSync(paths.report)).toBe(true);
  });
});
