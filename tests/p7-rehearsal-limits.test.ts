/**
 * p7/lowfix (p7-stack2-accept1 Low-1): the go-live rehearsal's label limits, checked on every ordinary
 * `vitest run` (CI and `npm test`).
 *
 * tests/p7-rehearsal-guard.check.ts proves the same table by loading the two rehearsal files in a child
 * `vitest list`, but it runs only with vitest.rehearsal.config.ts (by hand, on the rehearsal day). This file
 * imports the shared limits from tests/p7-rehearsal-limits.ts directly — no database, no environment
 * variable, no child vitest — so a looser character set or a moved length boundary fails the CI gate too.
 * The .check.ts test stays: it proves that both rehearsal files read these limits.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LABEL_MAX, LABEL_MIN, LABEL_PATTERN, TMPDIR_MAX, tmpdirTooLong } from './p7-rehearsal-limits.js';

/** The same tables as tests/p7-rehearsal-guard.check.ts (3 allowed labels, 11 refused ones). */
const allowedCharacters = 'abcdefghijklmnopqrstuvwxyz0123456789';
const allowedLabels: string[] = [];
for (let start = 0; start < allowedCharacters.length; start += LABEL_MAX) {
  allowedLabels.push(allowedCharacters.slice(start, start + LABEL_MAX).padEnd(LABEL_MIN, 'a'));
}
const otherCharacterLabels = ['P7RH', 'p7"rh', "p7'rh", 'p7;rh', 'p7 rh', 'p7-rh', 'p7_rh', 'p7.rh', 'p7\nrh', 'p７rh', ''];

/** The default rehearsal label of the .check.ts files, padded or cut to the boundaries. */
const rehearsalLabel = 'p7rh';
const labelAtMax = rehearsalLabel.padEnd(LABEL_MAX, 'l').slice(0, LABEL_MAX);
const labelAtMin = rehearsalLabel.slice(0, LABEL_MIN);

describe('the rehearsal label limits (tests/p7-rehearsal-limits.ts) in the ordinary run', () => {
  it('the checklist states the limits: label 2–16 of [a-z0-9], REHEARSAL_TMPDIR at most 40 characters', async () => {
    expect([LABEL_MIN, LABEL_MAX, TMPDIR_MAX]).toEqual([2, 16, 40]);
    const checklist = await readFile(path.resolve('docs/operations/GO_LIVE_REHEARSAL_CHECKLIST.md'), 'utf8');
    const labelRange = /英小文字と数字 (\d+)〜(\d+)/.exec(checklist);
    const both = /名札 (\d+)〜(\d+) 字・`REHEARSAL_TMPDIR` (\d+) 字以内は、2 つの試験で同じ上限/.exec(checklist);
    const command = /REHEARSAL_TMPDIR=<(\d+) 文字以内/.exec(checklist);
    expect(labelRange?.slice(1).map(Number)).toEqual([LABEL_MIN, LABEL_MAX]);
    expect(both?.slice(1).map(Number)).toEqual([LABEL_MIN, LABEL_MAX, TMPDIR_MAX]);
    expect(command?.slice(1).map(Number)).toEqual([TMPDIR_MAX]);
  });

  it('the tables are what they claim: 3 allowed labels cover every lowercase letter and digit, 11 other labels, all but the empty one within the length limits', () => {
    expect(allowedLabels).toHaveLength(3);
    expect(otherCharacterLabels).toHaveLength(11);
    expect([...new Set(allowedLabels.join(''))].sort().join('')).toBe([...allowedCharacters].sort().join(''));
    for (const candidate of [...allowedLabels, ...otherCharacterLabels.filter((value) => value !== '')]) {
      expect(candidate.length, JSON.stringify(candidate)).toBeGreaterThanOrEqual(LABEL_MIN);
      expect(candidate.length, JSON.stringify(candidate)).toBeLessThanOrEqual(LABEL_MAX);
    }
  });

  it('accepts the 3 labels that hold every lowercase letter and digit', () => {
    for (const candidate of allowedLabels) expect(LABEL_PATTERN.test(candidate), candidate).toBe(true);
  });

  it('refuses the 11 labels of an allowed length with a character outside [a-z0-9], and the empty label', () => {
    for (const candidate of otherCharacterLabels) expect(LABEL_PATTERN.test(candidate), JSON.stringify(candidate)).toBe(false);
  });

  it('accepts a label of exactly the minimum and the maximum length and refuses one character past either', () => {
    expect(labelAtMax).toHaveLength(LABEL_MAX);
    expect(labelAtMin).toHaveLength(LABEL_MIN);
    expect(LABEL_PATTERN.test(labelAtMax)).toBe(true);
    expect(LABEL_PATTERN.test(labelAtMin)).toBe(true);
    expect(LABEL_PATTERN.test(`${labelAtMax}l`)).toBe(false);
    expect(LABEL_PATTERN.test(labelAtMin.slice(0, LABEL_MIN - 1))).toBe(false);
  });

  it('the REHEARSAL_TMPDIR boundary: a 40-character absolute path is within the limit, 41 is past it', () => {
    const tmpAtMax = `/${'r'.repeat(TMPDIR_MAX - 1)}`;
    expect(tmpAtMax).toHaveLength(40);
    // p7-lowfix-accept1 L-2: the comparison the two .check.ts files call (tmpdirTooLong), not a copy of it.
    expect(tmpdirTooLong(tmpAtMax)).toBe(false);
    expect(tmpdirTooLong(`${tmpAtMax}r`)).toBe(true);
    expect(tmpdirTooLong('/rh')).toBe(false);
  });
});
