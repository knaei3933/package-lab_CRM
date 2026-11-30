/**
 * p7/sigterm4 item 8, moved here by p7/sigterm5 item 5 so the seed CLI and the API's startup log a database error the same way
 * without importing the API: what may be logged of a database error. drizzle's error message is `Failed query: <sql> params:
 * <values>`, and a PostgreSQL message can quote an input value (a user name, a session token's hash, an address). A log line names
 * only codes and the class names of the errors in the chain (`DrizzleQueryError<-DatabaseError`): never a message, query or value.
 */
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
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

/** `sqlstate=<the first 5-character code in the chain, or none> error=<the class names of the chain>`. */
export function databaseErrorLogFields(error: unknown): string {
  let sqlstate = 'none';
  const names: string[] = [];
  for (const entry of errorCauseChain(error)) {
    const code = (entry as { code?: unknown }).code;
    if (sqlstate === 'none' && typeof code === 'string' && SQLSTATE_PATTERN.test(code)) sqlstate = code;
    const constructorName = (entry as { constructor?: { name?: unknown } }).constructor?.name;
    const ownName = (entry as { name?: unknown }).name;
    const name = typeof constructorName === 'string' && ERROR_NAME_PATTERN.test(constructorName) && constructorName !== 'Object'
      ? constructorName
      : typeof ownName === 'string' && ERROR_NAME_PATTERN.test(ownName) ? ownName : 'unknown';
    names.push(name);
  }
  return `sqlstate=${sqlstate} error=${names.length > 0 ? names.join('<-') : 'unknown'}`;
}
