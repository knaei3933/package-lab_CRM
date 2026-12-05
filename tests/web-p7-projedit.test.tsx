import { prerenderToNodeStream } from 'react-dom/static';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { eq } from 'drizzle-orm';
import { accounts, auditEvents, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { hashPassword } from '../apps/api/src/password.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

/**
 * p7/projedit web actions and chooser markup against the real API. Only fetch is
 * redirected into Hono; the web modules, cookies and dictionary are unmodified.
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('web project edit tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

type Role = 'admin' | 'staff' | 'viewer' | 'auditor';
const userIds = { admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7() };
const tokens = { admin: '', staff: '', viewer: '', auditor: '' } as Record<Role, string>;
const ids = { customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), project: uuidv7() };
const CANARY = 'PROJECTEDIT-CANARY';
let app: ReturnType<typeof createApp>;
const jar = vi.hoisted(() => ({ session: '' as string | null }));
const seen = vi.hoisted(() => ({ requests: [] as Array<{ path: string; method: string; headers: Record<string, string> }> }));
const newOrderScreenCalls = vi.hoisted(() => ({ count: 0 }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'kanei_mvp_session' && jar.session ? { name, value: jar.session } : undefined),
    set: () => undefined
  })
}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`NEXT_REDIRECT ${to}`); },
  usePathname: () => '/dashboard',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));
vi.mock('../apps/web/src/screens/NewOrderScreen.js', () => ({
  NewOrderScreen: () => {
    newOrderScreenCalls.count += 1;
    return null;
  }
}));

const api = await import('../apps/web/src/lib/api.js');
const { renameProjectAction, updateProjectActivationAction } = await import('../apps/web/src/app/project-actions.js');
const { ProjectChooser } = await import('../apps/web/src/components/ProjectChooser.js');
const { ProjectLifecyclePanel, ProjectArchivedBanner } = await import('../apps/web/src/components/ProjectLifecycle.js');

function signIn(role: Role) { jar.session = tokens[role]; }
function form(values: Record<string, string>): FormData {
  const data = new FormData();
  data.set('_kaneiIdempotencyKey', uuidv7());
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}
async function run(promise: Promise<unknown>) {
  try { return { redirect: null as string | null, state: await promise }; }
  catch (error) { return { redirect: String((error as Error).message).replace('NEXT_REDIRECT ', ''), state: null }; }
}
async function html(node: React.ReactNode) {
  const { prelude } = await prerenderToNodeStream(node);
  const chunks: Buffer[] = [];
  for await (const chunk of prelude) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8').replaceAll('<!-- -->', '');
}
const projectRow = async () => (await db.select().from(projects).where(eq(projects.id, ids.project)))[0]!;
const writes = () => seen.requests.filter((request) => request.method !== 'GET');

beforeAll(async () => {
  app = createApp({ db });
  await db.execute(`
    truncate table audit_events, artwork_approval_events, artwork_revisions, document_versions,
      maker_purchase_orders, artwork_approval_events, evidence_manual_verifications, documents,
      pre_order_references, seven_purchase_orders, film_supply_order_lines, film_supply_orders,
      filling_order_lines, filling_orders, filling_deliveries, film_deliveries, commission_readiness,
      maker_po_events, maker_po_send_manual_verifications, seven_po_order_facts, maker_recipient_addresses,
      idempotency_keys, maker_po_display_numbers, delivery_confirmations,
      project_assignments, projects, sessions, accounts, users cascade
  `);
  const passwordHash = await hashPassword('composite-pass');
  await db.insert(users).values((Object.keys(userIds) as Role[]).map((role) => ({
    id: userIds[role], username: `${role}_projedit_web`, passwordHash, displayName: `合成${role}PE`, role
  })));
  await db.insert(accounts).values([
    { id: ids.customer, name: `${CANARY}顧客`, role: 'end_customer', externalCode: 'PE-CUST' },
    { id: ids.seven, name: `${CANARY}セブン`, role: 'seven' },
    { id: ids.maker, name: `${CANARY}メーカー`, role: 'maker' }
  ]);
  await db.insert(projects).values({
    id: ids.project, code: 'PE-WEB', name: `${CANARY}案件`, businessUnit: 'F1', route: 'F1', leadSource: 'KANEI',
    status: 'DRAFT', endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker,
    createdByUserId: userIds.admin, createdAt: new Date(), updatedAt: new Date()
  });
  await db.insert(projectAssignments).values([
    { id: uuidv7(), userId: userIds.staff, projectId: ids.project },
    { id: uuidv7(), userId: userIds.viewer, projectId: ids.project },
    { id: uuidv7(), userId: userIds.auditor, projectId: ids.project }
  ]);
  for (const role of Object.keys(tokens) as Role[]) {
    const { token, tokenHash } = issueToken();
    await db.insert(sessions).values({
      id: uuidv7(), userId: userIds[role], tokenHash: sessionTokenHashForRole(tokenHash, role === 'auditor' ? 'auditor' : 'staff'),
      expiresAt: new Date(Date.now() + 3600_000)
    });
    tokens[role] = token;
  }
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(api.apiBaseUrl)) {
      const requestPath = url.slice(api.apiBaseUrl.length);
      seen.requests.push({ path: requestPath, method: init?.method ?? 'GET', headers: { ...((init?.headers as Record<string, string>) ?? {}) } });
      return app.request(requestPath, init);
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

beforeEach(() => { revalidatePath.mockClear(); seen.requests = []; newOrderScreenCalls.count = 0; });
afterAll(async () => { await pool.end(); });

describe('project master server actions (real API)', () => {
  it('admin renames, carries the rendered project and key, refreshes, and audits old → new', async () => {
    signIn('admin');
    const name = '  画面から直した案件名  ';
    const result = await run(renameProjectAction(null, form({ projectId: ids.project, code: 'PE-WEB', name })));
    expect(result.redirect).toBeNull();
    expect(result.state).toMatchObject({ ok: true, changedId: ids.project });
    expect((await projectRow()).name).toBe(name.trim());
    const request = writes().find((request) => request.path === `/api/projects/${ids.project}`)!;
    expect(request).toBeTruthy();
    expect(request.headers['x-kanei-expected-project']).toBe(ids.project);
    expect(request.headers['idempotency-key']).toBeTruthy();
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout');
    const audit = await db.select().from(auditEvents).where(eq(auditEvents.entityId, ids.project));
    expect(audit.find((row) => row.action === 'PROJECT_RENAMED')?.beforeState).toMatchObject({ name: `${CANARY}案件` });
    expect(audit.find((row) => row.action === 'PROJECT_RENAMED')?.afterState).toMatchObject({ name: name.trim() });
  });

  it('admin stops from the panel and sends the archived-list address, then restarts', async () => {
    signIn('admin');
    const stop = await run(updateProjectActivationAction(null, form({ projectId: ids.project, code: 'PE-WEB', activation: 'stop' })));
    expect(stop.redirect).toBe('/dashboard?archived=1');
    expect((await projectRow()).status).toBe('ARCHIVED');
    const restart = await run(updateProjectActivationAction(null, form({ projectId: ids.project, code: 'PE-WEB', activation: 'restart' })));
    expect(restart.state).toMatchObject({ ok: true, messageKo: expect.stringContaining('다시 시작') });
    expect((await projectRow()).status).toBe('DRAFT');
    expect(writes().some((request) => request.path === `/api/projects/${ids.project}/activation`)).toBe(true);
  });

  it.each(['staff', 'viewer', 'auditor'] as const)('%s is refused before the API and sees no entry data through the action', async (role) => {
    signIn(role);
    const before = writes().length;
    const rename = await run(renameProjectAction(null, form({ projectId: ids.project, code: 'PE-WEB', name: '不許可' })));
    const stop = await run(updateProjectActivationAction(null, form({ projectId: ids.project, code: 'PE-WEB', activation: 'stop' })));
    expect(rename.state).toMatchObject({ ok: false, code: role === 'staff' ? 'CEO_ONLY' : 'READ_ONLY_ROLE' });
    expect(stop.state).toMatchObject({ ok: false, code: role === 'staff' ? 'CEO_ONLY' : 'READ_ONLY_ROLE' });
    expect(writes()).toHaveLength(before);
    expect((await projectRow()).status).toBe('DRAFT');
  });

  it('PROJECT_ARCHIVED has matching API and web dictionary wording', async () => {
    const { dictionaryEntry } = await import('../apps/web/src/lib/error-dictionary.js');
    const { ERROR_MESSAGES_JA } = await import('../apps/api/src/error-codes.js');
    expect(dictionaryEntry('PROJECT_ARCHIVED')?.ja.replace(/。$/, '')).toBe(ERROR_MESSAGES_JA.PROJECT_ARCHIVED);
  });
});

describe('archived progress has no write entries', () => {
  const base = {
    error: null, project: { id: 'project', code: 'PE', name: '案件', route: 'F1', status: 'ARCHIVED' }, labels: null,
    sevenPurchaseOrders: [], documents: [], revisions: [], approvalEvents: [], deliveries: [], readiness: null,
    documentVersionsWithheld: false, revisionsWithheld: 0, filmOrders: [], fillingOrders: []
  };
  it.each(['admin', 'staff', 'viewer'])('%s: archived progress shows no new-order or screen links', async (role) => {
    const { ProjectProgress } = await import('../apps/web/src/components/ProjectProgress.js');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const html = renderToStaticMarkup(<ProjectProgress workspace={base as never} role={role} currentPath="/orders" projectCode="PE" allowLinks={false} archived />);
    expect(html).not.toContain('新しい発注の画面を開く');
    expect(html).not.toContain('href="/p/PE/new"');
    expect(html).not.toContain('セブン化学発注書を登録');
    expect(html).not.toMatch(/href="\/p\/PE\//);
  });
});

describe('archived /new route', () => {
  it('renders the read-only overview instead of the new-order screen', async () => {
    signIn('admin');
    await db.update(projects).set({ status: 'ARCHIVED' }).where(eq(projects.id, ids.project));
    const { default: NewOrderPage } = await import('../apps/web/src/app/p/[project]/new/page.js');
    const out = await html(await NewOrderPage({ params: Promise.resolve({ project: 'PE-WEB' }) }));
    expect(newOrderScreenCalls.count).toBe(0);
    expect(out).toContain('案件の名前と使用状態');
    expect(out).toContain('使用を再開する');
    expect(out).not.toContain('name="poNumber"');
    expect(out).not.toContain('name="paymentTerms"');
    expect(out).not.toContain('発注を作成して照合済みにする');
    await db.update(projects).set({ status: 'DRAFT' }).where(eq(projects.id, ids.project));
  });
});

describe('open /new route', () => {
  it('renders NewOrderScreen once for both DRAFT and ACTIVE projects', async () => {
    signIn('admin');
    const { default: NewOrderPage } = await import('../apps/web/src/app/p/[project]/new/page.js');
    try {
      await db.update(projects).set({ status: 'DRAFT', code: 'PE-WEB-DRAFT' }).where(eq(projects.id, ids.project));
      newOrderScreenCalls.count = 0;
      await html(await NewOrderPage({ params: Promise.resolve({ project: 'PE-WEB-DRAFT' }) }));
      expect(newOrderScreenCalls.count).toBe(1);

      await db.update(projects).set({ status: 'ACTIVE', code: 'PE-WEB-ACTIVE' }).where(eq(projects.id, ids.project));
      newOrderScreenCalls.count = 0;
      await html(await NewOrderPage({ params: Promise.resolve({ project: 'PE-WEB-ACTIVE' }) }));
      expect(newOrderScreenCalls.count).toBe(1);
    } finally {
      // Restore the shared fixture even when an assertion above fails.
      await db.update(projects).set({ status: 'DRAFT', code: 'PE-WEB' }).where(eq(projects.id, ids.project));
    }
  });
});

describe('project lifecycle display authority', () => {
  it('exposes the lifecycle panel only to admin, independent of rendered data', async () => {
    const { canSeeProjectLifecycle } = await import('../apps/web/src/components/ProjectLifecycle.js');
    expect(canSeeProjectLifecycle('admin')).toBe(true);
    expect(canSeeProjectLifecycle('staff')).toBe(false);
    expect(canSeeProjectLifecycle('viewer')).toBe(false);
    expect(canSeeProjectLifecycle('auditor')).toBe(false);
    expect(canSeeProjectLifecycle(null)).toBe(false);
  });

  it('isActive input wording names stop/resume rather than the project name', async () => {
    const { ERROR_DICTIONARY } = await import('../apps/web/src/lib/error-dictionary-data.js');
    expect(ERROR_DICTIONARY.PROJECT_UPDATE_INVALID?.ja).toContain('使用停止・再開');
    expect(ERROR_DICTIONARY.PROJECT_UPDATE_INVALID?.ko).toContain('사용 정지');
  });
});

describe('project lifecycle markup and chooser', () => {
  const summary = { id: ids.project, code: 'PE-WEB', name: `${CANARY}案件`, status: 'ARCHIVED' };
  it('admin overview panel shows both forms while active; archived state says stopped and offers restart', async () => {
    const active = await html(<ProjectLifecyclePanel projectId={ids.project} code="PE-WEB" name={`${CANARY}案件`} status="DRAFT" orderCount={3} />);
    expect(active).toContain('name="name"');
    expect(active).toContain('使用停止にする');
    const { resolverFromOptions } = await import('../apps/web/src/components/form-feedback.js');
    const resolved = resolverFromOptions({
      title: 'この案件の使用を止めますか？', body: '止めます。',
      facts: [{ label: '発注の件数', value: '3件' }]
    }, '使用停止にする')!(Object.assign({}, { elements: [] }) as any, null);
    expect(resolved?.summary).toEqual([{ label: '発注の件数', value: '3件' }]);
    expect(active).not.toContain('使用を再開する');

    const archived = await html(
      <>
        <ProjectArchivedBanner />
        <ProjectLifecyclePanel {...summary} orderCount={3} />
      </>
    );
    expect(archived).toContain('この案件は使用停止中です');
    expect(archived).toContain('使用を再開する');
    expect(archived).not.toContain('使用停止にする');
  });

  it('archived chooser lists the stopped tag, restart action and admin toggle; default toggle points to archive mode', async () => {
    const out = await html(
      <ProjectChooser selection={{ kind: 'choose', projects: [summary] }} role="admin" showArchivedToggle showArchived />
    );
    expect(out).toContain('使用停止');
    expect(out).toContain('使用を再開する');
    expect(out).toContain('href="/dashboard"');
    expect(out).not.toContain('href="/dashboard?archived=1"');
    const closed = await html(
      <ProjectChooser selection={{ kind: 'choose', projects: [{ ...summary, status: 'DRAFT' }] }} role="admin" showArchivedToggle />
    );
    expect(closed).not.toContain('使用停止');
    expect(closed).toContain('href="/dashboard?archived=1"');
  });
});
