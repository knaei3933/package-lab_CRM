import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import { serve } from '@hono/node-server';
import { accounts, createDatabase, projects, sevenPurchaseOrders, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL;
const host = process.env.PROJECT_CONCURRENCY_HOST ?? '127.0.0.1';
const port = Number(process.env.PROJECT_CONCURRENCY_PORT);
if (!databaseUrl) throw new Error('DATABASE_URL is required');
if (!databaseUrl.startsWith('postgresql://') || /kanei_crm_mvp(\?|$)/.test(databaseUrl)) {
  throw new Error('DATABASE_URL must point to a private scratch database, not the demo database');
}
if (!Number.isInteger(port) || port < 3370 || port > 3379) {
  throw new Error('PROJECT_CONCURRENCY_PORT is required and must be 3370..3379');
}

const { db, pool } = createDatabase(databaseUrl);
const userId = uuidv7();
const customerAccountId = uuidv7();
const sevenAccountId = uuidv7();
const makerAccountId = uuidv7();
const projectId = uuidv7();

await db.execute(sql`truncate table seven_purchase_orders, project_assignments, projects, sessions, accounts, users cascade`);
await db.insert(users).values({
  id: userId, username: 'projedit_concurrency', passwordHash: 'not-a-login-hash',
  displayName: '合成代表者同時', role: 'admin'
} as any);
await db.insert(accounts).values([
  { id: customerAccountId, name: '合成同時顧客', role: 'end_customer' },
  { id: sevenAccountId, name: '合成同時セブン', role: 'seven' },
  { id: makerAccountId, name: '合成同時メーカー', role: 'maker' }
] as any);
await db.insert(projects).values({
  id: projectId, code: 'PROJEDIT-RACE', name: '同時書きこみ再現', businessUnit: 'F1', route: 'F1',
  leadSource: 'KANEI', status: 'DRAFT', endCustomerAccountId: customerAccountId,
  sevenAccountId, makerAccountId, createdByUserId: userId, createdAt: new Date(), updatedAt: new Date()
} as any);
const { token, tokenHash } = issueToken();
await db.insert(sessions).values({
  id: uuidv7(), userId, tokenHash: sessionTokenHashForRole(tokenHash, 'staff'),
  expiresAt: new Date(Date.now() + 3_600_000)
} as any);
const app = createApp({ db });
const server = serve({ fetch: app.fetch, port, hostname: host });
await new Promise<void>((resolve) => server.on('listening', resolve));
const base = `http://${host}:${port}`;
const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${token}` };
const post = (path: string, body: unknown) => fetch(base + path, {
  method: 'POST', headers, body: JSON.stringify(body)
});
const patch = (path: string, body: unknown) => fetch(base + path, {
  method: 'PATCH', headers, body: JSON.stringify(body)
});

async function round(writeCount: number, stopDelayMs: number) {
  await db.execute(sql`delete from seven_purchase_orders`);
  await db.execute(sql`update projects set status = 'DRAFT', deleted_at = null where id = ${projectId}`);
  const started = Date.now();
  let archivedObservedAt = Number.POSITIVE_INFINITY;
  const stopPromise = (async () => {
    if (stopDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, stopDelayMs));
    const response = patch(`/api/projects/${projectId}/activation`, { isActive: false });
    // Once the stop transaction commits, no write that had not already committed
    // may answer 201. Poll from the DB, not from HTTP ordering alone.
    while (Date.now() - started < 10_000) {
      const [state] = await db.select({ status: sql<string>`${projects.status}::text` }).from(projects);
      if (state?.status === 'ARCHIVED') {
        archivedObservedAt = Date.now();
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return response;
  })();
  const writePromises = Array.from({ length: writeCount }, (_, index) => (async () => {
    const response = await post(
      `/api/projects/${projectId}/seven-purchase-orders`,
      { poNumber: `RACE-${writeCount}-${stopDelayMs}-${index + 1}` }
    );
    return { status: response.status, settledAt: Date.now(), response };
  })());
  const [stop, ...writes] = await Promise.all([stopPromise, ...writePromises]);
  const writeStatuses = writes.map((write) => write.status);
  assert.equal(stop.status, 200, `${writeCount}/${stopDelayMs} stop`);
  for (const [index, status] of writeStatuses.entries()) {
    assert.ok(status === 201 || status === 409, `${writeCount}/${stopDelayMs} write ${index}: ${status}`);
  }
  assert.equal(writeStatuses.filter((status) => status === 503).length, 0);
  assert.equal(writeStatuses.filter((status) => status === 500).length, 0);
  for (const [index, write] of writes.entries()) {
    if (write.status === 201) {
      assert.ok(write.settledAt <= archivedObservedAt, `${writeCount}/${stopDelayMs} write ${index} committed after the observed archive`);
    }
  }
  const stored = await db.select({ id: sevenPurchaseOrders.id }).from(sevenPurchaseOrders);
  const succeeded = writeStatuses.filter((status) => status === 201).length;
  assert.equal(stored.length, succeeded);
  const [state] = await db.select({ status: sql<string>`${projects.status}::text` }).from(projects);
  assert.equal(state?.status, 'ARCHIVED');
  const summary = writeStatuses.reduce<Record<string, number>>((accumulator, status) => {
    accumulator[status] = (accumulator[status] ?? 0) + 1;
    return accumulator;
  }, {});
  console.log(JSON.stringify({ writeCount, stopDelayMs, stop: stop.status, summary, stored: stored.length, ms: Date.now() - started }));
  await stop.arrayBuffer();
  for (const write of writes) await write.response.arrayBuffer();
}

try {
  for (const writeCount of [12, 30, 50]) {
    await round(writeCount, 0);
    await round(writeCount, 1);
    await round(writeCount, 5);
  }
} finally {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await pool.end();
}
