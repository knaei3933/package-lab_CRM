/**
 * p7/sigterm4 item 8, moved here by p7/sigterm5 item 5 so the seed CLI and the API's startup log a database error the same way
 * without importing the API: what may be logged of a database error. drizzle's error message is `Failed query: <sql> params:
 * <values>`, and a PostgreSQL message can quote an input value (a user name, a session token's hash, an address). A log line names
 * only codes and the class names of the errors in the chain (`DrizzleQueryError<-DatabaseError`): never a message, query or value.
 */
import pg from 'pg';

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
// p7/sigterm5 item 7: the code of another error (Node's EPIPE, ECONNREFUSED, ERR_…): capitals, digits and _ only, bounded.
// p7/sigterm6 (p7-sigterm5-accept L-1): it starts with a capital letter, as every code of Node and of this app does. A value of
// digits only (`09012345678`, a phone number's shape) set as the `code` of an error is not written; nor is a 5-character code that
// starts with a digit on an error that is not pg's DatabaseError (that one is written as sqlstate=, from the server's error only).
const OTHER_CODE_PATTERN = /^[A-Z][0-9A-Z_]{1,47}$/;
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The error, its `cause`s and the `errors` of an AggregateError, outermost first (bounded). */
export function errorCauseChain(error: unknown): object[] {
  const found: object[] = [];
  const queue: unknown[] = [error];
  while (queue.length > 0 && found.length < 8) {
    const current = queue.shift();
    if (current === null || typeof current !== 'object' || found.includes(current)) continue;
    found.push(current);
    const candidate = current as { cause?: unknown; errors?: unknown };
    queue.push(candidate.cause);
    if (Array.isArray(candidate.errors)) queue.push(...candidate.errors.slice(0, 4));
  }
  return found;
}

/**
 * `sqlstate=<the SQLSTATE of the first error the PostgreSQL server sent (pg's DatabaseError) in the chain, or none>`, then
 * ` code=<the first code of another error of the chain>` when there is one, then ` error=<the class names of the chain>`.
 * p7/sigterm5 item 7: before, any 5-character code was written as the SQLSTATE (`sqlstate=EPIPE` for Node's broken pipe).
 */
export function databaseErrorLogFields(error: unknown): string {
  let sqlstate = 'none';
  let otherCode = '';
  const names: string[] = [];
  for (const entry of errorCauseChain(error)) {
    const code = (entry as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (entry instanceof pg.DatabaseError) {
        if (sqlstate === 'none' && SQLSTATE_PATTERN.test(code)) sqlstate = code;
      } else if (!otherCode && OTHER_CODE_PATTERN.test(code)) {
        otherCode = code;
      }
    }
    const constructorName = (entry as { constructor?: { name?: unknown } }).constructor?.name;
    const ownName = (entry as { name?: unknown }).name;
    const name = typeof constructorName === 'string' && ERROR_NAME_PATTERN.test(constructorName) && constructorName !== 'Object'
      ? constructorName
      : typeof ownName === 'string' && ERROR_NAME_PATTERN.test(ownName) ? ownName : 'unknown';
    names.push(name);
  }
  return `sqlstate=${sqlstate}${otherCode ? ` code=${otherCode}` : ''} error=${names.length > 0 ? names.join('<-') : 'unknown'}`;
}
