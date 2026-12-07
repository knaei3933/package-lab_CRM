/**
 * p7/rehearsal (REMAINING §3-1 案4): the go-live day path, end to end, on scratch databases only.
 *
 *   bootstrap-admin → own password change → partners (customer with address, maker + recipient,
 *   セブン化学 on its own once-only path) → project
 *   → one film order to FILM_RECEIPT_ASSUMED_NO_ISSUE → CSV export → backup-kanei.sh → restore-verification.sh
 *
 * Every stage first proves that the system refuses it while the stage before it has not passed
 * (no admin → no session; wrong current password → no change; no seven account → no project; unverified acceptance → no acceptance;
 * not delivered → no closure; no session → no CSV; no key → no backup; no backup → no restore;
 * non-empty target → no restore), then runs it. A stage whose predecessor failed is refused by
 * the harness too (`stage()`), so a later stage never runs on a broken state.
 *
 * Run (never part of `vitest run`; the shared kanei_crm_mvp_test is not used):
 *   REHEARSAL_ADMIN_DATABASE_URL=<postgresql URL: user kanei, 127.0.0.1:5434, database postgres> \
 *   REHEARSAL_TMPDIR=<short private dir> npx vitest run -c vitest.rehearsal.config.ts
 * The three database names are fixed by REHEARSAL_DB_LABEL (default p7rh) and REHEARSAL_DB_DATE
 * (default 20261128): kanei_crm_<label>_<date>, kanei_crm_<label>_restore_<date> and
 * kanei_backup_verify_<label>_<date>. The run refuses to start if any of them exists — and then
 * drops nothing (fix1, p7-seven-accept1 H-1: vitest runs afterAll even when beforeAll throws). At the
 * end it drops only what this run made: the main and restore databases it created, and the verify
 * name, which the backup makes and drops itself and which was confirmed absent at the start.
 * tests/p7-rehearsal-guard.check.ts proves the refusal with a sentinel database.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATE_PATTERN, LABEL_MAX, LABEL_MIN, LABEL_PATTERN, TMPDIR_MAX, tmpdirTooLong } from './p7-rehearsal-limits.js';

const execFileAsync = promisify(execFile);
const repo = process.cwd();

const DB_LABEL = process.env.REHEARSAL_DB_LABEL ?? 'p7rh';
const DB_DATE = process.env.REHEARSAL_DB_DATE ?? '20261128';
if (!LABEL_PATTERN.test(DB_LABEL) || !DATE_PATTERN.test(DB_DATE)) {
  throw new Error(`REHEARSAL_DB_LABEL must be ${LABEL_MIN}–${LABEL_MAX} of [a-z0-9] and REHEARSAL_DB_DATE 8 digits`);
}
const MAIN_DB = `kanei_crm_${DB_LABEL}_${DB_DATE}`;
const RESTORE_DB = `kanei_crm_${DB_LABEL}_restore_${DB_DATE}`;
const VERIFY_DB = `kanei_backup_verify_${DB_LABEL}_${DB_DATE}`;
const OWN_DATABASES = [MAIN_DB, RESTORE_DB, VERIFY_DB] as const;

const adminUrlRaw = process.env.REHEARSAL_ADMIN_DATABASE_URL;
if (typeof adminUrlRaw !== 'string' || !/^postgresql:\/\/kanei:[^/@]+@127\.0\.0\.1:5434\/postgres$/.test(adminUrlRaw)) {
  throw new Error('the rehearsal requires REHEARSAL_ADMIN_DATABASE_URL = a postgresql URL for user kanei on 127.0.0.1:5434, database postgres');
}
const adminUrl: string = adminUrlRaw;
const tmpRoot = process.env.REHEARSAL_TMPDIR;
if (typeof tmpRoot !== 'string' || !path.isAbsolute(tmpRoot) || tmpdirTooLong(tmpRoot)) {
  throw new Error(`the rehearsal requires REHEARSAL_TMPDIR: an absolute private directory, at most ${TMPDIR_MAX} characters (gpg and tsx sockets)`);
}
const password = decodeURIComponent(new URL(adminUrl).password);

function urlOf(database: (typeof OWN_DATABASES)[number], withPassword = true) {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  if (!withPassword) url.password = '';
  return url.toString();
}

async function migrationSqlCount() {
  const files = await readdir(path.join(repo, 'packages', 'db', 'drizzle'));
  return files.filter((file) => file.endsWith('.sql')).length;
}

/** psql inside the dev container, only against postgres or the three own names. */
async function psql(database: string, sql: string) {
  if (database !== 'postgres' && !(OWN_DATABASES as readonly string[]).includes(database)) {
    throw new Error(`refusing database target: ${database}`);
  }
  const answer = await execFileAsync('docker', [
    'exec', 'kanei-crm-mvp-postgres', 'psql', '-U', 'kanei', '-d', database, '-v', 'ON_ERROR_STOP=1', '-Atc', sql
  ], { timeout: 20_000 });
  return answer.stdout.trim();
}
const exists = async (name: string) => (await psql('postgres', `select count(*) from pg_database where datname = '${name}'`)) === '1';

/** Child env without PG* (bootstrap-admin refuses them) and without the developer's DATABASE_URL. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith('PG') || key === 'DATABASE_URL' || key.startsWith('REHEARSAL_')) continue;
    env[key] = value;
  }
  const merged: Record<string, string | undefined> = { ...env, TMPDIR: tmpRoot as string, ...extra };
  return merged as NodeJS.ProcessEnv;
}

async function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeout = 120_000) {
  try {
    const answer = await execFileAsync(file, args, { cwd: repo, env, encoding: 'utf8', timeout });
    return { code: 0, out: `${answer.stdout}\n${answer.stderr}` };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failure.code === 'number' ? failure.code : -1, out: `${failure.stdout ?? ''}\n${failure.stderr ?? ''}` };
  }
}

// ---------------------------------------------------------------- stage gate
const passed = new Set<string>();
/** Refuses a stage whose predecessor did not pass; records the stage only when its body passes. */
async function stage(name: string, needs: string | null, body: () => Promise<void>) {
  if (needs !== null && !passed.has(needs)) {
    throw new Error(`stage "${name}" refused: stage "${needs}" has not passed`);
  }
  await body();
  passed.add(name);
}

// ---------------------------------------------------------------- bootstrap under a pty
const bootstrapDriver = String.raw`
import json, os, pty, re, select, sys, time
db, login = sys.argv[1], sys.argv[2]
tsx = os.path.join(os.getcwd(), "node_modules/.bin/tsx")
cmd = [tsx, os.path.join(os.getcwd(), "scripts/bootstrap-admin.ts"), "--confirm-database", db,
       "--login-name", login, "--display-name", "リハーサル代表", "--confirm-timeout-seconds", "60"]
pid, master = pty.fork()
if pid == 0:
    os.execv(tsx, cmd)
out = b""; sent = False; pw = None
pat = re.compile(rb"(?m)^([A-Za-z0-9_-]{24})\r?$")
deadline = time.time() + 90
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 1)
    if not r:
        continue
    try:
        data = os.read(master, 4096)
    except OSError:
        break
    if not data:
        break
    out += data
    m = pat.search(out)
    if m and not sent and "残り時間".encode() in out:
        pw = m.group(1); time.sleep(0.2); os.write(master, pw[-4:] + b"\r"); sent = True
_, st = os.waitpid(pid, 0)
code = os.WEXITSTATUS(st) if os.WIFEXITED(st) else 128 + os.WTERMSIG(st)
text = out.decode("utf-8", "replace")
if pw:
    text = text.replace(pw.decode(), "<redacted>")
print(json.dumps({"status": code, "password": pw.decode() if (pw and code == 0) else None, "text": text}))
`;

async function bootstrap(login: string) {
  const answer = await execFileAsync('python3', ['-I', '-c', bootstrapDriver, MAIN_DB, login], {
    cwd: repo, encoding: 'utf8', env: childEnv({ DATABASE_URL: urlOf(MAIN_DB) }), timeout: 120_000
  });
  return JSON.parse(answer.stdout) as { status: number; password: string | null; text: string };
}

// ---------------------------------------------------------------- in-process API on the scratch DB
type App = { request: (url: string, init?: RequestInit) => Response | Promise<Response> };
let app: App;
let closePool: () => Promise<void> = async () => {};
let closeRestoredPool: () => Promise<void> = async () => {};
let documentsDir = '';
const cookies: Record<string, string> = {};
let sequence = 0;
const tag = () => `${Date.now().toString(36)}${++sequence}`;
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

async function call(who: string | null, method: string, url: string, body?: unknown, idempotent = true) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who && cookies[who]) headers.cookie = cookies[who]!;
  if (method !== 'GET' && idempotent) headers['Idempotency-Key'] = `rh-${tag()}-key`;
  const response = await app.request(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const setCookie = response.headers.get('set-cookie');
  if (who && setCookie) cookies[who] = setCookie.split(';')[0]!;
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, body: json, text };
}

async function sql<T = Record<string, unknown>>(database: (typeof OWN_DATABASES)[number], text: string, values: unknown[] = []) {
  const { Client } = await import('pg');
  const client = new Client({ connectionString: urlOf(database) });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

// ---------------------------------------------------------------- shared facts between stages
const facts: Record<string, any> = {};

/** The names this run may drop: only set after all three were confirmed absent; a name joins when this run creates it. */
const createdByThisRun = new Set<string>();
let claimed = false;

beforeAll(async () => {
  for (const name of OWN_DATABASES) {
    if (await exists(name)) throw new Error(`refusing to start: ${name} already exists (drop it by name first)`);
  }
  claimed = true;
  await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
  await psql('postgres', `create database "${MAIN_DB}" template template0 encoding 'UTF8'`);
  createdByThisRun.add(MAIN_DB);
});

afterAll(async () => {
  await closePool();
  await closeRestoredPool();
  // Refused at the start: someone else's database of the same name stays exactly as it was.
  if (!claimed) return;
  // The verify database is made and dropped by backup-kanei.sh; it was absent at the start, so any left is this run's.
  for (const name of [...createdByThisRun, VERIFY_DB]) {
    await psql('postgres', `drop database if exists "${name}" with (force)`);
  }
});

describe('go-live rehearsal on scratch databases (one pass, each stage gated by the one before)', () => {
  it('0. bootstrap-admin refuses an unmigrated database (rc=3, nothing written)', async () => {
    await stage('unmigrated-refusal', null, async () => {
      const answer = await bootstrap('rh-ceo');
      expect(answer.status).toBe(3);
      expect(answer.text).toContain('移行に合っていません');
      expect(answer.password).toBeNull();
    });
  });

  it('1. migrate, then bootstrap-admin creates exactly one admin with its audit row; a second run is refused', async () => {
    await stage('bootstrap', 'unmigrated-refusal', async () => {
      const migrated = await run('npx', ['drizzle-kit', 'migrate'], childEnv({ DATABASE_URL: urlOf(MAIN_DB) }));
      expect(migrated.code, 'drizzle-kit migrate').toBe(0);
      expect(await psql(MAIN_DB, 'select count(*) from drizzle.__drizzle_migrations')).toBe(String(await migrationSqlCount()));
      const first = await bootstrap('rh-ceo');
      expect(first.status).toBe(0);
      expect(first.text).toContain(`database=${MAIN_DB} password=***`);
      expect(first.password).toMatch(/^[A-Za-z0-9_-]{24}$/);
      facts.adminPassword = first.password;
      expect(await psql(MAIN_DB, "select role || ':' || username from users")).toBe('admin:rh-ceo');
      expect(await psql(MAIN_DB, "select action || ':' || (actor_user_id is null) from audit_events")).toBe('ADMIN_BOOTSTRAPPED:true');
      const second = await bootstrap('rh-ceo-2');
      expect(second.status).toBe(3);
      expect(await psql(MAIN_DB, 'select count(*) from users')).toBe('1');
    });
  });

  it('2. own password: the bootstrap password is changed by the representative (wrong current refused, old dead, new logs in); partners: refused without a session; the customer carries postal code, address and phone; maker and recipient', async () => {
    await stage('partners', 'bootstrap', async () => {
      documentsDir = await mkdtemp(path.join(tmpRoot, 'docs-'));
      process.env.DOCUMENT_STORAGE_DIR = documentsDir;
      const { createDatabase } = await import('@kanei/db');
      const { createApp } = await import('../apps/api/src/app.js');
      const { db, pool } = createDatabase(urlOf(MAIN_DB));
      closePool = async () => { await pool.end(); closePool = async () => {}; };
      app = createApp({ db }) as unknown as App;

      const customer = { name: '合成リハ顧客', externalCode: 'RH-CUST-01', postalCode: '100-0005', address: '東京都千代田区（仮）リハーサル1-2-3', phone: '03-0000-0001' };
      expect((await call(null, 'POST', '/api/partner-accounts', customer)).status).toBe(401);
      expect((await call('admin', 'POST', '/api/auth/login', { username: 'rh-ceo', password: facts.adminPassword }, false)).status).toBe(201);
      // 本番の日に人が決めること 2 (BOOTSTRAP_ADMIN.md): the first password is replaced on the day, by the representative.
      const wrong = await call('admin', 'POST', '/api/me/password', { currentPassword: 'not-the-first-password' }, false);
      expect(wrong.status).toBe(422);
      expect(wrong.body.code).toBe('CURRENT_PASSWORD_INCORRECT');
      const otherSession = await call('other-tab', 'POST', '/api/auth/login', { username: 'rh-ceo', password: facts.adminPassword }, false);
      expect(otherSession.status).toBe(201);
      const firstPassword: string = facts.adminPassword;
      facts.firstPassword = firstPassword;
      // Step 1 shows a new password that is not in effect yet (p7/seven fix1): the first one still logs in.
      const prepared = await call('admin', 'POST', '/api/me/password', { currentPassword: firstPassword }, false);
      expect(prepared.status, prepared.text).toBe(200);
      expect(prepared.body.pendingPassword).toMatch(/^[A-Za-z0-9_-]{24}$/);
      expect((await call('other-tab', 'GET', '/api/me')).status).toBe(200);
      expect((await call(null, 'POST', '/api/auth/login', { username: 'rh-ceo', password: firstPassword }, false)).status).toBe(201);
      // Step 2: the representative types the shown password back; only now it switches.
      const mistyped = await call('admin', 'POST', '/api/me/password/confirm', { confirmToken: prepared.body.confirmToken, newPassword: 'not-the-shown-one' }, false);
      expect(mistyped.status).toBe(422);
      expect(mistyped.body.code).toBe('NEW_PASSWORD_MISMATCH');
      const changed = await call('admin', 'POST', '/api/me/password/confirm', { confirmToken: prepared.body.confirmToken, newPassword: prepared.body.pendingPassword }, false);
      expect(changed.status, changed.text).toBe(200);
      changed.body.oneTimePassword = prepared.body.pendingPassword;
      expect((await call('other-tab', 'GET', '/api/me')).status).toBe(401);
      expect((await call('admin', 'GET', '/api/me')).status).toBe(200);
      expect((await call(null, 'POST', '/api/auth/login', { username: 'rh-ceo', password: facts.adminPassword }, false)).status).toBe(401);
      facts.adminPassword = changed.body.oneTimePassword;
      expect((await call(null, 'POST', '/api/auth/login', { username: 'rh-ceo', password: facts.adminPassword }, false)).status).toBe(201);
      expect(await psql(MAIN_DB, "select count(*) from audit_events where action = 'USER_PASSWORD_CHANGED'")).toBe('1');
      const leaks = await sql<{ n: number }>(MAIN_DB, "select count(*)::int as n from audit_events where strpos(coalesce(after_state::text, '') || coalesce(before_state::text, ''), 'scrypt:') > 0 or strpos(coalesce(after_state::text, '') || coalesce(before_state::text, ''), $1) > 0 or strpos(coalesce(after_state::text, '') || coalesce(before_state::text, ''), $2) > 0", [firstPassword, changed.body.oneTimePassword]);
      expect(leaks[0]!.n).toBe(0);
      expect((await call('admin', 'POST', '/api/partner-accounts', { ...customer, postalCode: '12-345' })).status).toBe(422);
      const created = await call('admin', 'POST', '/api/partner-accounts', customer);
      expect(created.status, created.text).toBe(201);
      facts.customerId = created.body.id;
      expect((await call('admin', 'PATCH', `/api/partner-accounts/${facts.customerId}/contact-email`, { contactEmail: 'approvals@rh-customer.example' })).status).toBe(200);
      const maker = await call('admin', 'POST', '/api/maker-accounts', { name: '合成リハメーカー', externalCode: 'RH-MAKER-01' });
      expect(maker.status, maker.text).toBe(201);
      facts.makerId = maker.body.id ?? maker.body.account?.id;
      const recipient = await call('admin', 'POST', `/api/maker-accounts/${facts.makerId}/recipient-addresses`, { email: 'order@rh-maker.example', label: '発注窓口（仮）', isDefault: true });
      expect(recipient.status, recipient.text).toBe(201);
      const [row] = await sql<{ postal_code: string; address: string; phone: string }>(MAIN_DB, 'select postal_code, address, phone from accounts where id = $1', [facts.customerId]);
      expect(row).toEqual({ postal_code: '100-0005', address: customer.address, phone: '03-0000-0001' });
    });
  });

  it('3. project: refused while there is no seven account; the representative registers セブン化学 once (a second is refused); then created', async () => {
    await stage('project', 'partners', async () => {
      const body = () => ({ code: 'RH-0001', name: '合成リハーサル案件', route: 'F1', endCustomerAccountId: facts.customerId, sevenAccountId: facts.sevenId ?? facts.customerId, makerAccountId: facts.makerId });
      const refused = await call('admin', 'POST', '/api/projects', body());
      expect(refused.status).toBe(422);
      expect(['PROJECT_ACCOUNTS_REQUIRED', 'PROJECT_ACCOUNT_ROLE_INVALID']).toContain(refused.body.code);
      expect(await psql(MAIN_DB, "select count(*) from accounts where role = 'seven'")).toBe('0');
      // p7/seven: the representative registers セブン化学 on its own path (audited), once.
      const sevenBody = { name: '合成リハセブン', externalCode: 'RH-SEVEN-01', postalCode: '100-0006', address: '東京都千代田区（仮）セブン1-1-1', phone: '03-0000-0007' };
      expect((await call(null, 'POST', '/api/partner-accounts/seven', sevenBody)).status).toBe(401);
      expect((await call('admin', 'POST', '/api/partner-accounts/seven', { ...sevenBody, postalCode: '12-345' })).status).toBe(422);
      const seven = await call('admin', 'POST', '/api/partner-accounts/seven', sevenBody);
      expect(seven.status, seven.text).toBe(201);
      facts.sevenId = seven.body.id;
      const second = await call('admin', 'POST', '/api/partner-accounts/seven', { name: '合成リハセブン2' });
      expect(second.status).toBe(409);
      expect(second.body.code).toBe('SEVEN_ACCOUNT_EXISTS');
      expect(await psql(MAIN_DB, "select count(*) from accounts where role = 'seven'")).toBe('1');
      expect(await psql(MAIN_DB, "select count(*) || ':' || (count(actor_user_id) = count(*))::text from audit_events where action = 'SEVEN_ACCOUNT_CREATED'")).toBe('1:true');
      expect((await call('admin', 'PATCH', `/api/partner-accounts/${facts.sevenId}/contact-email`, { contactEmail: 'po@rh-seven.example' })).status).toBe(200);
      const created = await call('admin', 'POST', '/api/projects', body());
      expect(created.status, created.text).toBe(201);
      facts.projectId = created.body.id;
    });
  });

  it('4. one film order from creation to FILM_RECEIPT_ASSUMED_NO_ISSUE; acceptance and closure refuse before their prerequisites', async () => {
    await stage('order', 'project', async () => {
      const ok = (label: string, answer: { status: number; text: string; body: any }, expected: number | number[]) => {
        expect(Array.isArray(expected) ? expected : [expected], `${label}: ${answer.text.slice(0, 300)}`).toContain(answer.status);
        return answer.body;
      };
      const staff = ok('create staff', await call('admin', 'POST', '/api/users', { username: 'rh-staff', displayName: '合成リハ担当', role: 'staff' }, false), 201);
      ok('assign staff', await call('admin', 'POST', `/api/projects/${facts.projectId}/assignments`, { userId: staff.user?.id ?? staff.id }), 201);
      ok('staff login', await call('staff', 'POST', '/api/auth/login', { username: 'rh-staff', password: staff.initialPassword }, false), 201);
      const po = ok('seven PO', await call('staff', 'POST', `/api/projects/${facts.projectId}/seven-purchase-orders`, { poNumber: `SEVEN-RH-${tag()}`, officialRegisteredAt: '2026-11-27T09:00:00.000Z' }), 201);
      ok('seven PO checklist', await call('staff', 'POST', `/api/seven-purchase-orders/${po.id}/verification-checklist`, {
        issuerNameRecorded: true, issuerName: '合成リハセブン', documentNumberRecorded: true, documentNumber: 'PO-RH-0001',
        issueDateRecorded: true, issueDate: '2026-11-27', sendingChannelRecorded: true, sendingChannel: '専用ポータル',
        pastTransactionCompared: true, pastTransactionNote: '一致（仮）', quoteCompared: true, quoteMatchesPo: true, quoteComparisonNote: '一致（仮）',
        tamperHints: '', uncertain: false, confirmationReplyRecorded: false, confirmationReplyNote: '', verificationNote: 'リハーサル（仮）'
      }), 200);
      const code = 'FSO-RH-0001';
      const order = ok('film order', await call('staff', 'POST', `/api/projects/${facts.projectId}/film-supply-orders`, {
        code, paymentTerms: 'prepaid', sevenPurchaseOrderId: po.id, requestedDeliveryDate: '2027-01-29',
        lines: [{ lineNumber: 1, description: '合成フィルム（リハ）', orderedQuantity: 1000, unit: 'sheets' }]
      }), 201);
      facts.orderId = order.id;
      ok('-> ARTWORK_RECEIVED', await call('staff', 'POST', `/api/film-supply-orders/${order.id}/transitions`, { to: 'ARTWORK_RECEIVED' }), 200);
      const artwork = `rh artwork ${tag()}\n`;
      const proof = ok('proof', await call('staff', 'POST', `/api/projects/${facts.projectId}/documents`, {
        documentType: 'proof', issuerEntity: 'kanei', filename: 'rh-proof.txt', contentType: 'text/plain', contentBase64: b64(artwork),
        sevenPurchaseOrderId: po.id, filmSupplyOrderId: order.id, designKey: 'label-front' }), 201);
      const revision = ok('revision', await call('staff', 'POST', `/api/film-supply-orders/${order.id}/artwork-revisions`, { designKey: 'label-front', fileDocumentVersionId: proof.version.id }), 201);
      for (const [organization, from] of [['customer', 'approvals@rh-customer.example'], ['seven', 'po@rh-seven.example']] as const) {
        const stamp = tag();
        const mail = [`From: 承認者 <${from}>`, 'To: KANEI 担当 <staff@kanei.example>', `Subject: 校正承認 ${stamp}`, 'Date: Fri, 27 Nov 2026 01:00:00 +0000',
          `Message-ID: <approval-${stamp}@mail.example>`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '', `承認します（${stamp}）`, ''].join('\r\n');
        const doc = ok(`${organization} mail`, await call('staff', 'POST', `/api/projects/${facts.projectId}/documents`, {
          documentType: 'approval_evidence', issuerEntity: organization === 'customer' ? 'customer_generated' : 'seven', filename: `rh-${organization}.eml`,
          contentType: 'text/plain', contentBase64: b64(mail), sevenPurchaseOrderId: po.id, filmSupplyOrderId: order.id, designKey: 'label-front' }), 201);
        ok(`${organization} approval`, await call('staff', 'POST', `/api/artwork-revisions/${revision.id}/approvals`, {
          organization, decision: 'APPROVE', evidenceSource: 'email', eventTime: '2026-11-27T10:00:00.000Z', evidenceIdentifier: `RH-ID-${stamp}`, evidenceDocumentVersionId: doc.version.id }), 201);
      }
      const paper = ok('maker PO', await call('admin', 'POST', `/api/film-supply-orders/${order.id}/maker-purchase-orders`, { recipientAddress: 'order@rh-maker.example', amounts: { currency: 'JPY', totalAmount: '120000' } }), 201);
      const card = ok('approval card', await call('admin', 'GET', `/api/maker-purchase-orders/${paper.id}/approval-card`), 200);
      ok('CEO approval', await call('admin', 'POST', `/api/maker-purchase-orders/${paper.id}/ceo-approval`, { expectedPaymentTerms: 'prepaid', expectedSnapshotSha256: card.makerPurchaseOrder.approvalSnapshotSha256 }), 200);
      const boundary = `----rh-send-${tag()}`;
      const sendMail = ['From: KANEI <staff@kanei.example>', 'To: Maker <order@rh-maker.example>', `Subject: 製造先発注書 ${code}`, `Date: ${new Date().toUTCString()}`,
        `Message-ID: <rh-send-${tag()}@mail.kanei.example>`, 'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
        `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', '', `発注コード ${code}`, '',
        `--${boundary}`, 'Content-Type: text/plain; name="po.txt"', 'Content-Disposition: attachment; filename="po.txt"', 'Content-Transfer-Encoding: base64', '', b64(artwork), '', `--${boundary}--`, ''].join('\r\n');
      ok('send evidence', await call('staff', 'POST', `/api/maker-purchase-orders/${paper.id}/send-evidence`, { contentBase64: b64(sendMail), senderAddress: 'staff@kanei.example', recipients: ['order@rh-maker.example'], sentAt: new Date().toISOString(), filename: 'rh-send.eml' }), 200);
      const acceptance = ok('acceptance doc', await call('admin', 'POST', `/api/projects/${facts.projectId}/documents`, {
        documentType: 'acceptance_evidence', issuerEntity: 'maker', filename: 'rh-maker-accept.txt', contentType: 'text/plain', contentBase64: b64(`受注しました（仮） ${code}\n`),
        sevenPurchaseOrderId: po.id, filmSupplyOrderId: order.id, makerPurchaseOrderId: paper.id }), 201);
      const early = await call('admin', 'POST', `/api/maker-purchase-orders/${paper.id}/accept-evidence`, { evidenceDocumentVersionId: acceptance.version.id });
      expect(early.status).toBe(422);
      expect(early.body.code).toBe('ACCEPT_EVIDENCE_NOT_VERIFIED');
      ok('verify acceptance doc', await call('admin', 'POST', `/api/documents/${acceptance.document.id}/verify`, { verificationStatus: 'verified', verificationNote: '受注の返信を確認（仮）' }), 200);
      ok('accept evidence', await call('admin', 'POST', `/api/maker-purchase-orders/${paper.id}/accept-evidence`, { evidenceDocumentVersionId: acceptance.version.id }), 200);
      for (const to of ['FILM_IN_PRODUCTION', 'FILM_SHIPPED']) ok(`-> ${to}`, await call('admin', 'POST', `/api/film-supply-orders/${order.id}/transitions`, { to }), 200);
      ok('delivery', await call('admin', 'POST', `/api/film-supply-orders/${order.id}/deliveries`, { filmSupplyOrderLineId: order.lines[0].id, deliveredQuantity: 1000, unit: 'sheets' }), 201);
      const closure = { note: '問題なし（仮）', acknowledgeNoEvidence: true };
      const notYet = await call('admin', 'POST', `/api/film-supply-orders/${order.id}/receipt-assumption`, closure);
      expect(notYet.status).toBe(422);
      expect(notYet.body.code).toBe('RECEIPT_ASSUMPTION_ONLY_FROM_FILM_DELIVERED');
      ok('-> FILM_DELIVERED', await call('admin', 'POST', `/api/film-supply-orders/${order.id}/transitions`, { to: 'FILM_DELIVERED' }), 200);
      ok('closure', await call('admin', 'POST', `/api/film-supply-orders/${order.id}/receipt-assumption`, closure), 200);
      expect(await psql(MAIN_DB, `select status from film_supply_orders where id = '${order.id}'`)).toBe('FILM_RECEIPT_ASSUMED_NO_ISSUE');
    });
  });

  it('5. CSV: refused without a session; the order ledger has the completed order and the customer address', async () => {
    await stage('csv', 'order', async () => {
      const url = `/api/projects/${facts.projectId}/exports/film-supply-orders.csv`;
      expect((await call(null, 'GET', url)).status).toBe(401);
      const answer = await call('admin', 'GET', url);
      expect(answer.status).toBe(200);
      const rows = answer.text.replace(/^﻿/, '').trim().split(/\r?\n/);
      expect(rows).toHaveLength(2);
      expect(rows[1]).toContain('RH-0001,FSO-RH-0001,FILM_RECEIPT_ASSUMED_NO_ISSUE');
      expect(rows[1]).toContain('100-0005,東京都千代田区（仮）リハーサル1-2-3,03-0000-0001');
      const audit = await call('admin', 'GET', `/api/projects/${facts.projectId}/exports/audit-events.csv`);
      expect(audit.status).toBe(200);
      expect(audit.text).toContain('FILM_RECEIPT_ASSUMPTION_RECORDED');
    });
  });

  // ---------------------------------------------------------------- backup / restore with a throwaway key
  const backup = { dir: '', home: '', publicKey: '', env: {} as Record<string, string> };
  const backupRun = (env: Record<string, string>) => run('bash', ['scripts/backup-kanei.sh'], childEnv({ ...env, PGPASSWORD: password }));

  it('6. backup-kanei.sh: refused without a recipient key; then one encrypted set, restore-verified, verify database dropped', async () => {
    await stage('backup', 'csv', async () => {
      await closePool();
      backup.dir = await mkdtemp(path.join(tmpRoot, 'bk-'));
      backup.home = path.join(backup.dir, 'g');
      await mkdir(backup.home, { mode: 0o700 });
      backup.publicKey = path.join(backup.dir, 'public-key.asc');
      for (const sub of ['primary', 'secondary', 'state', 'work']) await mkdir(path.join(backup.dir, sub), { mode: 0o700 });
      backup.env = {
        DATABASE_URL: urlOf(MAIN_DB, false), DOCUMENT_STORAGE_DIR: documentsDir,
        BACKUP_ROOT: path.join(backup.dir, 'primary'), BACKUP_SECONDARY_ROOT: path.join(backup.dir, 'secondary'),
        BACKUP_STATE_DIR: path.join(backup.dir, 'state'), BACKUP_GPG_PUBLIC_KEY: backup.publicKey, BACKUP_GPG_HOMEDIR: backup.home,
        BACKUP_VERIFY_DATABASE_URL: urlOf(VERIFY_DB, false), TMPDIR: path.join(backup.dir, 'work'), BACKUP_MIN_FREE_MB: '64'
      };
      const noKey = await backupRun(backup.env);
      expect(noKey.code).toBe(2);
      expect(noKey.out).toContain('BACKUP_GPG_PUBLIC_KEY is not readable');
      expect(await exists(VERIFY_DB)).toBe(false);

      const gpg = ['--homedir', backup.home, '--batch', '--quiet'];
      expect((await run('gpg', [...gpg, '--pinentry-mode', 'loopback', '--passphrase', '', '--quick-gen-key', 'rehearsal key (test only) <rh-test@example.invalid>', 'rsa3072', 'encrypt', '1d'], childEnv({}))).code).toBe(0);
      const exported = await execFileAsync('gpg', [...gpg, '--armor', '--export', 'rh-test@example.invalid'], { encoding: 'utf8' });
      await writeFile(backup.publicKey, exported.stdout, { mode: 0o600 });

      const answer = await backupRun(backup.env);
      expect(answer.code, answer.out.slice(-800)).toBe(0);
      expect(answer.out).toContain('backup complete and restore-verified');
      const primary = (await readdir(path.join(backup.dir, 'primary'))).filter((name) => name.endsWith('.gpg')).sort();
      expect(primary.map((name) => name.replace(/\d{14}/, 'T'))).toEqual(['kanei-database-T.dump.gpg', 'kanei-documents-T.tar.gpg', 'kanei-manifest-T.json.gpg']);
      expect((await readdir(path.join(backup.dir, 'secondary'))).filter((name) => name.endsWith('.gpg')).sort()).toEqual(primary);
      const state = JSON.parse(await readFile(path.join(backup.dir, 'state', 'last-success.json'), 'utf8'));
      expect(state).toMatchObject({ status: 'success', verified: true, secondary_copied: true });
      facts.backupFiles = primary.map((name) => path.join(backup.dir, 'primary', name));
      expect(await exists(VERIFY_DB)).toBe(false);
    });
  });

  it('7. restore-verification.sh: refused before a backup exists and into a non-empty database; then the restore passes and keeps the order', async () => {
    await stage('restore', 'backup', async () => {
      const restored = await mkdtemp(path.join(tmpRoot, 'rs-'));
      const [databaseFile, documentsFile, manifestFile] = facts.backupFiles as string[];
      const restoreEnv = (target: typeof MAIN_DB | typeof RESTORE_DB, files: string[]) => childEnv({
        RESTORE_DATABASE_URL: urlOf(target, false), RESTORE_TARGET_DB: target, RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
        BACKUP_DATABASE_GPG: files[0]!, BACKUP_DOCUMENTS_GPG: files[1]!, BACKUP_MANIFEST_GPG: files[2]!,
        RESTORE_GPG_HOMEDIR: backup.home, RESTORED_STORAGE_DIR: restored, RESTORE_SOURCE_STORAGE_DIR: documentsDir,
        RESTORE_REPORT: path.join(restored, '..', `${path.basename(restored)}-report.json`), PGPASSWORD: password
      });
      await psql('postgres', `create database "${RESTORE_DB}" template template0 encoding 'UTF8'`);
      createdByThisRun.add(RESTORE_DB);
      const missing = facts.backupFiles.map((file: string) => file.replace(/\d{14}/, '20991231000000'));
      const noBackup = await run('bash', ['scripts/restore-verification.sh'], restoreEnv(RESTORE_DB, missing));
      expect(noBackup.code).toBe(2);
      expect(noBackup.out).toContain('backup segments not readable');
      const nonEmpty = await run('bash', ['scripts/restore-verification.sh'], restoreEnv(MAIN_DB, [databaseFile!, documentsFile!, manifestFile!]));
      expect(nonEmpty.code).toBe(2);
      expect(nonEmpty.out).toContain('restore target is not empty');
      expect(await psql(RESTORE_DB, "select count(*) from information_schema.tables where table_schema = 'public'")).toBe('0');

      const answer = await run('bash', ['scripts/restore-verification.sh'], restoreEnv(RESTORE_DB, [databaseFile!, documentsFile!, manifestFile!]));
      expect(answer.code, answer.out.slice(-800)).toBe(0);
      const report = JSON.parse(await readFile(path.join(restored, '..', `${path.basename(restored)}-report.json`), 'utf8'));
      expect(report).toMatchObject({ target: RESTORE_DB, passed: true, row_count_mismatches: [], documents: { missing_or_mismatch: 0 } });
      // p8/small Q9 (F8): the restore itself ended every restored session (the checklist's last step is now the script's).
      expect(report.sessions.not_revoked).toBe(0);
      expect(report.sessions.ended_at_restore).toBeGreaterThan(0);
      expect(answer.out).toMatch(/restore stage: sessions ended \([1-9][0-9]*\)/);
      expect(await psql(RESTORE_DB, "select code || ':' || status from film_supply_orders")).toBe('FSO-RH-0001:FILM_RECEIPT_ASSUMED_NO_ISSUE');
      expect(await psql(RESTORE_DB, 'select count(*) from drizzle.__drizzle_migrations')).toBe(String(await migrationSqlCount()));
      // fix1 (L-1): the schema check of the report, and the representative on the restored database.
      expect(report.schema_preflight?.ok).toBe(true);
      const { createDatabase } = await import('@kanei/db');
      const { createApp } = await import('../apps/api/src/app.js');
      const restoredDb = createDatabase(urlOf(RESTORE_DB));
      closeRestoredPool = async () => { await restoredDb.pool.end(); closeRestoredPool = async () => {}; };
      const restoredApp = createApp({ db: restoredDb.db }) as unknown as App;
      const onRestored = async (cookie: string | null, method: string, url: string, body?: unknown) => {
        const response = await restoredApp.request(url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? null };
      };
      expect((await onRestored(null, 'POST', '/api/auth/login', { username: 'rh-ceo', password: facts.firstPassword })).status).toBe(401);
      const restoredLogin = await onRestored(null, 'POST', '/api/auth/login', { username: 'rh-ceo', password: facts.adminPassword });
      expect(restoredLogin.status).toBe(201);
      expect((await onRestored(restoredLogin.cookie, 'GET', '/api/me')).status).toBe(200);
      // F8 / p8/small Q9: a session of the backed-up database is not alive on the restored one — the restore ended it.
      // A login made after the restore works; the checklist's manual cut (kept for a restore made without the
      // script) then ends that one too.
      expect((await onRestored(cookies.admin!, 'GET', '/api/me')).status).toBe(401);
      expect(Number(await psql(RESTORE_DB, 'with cut as (update sessions set revoked_at = now() where revoked_at is null returning 1) select count(*) from cut'))).toBe(1);
      expect((await onRestored(cookies.admin!, 'GET', '/api/me')).status).toBe(401);
      expect((await onRestored(restoredLogin.cookie, 'GET', '/api/me')).status).toBe(401);
      await closeRestoredPool();
    });
  });

  it('the harness gate refuses a stage whose predecessor has not passed', async () => {
    let ran = false;
    await expect(stage('after-a-missing-stage', 'stage-that-never-ran', async () => { ran = true; })).rejects.toThrow('has not passed');
    expect(ran).toBe(false);
    expect([...passed]).toEqual(['unmigrated-refusal', 'bootstrap', 'partners', 'project', 'order', 'csv', 'backup', 'restore']);
  });
});
