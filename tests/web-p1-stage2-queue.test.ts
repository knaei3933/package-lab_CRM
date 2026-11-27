import { beforeEach, describe, expect, it, vi } from 'vitest';

/** P1 R25: the representative queue — server rows (contract §3), the web replay fallback. */
const callApi = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => null,
  callApi: (...args: unknown[]) => callApi(...args)
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));

const queue = await import('../apps/web/src/lib/representative-queue.js');
const { taskFromServerItem, loadServerRepresentativeQueue, loadRepresentativeQueue, representativeTasks, REPRESENTATIVE_WORK, QUEUE_KIND_STEP, REPRESENTATIVE_QUEUE_PROJECT_LIMIT, REPRESENTATIVE_QUEUE_KIND_LIMIT, queueCapNote, parseInstant, compareInstantThenId } = queue;

const item = (over: Record<string, unknown> = {}) => ({
  key: 'k', kind: 'maker_po_ceo_approval', label: '代表承認',
  project: { id: 'p1', code: 'PRS-A', name: '案件A' },
  order: { id: 'o1', code: 'FSO-1', status: 'MAKER_PO_READY' },
  makerPurchaseOrder: { id: 'mpo-1', amounts: { currency: 'JPY', totalAmount: '312000', display: '¥312,000' } },
  waitingSince: '2026-11-20T01:00:00Z',
  requestedBy: { id: 'u', displayName: '佐藤' },
  deepLink: { step: 'approval_card', projectCode: 'PRS-A', orderCode: 'FSO-1' },
  ...over
});
const ok = (data: unknown) => ({ ok: true, status: 200, data, error: null, code: null });
const fail = (status: number, code: string | null, error = '失敗') => ({ ok: false, status, data: code ? { code } : null, error, code });

beforeEach(() => { callApi.mockReset(); });

describe('QUEUE_KIND_STEP / REPRESENTATIVE_WORK', () => {
  it('maps each kind to its order step', () => {
    expect(QUEUE_KIND_STEP).toMatchObject({
      approval_evidence_verification: 6, maker_po_creation: 7, maker_po_ceo_approval: 8,
      // p4/web3 (c): a 未定 row opens the order's 支払条件 (deepLink.step payment_terms), not step 7.
      send_verification: 9, maker_po_final_acceptance: 10, payment_terms_undetermined: null,
      hold_release: null, cancellation_review: null, cancellation_acknowledgement: null
    });
  });
  it('lists DUAL_APPROVED as representative work (a 校了 order waits for the maker paper)', () => {
    expect(REPRESENTATIVE_WORK.DUAL_APPROVED).toBeTruthy();
    expect(Object.keys(REPRESENTATIVE_WORK)).toEqual(expect.arrayContaining(['DUAL_APPROVED', 'MAKER_PO_READY', 'MAKER_PO_SENT_MANUALLY', 'ON_HOLD', 'CANCELLATION_REVIEW']));
  });
});

describe('taskFromServerItem', () => {
  it('maps a ceo-approval row with step 8, amount, requester and waiting time', () => {
    expect(taskFromServerItem(item())).toEqual({
      projectId: 'p1', projectCode: 'PRS-A', orderId: 'o1', projectLabel: 'PRS-A（案件A）', orderCode: 'FSO-1',
      status: 'MAKER_PO_READY', work: '代表承認', kind: 'maker_po_ceo_approval', step: 8, amount: '¥312,000',
      waitingSince: '2026-11-20T01:00:00Z', requestedBy: '佐藤', blockedReason: null,
      requestedDeliveryDate: null, plannedDeliveryDate: null, organization: null, designKey: null, evidence: null, warnings: []
    });
  });

  it.each(Object.entries({ approval_evidence_verification: 6, maker_po_creation: 7, send_verification: 9, maker_po_final_acceptance: 10, hold_release: null, cancellation_review: null }))('kind %s opens step %s', (kind, step) => {
    expect(taskFromServerItem(item({ kind }))!.step).toBe(step);
  });

  it('has step null for an unknown kind', () => {
    expect(taskFromServerItem(item({ kind: 'something_new' }))!.step).toBeNull();
    expect(taskFromServerItem(item({ kind: undefined }))!.kind).toBe('unknown');
  });

  it('formats the amount when no display text is given', () => {
    const task = taskFromServerItem(item({ makerPurchaseOrder: { amounts: { currency: 'JPY', totalAmount: '480000' } } }))!;
    expect(task.amount).toMatch(/^[¥￥]480,000$/);
  });

  it('has no amount for a row without a paper', () => {
    expect(taskFromServerItem(item({ makerPurchaseOrder: undefined }))!.amount).toBeNull();
  });

  it('takes the codes from deepLink when project/order lack them', () => {
    const task = taskFromServerItem(item({ project: { id: 'p1' }, order: { id: 'o1' }, deepLink: { projectCode: 'DL-P', orderCode: 'DL-O' } }))!;
    expect(task).toMatchObject({ projectCode: 'DL-P', orderCode: 'DL-O', projectLabel: 'DL-P' });
  });

  it.each([
    ['no project code', { project: { id: 'p' }, deepLink: { orderCode: 'O' } }],
    ['no order code', { order: { id: 'o' }, deepLink: { projectCode: 'P' } }],
    ['neither', { project: {}, order: {}, deepLink: {} }]
  ])('returns null for a row with %s', (_name, over) => {
    expect(taskFromServerItem(item(over))).toBeNull();
  });

  it.each([null, undefined, 'x', 5, []])('returns null for a non-row (%j)', (value) => {
    expect(taskFromServerItem(value)).toBeNull();
  });

  it('a blocked row carries blockedReason from reason.message and a default work text', () => {
    const task = taskFromServerItem({ kind: 'payment_terms_undetermined', project: { id: 'p1', code: 'P', name: 'n' }, order: { id: 'o1', code: 'O' }, reason: { code: 'PAYMENT_TERMS_UNDETERMINED', message: '支払条件が未定です' } }, true)!;
    expect(task).toMatchObject({ blockedReason: '支払条件が未定です', work: '止まっている', step: null });
  });

  it('a non-blocked row never carries a blockedReason even if reason is present', () => {
    expect(taskFromServerItem(item({ reason: { message: 'x' } }))!.blockedReason).toBeNull();
  });
});

describe('loadServerRepresentativeQueue', () => {
  it('maps items and blocked rows and marks the source as server', async () => {
    callApi.mockResolvedValue(ok({ items: [item(), item({ kind: 'hold_release', label: '保留の解除' })], blocked: [{ kind: 'payment_terms_undetermined', project: { id: 'p1', code: 'P' }, order: { id: 'o', code: 'O' }, reason: { message: 'm' } }] }));
    const result = (await loadServerRepresentativeQueue())!;
    expect(callApi).toHaveBeenCalledWith('/api/representative-queue');
    expect(result.source).toBe('server');
    expect(result.tasks.map((task) => task.kind)).toEqual(['maker_po_ceo_approval', 'hold_release']);
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked![0]!.blockedReason).toBe('m');
    expect(result.listError ?? null).toBeNull();
  });

  it('drops rows without codes instead of failing', async () => {
    callApi.mockResolvedValue(ok({ items: [item(), { kind: 'x' }], blocked: [] }));
    expect((await loadServerRepresentativeQueue())!.tasks).toHaveLength(1);
  });

  it('tolerates a body without items or blocked', async () => {
    callApi.mockResolvedValue(ok({}));
    const result = (await loadServerRepresentativeQueue())!;
    expect(result.tasks).toEqual([]);
    expect(result.blocked).toEqual([]);
  });

  it('is null when the route does not exist (404 without a code)', async () => {
    callApi.mockResolvedValue(fail(404, null));
    expect(await loadServerRepresentativeQueue()).toBeNull();
  });

  it('is null for a 403 (not the representative)', async () => {
    callApi.mockResolvedValue(fail(403, 'CEO_ONLY'));
    expect(await loadServerRepresentativeQueue()).toBeNull();
  });

  it.each([[500, null], [0, 'API_TIMEOUT'], [404, 'SOMETHING'], [422, 'X']])('reports a listError (never an empty queue) for %i %s', async (status, code) => {
    callApi.mockResolvedValue(fail(status, code, '読み込めません'));
    const result = (await loadServerRepresentativeQueue())!;
    expect(result).not.toBeNull();
    expect(result.listError).toBe('読み込めません');
    expect(result.tasks).toEqual([]);
    expect(result.source).toBe('server');
  });
});

describe('fallback (web) tasks carry the step', () => {
  const project = { id: 'p1', code: 'PRS-A', name: '案件A' };
  const orders = (status: string) => [{ id: 'o1', code: 'FSO-1', status }];

  it.each([['DUAL_APPROVED', 7], ['MAKER_PO_READY', 7], ['MAKER_PO_SENT_MANUALLY', 10], ['ON_HOLD', null], ['CANCELLATION_REVIEW', null]])('%s -> step %s', (status, step) => {
    const [task] = representativeTasks(project, orders(status));
    expect(task!.step).toBe(step);
    expect(task!.projectCode).toBe('PRS-A');
    expect(task!.work).toBe(REPRESENTATIVE_WORK[status]);
  });

  it('makes no task for a status without representative work', () => {
    expect(representativeTasks(project, orders('ARTWORK_RECEIVED'))).toEqual([]);
  });
});

describe('loadRepresentativeQueue', () => {
  const A = { id: 'p-a', code: 'PRS-A', name: 'A', status: 'ACTIVE' };
  const B = { id: 'p-b', code: 'PRS-B', name: 'B', status: 'ACTIVE' };
  // p7/queue: the fallback reads the order table (film-supply-orders), not the audit log.
  const audit = (status: string) => ok({ orders: [{ id: 'o1', code: 'FSO-1', status }], count: 1, pagination: { hasMore: false, nextCursor: null } });

  it('uses the server queue and filters it to the given projects', async () => {
    callApi.mockResolvedValue(ok({
      items: [item({ project: { id: 'p-a', code: 'PRS-A', name: 'A' } }), item({ project: { id: 'p-b', code: 'PRS-B', name: 'B' }, order: { id: 'o2', code: 'FSO-2' } })],
      blocked: [{ kind: 'payment_terms_undetermined', project: { id: 'p-b', code: 'PRS-B' }, order: { id: 'o3', code: 'FSO-3' }, reason: { message: 'm' } }]
    }));
    const result = await loadRepresentativeQueue([A], { server: true });
    expect(result.source).toBe('server');
    expect(result.tasks.map((task) => task.projectCode)).toEqual(['PRS-A']);
    expect(result.blocked).toEqual([]);
    expect(callApi).toHaveBeenCalledTimes(1);
  });

  it('keeps a server row that has no project id', async () => {
    callApi.mockResolvedValue(ok({ items: [item({ project: { code: 'PRS-X' } })], blocked: [] }));
    expect((await loadRepresentativeQueue([A], { server: true })).tasks).toHaveLength(1);
  });

  it('keeps the server listError (nothing is claimed) when the server read failed', async () => {
    callApi.mockResolvedValue(fail(500, null, '落ちています'));
    const result = await loadRepresentativeQueue([A], { server: true });
    expect(result.listError).toBe('落ちています');
    expect(result.tasks).toEqual([]);
  });

  it('reads each project order table when the server route is missing', async () => {
    callApi.mockImplementation(async (path: string) => path === '/api/representative-queue' ? fail(404, null) : audit('DUAL_APPROVED'));
    const result = await loadRepresentativeQueue([A, B], { server: true });
    expect(result.source).toBe('web');
    expect(result.tasks.map((task) => [task.projectCode, task.step])).toEqual([['PRS-A', 7], ['PRS-B', 7]]);
  });

  it('reads each project order table when the server answers 403', async () => {
    callApi.mockImplementation(async (path: string) => path === '/api/representative-queue' ? fail(403, 'CEO_ONLY') : audit('MAKER_PO_SENT_MANUALLY'));
    expect((await loadRepresentativeQueue([A], { server: true })).tasks[0]!.step).toBe(10);
  });

  it('without the server option never reads the server queue', async () => {
    callApi.mockResolvedValue(audit('ON_HOLD'));
    const result = await loadRepresentativeQueue([A]);
    expect(callApi.mock.calls.map((call) => call[0])).toEqual([`/api/projects/p-a/film-supply-orders`]);
    expect(result).toMatchObject({ source: 'web', unreadProjects: [], skippedProjects: 0 });
    expect(result.tasks[0]).toMatchObject({ status: 'ON_HOLD', step: null });
  });

  it('names a project whose order read failed', async () => {
    callApi.mockImplementation(async (path: string) => path.includes('p-b') ? fail(500, null) : audit('DUAL_APPROVED'));
    const result = await loadRepresentativeQueue([A, B]);
    expect(result.unreadProjects).toEqual(['PRS-B']);
    expect(result.tasks).toHaveLength(1);
  });

  it('never reads the audit log, and names a project whose order rows lack a status', async () => {
    callApi.mockImplementation(async (path: string) => path.includes('p-b') ? ok({ orders: [{ id: 'o9', code: 'FSO-9' }] }) : audit('ON_HOLD'));
    const result = await loadRepresentativeQueue([A, B]);
    expect(callApi.mock.calls.every((call) => !String(call[0]).includes('audit-history'))).toBe(true);
    expect(result.unreadProjects).toEqual(['PRS-B']);
    expect(result.tasks.map((task) => task.projectCode)).toEqual(['PRS-A']);
  });

  it('reads at most REPRESENTATIVE_QUEUE_PROJECT_LIMIT projects and counts the rest', async () => {
    callApi.mockResolvedValue(audit('DUAL_APPROVED'));
    const many = Array.from({ length: REPRESENTATIVE_QUEUE_PROJECT_LIMIT + 3 }, (_, index) => ({ id: `p${index}`, code: `C${index}`, name: 'n', status: 'ACTIVE' }));
    const result = await loadRepresentativeQueue(many);
    expect(callApi).toHaveBeenCalledTimes(REPRESENTATIVE_QUEUE_PROJECT_LIMIT);
    expect(result.skippedProjects).toBe(3);
  });
});

describe('p7/queue M-1: the server queue says when it is cut', () => {
  const answer = (over: Record<string, unknown>) => ok({
    items: [item({ kind: 'maker_po_creation', label: 'メーカー発注書の作成' }), item({ kind: 'hold_release', label: '保留の解除', order: { id: 'o9', code: 'FSO-9' } })],
    blocked: [], counts: { items: 2, blocked: 0, byKind: { maker_po_creation: 100, hold_release: 1 } }, limit: 100, truncated: false, ...over
  });

  it('truncated:true names the limit and the kind that reached it', async () => {
    callApi.mockResolvedValue(answer({ truncated: true }));
    const result = (await loadServerRepresentativeQueue())!;
    expect(result.cap).toEqual({ limit: 100, kinds: ['メーカー発注書の作成'] });
    expect(queueCapNote(result)).toBe('一部しか出ていません（種類ごとに100件まで・古いものから）。上限まで出ていて切れたかもしれない種類: メーカー発注書の作成。残りは各案件の画面で確認してください。');
  });

  it('truncated:false carries no cap and no note, even when a kind sits exactly at the limit', async () => {
    callApi.mockResolvedValue(answer({ truncated: false }));
    const result = (await loadServerRepresentativeQueue())!;
    expect(result.cap).toBeNull();
    expect(queueCapNote(result)).toBeNull();
  });

  it('truncated:true without a limit or counts still says the queue as a whole is cut', async () => {
    callApi.mockResolvedValue(ok({ items: [item()], blocked: [], truncated: true }));
    const result = (await loadServerRepresentativeQueue())!;
    expect(result.cap).toEqual({ limit: null, kinds: [] });
    expect(queueCapNote(result)).toBe('一部しか出ていません（種類ごとの上限まで・古いものから）。残りは各案件の画面で確認してください。');
  });

  it('keeps the cap when the queue is filtered to the given projects', async () => {
    callApi.mockResolvedValue(answer({ truncated: true }));
    const result = await loadRepresentativeQueue([{ id: 'p1', code: 'PRS-A', name: 'A', status: 'ACTIVE' }], { server: true });
    expect(result.cap?.limit).toBe(100);
  });
});

describe('p7/queue review L-1..L-4: the fallback over the order table', () => {
  const A = { id: 'p-a', code: 'PRS-A', name: 'A', status: 'ACTIVE' };
  const B = { id: 'p-b', code: 'PRS-B', name: 'B', status: 'ACTIVE' };
  const table = (orders: unknown) => ok({ orders, count: 0, pagination: { hasMore: false, nextCursor: null } });

  it('L-1: a 200 answer whose orders is missing or not an array names the project, never an empty queue', async () => {
    callApi.mockImplementation(async (path: string) => path.includes('p-b') ? ok({ count: 0 }) : path.includes('p-a') ? ok({ orders: 'oops' }) : fail(500, null));
    const result = await loadRepresentativeQueue([A, B]);
    expect(result.unreadProjects).toEqual(['PRS-A', 'PRS-B']);
    expect(result.tasks).toEqual([]);
  });

  it('L-2: an order row without a code reads （コード未記録）', async () => {
    callApi.mockResolvedValue(table([{ id: 'o1', status: 'ON_HOLD' }]));
    const result = await loadRepresentativeQueue([A]);
    expect(result.tasks.map((task) => task.orderCode)).toEqual(['（コード未記録）']);
  });

  it('L-3: a project\'s rows come in the order the orders were created, not by code', async () => {
    callApi.mockResolvedValue(table([
      { id: 'a', code: 'FSO-A', status: 'ON_HOLD', createdAt: '2026-11-03T00:00:00+00' },
      { id: 'b', code: 'FSO-B', status: 'ON_HOLD', createdAt: '2026-11-01T00:00:00+00' },
      { id: 'c', code: 'FSO-C', status: 'ON_HOLD', createdAt: '2026-11-02T00:00:00+00' }
    ]));
    expect((await loadRepresentativeQueue([A])).tasks.map((task) => task.orderCode)).toEqual(['FSO-B', 'FSO-C', 'FSO-A']);
  });

  it('L-4: cuts at the same per-kind limit as the server queue, the earliest first, and says so', async () => {
    const rows = Array.from({ length: REPRESENTATIVE_QUEUE_KIND_LIMIT + 5 }, (_, index) => ({ id: `h${index}`, code: `H-${String(index).padStart(3, '0')}`, status: 'ON_HOLD', createdAt: `2026-11-01T00:00:${String(index % 60).padStart(2, '0')}+00` }));
    callApi.mockResolvedValue(table([...rows, { id: 'd1', code: 'D-1', status: 'DUAL_APPROVED', createdAt: '2026-11-02T00:00:00+00' }]));
    const result = await loadRepresentativeQueue([A]);
    expect(result.tasks.filter((task) => task.status === 'ON_HOLD')).toHaveLength(REPRESENTATIVE_QUEUE_KIND_LIMIT);
    expect(result.tasks.filter((task) => task.status === 'DUAL_APPROVED')).toHaveLength(1);
    expect(result.cap).toEqual({ limit: REPRESENTATIVE_QUEUE_KIND_LIMIT, kinds: [], cutKinds: [REPRESENTATIVE_WORK.ON_HOLD] });
    expect(queueCapNote(result)).toContain(`上限で切れた種類: ${REPRESENTATIVE_WORK.ON_HOLD}。`);
    expect(queueCapNote(result)).toContain(`種類ごとに${REPRESENTATIVE_QUEUE_KIND_LIMIT}件まで`);
  });

  it('L-4: at exactly the limit nothing is cut and no note is made', async () => {
    const rows = Array.from({ length: REPRESENTATIVE_QUEUE_KIND_LIMIT }, (_, index) => ({ id: `h${index}`, code: `H-${index}`, status: 'ON_HOLD', createdAt: `2026-11-01T00:00:00+00` }));
    callApi.mockResolvedValue(table(rows));
    const result = await loadRepresentativeQueue([A]);
    expect(result.tasks).toHaveLength(REPRESENTATIVE_QUEUE_KIND_LIMIT);
    expect(result.cap).toBeNull();
  });
});

describe('p7/queue L-A: the cut note names only kinds that may be cut, blocked rows counted by the same rule', () => {
  const BLOCKED = '支払条件が未定の発注（止まっている）';
  const rowOf = (kind: string, label: string, n: number) => item({ kind, label, order: { id: `${kind}-${n}`, code: `${kind}-${n}` } });
  const many = (kind: string, label: string, count: number) => Array.from({ length: count }, (_, n) => rowOf(kind, label, n));
  const blockedRows = (count: number) => Array.from({ length: count }, (_, n) => ({ kind: 'payment_terms_undetermined', project: { id: 'p1', code: 'PRS-A', name: 'A' }, order: { id: `b${n}`, code: `B-${n}` }, reason: { message: 'm' } }));
  const answer = (items: unknown[], byKind: Record<string, number>, blocked: unknown[], truncated: boolean) => ok({
    items, blocked, counts: { items: items.length, blocked: blocked.length, byKind }, limit: 100, truncated
  });
  const capOf = async (data: unknown) => { callApi.mockResolvedValue(data); return (await loadServerRepresentativeQueue())!.cap; };

  it('S1: a kind at exactly the limit, nothing cut (truncated:false) → no note', async () => {
    expect(await capOf(answer(many('hold_release', '保留の解除', 100), { hold_release: 100 }, [], false))).toBeNull();
  });

  it('S2: hold at exactly 100 and creation cut at 101 → both are "may be cut"; a kind below the limit is not named', async () => {
    const items = [...many('hold_release', '保留の解除', 100), ...many('maker_po_creation', '発注書の作成', 100), ...many('send_verification', '送信確認', 99)];
    const cap = await capOf(answer(items, { hold_release: 100, maker_po_creation: 100, send_verification: 99 }, [], true));
    expect(cap).toEqual({ limit: 100, kinds: ['保留の解除', '発注書の作成'] });
    expect(queueCapNote({ cap })).not.toContain('送信確認');
    expect(queueCapNote({ cap })).not.toContain('上限で切れた種類');
  });

  it('S3: only one kind reaches the limit → it is named as "may be cut", never as cut', async () => {
    const cap = await capOf(answer(many('hold_release', '保留の解除', 100), { hold_release: 100 }, [], true));
    expect(cap).toEqual({ limit: 100, kinds: ['保留の解除'] });
    expect(queueCapNote({ cap })).toContain('切れたかもしれない種類: 保留の解除。');
  });

  it('S4: only the blocked (支払条件が未定) rows reach the limit → they are named, no item kind is', async () => {
    const cap = await capOf(answer(many('hold_release', '保留の解除', 3), { hold_release: 3 }, blockedRows(100), true));
    expect(cap).toEqual({ limit: 100, kinds: [BLOCKED] });
  });

  it('S5: everything at exactly the limit and not truncated → no note', async () => {
    expect(await capOf(answer([...many('hold_release', '保留の解除', 100), ...many('maker_po_creation', '発注書の作成', 100)], { hold_release: 100, maker_po_creation: 100 }, blockedRows(100), false))).toBeNull();
  });

  it('S6: hold 100, creation 100, blocked 100 and truncated → all three are named (the blocked rows too)', async () => {
    const items = [...many('hold_release', '保留の解除', 100), ...many('maker_po_creation', '発注書の作成', 100)];
    const cap = await capOf(answer(items, { hold_release: 100, maker_po_creation: 100 }, blockedRows(100), true));
    expect(cap).toEqual({ limit: 100, kinds: ['保留の解除', '発注書の作成', BLOCKED] });
  });

  it('blocked rows below the limit are not named even when something else is cut', async () => {
    const cap = await capOf(answer(many('hold_release', '保留の解除', 100), { hold_release: 100 }, blockedRows(99), true));
    expect(cap).toEqual({ limit: 100, kinds: ['保留の解除'] });
  });

  const rejectedRows = (count: number) => Array.from({ length: count }, (_, n) => ({ kind: 'approval_evidence_rejected', label: '却下した承認証跡の差し替え', project: { id: 'p1', code: 'PRS-A', name: 'A' }, order: { id: `r${n}`, code: `R-${n}` }, reason: { message: 'm' } }));

  it('L3-1: 99 undetermined + 1 rejected is 100 blocked rows but no kind at the limit → neither is named', async () => {
    const cap = await capOf(answer(many('hold_release', '保留の解除', 3), { hold_release: 3 }, [...blockedRows(99), ...rejectedRows(1)], true));
    expect(cap).toEqual({ limit: 100, kinds: [] });
  });

  it('L3-1: undetermined at exactly the limit (plus a rejected one) → only the undetermined kind is named', async () => {
    const cap = await capOf(answer(many('hold_release', '保留の解除', 3), { hold_release: 3 }, [...blockedRows(100), ...rejectedRows(1)], true));
    expect(cap).toEqual({ limit: 100, kinds: [BLOCKED] });
  });

  it('L3-1: rejected rows alone at the limit → only the rejected kind is named, by its own label', async () => {
    const cap = await capOf(answer(many('hold_release', '保留の解除', 3), { hold_release: 3 }, [...blockedRows(5), ...rejectedRows(100)], true));
    expect(cap).toEqual({ limit: 100, kinds: ['却下した承認証跡の差し替え'] });
  });

  it('K4: an answer without the truncated flag (or with a non-boolean one) carries no cap', async () => {
    const full = answer(many('hold_release', '保留の解除', 100), { hold_release: 100 }, [], true) as { data: Record<string, unknown> };
    const { truncated: _dropped, ...without } = full.data;
    callApi.mockResolvedValue(ok(without));
    expect((await loadServerRepresentativeQueue())!.cap).toBeNull();
    callApi.mockResolvedValue(ok({ ...without, truncated: 'true' }));
    expect((await loadServerRepresentativeQueue())!.cap).toBeNull();
  });
});

describe('p7/queue L-C: the fallback keeps the rows the server would keep (updatedAt, then id, across projects)', () => {
  const A = { id: 'p-a', code: 'PRS-A', name: 'A', status: 'ACTIVE' };
  const B = { id: 'p-b', code: 'PRS-B', name: 'B', status: 'ACTIVE' };
  const row = (id: string, createdAt: string, updatedAt: string) => ({ id, code: id, status: 'ON_HOLD', createdAt, updatedAt });

  it('99 holds + one hold in each project (101): the one updated last is dropped, not the one created last', async () => {
    // B's 99 holds were created last but updated first; B-LATE was created first and updated last.
    const holds = Array.from({ length: 99 }, (_, n) => row(`S-H-${String(n + 1).padStart(4, '0')}`, `2026-11-02T00:${String(n % 60).padStart(2, '0')}:00.000Z`, `2026-11-02T01:00:${String(n % 60).padStart(2, '0')}.000Z`));
    callApi.mockImplementation(async (path: string) => path.includes('p-a')
      ? ok({ orders: [row('A-HOLD', '2026-11-03T00:00:00.000Z', '2026-11-03T01:00:00.000Z')] })
      : ok({ orders: [...holds, row('B-LATE', '2026-10-01T00:00:00.000Z', '2026-11-04T00:00:00.000Z')] }));
    const result = await loadRepresentativeQueue([A, B]);
    const codes = result.tasks.map((task) => task.orderCode);
    expect(codes).toHaveLength(100);
    expect(codes).toContain('A-HOLD');
    expect(codes).not.toContain('B-LATE');
    expect(codes).toContain('S-H-0099');
    expect(result.cap?.cutKinds).toEqual([REPRESENTATIVE_WORK.ON_HOLD]);
  });

  it('the kept rows are listed project by project in creation order, whatever order they were chosen in', async () => {
    callApi.mockImplementation(async (path: string) => path.includes('p-a')
      ? ok({ orders: [row('A-2', '2026-11-02T00:00:00.000Z', '2026-11-05T00:00:00.000Z'), row('A-1', '2026-11-01T00:00:00.000Z', '2026-11-06T00:00:00.000Z')] })
      : ok({ orders: [row('B-1', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')] }));
    expect((await loadRepresentativeQueue([A, B])).tasks.map((task) => task.orderCode)).toEqual(['A-1', 'A-2', 'B-1']);
  });
});

describe('p7/queue L-D: moments are compared as moments', () => {
  it('reads Z, +HH, +HHMM, +HH:MM and a space before the time; a missing zone is UTC; text that is no moment is null', () => {
    const base = Date.parse('2026-11-01T00:00:00Z');
    for (const text of ['2026-11-01T00:00:00Z', '2026-11-01T09:00:00+09', '2026-11-01 09:00:00+0900', '2026-11-01T09:00:00+09:00', '2026-10-31T19:00:00-05:00', '2026-11-01T00:00:00']) {
      expect(parseInstant(text)?.ms, text).toBe(base);
    }
    for (const bad of ['', 'garbage', '2026-13-01T00:00:00Z', '2026-11-01', null, 12, undefined]) expect(parseInstant(bad), String(bad)).toBeNull();
    expect(parseInstant('2026-11-01T00:00:00.12Z')!.fraction).toBe('120000000');
  });

  it('a +09:00 value of the same moment as an earlier-looking Z value sorts by the moment, not by the text', () => {
    // 09:00+09:00 is 00:00Z — earlier than 01:00Z though its text is larger.
    const early = { at: '2026-11-01T09:00:00+09:00', id: 'a' };
    const late = { at: '2026-11-01T01:00:00Z', id: 'b' };
    expect(compareInstantThenId(early, late)).toBeLessThan(0);
    expect(compareInstantThenId(late, early)).toBeGreaterThan(0);
  });

  it('fraction digits of different length compare as numbers (.12 is before .123), microseconds break a millisecond tie', () => {
    expect(compareInstantThenId({ at: '2026-11-01T00:00:00.12Z', id: 'z' }, { at: '2026-11-01T00:00:00.123Z', id: 'a' })).toBeLessThan(0);
    expect(compareInstantThenId({ at: '2026-11-01T00:00:00.123001Z', id: 'z' }, { at: '2026-11-01T00:00:00.123002Z', id: 'a' })).toBeLessThan(0);
  });

  it('the same moment in two spellings falls to the id; an unreadable value sorts after every readable one, then by id', () => {
    expect(compareInstantThenId({ at: '2026-11-01T09:00:00+09:00', id: 'a' }, { at: '2026-11-01T00:00:00Z', id: 'b' })).toBeLessThan(0);
    expect(compareInstantThenId({ at: '2026-11-01T00:00:00Z', id: 'b' }, { at: '2026-11-01T09:00:00+09:00', id: 'a' })).toBeGreaterThan(0);
    expect(compareInstantThenId({ at: 'garbage', id: 'a' }, { at: '2030-01-01T00:00:00Z', id: 'b' })).toBeGreaterThan(0);
    expect(compareInstantThenId({ at: null, id: 'b' }, { at: 'garbage', id: 'a' })).toBeGreaterThan(0);
    expect(compareInstantThenId({ at: null, id: 'a' }, { at: 'garbage', id: 'b' })).toBeLessThan(0);
  });

  it('the fallback lists a project in creation order across mixed zones and fraction lengths, unreadable last', async () => {
    const A = { id: 'p-a', code: 'PRS-A', name: 'A', status: 'ACTIVE' };
    callApi.mockResolvedValue(ok({ orders: [
      { id: 'u', code: 'UNREADABLE', status: 'ON_HOLD', createdAt: 'garbage' },
      { id: 'c', code: 'C', status: 'ON_HOLD', createdAt: '2026-11-01T00:00:00.123Z' },
      { id: 'a', code: 'A', status: 'ON_HOLD', createdAt: '2026-11-01T09:00:00+09:00' },
      { id: 'b', code: 'B', status: 'ON_HOLD', createdAt: '2026-11-01T00:00:00.12Z' },
      { id: 'n', code: 'NONE', status: 'ON_HOLD' }
    ] }));
    expect((await loadRepresentativeQueue([A])).tasks.map((task) => task.orderCode)).toEqual(['A', 'B', 'C', 'NONE', 'UNREADABLE']);
  });
});
