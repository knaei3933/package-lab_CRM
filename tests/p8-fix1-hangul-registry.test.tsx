import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { ReactNode } from 'react';
import { PassThrough } from 'node:stream';
import { renderToPipeableStream } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p8/fix1 L-2 (P-7 registry): a screen read by someone whose display mode shows no Korean (ja) carries no Hangul.
 *
 * Every `page.tsx` under apps/web/src/app is listed in ROUTES (a new page that is not listed fails the completeness
 * test), and every listed route is rendered as real DOM for each role with the Korean line OFF; the visible text and
 * the attributes are scanned for Hangul. A control renders the same routes with the Korean line ON and requires the
 * Korean to appear on the routes that carry it, so the scan is not vacuous. The API is a recorded double; only data
 * reads and the cookie/navigation shims are replaced.
 *
 * Deliberate exceptions (NOT hidden by this registry, documented in KNOWN_ALWAYS_BILINGUAL): the NM1 idempotency
 * remedy buttons (KEY_REUSED / OUTCOME_UNKNOWN) keep their Korean line for every reader — a decided exception that is
 * only drawn after a failed write, never on a page load.
 */
const session = vi.hoisted(() => ({ user: null as { id: string; role: string; displayName: string; displayLanguage: string } | null }));
const api = vi.hoisted(() => ({ answer: null as null | ((path: string) => unknown), fail: [] as string[] }));
const workspaceRef = vi.hoisted(() => ({ value: null as unknown }));
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힣]/;

vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 10_000,
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => session.user,
  loadSession: async () => (session.user ? { kind: 'user', user: session.user } : { kind: 'anonymous' }),
  callApi: async (path: string) => {
    // A failed read answers what the real client answers: the dictionary's own Japanese text and code.
    if (api.fail.some((prefix) => String(path).startsWith(prefix))) {
      const text = webErrorText('SERVICE_UNAVAILABLE');
      return { ok: false, status: 503, error: text.message, errorKo: text.messageKo, code: 'SERVICE_UNAVAILABLE', failure: null, data: null };
    }
    const data = api.answer ? api.answer(String(path)) : {};
    return { ok: true, status: 200, error: null, errorKo: null, code: null, failure: null, data };
  }
}));
vi.mock('../apps/web/src/lib/project-data.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../apps/web/src/lib/project-data.js')>()),
  loadWorkspace: async () => workspaceRef.value
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'kanei_mvp_session' ? { value: 'token' } : undefined), set: () => undefined, delete: () => undefined }),
  headers: async () => ({ get: () => null })
}));
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  notFound: () => undefined,
  usePathname: () => '/',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined, push: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));

const { FILM_SUPPLY_ORDER_EXCEPTION_STATES, FILM_SUPPLY_ORDER_STATES } = await import('@kanei/core');
const { webErrorText } = await import('../apps/web/src/lib/error-dictionary.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');

const PROJECT_ID = '01a21130-0000-7000-8000-0000000000a1';
const ORDER_ID = '01a21130-0000-7000-8000-0000000000a2';
const PROJECT = { id: PROJECT_ID, code: 'PRJ', name: '合成案件', route: 'F1', status: 'ACTIVE' };
const ORDER = {
  id: ORDER_ID, code: 'FSO-REG-1', status: 'DRAFT', sevenPurchaseOrderId: null, lineCount: 0, lines: [],
  detailsHidden: false, statusHidden: false, lastNormalStatus: 'DRAFT', paymentTerms: 'undetermined', paymentTermsHidden: false,
  deliveryDatesRead: true, paymentTermsUndetermined: true, createdAt: '2026-11-02T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z'
};
const WORKSPACE = {
  error: null,
  project: PROJECT,
  labels: { filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [], fillingDeliveryConfirmationStates: [], approvalOrganizations: [] },
  filmOrders: [ORDER], filmOrderPage: [ORDER], filmOrderPagination: { hasMore: false, nextCursor: null }, filmOrderPageError: null,
  fillingOrders: [], sevenPurchaseOrders: [], documents: [], revisions: [], approvalEvents: [],
  deliveries: [], readiness: null, documentVersionsWithheld: false, revisionsWithheld: 0, makerPaperCleanup: {}
};
const STATES = ['DRAFT', 'ON_HOLD', 'CANCELLED'].map((key) => ({ key, label: `ラベル${key}` }));
const ACCOUNTS = [
  { id: 'a1', name: '合成顧客A社', role: 'end_customer', externalCode: 'C-1', contactEmail: null, postalCode: '100-0005', address: '東京都', phone: '03-1234-5678', isActive: true, projectCodes: ['PRJ'], openProjectCount: 1 },
  { id: 'a2', name: '合成顧客B社', role: 'end_customer', externalCode: 'C-2', contactEmail: null, postalCode: null, address: null, phone: null, isActive: false, projectCodes: [], openProjectCount: 0 }
];
const USERS = ['staff', 'viewer', 'auditor'].map((role, n) => ({
  id: `0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c0${n}`, username: `${role}@example.com`, displayName: `合成${role}`, role, isActive: n !== 1,
  createdAt: '2026-11-25T00:00:00.000Z', updatedAt: '2026-11-25T00:00:00.000Z', assignmentCount: n
}));
const MAKERS = [
  { id: 'm1', name: '合成メーカー甲', isActive: true, contacts: [], projectCodes: [], openProjectCount: 0 },
  { id: 'm2', name: '合成メーカー乙', isActive: false, contacts: [], projectCodes: [], openProjectCount: 0 }
];

const state = { twoProjects: false, emptySearch: false, emptyLists: false };
function answer(path: string): unknown {
  if (state.emptyLists && !path.startsWith('/api/status-labels')) return { projects: [], accounts: [], users: [], makers: [], orders: [], pagination: { hasMore: false, nextCursor: null } };
  if (path.startsWith('/api/projects')) return { projects: state.twoProjects ? [PROJECT, { ...PROJECT, id: `${PROJECT_ID}-2`, code: 'PRJ2', name: '合成案件その二' }] : [PROJECT] };
  if (path.startsWith('/api/status-labels')) return { filmSupplyOrderStates: STATES, makerPurchaseOrderStatuses: [], commissionReadinessStates: [], fillingDeliveryConfirmationStates: [], approvalOrganizations: [] };
  if (path.startsWith('/api/partner-accounts')) return { accounts: ACCOUNTS, history: [] };
  if (path.startsWith('/api/users')) return { users: USERS };
  if (path.startsWith('/api/maker-accounts')) return { accounts: MAKERS, makers: MAKERS };
  if (path.startsWith('/api/order-search') && state.emptySearch) return { orders: [], pagination: { hasMore: false, nextCursor: null } };
  if (path.startsWith('/api/order-search')) return { orders: [{ id: ORDER_ID, code: 'FSO-REG-1', status: 'DRAFT', createdAt: '2026-11-01T00:00:00.000Z', projectId: PROJECT_ID, projectCode: 'PRJ', projectName: '合成案件', projectStatus: 'ACTIVE' }], pagination: { hasMore: false, nextCursor: null } };
  return {};
}

const ROLES = ['staff', 'viewer', 'auditor', 'admin'] as const;
type Role = (typeof ROLES)[number];
type Q = Promise<Record<string, string | string[] | undefined>>;
const q = (value: Record<string, string> = {}): Q => Promise.resolve(value);
const pp = (extra: Record<string, string> = {}) => Promise.resolve({ project: 'PRJ', ...extra });

interface RouteEntry {
  /** the page.tsx path relative to apps/web/src/app */
  file: string;
  /** one call of the page's default export */
  call: (page: (props: never) => unknown) => unknown;
  /** the Korean line is expected on this route when it is ON (the control) */
  carriesKorean: boolean;
  /** the page only redirects (to the project address or the chooser): it draws nothing */
  redirects?: boolean;
  /** the signed-in operator has two projects, so the page draws the project chooser instead of opening one */
  twoProjects?: boolean;
  /** the API answers no rows (an empty list), or the search finds nothing */
  emptyLists?: boolean;
  emptySearch?: boolean;
  /** API paths (prefixes) that fail with the dictionary's service-unavailable answer */
  fail?: string[];
}

const ROUTES: RouteEntry[] = [
  { file: 'page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q() }), carriesKorean: false },
  { file: 'home/page.tsx', call: (p) => (p as (a?: unknown) => unknown)({}), carriesKorean: true },
  { file: 'dashboard/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q() }), carriesKorean: true, twoProjects: true },
  { file: 'guide/page.tsx', call: (p) => (p as () => unknown)(), carriesKorean: true },
  { file: 'status/page.tsx', call: (p) => (p as () => unknown)(), carriesKorean: false },
  { file: 'search/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q() }), carriesKorean: true },
  { file: 'users/page.tsx', call: (p) => (p as () => unknown)(), carriesKorean: true },
  { file: 'settings/page.tsx', call: (p) => (p as () => unknown)(), carriesKorean: true },
  { file: 'settings/password/page.tsx', call: (p) => (p as () => unknown)(), carriesKorean: true },
  { file: 'partners/page.tsx', call: (p) => (p as () => unknown)(), carriesKorean: true },
  { file: 'makers/page.tsx', call: (p) => (p as () => unknown)(), carriesKorean: true },
  { file: 'projects/new/page.tsx', call: (p) => (p as () => unknown)(), carriesKorean: true },
  ...['approvals', 'deliveries', 'documents', 'evidence', 'maker-po', 'orders'].map((name) => (
    { file: `${name}/page.tsx`, call: (p: (props: never) => unknown) => (p as (a: unknown) => unknown)({ searchParams: q() }), carriesKorean: false, redirects: true }
  )),
  ...['approvals', 'deliveries', 'documents', 'evidence', 'history', 'maker-po', 'new', 'orders'].map((name) => (
    { file: `p/[project]/${name}/page.tsx`, call: (p: (props: never) => unknown) => (p as (a: unknown) => unknown)({ params: pp(), searchParams: q() }), carriesKorean: false }
  )),
  { file: 'p/[project]/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ params: pp(), searchParams: q() }), carriesKorean: false },
  { file: 'p/[project]/o/[order]/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ params: pp({ order: 'FSO-REG-1' }), searchParams: q() }), carriesKorean: false }
];

const APP_DIR = join(import.meta.dirname, '..', 'apps', 'web', 'src', 'app');
function pagesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return pagesUnder(full);
    return name === 'page.tsx' ? [relative(APP_DIR, full).split(sep).join('/')] : [];
  });
}

/** Real server rendering to the end: async server components and Suspense are awaited (renderToStaticMarkup cannot). */
function renderAll(node: ReactNode): Promise<string> {
  return new Promise((resolvePage, reject) => {
    const chunks: Buffer[] = [];
    const out = new PassThrough();
    out.on('data', (chunk: Buffer) => chunks.push(chunk));
    out.on('end', () => resolvePage(Buffer.concat(chunks).toString('utf8')));
    const stream = renderToPipeableStream(node, { onAllReady: () => stream.pipe(out), onError: reject, onShellError: reject });
  });
}

async function draw(entry: RouteEntry, role: Role, showKorean: boolean): Promise<string> {
  workspaceRef.value = WORKSPACE;
  return drawWith(entry, role, showKorean);
}

/** `draw` with the workspace the caller already set. */
async function drawWith(entry: RouteEntry, role: Role, showKorean: boolean): Promise<string> {
  session.user = { id: `user-${role}`, role, displayName: '合成担当', displayLanguage: showKorean ? 'ja-ko' : 'ja' };
  api.answer = answer;
  api.fail = entry.fail ?? [];
  state.twoProjects = entry.twoProjects === true;
  state.emptyLists = entry.emptyLists === true;
  state.emptySearch = entry.emptySearch === true;
  const module = await import(`../apps/web/src/app/${entry.file.replace(/\.tsx$/, '.js')}`);
  const node = (await entry.call(module.default)) as ReactNode;
  return (await renderAll(
    <RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean, lang: showKorean ? 'ja-ko' : 'ja' }}>{node}</RenderedContextProvider>
  )).replaceAll('<!-- -->', '');
}

beforeEach(() => {
  session.user = null;
  api.answer = answer;
  api.fail = [];
  state.twoProjects = false;
  state.emptyLists = false;
  state.emptySearch = false;
});

/** First Hangul run of `html` with 40 letters of context before it, or null. */
const hangulIn = (html: string): string | null => html.match(new RegExp(`.{0,40}${HANGUL.source}+.{0,20}`, 'u'))?.[0] ?? null;

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
/**
 * Hangul runs of the text nodes of `html` that are NOT inside an element whose own or inherited lang is ko
 * (a screen reader reads those as Japanese). Script/style are skipped; a page fragment without <html> counts as ja.
 */
function hangulOutsideKo(html: string): string[] {
  const found: string[] = [];
  const stack: Array<{ tag: string; lang: string | null }> = [];
  const effective = () => { for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i]!.lang) return stack[i]!.lang!; return 'ja'; };
  let skip: string | null = null;
  for (const token of html.matchAll(/<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)([^>]*)>|[^<]+/g)) {
    const [text, closing, tag, attrs] = token;
    if (tag) {
      const name = tag.toLowerCase();
      if (skip) { if (closing && name === skip) skip = null; continue; }
      if (closing) { while (stack.length > 0 && stack.pop()!.tag !== name) { /* unwind */ } continue; }
      if (name === 'script' || name === 'style') { skip = name; continue; }
      if (VOID.has(name) || /\/\s*$/.test(attrs ?? '')) continue;
      stack.push({ tag: name, lang: /\blang="([^"]*)"/.exec(attrs ?? '')?.[1]?.toLowerCase() ?? null });
    } else if (!skip && !text.startsWith('<!--') && HANGUL.test(text) && !effective().startsWith('ko')) {
      found.push(`[${stack.map((entry) => entry.tag).slice(-3).join('>')}] ${text.trim().slice(0, 40)}`);
    }
  }
  return found;
}

describe('P-7 registry: every page is listed', () => {
  it('lists every page.tsx under app/ exactly once, and nothing that no longer exists', () => {
    const listed = ROUTES.map((entry) => entry.file).sort();
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed).toEqual(pagesUnder(APP_DIR).sort());
  });
});

/** The frame every screen sits in, and the special screens (404, the error boundary, the session notices). */
interface FrameEntry { name: string; file?: string; node: () => Promise<ReactNode> | ReactNode; carriesKorean: boolean; fail?: string[]; anonymous?: boolean }
const FRAMES: FrameEntry[] = [
  { name: 'app/layout.tsx (header, menu, language link)', file: 'layout.tsx', node: async () => (await import('../apps/web/src/app/layout.js')).default({ children: <p>画面の本文</p> }), carriesKorean: true },
  { name: 'app/not-found.tsx', file: 'not-found.tsx', node: async () => (await import('../apps/web/src/app/not-found.js')).default(), carriesKorean: true },
  { name: 'app/p/[project]/not-found.tsx', file: 'p/[project]/not-found.tsx', node: async () => (await import('../apps/web/src/app/p/[project]/not-found.js')).default(), carriesKorean: true },
  { name: 'app/error.tsx', file: 'error.tsx', node: async () => { const E = (await import('../apps/web/src/app/error.js')).default; return <E error={Object.assign(new Error('x'), { digest: 'd1' })} reset={() => undefined} />; }, carriesKorean: false },
  // The project layout's branches: an open project, a code that is not (or not yours), a failed project list, and a lost session.
  ...([
    { branch: 'open project', code: 'PRJ', carriesKorean: false },
    { branch: 'unknown project code (ProjectNotFound)', code: 'NOPE', carriesKorean: false },
    { branch: 'failed project list (ProjectNotFound with the error)', code: 'PRJ', carriesKorean: false, fail: ['/api/projects'] },
    { branch: 'lost session (RouteGate)', code: 'PRJ', carriesKorean: false, anonymous: true }
  ] as const).map((variant) => (
    {
      name: `app/p/[project]/layout.tsx — ${variant.branch}`,
      file: 'p/[project]/layout.tsx',
      node: async () => (await import('../apps/web/src/app/p/[project]/layout.js')).default({ children: <p>案件の本文</p>, params: Promise.resolve({ project: variant.code }) }),
      carriesKorean: variant.carriesKorean,
      ...('fail' in variant ? { fail: [...variant.fail] } : {}),
      ...('anonymous' in variant ? { anonymous: true } : {})
    } satisfies FrameEntry
  )),
  ...(['login', 'expired', 'outage'] as const).map((kind) => (
    { name: `SessionNotice ${kind}`, node: async () => { const { SessionNotice } = await import('../apps/web/src/components/SessionNotice.js'); return <SessionNotice kind={kind} path="/dashboard" showKorean={false} />; }, carriesKorean: false }
  ))
];

describe('P-7 registry: the frame and the special screens, Korean line off', () => {
  it.each(FRAMES.map((frame) => [frame.name, frame] as const))('%s carries no Hangul for any role', async (_name, frame) => {
    for (const role of ROLES) {
      session.user = frame.anonymous ? null : { id: `user-${role}`, role, displayName: '合成担当', displayLanguage: 'ja' };
      api.answer = answer;
      api.fail = frame.fail ?? [];
      state.twoProjects = false;
      const html = (await renderAll(
        <RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean: false, lang: 'ja' }}>{await frame.node()}</RenderedContextProvider>
      )).replaceAll('<!-- -->', '');
      expect(html.length).toBeGreaterThan(0);
      expect(`${role}: ${hangulIn(html) ?? ''}`).toBe(`${role}: `);
    }
  });

  it.each(FRAMES.filter((frame) => frame.carriesKorean).map((frame) => [frame.name, frame] as const))('control: %s draws Korean for the representative when the line is on', async (_name, frame) => {
    session.user = { id: 'user-admin', role: 'admin', displayName: '合成代表', displayLanguage: 'ja-ko' };
    api.answer = answer;
    api.fail = frame.fail ?? [];
    const html = await renderAll(<RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean: true, lang: 'ja-ko' }}>{await frame.node()}</RenderedContextProvider>);
    expect(HANGUL.test(html)).toBe(true);
    // L-3: with the Korean line on, every Hangul letter sits inside an element that says lang="ko".
    expect(hangulOutsideKo(html)).toEqual([]);
  });
});

describe('P-7 registry: every layout / not-found / error / loading / template file under app/ is a frame in the list', () => {
  const SPECIAL = /^(layout|template|loading|not-found|error|global-error|default)\.tsx$/;
  const specialUnder = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return specialUnder(full);
    return SPECIAL.test(name) ? [relative(APP_DIR, full).split(sep).join('/')] : [];
  });
  it('the listed frame files are exactly the special files that exist (a new one fails until it is listed and drawn)', () => {
    const listed = [...new Set(FRAMES.flatMap((frame) => (frame.file ? [frame.file] : [])))].sort();
    expect(listed).toEqual(specialUnder(APP_DIR).sort());
  });
});

const ORDER_STATUSES = [...FILM_SUPPLY_ORDER_STATES, ...FILM_SUPPLY_ORDER_EXCEPTION_STATES];

describe('P-7 registry: the order screen, every state of the order (the step panel changes with it)', () => {
  const ORDER_ENTRY = ROUTES.find((route) => route.file === 'p/[project]/o/[order]/page.tsx')!;
  for (const status of ORDER_STATUSES) {
    it.each(ROLES)(`order in ${status} as %s: the order is drawn and carries no Hangul with the Korean line off`, async (role) => {
      const order = { ...ORDER, status, lastNormalStatus: status };
      workspaceRef.value = { ...WORKSPACE, filmOrders: [order], filmOrderPage: [order] };
      const html = await drawWith(ORDER_ENTRY, role, false);
      // The viewer is refused the order screen by role (H10): the refusal notice is what is scanned for that role.
      if (role === 'viewer') expect(html.length).toBeGreaterThan(0);
      else expect(html).toContain('FSO-REG-1');
      expect(hangulIn(html)).toBeNull();
    });
  }
});

describe('P-7 registry: the Korean line OFF carries no Hangul (real DOM, every role)', () => {
  for (const entry of ROUTES) {
    it.each(ROLES)(`${entry.file} as %s: no Hangul in the text or in any attribute`, async (role) => {
      const html = await draw(entry, role, false);
      if (!entry.redirects) expect(html.length).toBeGreaterThan(0);
      expect(hangulIn(html)).toBeNull();
    });
  }
});

/** The states a page draws only after something happened: nothing found, a failed read, an empty list, a bad request. */
const VARIANTS: Array<{ name: string; entry: RouteEntry }> = [
  { name: '/search: a search that finds nothing', entry: { file: 'search/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q({ q: 'NO-SUCH-ORDER' }) }), carriesKorean: true, emptySearch: true } },
  { name: '/search: the page after the last one (cursor, nothing left)', entry: { file: 'search/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q({ cursor: 'abc_-123' }) }), carriesKorean: true, emptySearch: true } },
  { name: '/search: an unusable cursor', entry: { file: 'search/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q({ cursor: '!!bad!!' }) }), carriesKorean: true } },
  { name: '/search: a query that is too long', entry: { file: 'search/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q({ q: 'x'.repeat(300) }) }), carriesKorean: true } },
  { name: '/search: the search read fails', entry: { file: 'search/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q({ q: 'PRJ' }) }), carriesKorean: true, fail: ['/api/order-search'] } },
  { name: '/search: a status filter with results', entry: { file: 'search/page.tsx', call: (p) => (p as (a: unknown) => unknown)({ searchParams: q({ q: 'FSO', status: 'DRAFT' }) }), carriesKorean: true } },
  ...ROUTES.filter((route) => !route.redirects).flatMap((route) => [
    { name: `${route.file}: every read fails (the dictionary's unavailable answer)`, entry: { ...route, fail: ['/api/'], carriesKorean: false } },
    { name: `${route.file}: every list is empty`, entry: { ...route, emptyLists: true, carriesKorean: false } }
  ])
];

describe('P-7 registry: states after something happened (zero results, failed reads, empty lists), Korean line off', () => {
  for (const variant of VARIANTS) {
    it.each(ROLES)(`${variant.name} as %s: no Hangul`, async (role) => {
      const html = await draw(variant.entry, role, false);
      expect(hangulIn(html)).toBeNull();
    });
  }

  it('the zero-result search says so in Japanese (the state is really drawn)', async () => {
    const html = await draw(VARIANTS[0]!.entry, 'staff', false);
    expect(html).toContain('条件に合う発注はありません');
  });

  it('a failed read draws the dictionary Japanese text, not an empty screen', async () => {
    const html = await draw(VARIANTS[4]!.entry, 'staff', false);
    expect(html).toContain(webErrorText('SERVICE_UNAVAILABLE').message);
  });
});

describe('P-7 registry: control — the Korean line ON draws the Korean (the scan is not vacuous)', () => {
  for (const entry of ROUTES.filter((route) => route.carriesKorean)) {
    it(`${entry.file} as admin: Hangul is drawn when the Korean line is on`, async () => {
      const html = await draw(entry, 'admin', true);
      expect(HANGUL.test(html)).toBe(true);
    });
  }
});

describe('P-7 registry: the language choices on /settings read whole in both modes', () => {
  const SETTINGS = ROUTES.find((route) => route.file === 'settings/page.tsx')!;
  const labelsOf = (html: string) => [...html.matchAll(/<input[^>]*name="language"[^>]*\/>(.*?)<\/label>/g)].map((match) => match[1]!);

  it.each(['staff', 'viewer', 'auditor', 'admin'] as const)('a Japanese-only %s reads the three choices in Japanese, whole (no gap where the Korean was)', async (role) => {
    expect(labelsOf(await draw(SETTINGS, role, false))).toEqual(['日本語', '日本語＋韓国語（併記）', '韓国語（用語は日本語を併記）']);
  });

  it('with the Korean line on, the choices carry the Korean name, each Korean run in its own lang="ko" span', async () => {
    expect(labelsOf(await draw(SETTINGS, 'admin', true))).toEqual([
      '日本語',
      '日本語＋<span class="p1-radio-ko" lang="ko">한국어</span>（併記）',
      '<span class="p1-radio-ko" lang="ko">한국어</span>（用語は日本語を併記）'
    ]);
  });
});

describe('P-7 registry: L-3 — with the Korean line on, every Hangul letter is inside lang="ko" (every page, admin)', () => {
  for (const entry of ROUTES.filter((route) => !route.redirects)) {
    it(`${entry.file}: no Hangul read as Japanese (none in <option>, none in a bare label)`, async () => {
      expect(hangulOutsideKo(await draw(entry, 'admin', true))).toEqual([]);
    });
  }
  for (const variant of VARIANTS.slice(0, 6)) {
    it(`${variant.name}: no Hangul read as Japanese`, async () => {
      expect(hangulOutsideKo(await draw(variant.entry, 'admin', true))).toEqual([]);
    });
  }
  it('the scanner itself: finds Hangul in an <option> and in a bare text, accepts it inside lang="ko" and under an html lang="ko"', () => {
    expect(hangulOutsideKo('<select><option>担当者（담당자）</option></select>')).toHaveLength(1);
    expect(hangulOutsideKo('<label>日本語＋한국어</label>')).toHaveLength(1);
    expect(hangulOutsideKo('<label>日本語＋<span lang="ko">한국어</span></label><script>한국어</script>')).toEqual([]);
    expect(hangulOutsideKo('<html lang="ko"><body><p>한국어 <b>안녕</b></p></body></html>')).toEqual([]);
    expect(hangulOutsideKo('<p><input value="x"/>한국어</p>')).toHaveLength(1);
  });
});

describe('P-7 registry: source rule — no fixed Korean span outside the shared gloss', () => {
  const SRC = join(import.meta.dirname, '..', 'apps', 'web', 'src');
  const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.tsx$/.test(name) ? [full] : [];
  });
  // Files that draw a lang="ko" element on their own, each behind its own showKorean / lang check (read in the file).
  const OWN_GATE = new Set([
    'components/RenderedContext.tsx', 'components/Bilingual.tsx', 'components/ConfirmDialog.tsx', 'components/NavLinks.tsx',
    'components/form-feedback.tsx', 'components/ApprovalCard.tsx', 'components/SessionNotice.tsx', 'app/guide/page.tsx', 'app/layout.tsx'
  ]);
  it('a lang="ko" element is written only in a file that gates it itself', () => {
    const offenders = sources(SRC)
      .map((file) => relative(SRC, file).split(sep).join('/'))
      .filter((file) => !OWN_GATE.has(file))
      .filter((file) => /lang="ko"/.test(readFileSync(join(SRC, file), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
