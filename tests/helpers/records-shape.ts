/**
 * p7/search R06 (fix 2, L-3): the web tests' stand-in for GET /api/projects/:id/records.
 *
 * The fixtures of those tests are AUDIT rows (a creation row and every later transition of an order). The real
 * /records answers an order with exactly two kinds of row: ONE creation row whose state is the order's CURRENT
 * state, and — only while the order is in an exception state (ON_HOLD, CHANGE_REVIEW, CANCELLATION_REVIEW) — ONE
 * transition row carrying `beforeState.status` = the state it left (the newest transition into an exception state
 * from a normal one). Feeding the audit rows through unchanged made the stand-in richer than the API, and hid a
 * regression (an exception order lost its `lastNormalStatus`). Every other entity's rows pass through unchanged.
 */
interface OrderRow {
  action: string;
  entityType: string;
  entityId: string;
  beforeState?: unknown;
  afterState?: unknown;
}

const EXCEPTION = ['ON_HOLD', 'CHANGE_REVIEW', 'CANCELLATION_REVIEW'];
const statusOf = (state: unknown): string | null => {
  const value = state && typeof state === 'object' ? (state as Record<string, unknown>).status : null;
  return typeof value === 'string' ? value : null;
};

export function recordsRowsOf<T extends OrderRow>(rows: readonly T[]): T[] {
  const out: T[] = [];
  const emitted = new Set<string>();
  for (const row of rows) {
    if (row.entityType !== 'film_supply_order') {
      out.push(row);
      continue;
    }
    if (emitted.has(row.entityId)) continue;
    emitted.add(row.entityId);
    const own = rows.filter((candidate) => candidate.entityType === 'film_supply_order' && candidate.entityId === row.entityId);
    const created = own.find((candidate) => candidate.action === 'FILM_SUPPLY_ORDER_CREATED');
    const moves = own.filter((candidate) => candidate !== created);
    if (!created) { out.push(...own); continue; }
    const current = [...moves].reverse().map((move) => statusOf(move.afterState)).find((status) => status !== null)
      ?? statusOf(created.afterState);
    out.push({ ...created, afterState: { ...(created.afterState as object), ...(current ? { status: current } : {}) } });
    if (current && EXCEPTION.includes(current)) {
      const entry = [...moves].reverse().find((move) => {
        const after = statusOf(move.afterState);
        const before = statusOf(move.beforeState);
        return after !== null && EXCEPTION.includes(after) && before !== null && !EXCEPTION.includes(before) && before !== 'CANCELLED';
      });
      const latest = [...moves].reverse().find((move) => statusOf(move.afterState) === current) ?? entry;
      if (latest) {
        const holdReason = current === 'ON_HOLD' && latest.afterState && typeof latest.afterState === 'object'
          ? (latest.afterState as Record<string, unknown>).holdReason : undefined;
        out.push({
          ...latest,
          action: 'FILM_SUPPLY_ORDER_TRANSITIONED',
          afterState: { status: current, ...(current === 'ON_HOLD' ? { holdReason: holdReason ?? null } : {}) },
          beforeState: entry ? { status: statusOf(entry.beforeState) } : null
        });
      }
    }
  }
  return out;
}
