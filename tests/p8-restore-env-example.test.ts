/**
 * p8/lows-ui F3 (p7-rehearsal F3): calling scripts/restore-verification.sh directly needs variables that
 * run-restore-drill.sh sets by itself (RESTORE_TARGET_DB, RESTORED_STORAGE_DIR, and the optional
 * RESTORE_REPORT). ops/kanei-restore-drill.env.example names every variable the script requires, either
 * as a drill line or, for the three the drill sets, as a commented-out name with its meaning only.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const scriptText = () => readFile(path.resolve('scripts/restore-verification.sh'), 'utf8');
const exampleText = () => readFile(path.resolve('ops/kanei-restore-drill.env.example'), 'utf8');

/** The names of the script's `for name in … ; do require "$name"` loop. */
function requiredBy(script: string): string[] {
  const loop = /for name in ([\s\S]*?); do\s+require "\$name"/.exec(script);
  if (!loop) throw new Error('restore-verification.sh: the require loop was not found');
  return loop[1]!.replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
}
const activeNames = (example: string) =>
  example.split('\n').filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line)).map((line) => line.slice(0, line.indexOf('=')));
const commentedLines = (example: string) => example.split('\n').filter((line) => /^#[A-Z][A-Z0-9_]*=/.test(line));
const commentedNames = (example: string) => commentedLines(example).map((line) => line.slice(1, line.indexOf('=')));

describe('restore-drill env example names what restore-verification.sh needs when called directly (F3)', () => {
  it('reads the require loop of the script (the cases below are not vacuous)', async () => {
    const required = requiredBy(await scriptText());
    expect(required).toContain('RESTORE_TARGET_DB');
    expect(required).toContain('RESTORED_STORAGE_DIR');
    expect(required.length).toBeGreaterThanOrEqual(9);
  });

  it('every required variable is a drill line or a commented-out name, and RESTORE_REPORT is named too', async () => {
    const example = await exampleText();
    const named = new Set([...activeNames(example), ...commentedNames(example)]);
    const missing = requiredBy(await scriptText()).filter((name) => !named.has(name));
    expect(missing).toEqual([]);
    expect(commentedNames(example)).toContain('RESTORE_REPORT');
  });

  it('the drill sets RESTORE_TARGET_DB, RESTORED_STORAGE_DIR and RESTORE_REPORT itself, so the example keeps them commented out', async () => {
    const active = activeNames(await exampleText());
    for (const name of ['RESTORE_TARGET_DB', 'RESTORED_STORAGE_DIR', 'RESTORE_REPORT']) expect(active, name).not.toContain(name);
    const drill = await readFile(path.resolve('scripts/run-restore-drill.sh'), 'utf8');
    for (const name of ['RESTORE_TARGET_DB', 'RESTORED_STORAGE_DIR', 'RESTORE_REPORT']) expect(drill, name).toMatch(new RegExp(`^\\s*${name}="\\$`, 'm'));
  });

  it('the commented-out lines hold a name and a meaning only: no value, path, URL or password', async () => {
    const lines = commentedLines(await exampleText());
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      const after = line.slice(line.indexOf('=') + 1);
      expect(after, line).toMatch(/^\s+\S/); // a blank between `=` and the meaning: nothing is assigned
      expect(after, line).not.toMatch(/postgres(ql)?:\/\/|\/var\/|\/etc\/|<[^>]*>/);
    }
  });
});
