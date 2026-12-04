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
const api = vi.hoisted(() => ({ answer: null as null | ((path: string) => unknown) }));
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

const state = { twoProjects: false };
function answer(path: string): unknown {
  if (path.startsWith('/api/projects')) return { projects: state.twoProjects ? [PROJECT, { ...PROJECT, id: `${PROJECT_ID}-2`, code: 'PRJ2', name: '合成案件その二' }] : [PROJECT] };
  if (path.startsWith('/api/status-labels')) return { filmSupplyOrderStates: STATES, makerPurchaseOrderStatuses: [], commissionReadinessStates: [], fillingDeliveryConfirmationStates: [], approvalOrganizations: [] };
  if (path.startsWith('/api/partner-accounts')) return { accounts: ACCOUNTS, history: [] };
  if (path.startsWith('/api/users')) return { users: USERS };
  if (path.startsWith('/api/maker-accounts')) return { accounts: MAKERS, makers: MAKERS };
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
  /** roles that cannot open the route (answered by notFound / a refusal) — still scanned */
  /** the page only redirects (to the project address or the chooser): it draws nothing */
  redirects?: boolean;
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
  ...['approvals', 'deliveries', 'documents', 'evidence', 'maker-po', 'new', 'orders'].map((name) => (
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
  state.twoProjects = entry.twoProjects === true;
  const module = await import(`../apps/web/src/app/${entry.file.replace(/\.tsx$/, '.js')}`);
  const node = (await entry.call(module.default)) as ReactNode;
  return (await renderAll(
    <RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean, lang: showKorean ? 'ja-ko' : 'ja' }}>{node}</RenderedContextProvider>
  )).replaceAll('<!-- -->', '');
}

beforeEach(() => {
  session.user = null;
  api.answer = answer;
});

describe('P-7 registry: every page is listed', () => {
  it('lists every page.tsx under app/ exactly once, and nothing that no longer exists', () => {
    const listed = ROUTES.map((entry) => entry.file).sort();
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed).toEqual(pagesUnder(APP_DIR).sort());
  });
});

/** The frame every screen sits in, and the special screens (404, the error boundary, the session notices). */
interface FrameEntry { name: string; node: () => Promise<ReactNode> | ReactNode; carriesKorean: boolean }
const FRAMES: FrameEntry[] = [
  { name: 'app/layout.tsx (header, menu, language link)', node: async () => (await import('../apps/web/src/app/layout.js')).default({ children: <p>画面の本文</p> }), carriesKorean: true },
  { name: 'app/not-found.tsx', node: async () => (await import('../apps/web/src/app/not-found.js')).default(), carriesKorean: true },
  { name: 'app/p/[project]/not-found.tsx', node: async () => (await import('../apps/web/src/app/p/[project]/not-found.js')).default(), carriesKorean: true },
  { name: 'app/error.tsx', node: async () => { const E = (await import('../apps/web/src/app/error.js')).default; return <E error={Object.assign(new Error('x'), { digest: 'd1' })} reset={() => undefined} />; }, carriesKorean: false },
  ...(['login', 'expired', 'outage'] as const).map((kind) => (
    { name: `SessionNotice ${kind}`, node: async () => { const { SessionNotice } = await import('../apps/web/src/components/SessionNotice.js'); return <SessionNotice kind={kind} path="/dashboard" showKorean={false} />; }, carriesKorean: false }
  ))
];

describe('P-7 registry: the frame and the special screens, Korean line off', () => {
  it.each(FRAMES.map((frame) => [frame.name, frame] as const))('%s carries no Hangul for any role', async (_name, frame) => {
    for (const role of ROLES) {
      session.user = { id: `user-${role}`, role, displayName: '合成担当', displayLanguage: 'ja' };
      api.answer = answer;
      state.twoProjects = false;
      const html = (await renderAll(
        <RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean: false, lang: 'ja' }}>{await frame.node()}</RenderedContextProvider>
      )).replaceAll('<!-- -->', '');
      expect(html.length).toBeGreaterThan(0);
      expect(`${role}: ${html.match(new RegExp(`.{0,40}${HANGUL.source}+.{0,20}`, 'u'))?.[0] ?? ''}`).toBe(`${role}: `);
    }
  });

  it.each(FRAMES.filter((frame) => frame.carriesKorean).map((frame) => [frame.name, frame] as const))('control: %s draws Korean for the representative when the line is on', async (_name, frame) => {
    session.user = { id: 'user-admin', role: 'admin', displayName: '合成代表', displayLanguage: 'ja-ko' };
    api.answer = answer;
    const html = await renderAll(<RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean: true, lang: 'ja-ko' }}>{await frame.node()}</RenderedContextProvider>);
    expect(HANGUL.test(html)).toBe(true);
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
      expect(html.match(new RegExp(`.{0,40}${HANGUL.source}+.{0,20}`, 'u'))?.[0] ?? null).toBeNull();
    });
  }
});

describe('P-7 registry: the Korean line OFF carries no Hangul (real DOM, every role)', () => {
  for (const entry of ROUTES) {
    it.each(ROLES)(`${entry.file} as %s: no Hangul in the text or in any attribute`, async (role) => {
      const html = await draw(entry, role, false);
      if (!entry.redirects) expect(html.length).toBeGreaterThan(0);
      const found = html.match(new RegExp(`.{0,40}${HANGUL.source}+.{0,20}`, 'u'));
      expect(found?.[0] ?? null).toBeNull();
    });
  }
});

describe('P-7 registry: control — the Korean line ON draws the Korean (the scan is not vacuous)', () => {
  for (const entry of ROUTES.filter((route) => route.carriesKorean)) {
    it(`${entry.file} as admin: Hangul is drawn when the Korean line is on`, async () => {
      const html = await draw(entry, 'admin', true);
      expect(HANGUL.test(html)).toBe(true);
    });
  }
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
