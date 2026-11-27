import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/queue L-E: the order screen takes existence, status and 支払条件 from the order table and only the role-shaped detail from
 * the audit window. The rows here are served by a mocked API (a table answer and audit events), one case per rule of that merge.
 */
const state = vi.hoisted(() => ({ role: 'admin', table: [] as unknown[], events: [] as unknown[] }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => ({ id: 'u', role: state.role, displayName: '合成' }),
  loadSession: async () => ({ kind: 'user', user: { id: 'u', role: state.role, displayName: '合成' } }),
  callApi: async (url: string) => {
    const ok = (data: unknown) => ({ ok: true, status: 200, data, error: null, code: null });
    if (url.includes('/audit-history')) {
      return ok({ events: url.includes('entityType=film_supply_order&') || url.endsWith('entityType=film_supply_order') ? state.events : [] });
    }
    if (url.includes('/status-labels')) return ok({ filmSupplyOrderStates: [] });
    if (url.includes('/film-supply-orders')) return ok({ orders: state.table, count: Array.isArray(state.table) ? state.table.length : 0, pagination: { hasMore: false, nextCursor: null } });
    if (/^\/api\/projects\/[^/]+$/.test(url)) return ok({ id: 'p1', code: 'PRJ-1', name: '合成', route: 'F1', status: 'ACTIVE' });
    return ok({});
  }
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
const { loadWorkspace } = await import('../apps/web/src/lib/project-data.js');

const event = (n: number, action: string, entityId: string, afterState?: Record<string, unknown>) => ({
  id: `e${n}`, action, entityType: 'film_supply_order', entityId, beforeState: null,
  ...(afterState === undefined ? {} : { afterState }),
  occurredAt: `2026-11-01T00:00:${String(n).padStart(2, '0')}.000Z`, requestMetadata: null, actor: { id: 'u', displayName: '担当', role: 'staff' }
});
const tableRow = (over: Record<string, unknown> = {}) => ({
  id: 'o1', code: 'FSO-1', status: 'ON_HOLD', paymentTerms: 'prepaid', lineCount: 1, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', attention: [], ...over
});
const FULL_CREATED = { id: 'o1', code: 'FSO-1', status: 'DRAFT', lineCount: 1, paymentTerms: 'prepaid' };
const VIEWER_CREATED = { code: 'FSO-1', status: 'DRAFT' };

beforeEach(() => { state.role = 'admin'; state.table = []; state.events = []; });

describe('p7/queue L-E: the audit window adds role-shaped detail to the table row, nothing else', () => {
  it('K1: a hold whose state the role may not read shows no hold reason, and marks the status withheld', async () => {
    state.table = [tableRow()];
    state.events = [event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1', FULL_CREATED), event(2, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'o1')];
    const order = (await loadWorkspace('p1')).filmOrders[0]!;
    expect(order.status).toBe('ON_HOLD');
    expect(order.statusHidden).toBe(true);
    expect(order.hold ?? null).toBeNull();
  });

  it('K1 (other side): the same hold with its state readable shows the reason', async () => {
    state.table = [tableRow()];
    state.events = [event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1', FULL_CREATED), event(2, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'o1', { status: 'ON_HOLD', holdReason: '確認待ち' })];
    const order = (await loadWorkspace('p1')).filmOrders[0]!;
    expect(order.statusHidden).toBe(false);
    expect(order.hold?.reason).toBe('確認待ち');
  });

  it('K2: a table that answers with no orders owns the screen — an order only the audit window knows is not shown', async () => {
    state.table = [];
    state.events = [event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1', FULL_CREATED), event(2, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'o1', { status: 'DUAL_APPROVED' })];
    expect((await loadWorkspace('p1')).filmOrders).toEqual([]);
  });

  it('K3: a window row whose state the role may not read marks the 支払条件 withheld; the value is the table\'s', async () => {
    state.table = [tableRow({ status: 'DRAFT' })];
    state.events = [event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1')];
    const order = (await loadWorkspace('p1')).filmOrders[0]!;
    expect(order.paymentTermsHidden).toBe(true);
    expect(order.paymentTerms).toBe('prepaid');
    state.events = [event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1', FULL_CREATED)];
    expect((await loadWorkspace('p1')).filmOrders[0]!.paymentTermsHidden).toBe(false);
  });

  it('K14: a window row without lineCount (a role-trimmed answer) marks the details withheld; a full row does not', async () => {
    state.table = [tableRow({ status: 'DRAFT' })];
    state.events = [event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1', VIEWER_CREATED)];
    expect((await loadWorkspace('p1')).filmOrders[0]!.detailsHidden).toBe(true);
    state.events = [event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1', FULL_CREATED)];
    expect((await loadWorkspace('p1')).filmOrders[0]!.detailsHidden).toBe(false);
  });

  it('K10: the window\'s last move is a release while the table says ON_HOLD again — no stale hold reason is shown', async () => {
    state.table = [tableRow()];
    state.events = [
      event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1', FULL_CREATED),
      event(2, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'o1', { status: 'ON_HOLD', holdReason: '古い理由' }),
      event(3, 'FILM_SUPPLY_ORDER_HOLD_RELEASED', 'o1', { status: 'DRAFT' })
    ];
    const order = (await loadWorkspace('p1')).filmOrders[0]!;
    expect(order.status).toBe('ON_HOLD');
    expect(order.hold ?? null).toBeNull();
    expect(JSON.stringify(order)).not.toContain('古い理由');
  });

  it('an unread table (the call fails) leaves the audit replay as the whole source, as before', async () => {
    state.table = undefined as never;
    state.events = [event(1, 'FILM_SUPPLY_ORDER_CREATED', 'o1', FULL_CREATED), event(2, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'o1', { status: 'DUAL_APPROVED' })];
    const order = (await loadWorkspace('p1')).filmOrders[0]!;
    expect(order.status).toBe('DUAL_APPROVED');
  });
});
