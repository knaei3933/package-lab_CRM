/**
 * Shared rejection for text PostgreSQL cannot accept and for UUID-shaped body
 * ids. Newlines and tabs remain ordinary text; only malformed Unicode and NUL
 * are treated as transport/data errors, not as a new content policy.
 */

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function hasUnsafePostgresText(value: unknown): boolean {
  // An explicit depth-bounded stack avoids turning a deeply nested hostile
  // body into a recursive RangeError. Valid route bodies are much shallower.
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (typeof current.value === 'string') {
      if (current.value.includes('\0') || hasLoneSurrogate(current.value)) return true;
      continue;
    }
    if (!current.value || typeof current.value !== 'object') continue;
    if (current.value instanceof Date || current.value instanceof Buffer) continue;
    if (current.depth >= 32) return true;
    for (const [key, child] of Object.entries(current.value)) {
      // Object keys are text too: a NUL or lone surrogate key is as malformed as a value.
      if (key.includes('\0') || hasLoneSurrogate(key)) return true;
      stack.push({ value: child, depth: current.depth + 1 });
    }
  }
  return false;
}

export function hasMalformedUuidInput(
  value: unknown,
  fields: readonly string[],
  options: { rejectEmpty?: boolean } = {}
): boolean {
  const names = new Set(fields);
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!current.value || typeof current.value !== 'object') continue;
    if (current.depth >= 32) return true;
    for (const [key, child] of Object.entries(current.value as Record<string, unknown>)) {
      if (names.has(key) && typeof child === 'string' && (child.length > 0 || options.rejectEmpty)
        && !UUID_INPUT_PATTERN.test(child)) return true;
      stack.push({ value: child, depth: current.depth + 1 });
    }
  }
  return false;
}

const UUID_INPUT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Number of decimal places in the shortest decimal text of a finite number,
 * including exponent forms: String(1e-7) is "1e-7", which has no "." but seven
 * decimal places. Without this, a tiny exponent-form value counts as zero places
 * and is stored as zero.
 */
export function decimalPlaces(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const match = /^-?\d+(?:\.(\d+))?(?:e([+-]\d+))?$/i.exec(String(value));
  if (!match) return 0;
  const fraction = match[1]?.length ?? 0;
  const exponent = match[2] ? Number(match[2]) : 0;
  return Math.max(0, fraction - exponent);
}
