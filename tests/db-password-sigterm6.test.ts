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
/** p7/sigterm13 (p7-sigterm12-accept Low-3): the keys that reach a loader when read off `module` or `Module`. */
const LOAD_KEYS = new Set(['require', '_load', 'createRequire']);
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

  it('p7/sigterm12: the 8 reads that passed (Low-2) are hits, and a type, a local require or o.require no longer is (Low-3)', async () => {
    const names = await appWorkspaceNames();
    // Low-2 (k01, k02, k04, k06, k07, k09, k10, k28 of p7-sigterm11-accept2), with their exact hits.
    const lowTwo: [string, string, string[]][] = [
      ["const { require: r } = module;\nr('@kanei/api');", 'a.js', ['require destructured (line 1)']],
      ["const { require: load } = globalThis;\nload('@kanei/api');", 'a.js', ['require destructured (line 1)']],
      ["import Module from 'node:module';\nModule._load('@kanei/api', null, false);", 'a.mjs', ['@kanei/api']],
      ["module.constructor._load('@kanei/api', module, false);", 'a.cjs', ['@kanei/api']],
      ["const m = module['req' + 'uire']('@kanei/api');", 'a.js', ['computed member call (line 1)']],
      ["const res = import.meta.resolve;\nexport const p = res('@kanei/api');", 'a.mjs', ['import.meta used as a value (line 1)']],
      ["const { resolve } = import.meta;\nexport const p = resolve('@kanei/api');", 'a.mjs', ['import.meta used as a value (line 1)']],
      ["import { x } from '#kanei-api';\nexport { x };", 'a.ts', ['#kanei-api']],
      // the same reads in other spellings
      ['const { require } = module;', 'a.js', ['require destructured (line 1)']],
      ['const { _load: l } = Module;', 'a.js', ['_load destructured (line 1)']],
      ["const { ['req' + 'uire']: r } = module;", 'a.js', ['computed destructured key (line 1)']],
      ['const l = Module._load;', 'a.js', ['X._load used as a value (line 1)']],
      ["Module._load(name, null, false);", 'a.js', ['non-literal X._load() (line 1)']],
      ["module[key].call(module, '@kanei/api');", 'a.js', ['computed member call (line 1)']],
      ['const meta = import.meta;', 'a.mjs', ['import.meta used as a value (line 1)']],
      ["export const p = import.meta['resolve'];", 'a.mjs', ['import.meta used as a value (line 1)']],
      ["export * from '#internal/a';", 'a.ts', ['#internal/a']]
    ];
    for (const [line, kind, hits] of lowTwo) expect(appImportsIn(line, names, kind), line).toEqual(hits);

    // Low-3 (q01, q03, q04 of p7-sigterm11-accept2) and the like: no hit.
    const notHits: [string, string][] = [
      ['export function flag(o: { require?: boolean }) { return o.require ?? false; }', 'a.ts'],
      ['export type R = NodeJS.Require;\nexport type S = typeof require;', 'a.ts'],
      ["function needs(require: string) { return require.length; }\nexport const n = needs('x');", 'a.ts'],
      ['export declare function load(r: typeof require): void;\nexport declare const s: typeof require.resolve;', 'a.d.ts'],
      ['declare const require: NodeRequire;\nexport type T = typeof require;', 'a.d.ts'],
      ['const options = { require: true };\nexport const r = options.require;', 'a.ts'],
      ['export const pick = (settings: { require?: string }) => settings.require;', 'a.ts'],
      ['const [require] = [1];\nexport const n = require + 1;', 'a.js'],
      ['export function make(require: () => void) { return [require]; }', 'a.js'],
      ["import { readFile } from 'node:fs/promises';\nexport const u = new URL('./a.json', import.meta.url);\nvoid readFile;", 'a.mjs'],
      ["export const p = import.meta.resolve('./b.js');", 'a.mjs']
    ];
    for (const [line, kind] of notHits) expect(appImportsIn(line, names, kind), line).toEqual([]);

    // The edges of Low-3 that stay hits: the name of a local require is still judged, an ambient or createRequire one and
    // X.require on anything but a parameter or an object literal still count.
    const stillHits: [string, string, string[]][] = [
      ["export function f(require: (n: string) => unknown) { return require('@kanei/api'); }", 'a.ts', ['@kanei/api']],
      ['declare const require: NodeRequire;\nexport const r = require;', 'a.ts', ['require used as a value (line 2)']],
      ["import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const r = require;", 'a.mjs',
        ['require used as a value (line 3)']],
      ["const g = globalThis;\nconst r = g.require;\nr('@kanei/api');", 'a.js', ['X.require used as a value (line 2)']],
      ['export const r = module.require;', 'a.js', ['X.require used as a value (line 1)']],
      ['export const r = typeof require;', 'a.js', ['require used as a value (line 1)']]
    ];
    for (const [line, kind, hits] of stillHits) expect(appImportsIn(line, names, kind), line).toEqual(hits);
  });

  it('p7/sigterm13: o.require off an options object only (Low-2), key strings handed to a call (Low-3), import.meta paths and an options _load (Low-4)', async () => {
    const names = await appWorkspaceNames();
    // Low-2 (rx1–rx5 of p7-sigterm12-accept, hits on 1498dee, missed on 995b0fe) and the edges of an options object: hits.
    const lowTwo: [string, string, string[]][] = [
      ["function load(o) { return o.require.bind(o); }\nconst r = load(module);\nr('@kanei/api');", 'a.cjs', ['X.require used as a value (line 1)']],
      ["const o = { __proto__: module };\nconst r = o.require.bind(module);\nr('@kanei/api');", 'a.cjs', ['X.require used as a value (line 2)']],
      ["function f(o) { const r = o.require; return r.call(o, '@kanei/api'); }\nf(module);", 'a.cjs', ['X.require used as a value (line 1)']],
      ["export function get(m) { const require = m.require.bind(m); return require; }\nget(module)('@kanei/api');", 'a.js',
        ['X.require used as a value (line 1)']],
      ["const pick = (o) => o.require;\npick(module).call(module, '@kanei/api');", 'a.cjs', ['X.require used as a value (line 1)']],
      ['export function f(o: { require: (n: string) => unknown }) { return o.require; }', 'a.ts', ['X.require used as a value (line 1)']],
      ['export function f(o: { require(n: string): unknown }) { return o.require; }', 'a.ts', ['X.require used as a value (line 1)']],
      ['export function f(o: { require?: boolean | Function }) { return o.require; }', 'a.ts', ['X.require used as a value (line 1)']],
      ['export function f(o: any) { return o.require; }', 'a.ts', ['X.require used as a value (line 1)']],
      ['interface Options { require?: boolean }\nexport function f(o: Options) { return o.require; }', 'a.ts', ['X.require used as a value (line 2)']],
      ['let o = { require: true };\nexport const r = o.require;', 'a.ts', ['X.require used as a value (line 2)']],
      ['const o = { require: true, ...module };\nexport const r = o.require;', 'a.js', ['X.require used as a value (line 2)']],
      ["const o = { require: true, ['__proto__']: module };\nexport const r = o.require;", 'a.js', ['X.require used as a value (line 2)']],
      ['const o = { require: module.require };\nexport const r = o.require;', 'a.js',
        ['X.require used as a value (line 1)', 'X.require used as a value (line 2)']],
      ['export function f(o: { _load: (n: string) => unknown }) { const l = o._load; return l; }', 'a.ts', ['X._load used as a value (line 1)']],
      ['export function f(o) { return o._load; }', 'a.js', ['X._load used as a value (line 1)']]
    ];
    for (const [line, kind, hits] of lowTwo) expect(appImportsIn(line, names, kind), line).toEqual(hits);

    // Low-3 (dn1, dn2): the key handed to a call, whatever the call.
    const lowThree: [string, string, string[]][] = [
      ["const r = Reflect.get(module, 'require');\nr.call(module, '@kanei/api');", 'a.cjs', ["'require' handed to a call (line 1)"]],
      ["const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(module), 'require');\nd.value.call(module, '@kanei/api');", 'a.cjs',
        ["'require' handed to a call (line 1)"]],
      ["const l = Reflect.get(Module, '_load');", 'a.js', ["'_load' handed to a call (line 1)"]],
      ['const c = Reflect.get(nodeModule, "createRequire");', 'a.mjs', ["'createRequire' handed to a call (line 1)"]],
      ['const r = Reflect.get(module, `require`);', 'a.js', ["'require' handed to a call (line 1)"]],
      ["const r = new Accessor(module, ('require'));", 'a.js', ["'require' handed to a call (line 1)"]]
    ];
    for (const [line, kind, hits] of lowThree) expect(appImportsIn(line, names, kind), line).toEqual(hits);

    // Low-4 (fp1, fp2) and the options objects of Low-2: no hit. The words inside strings and comments never count.
    const notHits: [string, string][] = [
      ['export const d = import.meta.dirname;', 'a.mjs'],
      ['export const f = import.meta.filename;', 'a.mjs'],
      ['export function go(o: { _load?: () => void }) { const f = o._load; return f; }', 'a.ts'],
      ['const options = { _load: false };\nexport const l = options._load;', 'a.ts'],
      ["export function flag(o: { require?: boolean | 'always' | null }) { return o.require ?? false; }", 'a.ts'],
      ["export const s = \"Reflect.get(module, 'require')\";\n// Reflect.get(module, 'require')\nexport const k = 'require';", 'a.js'],
      ["export const n = String('required');\nexport const o = { require: 'x' };", 'a.js']
    ];
    for (const [line, kind] of notHits) expect(appImportsIn(line, names, kind), line).toEqual([]);

    // The other reads of import.meta stay hits.
    const metaHits: [string, string, string[]][] = [
      ['export const m = import.meta.main;', 'a.mjs', ['import.meta used as a value (line 1)']],
      ["export const d = import.meta['dir' + 'name'];", 'a.mjs', ['import.meta used as a value (line 1)']],
      ['export const r = import.meta.require;', 'a.mjs', ['X.require used as a value (line 1)', 'import.meta used as a value (line 1)']]
    ];
    for (const [line, kind, hits] of metaHits) expect(appImportsIn(line, names, kind), line).toEqual(hits);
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
 * p7/sigterm12 (p7-sigterm11-accept2 Low-2): also hits (strict; packages/ has none of these today): a destructured `require`
 * or `_load` key (`const { require: r } = module`); a call of `X._load(…)` (its name is judged as above) and `X._load` as a
 * value; a call through a key that is not plain characters (`module['req' + 'uire'](…)`, and `.call` / `.apply` / `.bind`
 * on one); any read of `import.meta` other than `.url` and a called `.resolve` (`const res = import.meta.resolve`,
 * `const { resolve } = import.meta`); and a name that starts with `#` (a package.json `imports` alias, whose target is not
 * read here).
 * p7/sigterm12 (p7-sigterm11-accept2 Low-3): the value-use hits above no longer count a name in a type (`typeof require`
 * inside a type), a `require` the file declares itself (a parameter, variable, function or import that is not `declare`d
 * and does not hold a createRequire(…) result), or `o.require` read on a parameter `o` or on a local whose value is an
 * object literal. A call of such a local `require('…')` is still read and judged by its name, and `X.require` on anything
 * else (`module`, `globalThis`, `const g = globalThis`) is still a hit.
 * p7/sigterm13 (p7-sigterm12-accept Low-2): that `o.require` exclusion was too wide — `module` handed to an untyped parameter or
 * put in `{ __proto__: module }` and read with `.bind` passed. It now holds only for an options object (see isOptionsObject): a
 * parameter typed with a type literal whose `require` is of an inert type (`{ require?: boolean }`), or a `const` object
 * literal without `__proto__`, spread or computed key that holds `require` as an inert literal. Low-3: the key 'require',
 * '_load' or 'createRequire' handed as an argument to any call or `new` is a hit (`Reflect.get(module, 'require')`, a property
 * descriptor of it). Low-4: `import.meta.dirname` and `import.meta.filename` are read like `.url`, and `o._load` read off an
 * options object (the same rule; a `_load` that is a function without parameters counts as inert there) is no hit.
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
  /** p7/sigterm12 (Low-2): `X[<not plain characters>]`. */
  const isComputedAccess = (node: ts.Node): boolean =>
    ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression);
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
      } else if (key === '_load' && object !== undefined) take('X._load()', node, node.arguments[0]);
      // p7/sigterm12 (Low-2): a call through a key that is not plain characters, or .call / .apply / .bind on one.
      const through = (key === 'call' || key === 'apply' || key === 'bind') && object !== undefined ? object : callee;
      if (isComputedAccess(through)) problems.push(`computed member call (line ${lineOf(node)})`);
    }
    // p7/sigterm12 (Low-2): a destructured require or _load key (and a destructured key that is not plain characters).
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const keyNode = node.propertyName ?? node.name;
      const keyName = nameText(keyNode);
      if (keyName === 'require' || keyName === '_load') problems.push(`${keyName} destructured (line ${lineOf(node)})`);
      else if (ts.isComputedPropertyName(keyNode) && !ts.isStringLiteralLike(keyNode.expression)) {
        problems.push(`computed destructured key (line ${lineOf(node)})`);
      }
    }
    // p7/sigterm13 (p7-sigterm12-accept Low-3): the key 'require', '_load' or 'createRequire' handed to any call or `new`
    // (`Reflect.get(module, 'require')`, `Object.getOwnPropertyDescriptor(…, 'require')`) is a hit (strict; packages/ has none).
    if (ts.isStringLiteralLike(node) && LOAD_KEYS.has(node.text)) {
      const holder = outer(node).parent;
      if ((ts.isCallExpression(holder) || ts.isNewExpression(holder)) && (holder.arguments ?? []).some(argument => argument === outer(node))) {
        problems.push(`'${node.text}' handed to a call (line ${lineOf(node)})`);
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
  /** p7/sigterm12 (Low-3): true inside a type (`typeof require` in a type, a type reference), never in an expression. */
  function inType(node: ts.Node): boolean {
    return ts.findAncestor(node.parent, candidate => ts.isTypeQueryNode(candidate) || ts.isTypeReferenceNode(candidate)) !== undefined;
  }
  function bindsName(name: ts.BindingName, text: string): boolean {
    if (ts.isIdentifier(name)) return name.text === text;
    return name.elements.some(element => !ts.isOmittedExpression(element) && bindsName(element.name, text));
  }
  /** The node that declares `text` in the scope list of `scope` (parameters, statements, imports), if any. */
  function declarationIn(scope: ts.Node, text: string): ts.Node | undefined {
    if (ts.isFunctionLike(scope)) {
      const parameter = scope.parameters.find(candidate => bindsName(candidate.name, text));
      if (parameter !== undefined) return parameter;
      if ((ts.isFunctionExpression(scope) || ts.isClassExpression(scope)) && scope.name?.text === text) return scope;
    }
    if (ts.isCatchClause(scope) && scope.variableDeclaration !== undefined && bindsName(scope.variableDeclaration.name, text)) {
      return scope.variableDeclaration;
    }
    if ((ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) && scope.initializer !== undefined &&
      ts.isVariableDeclarationList(scope.initializer)) {
      return scope.initializer.declarations.find(declaration => bindsName(declaration.name, text));
    }
    const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) ? scope.statements
      : ts.isCaseBlock(scope) ? scope.clauses.flatMap(clause => [...clause.statements]) : [];
    for (const statement of statements) {
      if (ts.isVariableStatement(statement)) {
        const found = statement.declarationList.declarations.find(declaration => bindsName(declaration.name, text));
        if (found !== undefined) return found;
      } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === text) {
        return statement;
      } else if (ts.isImportEqualsDeclaration(statement) && statement.name.text === text) {
        return statement;
      } else if (ts.isImportDeclaration(statement) && statement.importClause !== undefined) {
        const clause = statement.importClause;
        if (clause.name?.text === text) return clause;
        const bindings = clause.namedBindings;
        if (bindings !== undefined && ts.isNamespaceImport(bindings) && bindings.name.text === text) return bindings;
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          const specifier = bindings.elements.find(element => element.name.text === text);
          if (specifier !== undefined) return specifier;
        }
      }
    }
    return undefined;
  }
  /** The declaration that `identifier` refers to in this file (nearest scope first), or undefined for a free name. */
  function localDeclarationOf(identifier: ts.Identifier): ts.Node | undefined {
    for (let scope: ts.Node | undefined = identifier.parent; scope !== undefined; scope = scope.parent) {
      const found = declarationIn(scope, identifier.text);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  /** A declaration that gives a real local value (not `declare`d, not in a declaration file). */
  function isRealLocal(declaration: ts.Node | undefined): declaration is ts.Node {
    return declaration !== undefined && !file.isDeclarationFile && ts.findAncestor(declaration, candidate =>
      ts.canHaveModifiers(candidate) && (ts.getModifiers(candidate) ?? []).some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) === undefined;
  }
  /** p7/sigterm13: a type that holds no function — boolean, string, number, bigint, undefined, a literal, or a union of them. */
  function isInertType(type: ts.TypeNode): boolean {
    if (type.kind === ts.SyntaxKind.BooleanKeyword || type.kind === ts.SyntaxKind.StringKeyword || type.kind === ts.SyntaxKind.NumberKeyword ||
      type.kind === ts.SyntaxKind.BigIntKeyword || type.kind === ts.SyntaxKind.UndefinedKeyword || ts.isLiteralTypeNode(type)) return true;
    if (ts.isParenthesizedTypeNode(type)) return isInertType(type.type);
    return ts.isUnionTypeNode(type) && type.types.every(isInertType);
  }
  /** p7/sigterm13: a value that is no function — a string, number, bigint, true, false, null or undefined literal. */
  function isInertValue(expression: ts.Expression): boolean {
    const value = bare(expression);
    return ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || ts.isBigIntLiteral(value) || value.kind === ts.SyntaxKind.TrueKeyword ||
      value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === 'undefined') ||
      (ts.isPrefixUnaryExpression(value) && ts.isNumericLiteral(value.operand));
  }
  /**
   * p7/sigterm12 (Low-3), narrowed by p7/sigterm13 (p7-sigterm12-accept Low-2, Low-4): `o` of `o.require` / `o._load` is an
   * options object, so reading that key is no load —
   *  - a parameter with a type literal written on it whose `key` member is a property of an inert type (`{ require?: boolean }`);
   *    for `_load` also a function type without parameters (`{ _load?: () => void }`), which can be given no module name;
   *  - or a `const` whose value is an object literal with no `__proto__`, no spread and no computed key, holding `key` as an
   *    inert literal (`{ require: true }`).
   * A parameter without a type, with a type that is not a type literal (`any`, an interface) or with a function-typed `require`,
   * and a literal with `__proto__: module`, are no options object: their `o.require` is still a hit.
   */
  function isOptionsObject(base: ts.Expression, key: 'require' | '_load'): boolean {
    if (!ts.isIdentifier(base)) return false;
    const declaration = localDeclarationOf(base);
    if (!isRealLocal(declaration)) return false;
    if (ts.isParameter(declaration)) {
      if (!ts.isIdentifier(declaration.name) || declaration.dotDotDotToken !== undefined || declaration.type === undefined ||
        !ts.isTypeLiteralNode(declaration.type)) return false;
      if (declaration.type.members.some(member => member.name !== undefined && ts.isComputedPropertyName(member.name))) return false;
      const members = declaration.type.members.filter(member => nameText(member.name) === key);
      if (members.length !== 1) return false;
      const member = members[0]!;
      if (!ts.isPropertySignature(member) || member.type === undefined) return false;
      return isInertType(member.type) || (key === '_load' && ts.isFunctionTypeNode(member.type) && member.type.parameters.length === 0);
    }
    if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) || declaration.initializer === undefined) return false;
    const list = declaration.parent;
    if (!ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const) return false;
    const literal = bare(declaration.initializer);
    if (!ts.isObjectLiteralExpression(literal)) return false;
    let holdsKey = false;
    for (const property of literal.properties) {
      if (ts.isSpreadAssignment(property) || property.name === undefined || ts.isComputedPropertyName(property.name)) return false;
      const name = nameText(property.name);
      if (name === '__proto__') return false;
      if (name !== key) continue;
      if (!ts.isPropertyAssignment(property) || !isInertValue(property.initializer)) return false;
      holdsKey = true;
    }
    return holdsKey;
  }
  /**
   * p7/sigterm12 (Low-2): `import.meta.url`, and `import.meta.resolve` when it is called; any other read is a hit.
   * p7/sigterm13 (p7-sigterm12-accept Low-4): `import.meta.dirname` and `import.meta.filename` (paths, Node 20.11+) are read too.
   */
  function isAllowedMetaRead(meta: ts.MetaProperty): boolean {
    const wrapped = outer(meta);
    const parent = wrapped.parent;
    if (!isAccess(parent) || parent.expression !== wrapped) return false;
    const key = propertyKey(parent);
    return key === 'url' || key === 'dirname' || key === 'filename' || (key === 'resolve' && consumed(meta));
  }
  function valueUseOf(node: ts.Node): string | undefined {
    if (ts.isIdentifier(node) && !isNamePosition(node)) {
      if ((node.text === 'require' || requireNames.has(node.text)) && !consumed(node)) {
        // p7/sigterm12 (Low-3): not in a type, and not a `require` the file declares itself (unless it holds createRequire(…)).
        if (inType(node)) return undefined;
        if (node.text === 'require' && !requireNames.has('require') && isRealLocal(localDeclarationOf(node))) return undefined;
        return 'require';
      }
      if (createRequireNames.has(node.text) && !isCallee(node)) return 'createRequire';
    } else if (isAccess(node) && propertyKey(node) === 'require' && !consumed(node)) {
      if (isOptionsObject(bare(node.expression), 'require')) return undefined;
      return 'X.require';
    } else if (isAccess(node) && propertyKey(node) === '_load' && !isCallee(node)) {
      // p7/sigterm13 (Low-4): the read of `_load` on an options object (same rule as `o.require`) is no load.
      if (isOptionsObject(bare(node.expression), '_load')) return undefined;
      return 'X._load';
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === 'meta' &&
      !isAllowedMetaRead(node)) {
      return 'import.meta';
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
    names.some(name => specifier === name || specifier.startsWith(`${name}/`)) || /(^|\/)apps(\/|$)/.test(specifier) ||
    specifier.startsWith('#'));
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
