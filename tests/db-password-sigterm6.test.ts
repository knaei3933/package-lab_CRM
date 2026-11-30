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
import ts from 'typescript';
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

const PARSE_ERROR_LINE = "import { x from '@kanei/api';";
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
      // p7/sigterm10 (p7-sigterm9-accept Low-2): a block comment at the head of the line, then a regex with `//` or a quote
      // (N4b, N4c), and the other forms the syntax tree gives.
      "/* c */ const r = /[//]/; import { x } from '@kanei/api';",
      "/* c */ const q = /\"/; const u = \"http://x/\"; import { x } from '@kanei/api';",
      "export * from '@kanei/api';",
      "export * as api from 'apps/api/src/password.js';",
      "export { x } from '../apps/web/lib/a';",
      "import x = require('@kanei/api');",
      "import type X = require('../apps/api/src/a');",
      "type T = import('@kanei/api').X;",
      'const m = require(`@kanei/api`);',
      "const m = import('@kanei/web/next.config.mjs');",
      "const m = require?.('@kanei/api');",
      // A name that is not plain characters is counted (strict; packages/ has none).
      'const m = require(name);',
      'const m = await import(name);',
      'const p = require.resolve(name);',
      'const m = await import(`../apps/${name}/src/a.js`);',
      'const m = require();',
      // p7/sigterm11 (p7-sigterm10-accept Low-B): (a) a call of anything that ends in require, and its resolve. The first two
      // were caught by the character scan of 1d36614 and passed on 82b1ebd.
      "const m = module.require('@kanei/api');",
      "const m = globalThis.require('apps/api/src/a.js');",
      "const m = process.mainModule.require('@kanei/api');",
      "const m = module['require']('@kanei/api');",
      "const m = (require)('@kanei/api');",
      "const p = require['resolve']('@kanei/api');",
      "const p = module.require.resolve('../apps/web/next.config.js');",
      // (b) require.call / require.apply (and on .resolve)
      "const m = require.call(null, '@kanei/api');",
      "const m = require.apply(null, ['@kanei/api']);",
      "const p = require.resolve.call(require, '@kanei/api');",
      "const m = module.require.apply(module, ['apps/api/src/a.js']);",
      // (c) what createRequire(…) gives, under any name
      "import { createRequire } from 'node:module';\nconst m = createRequire(import.meta.url)('@kanei/api');",
      "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst m = req('@kanei/api');",
      "import { createRequire as cr } from 'node:module';\nconst load = cr(import.meta.url);\nload('@kanei/api');",
      "import * as nodeModule from 'node:module';\nconst load = nodeModule.createRequire(import.meta.url);\nload.resolve('@kanei/api');",
      "import { createRequire } from 'module';\nlet req;\nreq = createRequire(import.meta.url);\nreq('@kanei/api');",
      "const { createRequire: make } = await import('node:module');\nmake(import.meta.url)('@kanei/api');",
      "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nreq.call(null, '@kanei/api');",
      // (d) import.meta.resolve
      "const p = import.meta.resolve('@kanei/api');",
      // (e) require (or a createRequire name or result) used as a value
      "const r = require; r('@kanei/api');",
      'use(require);',
      'const o = { require };',
      "const r = module.require; r('@kanei/api');",
      "import { createRequire } from 'node:module';\nconst make = createRequire;\nmake(import.meta.url)('@kanei/api');",
      "import { createRequire } from 'node:module';\nuse(createRequire(import.meta.url));",
      // (f) triple-slash references
      '/// <reference path="../../apps/api/src/password.ts" />\nexport {};',
      '/// <reference types="@kanei/api" />\nexport {};',
      // (a)–(d) with a name that is not plain characters
      'const m = module.require(name);',
      'const m = require.call(null, name);',
      'const m = require.apply(null, names);',
      'const p = import.meta.resolve(name);',
      "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)(name);",
      // A file that does not parse is counted, never passed in silence.
      PARSE_ERROR_LINE
    ];
    for (const line of caught) {
      const hits = appImportsIn(line, names);
      expect(hits, line).not.toEqual([]);
      // p7/sigterm10: each line is caught by what it names, not by a parse error (except the one line that is meant to be one).
      expect(hits.some(hit => hit.startsWith('parse error')), line).toBe(line === PARSE_ERROR_LINE);
    }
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
      "  /*\n   * inside a block comment: import { x } from '@kanei/api';\n   */",
      // p7/sigterm10 (p7-sigterm9-accept Low-2): with the syntax tree, the characters of an import inside a comment, a string
      // or a template are not an import (N1–N3, and O-1, which scan (b) of p7/sigterm9 used to catch).
      "/*\n  inside a block comment with no star: import { x } from '@kanei/api';\n*/",
      "const s = \"import { x } from '@kanei/api';\";",
      "const t = `text\nimport { x } from '@kanei/api';\n`;",
      "const re = /\\/\\//; // import { x } from '@kanei/web';",
      "const m = require('./local.js'); const p = require.resolve('node:path'); const n = await import('@kanei/db');",
      // p7/sigterm11 (p7-sigterm10-accept Low-B): the new reads judge names by the rule of before, and the characters inside
      // strings, comments, eval("…") and new Function("…") still never count; these are not imports either.
      "import x = require('./local.js');",
      "const m = module.require('./local.js'); const p = import.meta.resolve('./b.js'); const c = require.call(null, 'node:path');",
      "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nreq('@kanei/db');",
      '/// <reference path="./local.d.ts" />\n/// <reference types="node" />\nexport {};',
      "// module.require('@kanei/api'); globalThis.require('@kanei/api'); import.meta.resolve('@kanei/api'); const r = require;",
      "const s = \"module.require('@kanei/api') createRequire(import.meta.url)('@kanei/api') require.call(null, '@kanei/api')\";",
      "const t = `import.meta.resolve('@kanei/api') ${0} /// <reference types=\"@kanei/api\" />`;",
      "const v = eval(\"require('@kanei/api')\");",
      "const f = new Function(\"return require('@kanei/api')\");",
      "const u = new URL('../../apps/api/src/a.js', import.meta.url);",
      "/** @type {import('@kanei/api').X} */\nconst x = 1;",
      "declare module '@kanei/api' { export const x: number; }",
      "const o = { require: 1, createRequire: 2 };"
    ];
    for (const line of passed) expect(appImportsIn(line, names), line).toEqual([]);
  });

  it('p7/sigterm11: each new read gives the name itself (or one non-literal hit), never only a side hit', async () => {
    const names = await appWorkspaceNames();
    const exact: [string, string[]][] = [
      ["const m = module.require('@kanei/api');", ['@kanei/api']],
      ["const m = globalThis.require('apps/api/src/a.js');", ['apps/api/src/a.js']],
      ["const m = (require)('@kanei/api');", ['@kanei/api']],
      ["const p = require['resolve']('@kanei/web');", ['@kanei/web']],
      ["const m = require.call(null, '@kanei/api');", ['@kanei/api']],
      ["const m = require.apply(null, ['@kanei/api']);", ['@kanei/api']],
      ["import { createRequire } from 'node:module';\nconst m = createRequire(import.meta.url)('@kanei/api');", ['@kanei/api']],
      ["import { createRequire as cr } from 'node:module';\nconst req = cr(import.meta.url);\nreq('@kanei/api');", ['@kanei/api']],
      ["const p = import.meta.resolve('../apps/api/src/a.js');", ['../apps/api/src/a.js']],
      ['/// <reference path="../../apps/api/src/password.ts" />\nexport {};', ['../../apps/api/src/password.ts']],
      ['/// <reference types="@kanei/api" />\nexport {};', ['@kanei/api']],
      ['const r = require;', ['require used as a value (line 1)']],
      ['const m = require.call(null, name);', ['non-literal require.call() (line 1)']],
      ['const p = import.meta.resolve(name);', ['non-literal import.meta.resolve() (line 1)']]
    ];
    for (const [line, hits] of exact) expect(appImportsIn(line, names), line).toEqual(hits);
  });

  it('p7/sigterm10: each file kind is parsed as its own kind (.ts takes <T>casts, .tsx and .jsx take JSX)', async () => {
    const names = await appWorkspaceNames();
    const cast = "const v = <string>raw; import { x } from '@kanei/api';";
    expect(appImportsIn(cast, names, 'a.ts')).toEqual(['@kanei/api']);
    expect(appImportsIn(cast, names, 'a.mts')).toEqual(['@kanei/api']);
    expect(appImportsIn(cast, names, 'a.cts')).toEqual(['@kanei/api']);
    const jsx = "const p = <p>Don't</p>; const m = require('@kanei/api');";
    expect(appImportsIn(jsx, names, 'a.tsx')).toEqual(['@kanei/api']);
    expect(appImportsIn(jsx, names, 'a.jsx')).toEqual(['@kanei/api']);
    for (const kind of ['a.js', 'a.mjs', 'a.cjs']) expect(appImportsIn("const m = require('apps/api/src/a.js');", names, kind)).toEqual(['apps/api/src/a.js']);
    expect(appImportsIn(cast, names, 'a.tsx')[0], 'a cast does not parse as TSX').toMatch(/^parse error/);
    expect(scriptKindOf('a.d.ts')).toBe(ts.ScriptKind.TS);
    expect(() => scriptKindOf('a.vue')).toThrow();
  });

  it('no source file of packages/ imports apps/ (the seed CLI took the hash from apps/api before)', async () => {
    const names = await appWorkspaceNames();
    const root = path.join(process.cwd(), 'packages');
    const offenders: string[] = [];
    let scanned = 0;
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name) || entry.parentPath.includes('node_modules')) continue;
      const file = path.join(entry.parentPath, entry.name);
      scanned += 1;
      for (const specifier of appImportsIn(await readFile(file, 'utf8'), names, entry.name)) {
        offenders.push(`${path.relative(process.cwd(), file)} → ${specifier}`);
      }
    }
    expect(scanned, 'source files of packages/ were scanned (p7/sigterm10)').toBeGreaterThan(0);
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
 * p7/sigterm7 (p7-sigterm6-accept O-C): the module specifiers in `text` that name apps/: a workspace name of apps/ (or a path
 * under it), or a path with an `apps` segment — `apps/…`, `../apps/…`, `./apps/…`, `/…/apps/…`. Before, only a specifier with
 * `/apps/` in it was seen: `@kanei/api` and `apps/…` passed.
 * p7/sigterm10 (p7-sigterm9-accept Low-2): the specifiers are read from the TypeScript syntax tree (ts.createSourceFile, with the
 * ScriptKind of the file's extension), not from the characters, so a comment, string, template or regex literal can neither
 * hide a real import (N4b, N4c) nor fake one (N1–N3, O-1). Read: import … from / import '…' / import type, export … from /
 * export * from, import x = require('…'), require('…'), require.resolve('…'), dynamic import('…') and import('…') types. A
 * name that is a string or a template without substitutions is judged by its characters; any other name of require(…),
 * import(…) or require.resolve(…) is returned as a hit (strict; packages/ has none). A file with parse errors is returned as
 * a hit too (never passed in silence). The rule for which names count is the one of before.
 * p7/sigterm11 (p7-sigterm10-accept Low-B): also read, with the same rule for names (a name that is not plain characters is a
 * hit): a call of anything that ends in `require` (`module.require(…)`, `globalThis.require(…)`, `X.require(…)`,
 * `X['require'](…)`, `(require)(…)`) and its `.resolve` / `['resolve']`; `require.call(_, '…')` (2nd argument),
 * `require.apply(_, ['…'])` (1st element), the same on `.resolve`; a call of what `createRequire(…)` gives (`createRequire(u)('…')`,
 * `const req = createRequire(u); req('…')`, `req.resolve('…')`, createRequire imported under another name or reached as
 * `m.createRequire`); `import.meta.resolve('…')`; and `/// <reference path|types="…" />` from the parser's `referencedFiles` and
 * `typeReferenceDirectives`. Any other use of `require`, of `X.require`, of a createRequire name or of a `createRequire(…)`
 * result as a value (`const r = require`, `f(require)`, `{ require }`) is a hit as well (strict; packages/ has none of these
 * today). The characters inside strings (`eval("…")`, `new Function("…")`) still never count.
 */
function appImportsIn(text: string, names: string[], fileName = 'inline.tsx'): string[] {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const problems: string[] = [];
  const errors = (file as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
  if (errors.length > 0) problems.push(`parse error (${errors.length} diagnostics)`);
  const specifiers: string[] = [];
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const take = (kind: string, node: ts.Node, argument: ts.Node | undefined) => {
    if (argument !== undefined && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))) {
      specifiers.push(argument.text);
    } else {
      problems.push(`non-literal ${kind} (line ${lineOf(node)})`);
    }
  };
  // p7/sigterm11 (f): the triple-slash references, as the parser lists them.
  for (const reference of [...file.referencedFiles, ...file.typeReferenceDirectives]) specifiers.push(reference.fileName);

  // p7/sigterm11 (c): the local names of createRequire, then the names that hold a createRequire(…) result.
  const createRequireNames = new Set(['createRequire']);
  const requireNames = new Set<string>();
  const nameText = (name: ts.Node | undefined) => (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined);
  const collectCreateRequire = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && nameText(node.propertyName ?? node.name) === 'createRequire') createRequireNames.add(node.name.text);
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && nameText(node.propertyName ?? node.name) === 'createRequire') {
      createRequireNames.add(node.name.text);
    }
    ts.forEachChild(node, collectCreateRequire);
  };
  collectCreateRequire(file);
  const collectRequireNames = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && isCreateRequireCall(node.initializer)) {
      requireNames.add(node.name.text);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) &&
      isCreateRequireCall(node.right)) requireNames.add(node.left.text);
    ts.forEachChild(node, collectRequireNames);
  };

  function bare(expression: ts.Expression): ts.Expression {
    let current = expression;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current)) current = current.expression;
    return current;
  }
  function propertyKey(expression: ts.Expression): string | undefined {
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
    if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) return expression.argumentExpression.text;
    return undefined;
  }
  const isAccess = (node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
    ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
  function isCreateRequireRef(expression: ts.Expression): boolean {
    const target = bare(expression);
    return (ts.isIdentifier(target) && createRequireNames.has(target.text)) || (isAccess(target) && propertyKey(target) === 'createRequire');
  }
  function isCreateRequireCall(expression: ts.Expression): boolean {
    const target = bare(expression);
    return ts.isCallExpression(target) && isCreateRequireRef(target.expression);
  }
  /** `require`, a name that holds createRequire(…), `X.require`, `X['require']`, or `createRequire(…)` itself. */
  function isRequireLike(expression: ts.Expression): boolean {
    const target = bare(expression);
    if (ts.isIdentifier(target)) return target.text === 'require' || requireNames.has(target.text);
    if (isAccess(target)) return propertyKey(target) === 'require';
    return isCreateRequireCall(target);
  }
  function isRequireResolve(expression: ts.Expression): boolean {
    const target = bare(expression);
    return isAccess(target) && propertyKey(target) === 'resolve' && isRequireLike(target.expression);
  }
  collectRequireNames(file);

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) take('import', node, node.moduleSpecifier);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) take('export from', node, node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      take('import = require', node, node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node)) {
      take('import() type', node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
    } else if (ts.isCallExpression(node)) {
      const callee = bare(node.expression);
      const key = isAccess(callee) ? propertyKey(callee) : undefined;
      const object = isAccess(callee) ? bare(callee.expression) : undefined;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) take('import()', node, node.arguments[0]);
      else if (isRequireLike(callee)) take('require()', node, node.arguments[0]);
      else if (key === 'resolve' && object !== undefined && isRequireLike(object)) take('require.resolve()', node, node.arguments[0]);
      else if (key === 'resolve' && object !== undefined && ts.isMetaProperty(object) && object.keywordToken === ts.SyntaxKind.ImportKeyword &&
        object.name.text === 'meta') take('import.meta.resolve()', node, node.arguments[0]);
      else if ((key === 'call' || key === 'apply') && object !== undefined && (isRequireLike(object) || isRequireResolve(object))) {
        const list = node.arguments[1];
        if (key === 'call') take('require.call()', node, list);
        else take('require.apply()', node, list !== undefined && ts.isArrayLiteralExpression(list) ? list.elements[0] : undefined);
      }
    }
    // p7/sigterm11 (e): a require (or createRequire) reference that the reads above do not consume is a hit.
    const used = valueUseOf(node);
    if (used !== undefined) problems.push(`${used} used as a value (line ${lineOf(node)})`);
    ts.forEachChild(node, visit);
  };

  /** The outermost node of `node` through parentheses, `as`, `!`, `<T>` and `satisfies`. */
  function outer(node: ts.Node): ts.Node {
    let current = node;
    while ((ts.isParenthesizedExpression(current.parent) || ts.isAsExpression(current.parent) || ts.isNonNullExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent) || ts.isSatisfiesExpression(current.parent)) && current.parent.expression === current) {
      current = current.parent;
    }
    return current;
  }
  function isCallee(node: ts.Node): boolean {
    const wrapped = outer(node);
    return ts.isCallExpression(wrapped.parent) && wrapped.parent.expression === wrapped;
  }
  /** True when the reference is read by one of the calls above (called, `.resolve(…)`, `.call(…)`, `.apply(…)`). */
  function consumed(node: ts.Node): boolean {
    if (isCallee(node)) return true;
    const wrapped = outer(node);
    const parent = wrapped.parent;
    if (!isAccess(parent) || parent.expression !== wrapped) return false;
    const key = propertyKey(parent);
    if (key === 'call' || key === 'apply') return isCallee(parent);
    if (key !== 'resolve') return false;
    if (isCallee(parent)) return true;
    const above = outer(parent).parent;
    const aboveKey = isAccess(above) && above.expression === outer(parent) ? propertyKey(above) : undefined;
    return (aboveKey === 'call' || aboveKey === 'apply') && isCallee(above);
  }
  function isNamePosition(identifier: ts.Identifier): boolean {
    const parent = identifier.parent;
    if (ts.isShorthandPropertyAssignment(parent)) return false;
    if (ts.isPropertyAccessExpression(parent)) return parent.name === identifier;
    if (ts.isQualifiedName(parent)) return parent.right === identifier;
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === identifier) return true;
    const named = parent as { name?: ts.Node; propertyName?: ts.Node };
    return named.name === identifier || named.propertyName === identifier;
  }
  function valueUseOf(node: ts.Node): string | undefined {
    if (ts.isIdentifier(node) && !isNamePosition(node)) {
      if ((node.text === 'require' || requireNames.has(node.text)) && !consumed(node)) return 'require';
      if (createRequireNames.has(node.text) && !isCallee(node)) return 'createRequire';
    } else if (isAccess(node) && propertyKey(node) === 'require' && !consumed(node)) {
      return 'X.require';
    } else if (isAccess(node) && propertyKey(node) === 'createRequire' && !isCallee(node)) {
      return 'X.createRequire';
    } else if (ts.isCallExpression(node) && isCreateRequireCall(node) && !consumed(node)) {
      const parent = outer(node).parent;
      const stored = (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.initializer === outer(node)) ||
        (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(parent.left) &&
          parent.right === outer(node));
      if (!stored) return 'createRequire(…) result';
    }
    return undefined;
  }
  visit(file);
  const hits = [...new Set(specifiers)].filter(specifier =>
    names.some(name => specifier === name || specifier.startsWith(`${name}/`)) || /(^|\/)apps(\/|$)/.test(specifier));
  return [...problems, ...hits];
}

/** p7/sigterm10: the ScriptKind of a file name's extension (.d.ts is .ts); an extension outside the scanned list throws. */
function scriptKindOf(fileName: string): ts.ScriptKind {
  const extension = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.exec(fileName)?.[1];
  switch (extension) {
    case 'ts': case 'mts': case 'cts': return ts.ScriptKind.TS;
    case 'tsx': return ts.ScriptKind.TSX;
    case 'js': case 'mjs': case 'cjs': return ts.ScriptKind.JS;
    case 'jsx': return ts.ScriptKind.JSX;
    default: throw new Error(`not a scanned file kind: ${fileName}`);
  }
}
