import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

const guidePath = vi.hoisted(() => ({ current: '/dashboard' }));
vi.mock('next/navigation', () => ({ usePathname: () => guidePath.current }));

const { screenGuideFor, SCREEN_GUIDES } = await import('../apps/web/src/lib/navigation.js');
const { ScreenGuideLine } = await import('../apps/web/src/components/ScreenGuide.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');

function render(path: string, role: string, showKorean = true): string {
  guidePath.current = path;
  return renderToStaticMarkup(createElement(RenderedContextProvider, { value: { projectId: '', showKorean } }, createElement(ScreenGuideLine, { role })));
}

/**
 * p7/polish D27 (lows N-3): the Korean guide lines of the read-only roles were only
 * tested on /orders, so changing the /deliveries, /maker-po or dashboard Korean
 * text passed every test. The Korean of each read-only guide is pinned here, and
 * three screens are rendered (lang="ko").
 */
const VIEWER_KO_TAIL = '행은 표시만입니다. 발주 화면은 열람 권한으로 열 수 없습니다.';
const AUDITOR_KO_TAIL = '발주 화면은 열 수 있지만 감사를 위해 기록·변경은 할 수 없습니다.';
// fix 1 (review L-2): the dashboard lines name the headings the screen draws (Japanese only, quoted in the Korean line).
const DASHBOARD_JA_HEAD = '「止まっている発注」と「進行中の作業（誰が何をするか）」で状況を見ます。';
const DASHBOARD_KO_HEAD = '「止まっている発注」(멈춰 있는 발주)와 「進行中の作業（誰が何をするか）」(진행 중인 작업)에서 상황을 봅니다.';
const EXPECTED_KO: Array<[string, 'viewer' | 'auditor', string]> = [
  ['/dashboard', 'viewer', `${DASHBOARD_KO_HEAD} ${VIEWER_KO_TAIL}`],
  ['/orders', 'viewer', `필름 발주와 세븐화학 발주서 목록입니다. ${VIEWER_KO_TAIL}`],
  ['/documents', 'viewer', `이 안건의 문서(발주서·교정본·각종 증빙) 목록입니다. ${VIEWER_KO_TAIL}`],
  ['/approvals', 'viewer', `디자인별 고객·세븐화학 승인 상태와 기록 목록입니다. ${VIEWER_KO_TAIL}`],
  ['/maker-po', 'viewer', `제조사 발주서 작성·대표 승인·발송·제조사 접수 확인 상태와 이력 목록입니다. ${VIEWER_KO_TAIL}`],
  ['/deliveries', 'viewer', `납품과 수수료 준비 상태 목록입니다. ${VIEWER_KO_TAIL}`],
  ['/dashboard', 'auditor', `${DASHBOARD_KO_HEAD} ${AUDITOR_KO_TAIL}`],
  ['/orders', 'auditor', `필름 발주와 세븐화학 발주서 목록입니다. ${AUDITOR_KO_TAIL}`],
  ['/documents', 'auditor', `이 안건의 문서(발주서·교정본·각종 증빙) 목록입니다. ${AUDITOR_KO_TAIL}`],
  ['/approvals', 'auditor', `디자인별 고객·세븐화학 승인 상태와 기록 목록입니다. ${AUDITOR_KO_TAIL}`],
  ['/maker-po', 'auditor', `제조사 발주서 작성·대표 승인·발송·제조사 접수 확인 상태와 이력 목록입니다. ${AUDITOR_KO_TAIL}`],
  ['/deliveries', 'auditor', `납품과 수수료 준비 상태 목록입니다. ${AUDITOR_KO_TAIL}`]
];

describe('D27 (N-3): the Korean of every read-only guide line', () => {
  it.each(EXPECTED_KO)('%s as %s has its exact Korean gloss', (path, role, ko) => {
    expect(screenGuideFor(path, role)?.doHereKo).toBe(ko);
  });

  it.each([
    ['/p/PRJ-1/deliveries', 'viewer', `납품과 수수료 준비 상태 목록입니다. ${VIEWER_KO_TAIL}`],
    ['/p/PRJ-1/maker-po', 'auditor', `제조사 발주서 작성·대표 승인·발송·제조사 접수 확인 상태와 이력 목록입니다. ${AUDITOR_KO_TAIL}`],
    ['/p/PRJ-1', 'viewer', `${DASHBOARD_KO_HEAD} ${VIEWER_KO_TAIL}`] // fix 2 N-a: the project dashboard; /dashboard alone is the picker
  ])('renders %s for %s with the Korean gloss in lang="ko", and without it in Japanese-only mode', (path, role, ko) => {
    const html = render(path, role);
    expect(html).toContain(`<span class="p1-ko" lang="ko">${ko}</span>`);
    expect(render(path, role, false)).not.toContain('lang="ko"');
  });
});

describe('D28 (lows N-2): the auditor dashboard guide', () => {
  it('no longer tells the auditor to carry out 「いま自分がやること」', () => {
    const auditor = screenGuideFor('/dashboard', 'auditor');
    expect(auditor?.doHere).toBe(`${DASHBOARD_JA_HEAD}発注の画面は開けますが、監査のため記録・変更はできません。`);
    expect(auditor?.doHere).not.toContain('進めます');
    expect(auditor?.doHere).not.toContain('いま自分がやること');
  });

  it('keeps the operators and the viewer as they were', () => {
    for (const role of ['admin', 'staff'] as const) expect(screenGuideFor('/dashboard', role)).toEqual(SCREEN_GUIDES['/dashboard']);
    expect(screenGuideFor('/dashboard', 'viewer')?.doHere).toBe(`${DASHBOARD_JA_HEAD}行は表示だけです。発注の画面は閲覧権限では開けません。`);
  });

  it('renders the auditor dashboard line in Japanese and Korean', () => {
    const html = render('/p/PRJ-1', 'auditor');
    expect(html).toContain('監査のため記録・変更はできません');
    expect(html).toContain(`<span class="p1-ko" lang="ko">${DASHBOARD_KO_HEAD} ${AUDITOR_KO_TAIL}</span>`);
  });
});
