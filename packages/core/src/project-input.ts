/**
 * The one definition of the text a new project may carry. The API and the Web
 * both call it: the URL-facing code is checked as typed (never normalized),
 * while a project name loses only its leading and trailing whitespace before
 * the length check and persistence.
 */

export const PROJECT_CODE_MAX = 64;
export const PROJECT_NAME_MAX = 200;

/**
 * A code that may stand in a URL segment: letters (any script), digits and
 * `.` `_` `-`, 1–64 characters. A slash, a space, `..` or a control character
 * would make the project's own address unreachable, so it is never valid.
 */
export function isProjectRouteCode(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    // Code points, like every other name limit (p7/polish D23): 𠮷 counts as one letter.
    && [...value].length <= PROJECT_CODE_MAX
    && value !== '.'
    && value !== '..'
    && /^[\p{L}\p{N}._-]+$/u.test(value);
}

/**
 * One shape for account ids sent by the screen and checked again by the API.
 * A malformed id never reaches a UUID column, where database-specific errors
 * would turn a client input mistake into an internal failure.
 */
export function isProjectAccountId(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** A lone surrogate is malformed Unicode and cannot be stored in the JSON audit state. */
const LONE_SURROGATE = /[\ud800-\udfff]/u;

export type ProjectCreateTextValidation =
  | { ok: true; input: { code: string; name: string } }
  | { ok: false; code: 'PROJECT_FIELDS_REQUIRED' | 'PROJECT_CODE_INVALID' | 'PROJECT_NAME_INVALID' };

export function validateProjectCreateText(value: unknown): ProjectCreateTextValidation {
  const source = (typeof value === 'object' && value !== null ? value : {}) as { code?: unknown; name?: unknown };
  const code = source.code;
  const rawName = source.name;
  if (typeof code !== 'string' || code.length === 0) return { ok: false, code: 'PROJECT_FIELDS_REQUIRED' };
  if (!isProjectRouteCode(code)) return { ok: false, code: 'PROJECT_CODE_INVALID' };
  if (typeof rawName !== 'string' || rawName.length === 0) return { ok: false, code: 'PROJECT_FIELDS_REQUIRED' };
  const name = rawName.trim();
  if (name.length === 0) return { ok: false, code: 'PROJECT_FIELDS_REQUIRED' };
  // The screen trims before this call; the API now does too. Interior controls,
  // format characters, and malformed Unicode still fail on both callers.
  if (/[\p{Cc}\p{Cf}]/u.test(name) || LONE_SURROGATE.test(name)) return { ok: false, code: 'PROJECT_NAME_INVALID' };
  if ([...name].length > PROJECT_NAME_MAX) return { ok: false, code: 'PROJECT_NAME_INVALID' };
  return { ok: true, input: { code, name } };
}
