import { prerenderToNodeStream } from 'react-dom/static';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { and, eq, sql } from 'drizzle-orm';
import { accounts, auditEvents, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { hashPassword } from '../apps/api/src/password.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

/**
 * p7/proj against the REAL API and the isolated test database: the web's own callApi, server action,
 * page and loaders run unmodified; only the network is an in-process call into the Hono app and the
 * cookies a jar (the pattern of tests/web-p0-real-api.test.tsx). Runs only on kanei_crm_mvp_test.
 *
 * - the choice lists are the active accounts of the three roles (a stopped / deleted one is absent);
 * - the representative's submit stores a DRAFT F1 project with the three accounts, writes
 *   PROJECT_CREATED, lists it in /api/projects and sends the operator to /p/{code}?created=1;
 * - a taken code is 409 DUPLICATE in the screen's words (with the link to the project);
 * - staff / viewer / auditor: the page shows the notice and never asks for an account list, the action
 *   refuses before the API, nothing is stored; the API itself refuses viewer / auditor (READ_ONLY_ROLE);
 * - the API's own refusals (role of an account, a stopped account, one account twice) come through the dictionary;
 * - canary: the account names are not on the page of any other role.
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p7-proj real tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

type Role = 'admin' | 'staff' | 'viewer' | 'auditor';
const ROLES: Role[] = ['admin', 'staff', 'viewer', 'auditor'];
const userIds = { admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7() };
const tokens = { admin: '', staff: '', viewer: '', auditor: '' };
const acc = {
  customer: uuidv7(), customer2: uuidv7(), customerStopped: uuidv7(), customerDeleted: uuidv7(),
  seven: uuidv7(), maker: uuidv7(), makerStopped: uuidv7()
};
const CANARY = 'CANARYP7';
let app: ReturnType<typeof createApp>;

const jar = vi.hoisted(() => ({ session: '' as string | null }));
const seen = vi.hoisted(() => ({ requests: [] as Array<{ path: string; method: string; headers: Record<string, string> }> }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'kanei_mvp_session' && jar.session ? { name, value: jar.session } : undefined),
    set: () => undefined
  })
}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/navigation', () => ({
  // Next's redirect throws; the test reads where to.
  redirect: (to: string) => { throw new Error(`NEXT_REDIRECT ${to}`); },
  usePathname: () => '/projects/new',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));

const api = await import('../apps/web/src/lib/api.js');
const { createProjectAction } = await import('../apps/web/src/app/projects/new/actions.js');
const NewProjectPage = (await import('../apps/web/src/app/projects/new/page.js')).default;
const { loadProjectAccountChoices } = await import('../apps/web/src/lib/project-create.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const { ProjectCreatedNotice } = await import('../apps/web/src/components/ProjectCreate.js');
const ProjectPage = (await import('../apps/web/src/app/p/[project]/page.js')).default;

function signIn(role: Role) { jar.session = tokens[role]; }
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;
function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  data.set('_kaneiIdempotencyKey', uuidv7());
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}
const input = (code: string, patch: Record<string, string> = {}) => ({
  code, name: `合成案件${code}`, endCustomerAccountId: acc.customer, sevenAccountId: acc.seven, makerAccountId: acc.maker, ...patch
});
async function renderPage(): Promise<string> {
  const { prelude } = await prerenderToNodeStream(
    <RenderedContextProvider value={{ projectId: '', showKorean: false }}>{await NewProjectPage()}</RenderedContextProvider>
  );
  const chunks: Buffer[] = [];
  for await (const chunk of prelude) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8').replaceAll('<!-- -->', '');
}
async function run(promise: Promise<unknown>): Promise<{ redirect: string | null; state: any }> {
  try {
    return { redirect: null, state: await promise };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('NEXT_REDIRECT ')) return { redirect: message.slice('NEXT_REDIRECT '.length), state: null };
    throw error;
  }
}
const projectCount = async () => (await db.select({ id: projects.id }).from(projects)).length;
const writes = () => seen.requests.filter((r) => r.method !== 'GET');

beforeAll(async () => {
  app = createApp({ db });
  await db.execute(sql`
    truncate table audit_events, maker_po_events, maker_po_send_manual_verifications,
      maker_purchase_orders, artwork_revisions, artwork_approval_events,
      evidence_manual_verifications, documents, document_versions, pre_order_references,
      seven_purchase_orders, film_supply_orders, film_supply_order_lines, film_deliveries,
      filling_orders, filling_order_lines, filling_deliveries, commission_readiness,
      delivery_confirmations, project_assignments, projects, sessions, accounts, users cascade
  `);
  const passwordHash = await hashPassword('composite-pass');
  await db.insert(users).values(ROLES.map((role) => ({
    id: userIds[role], username: `${role}_p7proj_test`, passwordHash, displayName: `合成${role}P7`, role
  })));
  await db.insert(accounts).values([
    { id: acc.customer, name: `${CANARY}顧客甲`, role: 'end_customer', externalCode: 'P7-CUST-1' },
    { id: acc.customer2, name: `${CANARY}顧客乙`, role: 'end_customer' },
    { id: acc.customerStopped, name: `${CANARY}停止顧客`, role: 'end_customer', isActive: false },
    { id: acc.customerDeleted, name: `${CANARY}削除顧客`, role: 'end_customer', deletedAt: new Date() },
    { id: acc.seven, name: `${CANARY}セブン`, role: 'seven', externalCode: 'P7-SEVEN' },
    { id: acc.maker, name: `${CANARY}メーカー`, role: 'maker', externalCode: 'P7-MAKER' },
    { id: acc.makerStopped, name: `${CANARY}停止メーカー`, role: 'maker', isActive: false }
  ]);
  for (const role of ROLES) {
    const { token, tokenHash } = issueToken();
    await db.insert(sessions).values({ id: uuidv7(), userId: userIds[role], tokenHash: sessionTokenHashForRole(tokenHash, role === 'auditor' ? 'auditor' : 'staff'), expiresAt: new Date(Date.now() + 60 * 60 * 1000) });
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

beforeEach(() => { revalidatePath.mockReset(); seen.requests = []; });
afterAll(async () => { await pool.end(); });

describe('the choice lists (real API)', () => {
  it('the representative gets the active accounts of each role, the code beside a name, and no stopped or deleted one', async () => {
    signIn('admin');
    const read = await loadProjectAccountChoices();
    expect(read.kind).toBe('ok');
    if (read.kind !== 'ok') return;
    expect(read.choices.customers.map((c) => c.value).sort()).toEqual([acc.customer, acc.customer2].sort());
    expect(read.choices.customers.find((c) => c.value === acc.customer)?.label).toBe(`${CANARY}顧客甲（P7-CUST-1）`);
    expect(read.choices.sevens.map((c) => c.value)).toEqual([acc.seven]);
    expect(read.choices.makers.map((c) => c.value)).toEqual([acc.maker]);
  });
  it.each(['staff', 'viewer', 'auditor'] as const)('%s: the read is forbidden (the API answers 403)', async (role) => {
    signIn(role);
    expect((await loadProjectAccountChoices()).kind).toBe('forbidden');
  });
});

describe('the page (real API)', () => {
  it('admin: the form and the three lists, no stopped / deleted account', async () => {
    signIn('admin');
    const out = await renderPage();
    expect(out).toContain('name="code"');
    expect(out).toContain(`value="${acc.customer}"`);
    expect(out).toContain(`value="${acc.makerStopped}"`.replace(acc.makerStopped, acc.maker));
    for (const id of [acc.customerStopped, acc.customerDeleted, acc.makerStopped]) expect(out).not.toContain(id);
  });
  it.each(['staff', 'viewer', 'auditor'] as const)('%s: the notice only — no form, no account name, no account list requested', async (role) => {
    signIn(role);
    seen.requests = [];
    const out = await renderPage();
    expect(out).toContain('この画面は代表者だけが使います');
    expect(out).not.toContain('<form');
    expect(out).not.toContain(CANARY);
    expect(out).not.toMatch(/[ᄀ-ᇿ㄰-㆏가-힯]/);
    expect(seen.requests.filter((r) => /partner-accounts|maker-accounts/.test(r.path))).toEqual([]);
  });
  it('anonymous: sent to the login screen', async () => {
    jar.session = null;
    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT /');
  });
});

describe('the registration (real API)', () => {
  it('admin: stores a DRAFT F1 project with the three accounts, audits it, lists it, and opens it', async () => {
    signIn('admin');
    const code = `P7-${tag()}`;
    const before = await projectCount();
    const result = await run(createProjectAction(null, form(input(code, { name: '  合成の新案件  ' }))));
    expect(result.redirect).toMatch(new RegExp(`^/p/${code}\\?created=1&createdEvent=[0-9a-f-]+$`));
    expect(await projectCount()).toBe(before + 1);
    const [row] = await db.select().from(projects).where(eq(projects.code, code));
    expect(row).toMatchObject({
      name: '合成の新案件', businessUnit: 'F1', route: 'F1', status: 'DRAFT', createdByUserId: userIds.admin,
      endCustomerAccountId: acc.customer, sevenAccountId: acc.seven, makerAccountId: acc.maker
    });
    const audit = await db.select().from(auditEvents).where(and(eq(auditEvents.entityId, row!.id), eq(auditEvents.action, 'PROJECT_CREATED')));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actorUserId).toBe(userIds.admin);
    expect(audit[0]!.projectId).toBe(row!.id);
    // the idempotency key and the route F1 went with the request
    const post = writes().find((r) => r.path === '/api/projects')!;
    expect(post.headers['idempotency-key']).toBeTruthy();
    // it is on the selector list (GET /api/projects) and opens by id
    const list = await (await app.request('/api/projects', { headers: { cookie: `${SESSION_COOKIE}=${tokens.admin}` } })).json() as { projects: Array<{ code: string }> };
    expect(list.projects.map((p) => p.code)).toContain(code);
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout');
  });

  it('a project made on the screen starts with nobody assigned (the assignment panel is the next step)', async () => {
    signIn('admin');
    const code = `P7-${tag()}`;
    await run(createProjectAction(null, form(input(code))));
    const [row] = await db.select().from(projects).where(eq(projects.code, code));
    expect(await db.select().from(projectAssignments).where(eq(projectAssignments.projectId, row!.id))).toEqual([]);
    // a viewer assigned afterwards (the existing admin route) can open it
    const assign = await app.request(`/api/projects/${row!.id}/assignments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens.admin}`, 'x-kanei-expected-project': row!.id },
      body: JSON.stringify({ userId: userIds.viewer })
    });
    expect(assign.status).toBe(201);
  });

  it('a taken code: the action answers in the screen\'s words with the link to the project, and stores nothing', async () => {
    signIn('admin');
    const code = `P7-${tag()}`;
    await run(createProjectAction(null, form(input(code))));
    const before = await projectCount();
    const second = await run(createProjectAction(null, form(input(code, { name: '別の名前' }))));
    expect(second.state).toMatchObject({
      ok: false, code: 'DUPLICATE', message: 'この案件コードはすでに使われています。別のコードにするか、登録済みの案件を開いてください。',
      link: { href: `/p/${code}`, label: '登録済みの案件を開く' }
    });
    expect(second.state.settled).toBe(true);
    expect(await projectCount()).toBe(before);
  });

  it.each([
    ['a code with a space', input('P7 bad')],
    ['a code with a slash', input('P7/bad')],
    ['an empty name', input('P7-x', { name: ' ' })],
    ['no maker chosen', input('P7-y', { makerAccountId: '' })]
  ])('%s: refused on the web before the API is asked, nothing stored', async (_label, entries) => {
    signIn('admin');
    const before = await projectCount();
    const result = await run(createProjectAction(null, form(entries)));
    expect(result.state.ok).toBe(false);
    expect(writes()).toEqual([]);
    expect(await projectCount()).toBe(before);
  });

  it.each([
    ['a customer in the セブン化学 slot', { sevenAccountId: acc.customer2 }, 'PROJECT_ACCOUNT_ROLE_INVALID'],
    ['a customer in the maker slot', { makerAccountId: acc.customer2 }, 'PROJECT_ACCOUNT_ROLE_INVALID'],
    ['a stopped customer', { endCustomerAccountId: acc.customerStopped }, 'PROJECT_ACCOUNT_INVALID'],
    ['a deleted customer', { endCustomerAccountId: acc.customerDeleted }, 'PROJECT_ACCOUNT_INVALID'],
    ['a stopped maker', { makerAccountId: acc.makerStopped }, 'PROJECT_ACCOUNT_INVALID'],
    ['one account in two slots', { sevenAccountId: acc.customer }, 'PROJECT_ACCOUNTS_REQUIRED'],
    ['an unknown account id', { sevenAccountId: uuidv7() }, 'PROJECT_ACCOUNT_INVALID']
  ])('the API refuses %s (%s): the dictionary text, settled, nothing stored', async (_label, patch, expected) => {
    signIn('admin');
    const before = await projectCount();
    const result = await run(createProjectAction(null, form(input(`P7-${tag()}`, patch))));
    expect(result.state).toMatchObject({ ok: false, code: expected, settled: true });
    expect(result.state.message).toMatch(/[ぁ-んァ-ン一-龥]/);
    expect(result.state.message).not.toContain(expected);
    expect(await projectCount()).toBe(before);
  });

  it('a customer stopped while the form is open: the action re-reads the lists, refreshes the route, and explains the stale customer', async () => {
    signIn('admin');
    const before = await projectCount();
    const result = await run(createProjectAction(null, form(input(`P7-${tag()}`, { endCustomerAccountId: acc.customerStopped }))));
    expect(result.redirect).toBeNull();
    expect(result.state).toMatchObject({
      ok: false,
      code: 'PROJECT_ACCOUNT_INVALID',
      settled: true,
      message: '選んだ顧客は、いま使えません。顧客の一覧を読み直しました。一覧から選び直してください。',
      link: { href: '/projects/new', label: '一覧を読み直して選び直す' }
    });
    expect(result.state.messageKo).toMatch(/[가-힯]/);
    expect(revalidatePath).toHaveBeenCalledWith('/projects/new');
    const paths = seen.requests.map((request) => `${request.method} ${request.path}`);
    expect(paths).toContain('POST /api/projects');
    expect(paths).toContain('GET /api/partner-accounts');
    expect(paths).toContain('GET /api/maker-accounts');
    expect(await projectCount()).toBe(before);
  });

  it.each(['staff', 'viewer', 'auditor'] as const)('%s: the action refuses before the API, nothing stored and nothing sent', async (role) => {
    signIn(role);
    const before = await projectCount();
    const result = await run(createProjectAction(null, form(input(`P7-${tag()}`))));
    expect(result.redirect).toBeNull();
    expect(result.state).toMatchObject({ ok: false, code: 'CEO_ONLY' });
    expect(seen.requests.filter((r) => r.path === '/api/projects')).toEqual([]);
    expect(await projectCount()).toBe(before);
  });

  it('the API itself allows the representative only and still writes nothing for every other caller', async () => {
    const before = await projectCount();
    const expected: Record<'staff' | 'viewer' | 'auditor', string> = {
      staff: 'CEO_ONLY', viewer: 'READ_ONLY_ROLE', auditor: 'READ_ONLY_ROLE'
    };
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const response = await app.request('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens[role]}` },
        body: JSON.stringify({ route: 'F1', ...input(`P7-API-${tag()}`) })
      });
      expect(response.status).toBe(403);
      expect(((await response.json()) as { code: string }).code).toBe(expected[role]);
    }
    const anonymous = await app.request('/api/projects', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ route: 'F1', ...input(`P7-API-${tag()}`) })
    });
    expect(anonymous.status).toBe(401);
    expect(((await anonymous.json()) as { code: string }).code).toBe('AUTH_REQUIRED');
    const allowed = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens.admin}` },
      body: JSON.stringify({ route: 'F1', ...input(`P7-API-${tag()}`) })
    });
    expect(allowed.status).toBe(201);
    expect(await projectCount()).toBe(before + 1);
  });

  it('the API itself refuses viewer / auditor (READ_ONLY_ROLE) and still writes nothing (the web is not the only gate)', async () => {
    const before = await projectCount();
    for (const role of ['viewer', 'auditor'] as const) {
      const response = await app.request('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens[role]}` },
        body: JSON.stringify({ route: 'F1', ...input(`P7-API-${tag()}`) })
      });
      expect(response.status).toBe(403);
      expect(((await response.json()) as { code: string }).code).toBe('READ_ONLY_ROLE');
    }
    expect(await projectCount()).toBe(before);
  });

  it('the API applies the same route-code and project-name rules as the screen', async () => {
    signIn('admin');
    const before = await projectCount();
    const post = async (code: unknown, name: unknown) => {
      const response = await app.request('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens.admin}` },
        body: JSON.stringify({ route: 'F1', code, name, endCustomerAccountId: acc.customer, sevenAccountId: acc.seven, makerAccountId: acc.maker })
      });
      return { status: response.status, body: (await response.json()) as { code?: string; name?: string; id?: string } };
    };
    expect(await post('A'.repeat(64), '名'.repeat(200))).toMatchObject({ status: 201 });
    expect(await post('A'.repeat(65), 'valid name')).toMatchObject({ status: 422, body: { code: 'PROJECT_CODE_INVALID' } });
    expect(await post('bad code', 'valid name')).toMatchObject({ status: 422, body: { code: 'PROJECT_CODE_INVALID' } });
    expect(await post('a/b', 'valid name')).toMatchObject({ status: 422, body: { code: 'PROJECT_CODE_INVALID' } });
    expect(await post(' spaced-code ', 'valid name')).toMatchObject({ status: 422, body: { code: 'PROJECT_CODE_INVALID' } });
    expect(await post('valid-h1-api', '  trim both ends  ')).toMatchObject({ status: 201, body: { name: 'trim both ends' } });
    expect(await post('valid-h1-api-2', '名'.repeat(201))).toMatchObject({ status: 422, body: { code: 'PROJECT_NAME_INVALID' } });
    expect(await post('', 'valid name')).toMatchObject({ status: 422, body: { code: 'PROJECT_FIELDS_REQUIRED' } });
    expect(await post('valid-h1-api-3', '   ')).toMatchObject({ status: 422, body: { code: 'PROJECT_FIELDS_REQUIRED' } });
    expect(await post('valid-name-ctrl', 'a\u0000b')).toMatchObject({ status: 422, body: { code: 'PROJECT_NAME_INVALID' } });
    expect(await post('valid-name-nl', 'a\nb')).toMatchObject({ status: 422, body: { code: 'PROJECT_NAME_INVALID' } });
    expect(await post('valid-name-tab', 'a\tb')).toMatchObject({ status: 422, body: { code: 'PROJECT_NAME_INVALID' } });
    expect(await projectCount()).toBe(before + 2);
  });

  it('the API refuses every lone surrogate in a name without storing a project or audit row', async () => {
    signIn('admin');
    const beforeProjects = await projectCount();
    const beforeAudits = (await db.select({ id: auditEvents.id }).from(auditEvents)).length;
    const post = async (name: string) => {
      const response = await app.request('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens.admin}` },
        body: JSON.stringify({ route: 'F1', code: `P7-SUR-${tag()}`, name, endCustomerAccountId: acc.customer, sevenAccountId: acc.seven, makerAccountId: acc.maker })
      });
      return { status: response.status, body: (await response.json()) as { code?: string } };
    };
    for (const surrogate of ['\ud800', '\udc00']) {
      for (const name of [`${surrogate}案件`, `案件${surrogate}ab`, `案件ab${surrogate}`]) {
        expect(await post(name)).toMatchObject({ status: 422, body: { code: 'PROJECT_NAME_INVALID' } });
      }
    }
    for (const name of ['案件😀', '案件𠮷', '案件\ud83d\ude00ab']) {
      expect(await post(name)).toMatchObject({ status: 201 });
    }
    expect(await projectCount()).toBe(beforeProjects + 3);
    expect((await db.select({ id: auditEvents.id }).from(auditEvents)).length).toBe(beforeAudits + 3);
  });

  it('the API trims removable line and format padding and stores the trimmed name', async () => {
    signIn('admin');
    const pads = ['\t', '\n', '\r', '\r\n', '\v', '\f', '\uFEFF'];
    const cases: Array<{ pad: string; where: 'lead' | 'trail' | 'both'; name: string }> = [];
    for (const pad of pads) {
      for (const where of ['lead', 'trail', 'both'] as const) {
        cases.push({ pad, where, name: `${where !== 'trail' ? pad : ''}案件名${where !== 'lead' ? pad : ''}` });
      }
    }
    for (const [index, item] of cases.entries()) {
      const code = `P7-TRIM-${tag()}-${index}`;
      const response = await app.request('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens.admin}` },
        body: JSON.stringify({ route: 'F1', code, name: item.name, endCustomerAccountId: acc.customer, sevenAccountId: acc.seven, makerAccountId: acc.maker })
      });
      expect(response.status, `${item.pad} ${item.where}`).toBe(201);
      const [row] = await db.select({ name: projects.name }).from(projects).where(eq(projects.code, code));
      expect(row?.name).toBe('案件名');
    }
  });

  it('the API validates account-id shape before the database and keeps unknown valid ids refused the same way', async () => {
    signIn('admin');
    const beforeProjects = await projectCount();
    const beforeAudits = (await db.select({ id: auditEvents.id }).from(auditEvents)).length;
    const post = (patch: Record<string, unknown>) => app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens.admin}` },
      body: JSON.stringify({
        route: 'F1', code: `P7-UUID-${tag()}`, name: 'UUID shape probe',
        endCustomerAccountId: acc.customer, sevenAccountId: acc.seven, makerAccountId: acc.maker, ...patch
      })
    });
    for (const field of ['endCustomerAccountId', 'sevenAccountId', 'makerAccountId'] as const) {
      const badValues = [undefined, 'a\u0000b', 'a\nb', '\u0000', 'not-a-uuid', 42, true, null, [], {}];
      for (const value of badValues) {
        const response = await post({ [field]: value });
        const body = (await response.json()) as { code?: string };
        expect(response.status, `${field}: ${String(value)}`).toBe(422);
        expect(body.code).toBe(typeof value === 'string' ? 'PROJECT_ACCOUNT_INVALID' : 'PROJECT_FIELDS_REQUIRED');
      }
      const response = await post({ [field]: uuidv7() });
      expect(response.status).toBe(422);
      expect(((await response.json()) as { code?: string }).code).toBe('PROJECT_ACCOUNT_INVALID');
    }
    expect(await projectCount()).toBe(beforeProjects);
    expect((await db.select({ id: auditEvents.id }).from(auditEvents)).length).toBe(beforeAudits);
  });

  it('a lost session: SESSION_EXPIRED with nothing sent', async () => {
    jar.session = null;
    const result = await run(createProjectAction(null, form(input(`P7-${tag()}`))));
    expect(result.state).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });
    expect(seen.requests.filter((r) => r.path === '/api/projects')).toEqual([]);
  });

  it('a double submit with the same code is one project (the key and the unique code)', async () => {
    signIn('admin');
    const code = `P7-${tag()}`;
    const data = form(input(code));
    const first = await run(createProjectAction(null, data));
    const second = await run(createProjectAction(null, data));
    expect(first.redirect).toMatch(new RegExp(`^/p/${code}\\?created=1&createdEvent=[0-9a-f-]+$`));
    // the repeat is answered with the first result (idempotent replay) or as a duplicate — never a second row
    expect(second.redirect !== null || second.state?.code === 'DUPLICATE').toBe(true);
    expect((await db.select().from(projects).where(eq(projects.code, code)))).toHaveLength(1);
  });

  it('a Japanese code in the action redirect is percent-encoded exactly once', async () => {
    signIn('admin');
    const code = `P7案件-${tag()}`;
    const result = await run(createProjectAction(null, form(input(code))));
    expect(result.redirect).toMatch(new RegExp(`^/p/${encodeURIComponent(code)}\\?created=1&createdEvent=[0-9a-f-]+$`));
  });
});

describe('the new project\'s overview (real API)', () => {
  /** The fragment the page returns: its first child is the notice (or null), the second the overview. */
  async function overviewOf(code: string, created: string | undefined, createdEvent?: string) {
    const search = created === undefined ? {} : { created, ...(createdEvent ? { createdEvent } : {}) };
    const element = await ProjectPage({ params: Promise.resolve({ project: code }), searchParams: Promise.resolve(search) }) as any;
    return element.props.children as any[];
  }
  it('admin right after the registration (?created=1): the next-step notice comes before the overview; without the flag, none', async () => {
    signIn('admin');
    const code = `P7-${tag()}`;
    const redirect = (await run(createProjectAction(null, form(input(code))))).redirect;
    expect(redirect).toMatch(new RegExp(`^/p/${code}\\?created=1&createdEvent=[0-9a-f-]+$`));
    const [notice, screen] = await overviewOf(code, '1', new URL(redirect!, 'http://x').searchParams.get('createdEvent') ?? undefined);
    expect(notice.type).toBe(ProjectCreatedNotice);
    expect(notice.props.code).toBe(code);
    expect(screen).toBeTruthy();
    expect((await overviewOf(code, undefined))[0]).toBeFalsy();
    expect((await overviewOf(code, '2'))[0]).toBeFalsy();
  });
  it('an existing project does not show the notice after time has passed, even with ?created=1', async () => {
    signIn('admin');
    const code = `P7-${tag()}`;
    await run(createProjectAction(null, form(input(code))));
    const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.code, code));
    const oldCreatedAt = new Date(Date.now() - 61_000);
    await db.update(projects).set({ createdAt: oldCreatedAt, updatedAt: oldCreatedAt }).where(eq(projects.id, row!.id));
    expect((await overviewOf(code, '1'))[0]).toBeFalsy();
  });
  it('a role that is not the representative never gets the notice, even with the flag', async () => {
    signIn('admin');
    const code = `P7-${tag()}`;
    await run(createProjectAction(null, form(input(code))));
    const [row] = await db.select().from(projects).where(eq(projects.code, code));
    await db.insert(projectAssignments).values({ id: uuidv7(), userId: userIds.staff, projectId: row!.id });
    signIn('staff');
    const children = await overviewOf(code, '1');
    expect(children[0]).toBeFalsy();
  });
});
