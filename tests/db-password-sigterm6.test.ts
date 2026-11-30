/**
 * p7/sigterm6 (p7-sigterm5-accept O-1): the password hash moved from apps/api/src/password.ts to packages/db/src/password.ts, and
 * the seed CLI no longer imports the API. The stored form must not change by one character: a hash made by the code of before
 * verifies with the code of now and the other way round, through @kanei/db and through the API's re-export. "The code of before"
 * is written out here from apps/api/src/password.ts at 013eff3 (scrypt with Node's defaults, 16-byte salt, 64-byte key,
 * `scrypt:<salt base64>:<key base64>`). Assertions compare booleans and lengths only, so no hash value reaches a test log.
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import * as db from '@kanei/db';
import * as api from '../apps/api/src/password.js';

const scrypt = promisify(scryptCallback);

/** apps/api/src/password.ts hashPassword at 013eff3, as it was. */
async function hashOfBefore(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64) as Buffer;
  return `scrypt:${salt.toString('base64')}:${key.toString('base64')}`;
}

/** apps/api/src/password.ts verifyPassword at 013eff3, as it was. */
async function verifyOfBefore(password: string, stored: string): Promise<boolean> {
  const [algorithm, encodedSalt, encodedKey] = stored.split(':');
  if (algorithm !== 'scrypt' || !encodedSalt || !encodedKey) return false;
  const salt = Buffer.from(encodedSalt, 'base64');
  const expected = Buffer.from(encodedKey, 'base64');
  const actual = await scrypt(password, salt, expected.length) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const INPUTS = ['composite-admin-pass', 'p7-sigterm6 パスワード ✓', 'x', 'a'.repeat(200)];
const STORED_SHAPE = /^scrypt:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]{86}==$/;

describe('the password hash lives in packages/db and its stored form did not change (p7/sigterm6, accept O-1)', () => {
  it('@kanei/db exports hashPassword and verifyPassword, and the API re-exports the very same functions', () => {
    expect(typeof db.hashPassword).toBe('function');
    expect(typeof db.verifyPassword).toBe('function');
    expect(api.hashPassword === db.hashPassword, 'the API hashPassword is the one of @kanei/db').toBe(true);
    expect(api.verifyPassword === db.verifyPassword, 'the API verifyPassword is the one of @kanei/db').toBe(true);
    expect(typeof api.generateInitialPassword, 'generateInitialPassword stays in the API').toBe('function');
  });

  it.each(INPUTS.map(input => [input.length, input] as const))('input of %i characters: now → before and before → now both verify', async (_length, input) => {
    const now = await db.hashPassword(input);
    const before = await hashOfBefore(input);
    expect(now.length, 'the stored form has the length of before (7 + 24 + 1 + 88)').toBe(120);
    expect(STORED_SHAPE.test(now), 'scrypt:<16-byte salt>:<64-byte key> in base64, as before').toBe(true);
    expect(STORED_SHAPE.test(before)).toBe(true);
    expect(await verifyOfBefore(input, now), 'a hash of now verifies with the code of before').toBe(true);
    expect(await db.verifyPassword(input, before), 'a hash of before verifies with the code of now (@kanei/db)').toBe(true);
    expect(await api.verifyPassword(input, before), 'and through the API').toBe(true);
    expect(await db.verifyPassword(input, now)).toBe(true);
    expect(await verifyOfBefore(`${input}?`, now), 'another input does not verify (before)').toBe(false);
    expect(await db.verifyPassword(`${input}?`, before), 'another input does not verify (now)').toBe(false);
  });

  it('two hashes of one input differ (a fresh salt each time), as before', async () => {
    const first = await db.hashPassword('same-input');
    const second = await db.hashPassword('same-input');
    expect(first === second).toBe(false);
  });

  it('a stored value of another shape is refused, as before', async () => {
    const good = await hashOfBefore('shape-input');
    const [, salt, key] = good.split(':');
    for (const stored of ['', 'scrypt', 'scrypt::', `bcrypt:${salt}:${key}`, `scrypt:${salt}:`, `scrypt::${key}`]) {
      expect(await db.verifyPassword('shape-input', stored)).toBe(await verifyOfBefore('shape-input', stored));
      expect(await db.verifyPassword('shape-input', stored)).toBe(false);
    }
  });

  it('the import check sees every way to name apps/ (p7/sigterm7, accept O-C)', async () => {
    const names = await appWorkspaceNames();
    expect(names, 'the workspace names are read from apps/*/package.json').toEqual(expect.arrayContaining(['@kanei/api', '@kanei/web']));
    const caught = [
      "import { hashPassword } from '@kanei/api';",
      "import { x } from '@kanei/api/src/password.js';",
      "import { x } from '@kanei/web/lib/a';",
      "import { x } from 'apps/api/src/password.js';",
      "import { x } from '../apps/api/src/password.js';",
      "import { x } from '../../../apps/api/src/password.js';",
      "import { x } from './apps/api';",
      "import { x } from '/root/repo/apps/api/src/password.js';",
      "export { x } from 'apps/api/src/password.js';",
      "import 'apps/api/src/side-effect.js';",
      "const m = await import('@kanei/api');",
      "const m = await import(`../apps/api/src/password.js`);",
      "const m = require('apps/api/src/password.js');",
      'import type { X } from "@kanei/api";',
      // p7/sigterm8 (accept L-2): require.resolve, and code after a string that holds `//` or `/*`.
      "const p = require.resolve('@kanei/api');",
      "const p = require.resolve( `../apps/web/next.config.js` );",
      "const u = 'http://127.0.0.1/'; import { x } from '@kanei/api';",
      'const g = "/*"; import { x } from "apps/api/src/a.js"; const h = "*/";',
      "/* a block comment */ import { x } from '@kanei/web';",
      // p7/sigterm9 (accept L-D): a regex literal with a quote or `//`, or a JSX apostrophe, before a real import (X1–X5).
      "const q = /\"/; const u = \"http://x/\"; import { x } from '@kanei/api';",
      "const p = <p>Don't</p>; const u = 'http://x/'; const m = require('@kanei/api');",
      "const q = /'/;\nconst g = '/*';\nimport { x } from '@kanei/api';\nconst h = '*/';",
      "const p = <p>it's</p>; const g = '/*'; import { x } from '@kanei/web';",
      "const r = /[//]/; import { x } from '@kanei/api';",
      // The price of scan (b): a code line with a trailing comment that quotes an import is caught (it passed before).
      "const re = /\\/\\//; // import { x } from '@kanei/web';"
    ];
    for (const line of caught) expect(appImportsIn(line, names), line).not.toEqual([]);
    const passed = [
      "import { hashPassword } from './password.js';",
      "import { x } from '@kanei/core';",
      "import { x } from '@kanei/apiary';",
      "import { x } from 'apps-helper';",
      "import { x } from './myapps/a';",
      "import { x } from 'node:path';",
      "// a comment that names apps/api/src/password.ts is not an import",
      // p7/sigterm8 (accept L-2, mutant F1): a comment that quotes an old import is not an import.
      "// before p7/sigterm6 this was: import { hashPassword } from '@kanei/api';",
      "/* import { x } from '@kanei/api'; */",
      "/**\n * const m = require('apps/api/src/password.js');\n */",
      "  // indented: import { x } from '@kanei/api';",
      "  /*\n   * inside a block comment: import { x } from '@kanei/api';\n   */"
    ];
    for (const line of passed) expect(appImportsIn(line, names), line).toEqual([]);
  });

  it('no source file of packages/ imports apps/ (the seed CLI took the hash from apps/api before)', async () => {
    const names = await appWorkspaceNames();
    const root = path.join(process.cwd(), 'packages');
    const offenders: string[] = [];
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name) || entry.parentPath.includes('node_modules')) continue;
      const file = path.join(entry.parentPath, entry.name);
      for (const specifier of appImportsIn(await readFile(file, 'utf8'), names)) {
        offenders.push(`${path.relative(process.cwd(), file)} → ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

/** The package names of the workspaces under apps/ (apps/*\/package.json `name`), e.g. @kanei/api and @kanei/web. */
async function appWorkspaceNames(): Promise<string[]> {
  const apps = path.join(process.cwd(), 'apps');
  const names: string[] = [];
  for (const entry of await readdir(apps, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const { name } = JSON.parse(await readFile(path.join(apps, entry.name, 'package.json'), 'utf8')) as { name?: unknown };
      if (typeof name === 'string' && name) names.push(name);
    } catch { /* a folder without package.json is not a workspace */ }
  }
  return names;
}

/**
 * p7/sigterm7 (p7-sigterm6-accept O-C): the module specifiers in `text` (from '…', import '…', import(…), require(…)) that name
 * apps/: a workspace name of apps/ (or a path under it), or a path with an `apps` segment — `apps/…`, `../apps/…`, `./apps/…`,
 * `/…/apps/…`. Before, only a specifier with `/apps/` in it was seen: `@kanei/api` and `apps/…` passed.
 */
function appImportsIn(text: string, names: string[]): string[] {
  // p7/sigterm8 (p7-sigterm7-accept L-2): comments are removed first (a comment that quotes an old import is not an import), and
  // require.resolve(…) is seen too.
  // p7/sigterm9 (p7-sigterm8-accept L-D): withoutComments does not understand a regex literal that holds a quote (/"/, /'/) or
  // `//` (/[//]/), nor a JSX text with an apostrophe, and then blanks a real import. So two scans run and a hit in either one
  // counts: (a) the code with its comments removed, (b) the raw lines whose head (after blanks) is not `//`, `/*` or `*`.
  // The price of (b): a code line with a trailing comment that quotes an import is caught too (packages/ has none).
  const specifiersIn = (code: string) =>
    [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\brequire\.resolve\s*\(\s*)(['"`])([^'"`]+)\1/g)]
      .map(match => match[2] ?? '');
  const codeLines = text.split('\n').filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line)).join('\n');
  const specifiers = [...new Set([...specifiersIn(withoutComments(text)), ...specifiersIn(codeLines)])];
  return specifiers.filter(specifier =>
    names.some(name => specifier === name || specifier.startsWith(`${name}/`)) || /(^|\/)apps(\/|$)/.test(specifier));
}

/**
 * p7/sigterm8 (p7-sigterm7-accept L-2): `text` with its `//` and `/* *\/` comments blanked out (newlines kept). A `//` or `/*`
 * inside a '…', "…" or `…` string is left alone, and a backslash skips the next character everywhere (so a regex literal such
 * as /\/\// is not taken for a comment). A regex literal that holds a bare quote is not understood; packages/ has none.
 */
function withoutComments(text: string): string {
  let out = '';
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    const next = text[index + 1] ?? '';
    if (char === '\\') {
      out += char + next;
      index += 1;
    } else if (quote) {
      if (char === quote) quote = '';
      out += char;
    } else if (char === "'" || char === '"' || char === '`') {
      quote = char;
      out += char;
    } else if (char === '/' && next === '/') {
      const end = text.indexOf('\n', index);
      index = (end === -1 ? text.length : end) - 1;
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += text.slice(index, stop).replace(/[^\n]/g, ' ');
      index = stop - 1;
    } else {
      out += char;
    }
  }
  return out;
}
