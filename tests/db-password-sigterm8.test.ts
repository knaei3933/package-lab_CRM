/**
 * p7/sigterm8 (p7-sigterm7-accept L-1): verifyPassword compares the derived key with the stored one by timingSafeEqual only.
 * Turning that into a string or buffer comparison (`actual.toString('base64') === expected.toString('base64')`, `.equals`,
 * `Buffer.compare`) gives the same booleans, so no behaviour test can see it; the difference is the time it takes. Like the
 * "hashPassword is the one of 52a92d5" check of tests/db-password-sigterm7.test.ts, this reads the source of
 * packages/db/src/password.ts. Failure messages name the rule only, never a source line with a value.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

async function verifyPasswordBody(): Promise<string> {
  const text = await readFile(path.join(process.cwd(), 'packages/db/src/password.ts'), 'utf8');
  const start = text.indexOf('export async function verifyPassword(');
  expect(start, 'verifyPassword is declared once').toBeGreaterThan(-1);
  expect(text.indexOf('export async function verifyPassword(', start + 1), 'verifyPassword is declared once').toBe(-1);
  const end = text.indexOf('\n}\n', start);
  expect(end, 'verifyPassword body ends').toBeGreaterThan(start);
  // Comments are dropped before the checks so that a comment cannot satisfy or break them.
  return text.slice(start, end + 2).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

describe('verifyPassword compares keys in constant time (p7/sigterm8, accept L-1)', () => {
  it('returns timingSafeEqual(actual, expected) as its only non-false answer', async () => {
    const body = await verifyPasswordBody();
    const returns = [...body.matchAll(/\breturn\b([^;]*);/g)].map(match => (match[1] ?? '').trim());
    expect(returns.length, 'verifyPassword has return statements').toBeGreaterThan(0);
    const answers = returns.filter(value => value !== 'false');
    expect(answers, 'the one answer that is not false').toEqual(['timingSafeEqual(actual, expected)']);
    expect(body.split('timingSafeEqual(').length - 1, 'timingSafeEqual is called once').toBe(1);
  });

  it('does not compare the derived or the stored key with ===, ==, !==, !=, .equals or Buffer.compare', async () => {
    const body = await verifyPasswordBody();
    const keyLines = body.split('\n').filter(line => /\b(actual|expected)\b/.test(line));
    expect(keyLines.length, 'lines that use the keys').toBeGreaterThan(0);
    for (const [index, line] of keyLines.entries()) {
      expect(/[!=]==?/.test(line.replace(/\btypeof\b[^;]*/g, '')), `key line ${index}: no equality operator`).toBe(false);
    }
    expect(/\.equals\s*\(/.test(body), 'no Buffer#equals').toBe(false);
    expect(/\bcompare\s*\(/.test(body), 'no Buffer.compare').toBe(false);
    expect(/toString\s*\(/.test(body), 'no key turned into a string').toBe(false);
  });

  it('imports timingSafeEqual from node:crypto', async () => {
    const text = await readFile(path.join(process.cwd(), 'packages/db/src/password.ts'), 'utf8');
    expect(/import\s*\{[^}]*\btimingSafeEqual\b[^}]*\}\s*from\s*'node:crypto'/.test(text), 'timingSafeEqual from node:crypto').toBe(true);
  });
});
