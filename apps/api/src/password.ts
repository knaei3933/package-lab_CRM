import { randomBytes } from 'node:crypto';

/**
 * The one-time password shape used by account creation and this bootstrap tool.
 * Callers own display: never send it to logs, persistence, or audit state.
 */
export function generateInitialPassword(): string {
  return Buffer.from(randomBytes(18)).toString('base64url');
}

// p7/sigterm6 (p7-sigterm5-accept O-1): the hash lives in packages/db (the seed CLI uses it without importing the API); the same
// two functions, re-exported here so app.ts, user-routes.ts, scripts/bootstrap-admin.ts and the tests import them as before.
export { hashPassword, verifyPassword } from '@kanei/db';
