/**
 * p8/small Q14 (owner decision 2026-12-06, DECISIONS.md Q14 (a), #9): every audit record is kept for now —
 * at least one year — and nothing deletes them (ops/AUDIT_RETENTION_POLICY.md). This pins what makes that
 * true: no application or operations code deletes, rewrites or truncates audit_events, the database refuses a
 * row update and delete, and the policy document states the decision.
 * The database part uses the isolated test database only (tests/setup.ts guard).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase, uuidv7 } from '@kanei/db';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const root = process.cwd();
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p8-small audit retention tests require an isolated kanei_crm_mvp_test database');
const { pool } = createDatabase(databaseUrl);
afterAll(async () => { await pool.end(); });

function files(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === '.next' || name === 'dist') return [];
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full, pattern);
    return pattern.test(name) ? [full] : [];
  });
}

/** Statements that would remove or rewrite an audit record. */
const MUTATIONS: readonly RegExp[] = [
  /delete\s+from\s+"?audit_events"?/i,
  /update\s+"?audit_events"?\s+set/i,
  /truncate[^;'"`]*audit_events/i,
  /(disable|drop)\s+trigger[^;]*audit_events/i,
  /drop\s+table[^;]*audit_events/i,
  /\.delete\(\s*auditEvents\s*\)/,
  /\.update\(\s*auditEvents\s*\)/
];

describe('p8/small Q14: audit records are kept', () => {
  it('no application or operations code removes or rewrites an audit record', () => {
    const scanned = [
      ...files(path.join(root, 'apps/api/src'), /\.(ts|mts|js|mjs)$/),
      ...files(path.join(root, 'apps/web/src'), /\.(ts|tsx)$/),
      ...files(path.join(root, 'packages/core/src'), /\.ts$/),
      ...files(path.join(root, 'packages/db/src'), /\.ts$/),
      ...files(path.join(root, 'scripts'), /\.(sh|mjs|mts|ts|sql)$/),
      ...files(path.join(root, 'ops'), /\.(sh|service|timer|conf)$/)
    ];
    expect(scanned.length).toBeGreaterThan(50);
    const found: string[] = [];
    for (const file of scanned) {
      const text = readFileSync(file, 'utf8');
      for (const pattern of MUTATIONS) {
        const match = pattern.exec(text);
        if (match) found.push(`${path.relative(root, file)}: ${match[0]}`);
      }
    }
    expect(found).toEqual([]);
  });

  it('the scan itself sees such a statement (control)', () => {
    expect(MUTATIONS.some((pattern) => pattern.test("await pool.query('delete from audit_events where id = $1')"))).toBe(true);
    expect(MUTATIONS.some((pattern) => pattern.test('await tx.delete(auditEvents).where(x)'))).toBe(true);
    expect(MUTATIONS.some((pattern) => pattern.test('truncate table sessions, audit_events cascade'))).toBe(true);
  });

  it('the database refuses to update or delete an audit row (append-only triggers)', async () => {
    const id = uuidv7();
    await pool.query(
      "insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at) values ($1::uuid, null, null, 'P8_SMALL_RETENTION_PROBE', 'account', $2, '{}'::jsonb, now())",
      [id, id]
    );
    await expect(pool.query("update audit_events set action = 'CHANGED' where id = $1", [id])).rejects.toThrow(/append-only/);
    await expect(pool.query('delete from audit_events where id = $1', [id])).rejects.toThrow(/append-only/);
    expect((await pool.query('select action from audit_events where id = $1', [id])).rows).toEqual([{ action: 'P8_SMALL_RETENTION_PROBE' }]);
    const triggers = (await pool.query("select tgname from pg_trigger where tgrelid = 'audit_events'::regclass and not tgisinternal order by tgname")).rows.map((row) => row.tgname);
    expect(triggers).toEqual(expect.arrayContaining(['audit_events_no_delete', 'audit_events_no_update']));
  });

  it('the policy is written down: keep everything for now, at least one year, no deletion mechanism', () => {
    const policy = readFileSync(path.join(root, 'ops/AUDIT_RETENTION_POLICY.md'), 'utf8');
    expect(policy).toContain('監査の記録は、当面すべて残す。最低 1 年は残す。');
    expect(policy).toContain('Q14 (a)');
    expect(policy).toContain('audit_events_no_update');
    expect(policy).toContain('audit_events_no_delete');
    expect(policy).toMatch(/TRUNCATE/);
    const migration = readFileSync(path.join(root, 'packages/db/drizzle/0001_audit_immutability.sql'), 'utf8');
    expect(migration).toMatch(/CREATE TRIGGER audit_events_no_update\s+BEFORE UPDATE ON audit_events/);
    expect(migration).toMatch(/CREATE TRIGGER audit_events_no_delete\s+BEFORE DELETE ON audit_events/);
  });
});
