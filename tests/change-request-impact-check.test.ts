import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import path from 'node:path';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const { Pool } = pg;
const sourceUrl = process.env.DATABASE_URL ?? '';
const MIGRATIONS = path.resolve(process.cwd(), 'packages/db/drizzle');

const FIXTURE = {
  user: '11111111-1111-7111-1111-111111111111',
  customer: '22222222-2222-7222-2222-222222222222',
  seven: '33333333-3333-7333-3333-333333333333',
  maker: '44444444-4444-7444-4444-444444444444',
  project: '55555555-5555-7555-5555-555555555555',
  document: '66666666-6666-7666-6666-666666666666',
  sevenPo: '66666666-6666-7666-6666-666666666670',
  version: '77777777-7777-7777-7777-777777777777',
  order: '88888888-8888-7888-8888-888888888888',
  nullRevision: '99999999-9999-7999-9999-999999999901',
  updateRevision: '99999999-9999-7999-9999-999999999902',
  zeroRevision: '99999999-9999-7999-9999-999999999903',
  positiveRevision: '99999999-9999-7999-9999-999999999904'
};

function scratchDatabaseName(): string {
  const suffix = `p7impactcheck_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return `kanei_crm_mvp_test_${suffix.toLowerCase().replaceAll('-', '_')}`;
}

async function dropDatabase(name: string): Promise<void> {
  const admin = new URL(sourceUrl);
  admin.pathname = '/postgres';
  const pool = new Pool({ connectionString: admin.toString() });
  try {
    await pool.query(`drop database if exists "${name}" with (force)`);
  } finally {
    await pool.end();
  }
}

describe('the impact amount database check', () => {
  const databaseName = scratchDatabaseName();
  let databaseUrl = '';
  let pool!: pg.Pool;

  beforeAll(async () => {
    expect(isIsolatedTestDatabaseUrl(sourceUrl)).toBe(true);
    expect(databaseName.startsWith('kanei_crm_mvp_test_')).toBe(true);
    const admin = new URL(sourceUrl);
    admin.pathname = '/postgres';
    const adminPool = new Pool({ connectionString: admin.toString() });
    try {
      await adminPool.query(`create database "${databaseName}"`);
    } finally {
      await adminPool.end();
    }

    const url = new URL(sourceUrl);
    url.pathname = `/${databaseName}`;
    databaseUrl = url.toString();
    pool = new Pool({ connectionString: databaseUrl });
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });
    await pool.query(`
      insert into users (id, username, password_hash, display_name, role) values
        ($1, 'impact-check-user', 'test-only-not-a-real-password-hash', '影響制約試験', 'admin')
    `, [FIXTURE.user]);
    await pool.query(`
      insert into accounts (id, name, role) values
        ($1, '影響制約顧客', 'end_customer'),
        ($2, '影響制約Seven', 'seven'),
        ($3, '影響制約Maker', 'maker')
    `, [FIXTURE.customer, FIXTURE.seven, FIXTURE.maker]);
    await pool.query(`
      insert into projects (id, code, name, business_unit, route, lead_source,
        end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id)
      values ($1, 'impact-check-project', '影響制約案件', 'F1', 'F1', 'KANEI',
        $2, $3, $4, $5)
    `, [FIXTURE.project, FIXTURE.customer, FIXTURE.seven, FIXTURE.maker, FIXTURE.user]);
    await pool.query(`
      insert into seven_purchase_orders (id, project_id, po_number, created_by_user_id)
      values ($1, $2, 'IMPACT-CHECK-PO', $3)
    `, [FIXTURE.sevenPo, FIXTURE.project, FIXTURE.user]);
    await pool.query(`
      insert into documents (id, project_id, document_type, issuer_entity,
        seven_purchase_order_id, original_filename, created_by_user_id)
      values ($1, $2, 'proof', 'seven', $4, 'impact-check.pdf', $3)
    `, [FIXTURE.document, FIXTURE.project, FIXTURE.user, FIXTURE.sevenPo]);
    await pool.query(`
      insert into document_versions (id, document_id, version_number, sha256,
        byte_size, storage_path, original_filename, declared_mime_type,
        size_check_passed, type_check_passed, created_by_user_id)
      values ($1, $2, 1,
        '0000000000000000000000000000000000000000000000000000000000000000',
        1, 'impact-check/storage', 'impact-check.pdf', 'application/pdf',
        true, true, $3)
    `, [FIXTURE.version, FIXTURE.document, FIXTURE.user]);
    await pool.query(`
      insert into film_supply_orders (id, project_id, code, created_by_user_id)
      values ($1, $2, 'impact-check-order', $3)
    `, [FIXTURE.order, FIXTURE.project, FIXTURE.user]);
  });

  afterAll(async () => {
    await pool?.end();
    await dropDatabase(databaseName);
  });

  it('adds the new constraint as NOT VALID and leaves NULL unchanged', async () => {
    await pool.query(`
      insert into artwork_revisions (id, film_supply_order_id, design_key,
        revision_no, file_document_version_id, created_by_user_id)
      values ($1, $2, 'IMPACT', 1, $3, $4)
    `, [FIXTURE.nullRevision, FIXTURE.order, FIXTURE.version, FIXTURE.user]);

    const constraints = await pool.query(`
      select conname, convalidated, pg_get_constraintdef(oid) as definition
      from pg_constraint
      where conrelid = 'artwork_revisions'::regclass
        and conname = 'artwork_revisions_impact_amount_nonnegative'
    `);
    expect(constraints.rows).toHaveLength(1);
    expect(constraints.rows[0]).toMatchObject({
      conname: 'artwork_revisions_impact_amount_nonnegative',
      convalidated: false
    });
    expect(constraints.rows[0].definition).toContain('impact_amount');
    expect(constraints.rows[0].definition).toMatch(/impact_amount.*>=.*\(0\)::numeric/);

    const stored = await pool.query(
      'select impact_amount from artwork_revisions where id = $1',
      [FIXTURE.nullRevision]
    );
    expect(stored.rows[0].impact_amount).toBeNull();
  });

  it('refuses a direct negative INSERT and a full negative UPDATE with 23514', async () => {
    const negativeValues = [
      FIXTURE.updateRevision, FIXTURE.order, 2, FIXTURE.version, FIXTURE.user,
      'customer', '直接更新試験', FIXTURE.version, 'なし', '0', '-1.00', '0'
    ];
    await expect(pool.query(`
      insert into artwork_revisions (id, film_supply_order_id, design_key,
        revision_no, file_document_version_id, lot_marking, created_by_user_id,
        change_requested_organization, change_reason,
        change_evidence_document_version_id, impact_schedule, impact_quantity,
        impact_amount, actual_cost)
      values ($1, $2, 'IMPACT', $3, $4, 'LOT-IMPACT', $5, $6, $7, $8, $9, $10, $11, $12)
    `, negativeValues)).rejects.toMatchObject({ code: '23514' });

    await expect(pool.query(`
      update artwork_revisions set
        lot_marking = 'LOT-IMPACT',
        change_requested_organization = 'customer',
        change_reason = '直接更新試験',
        change_evidence_document_version_id = $2,
        impact_schedule = 'なし',
        impact_quantity = '0',
        impact_amount = '-1.00',
        actual_cost = '0'
      where id = $1
    `, [FIXTURE.nullRevision, FIXTURE.version])).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts direct zero and positive values while keeping NULL semantics', async () => {
    const zeroValues = [
      FIXTURE.zeroRevision, FIXTURE.order, 3, FIXTURE.version, FIXTURE.user,
      'customer', '直接零試験', FIXTURE.version, 'なし', '0', '0.00', '0'
    ];
    await pool.query(`
      insert into artwork_revisions (id, film_supply_order_id, design_key,
        revision_no, file_document_version_id, lot_marking, created_by_user_id,
        change_requested_organization, change_reason,
        change_evidence_document_version_id, impact_schedule, impact_quantity,
        impact_amount, actual_cost)
      values ($1, $2, 'IMPACT', $3, $4, 'LOT-IMPACT', $5, $6, $7, $8, $9, $10, $11, $12)
    `, zeroValues);

    const positiveValues = [
      FIXTURE.positiveRevision, FIXTURE.order, 4, FIXTURE.version, FIXTURE.user,
      'customer', '直接正数試験', FIXTURE.version, 'なし', '0', '1234.56', '0'
    ];
    await pool.query(`
      insert into artwork_revisions (id, film_supply_order_id, design_key,
        revision_no, file_document_version_id, lot_marking, created_by_user_id,
        change_requested_organization, change_reason,
        change_evidence_document_version_id, impact_schedule, impact_quantity,
        impact_amount, actual_cost)
      values ($1, $2, 'IMPACT', $3, $4, 'LOT-IMPACT', $5, $6, $7, $8, $9, $10, $11, $12)
    `, positiveValues);

    const amounts = await pool.query(
      'select id, impact_amount from artwork_revisions order by revision_no'
    );
    expect(amounts.rows).toMatchObject([
      { id: FIXTURE.nullRevision, impact_amount: null },
      { id: FIXTURE.zeroRevision, impact_amount: '0.00' },
      { id: FIXTURE.positiveRevision, impact_amount: '1234.56' }
    ]);
  });
});
