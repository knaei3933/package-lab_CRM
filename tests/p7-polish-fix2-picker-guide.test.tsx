import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 2, review N-a: with two or more projects, /dashboard is the project
 * picker (「作業する案件を選んでください」), yet its guide line was the project
 * dashboard's: 「いま自分がやること」 (admin, staff) or 「止まっている発注」「進行中の作業…」
 * (viewer, auditor) — headings that screen does not have. The picker now has its own
 * line, naming what it shows; the project dashboard /p/{code} keeps its lines, and the
 * headings themselves (lib/dashboard.ts) are not changed.
 */
const route = vi.hoisted(() => ({ pathname: '/dashboard' }));
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  usePathname: () => route.pathname,
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 1000,
  callApi: async () => ({ ok: false, status: 500 }),
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => null,
  loadSession: async () => ({ kind: 'anonymous' })
}));

const { ScreenGuideLine } = await import('../apps/web/src/components/ScreenGuide.js');
const { ProjectChooser } = await import('../apps/web/src/components/ProjectChooser.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const { screenGuideFor } = await import('../apps/web/src/lib/navigation.js');

const ROLES = ['admin', 'staff', 'viewer', 'auditor'] as const;
const html = (node: ReactNode, showKorean: boolean) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: '', showKorean }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');
const text = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
/** The 「…」 the guide line quotes, the outermost pair (a quote may hold （…）). */
const quotes = (line: string) => [...line.matchAll(/「([^「」]+)」/g)].map((match) => match[1]!);
const guideText = (pathname: string, role: string, showKorean: boolean) => {
  route.pathname = pathname;
  const markup = html(<ScreenGuideLine role={role} />, showKorean);
  return [...markup.matchAll(/<p class="screen-guide-text">([\s\S]*?)<\/p>/g)].map((match) => text(match[1]!)).join(' ');
};
const projects = [
  { id: 'p-1', code: 'PL-ACT', name: '合成案件', status: 'ACTIVE' },
  { id: 'p-2', code: 'PL-ACT2', name: '合成案件2', status: 'ACTIVE' }
];
const chooser = (role: string, kind: 'choose' | 'none') => text(html(
  <ProjectChooser selection={(kind === 'choose' ? { kind, projects } : { kind }) as never} role={role} />,
  false
));

describe('N-a: the project picker /dashboard has its own guide line, naming what it shows', () => {
  for (const role of ROLES) {
    it(`${role}: every 「…」 of the picker's line (ja and the Korean gloss) is on the picker screen`, () => {
      const screen = chooser(role, 'choose');
      for (const showKorean of [false, true]) {
        const line = guideText('/dashboard', role, showKorean);
        expect(line).toContain('「作業する案件を選んでください」の一覧から、案件を押して開きます。');
        if (showKorean) expect(line).toContain('「作業する案件を選んでください」(작업할 안건을 선택하세요) 목록에서 안건을 눌러 엽니다.');
        const quoted = quotes(line);
        expect(quoted.length).toBeGreaterThanOrEqual(showKorean ? 4 : 2);
        expect(quoted.filter((quote) => !screen.includes(quote) && quote !== '次にやること')).toEqual([]);
        // the project dashboard's headings are not named on the picker
        for (const heading of ['いま自分がやること', '止まっている発注', '進行中の作業（誰が何をするか）']) expect(line).not.toContain(heading);
      }
    });
  }

  it('no project to open (same address): the 「次にやること」 the line points to is on that screen', () => {
    for (const role of ROLES) {
      expect(guideText('/dashboard', role, false)).toContain('開ける案件がないときは、画面の「次にやること」に従います。');
      expect(chooser(role, 'none')).toContain('次にやること');
    }
  });

  it('the project dashboard /p/{code} keeps its own line for every role (unchanged)', () => {
    for (const role of ROLES) {
      for (const showKorean of [false, true]) {
        const own = screenGuideFor('/dashboard', role)!;
        const line = guideText('/p/PL-ACT', role, showKorean);
        expect(line.trim()).toBe(`この画面でやること ${own.doHere}${showKorean && own.doHereKo ? ` ${own.doHereKo}` : ''}`);
      }
    }
    expect(screenGuideFor('/dashboard', 'admin')!.doHere).toContain('「いま自分がやること」');
    expect(screenGuideFor('/dashboard', 'viewer')!.doHere).toContain('「止まっている発注」と「進行中の作業（誰が何をするか）」');
  });
});
