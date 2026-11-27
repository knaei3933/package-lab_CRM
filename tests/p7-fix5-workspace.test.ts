import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/search fix 5 (A5-L2 + T2): a record with no time of its own (an exception order whose entry has no audit row — old
 * data) never gets a made-up time. When the order table cannot be read (the web then builds the order from the records
 * alone), such a row must leave `updatedAt` at the creation time, so the order does not look freshly updated and stays
 * in 「更新が止まっている発注」; and `requiredTime(null)` is the empty text, which prints as 「—」.
 */
const callApi = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/lib/api.js', () => ({
  callApi: (...args: unknown[]) => callApi(...args),
  loadSessionUser: async () => ({ id: 'u', role: 'admin', displayName: '合成' })
}));
const { loadWorkspace, requiredTime } = await import('../apps/web/src/lib/project-data.js');
const { formatTimestamp } = await import('../apps/web/src/lib/vocabulary.js');

const PROJECT_ID = '0a0a0a0a-0000-4000-8000-000000000001';
const ORDER_ID = '0a0a0a0a-0000-4000-8000-000000000002';
const CREATED_AT = '2026-10-01T00:00:00.000Z';
const MID_AT = '2026-10-05T00:00:00.000Z';
const ok = (data: unknown) => ({ ok: true, status: 200, error: null, data });

beforeEach(() => {
  callApi.mockReset();
  callApi.mockImplementation(async (path: string) => {
    if (path === `/api/projects/${PROJECT_ID}`) return ok({ id: PROJECT_ID, code: 'F5.P', name: '合成', route: 'F1', status: 'ACTIVE' });
    if (path === '/api/status-labels') return ok({ filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [], fillingDeliveryConfirmationStates: [], approvalOrganizations: [] });
    // the order table cannot be read
    if (path.includes('/film-supply-orders')) return { ok: false, status: 500, error: 'down', data: null };
    if (path === `/api/projects/${PROJECT_ID}/records`) {
      return ok({
        truncated: [],
        events: [
          { id: 'c', action: 'FILM_SUPPLY_ORDER_CREATED', entityType: 'film_supply_order', entityId: ORDER_ID, occurredAt: CREATED_AT, beforeState: null,
            afterState: { id: ORDER_ID, code: 'FSO-F5-OLD', status: 'ON_HOLD', paymentTerms: 'on_delivery', lineCount: 1 }, requestMetadata: null, actor: null },
          // a transition WITH a time after the creation: updatedAt follows it (so the time-less row below must keep THIS time, not fall back to the creation time)
          { id: 'p', action: 'FILM_SUPPLY_ORDER_TRANSITIONED', entityType: 'film_supply_order', entityId: ORDER_ID, occurredAt: MID_AT, beforeState: { status: 'DRAFT' },
            afterState: { status: 'ARTWORK_RECEIVED' }, requestMetadata: null, actor: null },
          // old data: the hold has no audit row, so the transition record has NO time (and no person)
          { id: 't', action: 'FILM_SUPPLY_ORDER_TRANSITIONED', entityType: 'film_supply_order', entityId: ORDER_ID, occurredAt: null, beforeState: null,
            afterState: { status: 'ON_HOLD', holdReason: '古い保留' }, requestMetadata: null, actor: null }
        ]
      });
    }
    return ok({ events: [] });
  });
});

describe('a record without a time (old data) when the order table cannot be read', () => {
  it('keeps updatedAt at the last record WITH a time — never "just updated", never reset to the creation time', async () => {
    const workspace = await loadWorkspace(PROJECT_ID);
    const order = workspace.filmOrders.find((entry) => entry.id === ORDER_ID)!;
    expect(order).toBeDefined();
    expect(order.status).toBe('ON_HOLD');
    // the last record WITH a time (the transition on the 5th); the time-less hold row after it changes nothing
    expect(order.updatedAt).toBe(MID_AT);
    expect(order.updatedAt).not.toBe(CREATED_AT);
    // far past the 7 days after which an order is listed as 更新が止まっている
    expect(Date.now() - Date.parse(order.updatedAt)).toBeGreaterThan(7 * 24 * 3600 * 1000);
    expect(order.hold).toMatchObject({ reason: '古い保留', actorName: null, at: null });
  });
});

describe('requiredTime (the contract for rows that always have a time)', () => {
  it('reads a missing time as the empty text, and the empty text prints as 「—」', () => {
    expect(requiredTime({ occurredAt: null })).toBe('');
    expect(formatTimestamp(requiredTime({ occurredAt: null }))).toBe('—');
    expect(requiredTime({ occurredAt: '2026-11-01T00:00:00.000Z' })).toBe('2026-11-01T00:00:00.000Z');
  });
});
