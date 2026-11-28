import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * p7/proj (base cc39e63): 案件の登録 on the web. Pure and render checks with no network and no database:
 * the shape check of a submit, the menu / guide / chooser entries, the screen's three choice lists and
 * its empty / error states, the notice after the registration. The tests that need the API to answer
 * (the real validation, roles, the stored row, the audit row) are tests/web-p7-proj-real.test.tsx.
 */
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  usePathname: () => '/projects/new',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const lib = await import('../apps/web/src/lib/project-create.js');
const nav = await import('../apps/web/src/lib/navigation.js');
const { ProjectCreateNotice, ProjectCreateScreen, ProjectCreatedNotice } = await import('../apps/web/src/components/ProjectCreate.js');
const { ProjectChooser } = await import('../apps/web/src/components/ProjectChooser.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');

const A = '0193a000-0000-7000-8000-000000000001';
const B = '0193a000-0000-7000-8000-000000000002';
const C = '0193a000-0000-7000-8000-000000000003';
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const html = (node: React.ReactNode, showKorean = false) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: '', showKorean }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(entries)) data.set(k, v);
  return data;
}
const GOOD = { code: 'PRJ-2026-001', name: '合成案件', endCustomerAccountId: A, sevenAccountId: B, makerAccountId: C };

describe('checkProjectInput', () => {
  it('accepts a complete submit and trims the name (the code is checked as typed, like the API: p7/polish D23)', () => {
    const r = lib.checkProjectInput(form({ ...GOOD, name: ' 合成案件 ' }));
    expect(r).toEqual({ ok: true, input: GOOD });
    expect(lib.checkProjectInput(form({ ...GOOD, code: '  PRJ-2026-001 ' }))).toMatchObject({ ok: false, message: lib.PROJECT_CODE_INVALID_MESSAGE });
  });
  it.each([
    ['empty code', { code: '' }, '案件コードを入力してください。'],
    ['space inside the code', { code: 'PRJ 1' }, lib.PROJECT_CODE_INVALID_MESSAGE],
    ['slash in the code', { code: 'PRJ/1' }, lib.PROJECT_CODE_INVALID_MESSAGE],
    ['dot-dot code', { code: '..' }, lib.PROJECT_CODE_INVALID_MESSAGE],
    ['a 65-character code', { code: 'A'.repeat(65) }, lib.PROJECT_CODE_INVALID_MESSAGE],
    ['empty name', { name: '   ' }, '案件名を入力してください。'],
    ['a 201-character name', { name: '名'.repeat(201) }, lib.PROJECT_NAME_INVALID_MESSAGE],
    ['no customer', { endCustomerAccountId: '' }, '顧客を選択してください。'],
    ['no seven', { sevenAccountId: '' }, 'セブン化学を選択してください。'],
    ['no maker', { makerAccountId: '' }, 'メーカーを選択してください。'],
    ['an account id that is no uuid', { makerAccountId: 'maker-1' }, '取引先を読み取れませんでした。画面を再読み込みして選び直してください。']
  ])('refuses %s without asking the API', (_label, patch, message) => {
    const r = lib.checkProjectInput(form({ ...GOOD, ...patch }));
    expect(r).toMatchObject({ ok: false, message });
  });
  it('takes a 64-character code and a 200-character name, and a Japanese code', () => {
    expect(lib.checkProjectInput(form({ ...GOOD, code: 'A'.repeat(64), name: '名'.repeat(200) })).ok).toBe(true);
    expect(lib.checkProjectInput(form({ ...GOOD, code: '案件_01.a-b' })).ok).toBe(true);
  });
  it('createdProjectCodeOf reads a route code only', () => {
    expect(lib.createdProjectCodeOf({ code: 'PRJ-1' })).toBe('PRJ-1');
    expect(lib.createdProjectCodeOf({ code: 'a b' })).toBeNull();
    expect(lib.createdProjectCodeOf(null)).toBeNull();
  });
});

describe('the entries to the screen', () => {
  it('the menu shows 案件の登録 to the representative only', () => {
    expect(nav.navHrefsForRole('admin')).toContain('/projects/new');
    for (const role of ['staff', 'viewer', 'auditor', null, 'unknown']) expect(nav.navHrefsForRole(role)).not.toContain('/projects/new');
    expect(nav.screenGuideFor('/projects/new')?.phase).toBe('設定');
  });
  const choose = { kind: 'choose' as const, projects: [{ id: 'p1', code: 'PRJ-1', name: '案件A', status: 'ACTIVE' }] };
  const none = { kind: 'none' as const };
  it('the dashboard offers 登録 to the representative only, with 44px-class link', () => {
    for (const selection of [choose, none]) {
      expect(html(<ProjectChooser selection={selection} role="admin" />)).toContain('href="/projects/new"');
      for (const role of ['staff', 'viewer', 'auditor']) expect(html(<ProjectChooser selection={selection} role={role} />)).not.toContain('/projects/new');
    }
    expect(html(<ProjectChooser selection={none} role="admin" />)).toContain('p7-open-create');
    expect(html(<ProjectChooser selection={none} role="admin" />)).not.toContain('初期データ登録');
  });
});

describe('ProjectCreateScreen', () => {
  const ok = { kind: 'ok' as const, choices: {
    customers: [{ value: A, label: '合成顧客（C-1）' }], sevens: [{ value: B, label: '合成セブン' }], makers: [{ value: C, label: '合成メーカー' }]
  } };
  it('draws the code, name and three required selects with the stated labels', () => {
    const out = html(<ProjectCreateScreen read={ok} />);
    expect(out).toContain('name="code"');
    expect(out).toContain('name="name"');
    for (const [name, id] of [['endCustomerAccountId', A], ['sevenAccountId', B], ['makerAccountId', C]] as const) {
      expect(out).toMatch(new RegExp(`<select[^>]*name="${name}"[^>]*required`));
      expect(out).toContain(`<option value="${id}">`);
    }
    expect(out).toContain('案件を登録する');
    expect(HANGUL.test(out)).toBe(false);
  });
  it('a list with no account of a kind says where to prepare it, and draws no form', () => {
    const out = html(<ProjectCreateScreen read={{ kind: 'ok', choices: { ...ok.choices, makers: [] } }} />);
    expect(out).toContain('選べるメーカーがありません');
    expect(out).toContain('href="/makers"');
    expect(out).not.toContain('name="code"');
    const noCustomer = html(<ProjectCreateScreen read={{ kind: 'ok', choices: { ...ok.choices, customers: [] } }} />);
    expect(noCustomer).toContain('href="/partners"');
  });
  it('a failed read is an alert with no form; a forbidden read is the notice', () => {
    const failed = html(<ProjectCreateScreen read={{ kind: 'error', error: '取引先の一覧を取得できませんでした' }} />);
    expect(failed).toContain('role="alert"');
    expect(failed).not.toContain('name="code"');
    const forbidden = html(<ProjectCreateScreen read={{ kind: 'forbidden' }} />);
    expect(forbidden).toContain(lib.PROJECT_CREATE_ONLY_NOTICE);
    expect(forbidden).not.toContain('<form');
  });
  it('the Korean gloss only when the Korean mode is on', () => {
    expect(HANGUL.test(html(<ProjectCreateNotice />))).toBe(false);
    expect(HANGUL.test(html(<ProjectCreateNotice />, true))).toBe(true);
  });
  it('the notice after the registration names the code and links to the assignment panel', () => {
    const out = html(<ProjectCreatedNotice code="PRJ-9" />);
    expect(out).toContain('PRJ-9');
    expect(out).toContain('href="#project-assignments-title"');
    expect(out).toContain('data-project-created="PRJ-9"');
    expect(out).toContain('id="project-created-status"');
    expect(out).toContain('tabindex="-1"');
  });
  it('only the assignment panel reached from the created notice gets the 44px select', () => {
    const css = readFileSync(path.join(process.cwd(), 'apps/web/src/app/p7-proj.css'), 'utf8');
    expect(css).toMatch(/\.p7-proj-created \+ div select\s*\{[^}]*min-height:\s*44px\s*!important/);
    expect(css).toMatch(/\.p7-proj-created \+ div select\s*\{[^}]*font-size:\s*16px\s*!important/);
    expect(css).not.toMatch(/(^|\n)select\s*\{[^}]*min-height:\s*44px/);
  });
});
