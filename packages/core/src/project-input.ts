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
    && value.length <= PROJECT_CODE_MAX
    && value !== '.'
    && value !== '..'
    && /^[\p{L}\p{N}._-]+$/u.test(value);
}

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
  // Reject Unicode control and format characters in the raw value before any
  // normalization: NUL cannot be stored, and invisible line/layout controls can
  // change how an operator reads the project name.
  if (/[\p{Cc}\p{Cf}]/u.test(rawName)) return { ok: false, code: 'PROJECT_NAME_INVALID' };
  const name = rawName.trim();
  if (name.length === 0) return { ok: false, code: 'PROJECT_FIELDS_REQUIRED' };
  if (name.length > PROJECT_NAME_MAX) return { ok: false, code: 'PROJECT_NAME_INVALID' };
  return { ok: true, input: { code, name } };
}
