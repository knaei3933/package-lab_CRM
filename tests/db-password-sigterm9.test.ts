/**
 * p7/sigterm9 (p7-sigterm8-accept L-C): the constant-time check of tests/db-password-sigterm8.test.ts looked only at lines that
 * name `actual` or `expected`, and only for the characters `timingSafeEqual` inside an import. Two shapes passed it: an early
 * byte-by-byte compare through other names (`const [a, b] = [actual, expected]; … if (a[i] !== b[i]) return false;`) and a
 * local `timingSafeEqual` that shadows the one of node:crypto (`import { timingSafeEqual as nodeTimingSafeEqual }` and
 * `const timingSafeEqual = (l, r) => l.equals(r)`).
 *
 * The rules here do not depend on variable names. Comments are dropped first (password.ts has no string or regex that holds
 * `//` or `/*`), then:
 *  (i)  between the key derivation (`scrypt(` in verifyPassword) and the one `timingSafeEqual(` call there is no comparison
 *       operator (=== !== == !=), no `.equals(`, no `compare(`, no indexed read (`[`), no loop and no array helper on the keys;
 *       the one non-false answer is `timingSafeEqual(<key derived by scrypt>, <other identifier>)` and nothing after it;
 *  (ii) `timingSafeEqual` is imported by its own name (no `as`) from 'node:crypto' or 'crypto', no import renames anything to
 *       it, and the file never declares or assigns that name (const/let/var/function/class, destructuring, `=`).
 * The same checker runs on the real file and on in-memory variants of it, so its reach is shown without editing the product.
 * Failure messages name the rule only, never a source line.
 *
 * p7/sigterm10 (p7-sigterm9-accept Low-1): an early false through a helper function (`if (!sameKey(actual, expected)) return
 * false;` with `sameKey` further down the file) and a compare of a key with itself (`timingSafeEqual(actual, actual)`) passed
 * the rules above. Two more rules are read from the source with its comments and the insides of its strings, templates and
 * regex literals blanked out by the TypeScript parser (so their characters never count):
 *  (i)  + the region (after `scrypt(` up to the one `timingSafeEqual(`) holds no call at all — no `(` after a name (keywords
 *       such as `if (` count too), after `)`, `]` or `>`, no `?.(` and no tagged template — and no assignment;
 *  (i') the answer is `timingSafeEqual(<A>, <B>)` where A is the name of `const <A> = await scrypt(` and B the name of
 *       `const <B> = decodeExact(encodedKey`, read from those declarations (not fixed), and A is not B.
 * The rules of before keep running unchanged on the text without comments (so a string in the region still counts there).
 *
 * p7/sigterm11 (p7-sigterm10-accept Low-A): a getter on Buffer.prototype read by a bare `actual.keyMismatch;` inside
 * `try { … } catch { return false; }` (no call, no assignment in the region) passed every rule above. Two more rules are read
 * from the TypeScript syntax tree (so comments and the insides of strings never count):
 *  (iii) in the statements right under the body of verifyPassword, the statement right after the one `const <A> = await
 *        scrypt(…)` is `return timingSafeEqual(<A>, <B>);` (B an identifier other than A) and it is the last one — no statement
 *        between the two (`try`, an expression, a block, `if`, `;` all count), and neither of them inside a `try`, block or `if`;
 *  (iv)  the file holds no identifier or property name `prototype`, `defineProperty`, `defineProperties`, `setPrototypeOf`,
 *        `getPrototypeOf`, `__proto__`, `__defineGetter__`, `__defineSetter__`, `Proxy`, `Reflect`, `Symbol`, `globalThis` or
 *        `then`, no getter or setter declaration (object literal or class), and no `x[<not a string>]` read (password.ts has none
 *        of them today), so nothing can hang code on a key that the statements of (iii) would run.
 *
 * p7/sigterm12 (p7-sigterm11-accept2 Low-1): four rewrites outside the body of verifyPassword passed every rule above — a
 * `then` getter on Buffer.prototype set up through computed destructuring names (E01, the `await` of (iii) runs it on the
 * derived key), verifyPassword reassigned at the end of the file (E02), `scrypt` wrapped so it compares before returning
 * (E03), and node's crypto.timingSafeEqual replaced through `syncBuiltinESMExports()` (E04). Instead of one more rule per
 * shape, one rule now pins the whole file, read from the syntax tree:
 *  (v) the top-level statements are, in order, exactly the 9 of FILE_TOKEN_FORMS (two imports, `const scrypt =
 *      promisify(scryptCallback)`, `const KEY_LENGTH`, hashPassword, `const SALT_LENGTH`, decodeExact, verifyPassword and,
 *      since p8/lows-signals (p7-sigterm8-accept L-A), isStoredPasswordHash), each
 *      equal token by token, bodies included. Comments and blanks never count; a string counts by its value (so quotes do
 *      not matter) and a module name without its `node:` prefix. Names do not count either: every name declared in the file
 *      (except the two exported functions) is written as `$<n>`, numbered in the order it is first seen, and a use is
 *      matched to its declaration by scope — so renaming a local keeps the rule, and using another binding breaks it. A
 *      top-level `const <name> = '<text>';` (or a template without substitutions) and `void <name>;` whose name is used
 *      nowhere else run no code and are left out, so notes in strings do not break it. password.ts and FILE_TOKEN_FORMS
 *      change in the same commit.
 *
 * p7/sigterm13 (p7-sigterm12-accept Low-1): three rewrites outside password.ts passed every rule above and the behaviour tests —
 * packages/db/src/index.ts exporting a verifyPassword of its own (X1), index.ts replacing crypto's timingSafeEqual and calling
 * syncBuiltinESMExports() (X2), and the current-password check of POST /api/me/password using a compare of its own (X5). (vi),
 * read from the syntax tree (comments and the insides of strings never count):
 *  (vi-a) index.ts and apps/api/src/password.ts each hold their re-export of hashPassword and verifyPassword once, token by
 *         token as REEXPORT_FORMS gives it (the token forms of (v)), and name the two nowhere else;
 *  (vi-b) no source file of apps/ or packages/ names syncBuiltinESMExports, writes a timingSafeEqual property, hands the
 *         string 'timingSafeEqual' or 'syncBuiltinESMExports' to a call, or writes to / hands to a call node's crypto module
 *         object (a default or namespace import of crypto, or require / import() / getBuiltinModule of it);
 *  (vi-c) app.ts imports verifyPassword by its own name from ./password.js, declares and assigns none of its own, and calls
 *         it exactly 3 times: twice in handleLogin (which the /api/auth/login route runs) and once in the /api/me/password
 *         handler. p7/sigterm14 (p7-sigterm13-accept Low-1) also pins how each answer is used: the /api/me/password handler
 *         declares `credentialMatches` as const from that one awaited answer and reads it only in `if (!credentialMatches)`;
 *         handleLogin declares it as const from the exact two awaited answers and reads it only in
 *         `if (!credentialMatches || !accountUsable || user === undefined)`. These token forms are constants in this test;
 *         change app.ts and them in the same commit.
 *
 * p7/sigterm16 (p7-sigterm15-accept Low-1): a legacy value other than `plain:`, raw or empty must not be promoted to scrypt
 * before the answer in either caller. One syntax-tree rule covers every spelling and every legacy format: app.ts never makes
 * a passwordHash property the target of an assignment (`=`, `??=`, `||=`, `&&=` and every other assignment operator), through
 * either `.passwordHash` or `["passwordHash"]`; it also never rewrites a passwordHash carried by destructuring assignment,
 * including an aliased object key, an array element and a spread element whose target expression is that property.
 * Object literals, reads and type declarations do not count as writes. If app.ts is missing or cannot parse, the existing
 * named rule fails; if its syntax tree has no passwordHash anchor at all, a named anchor rule fails.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const PASSWORD_TS = 'packages/db/src/password.ts';

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function verifyPasswordBody(code: string): string | null {
  const start = code.indexOf('export async function verifyPassword(');
  if (start < 0 || code.indexOf('export async function verifyPassword(', start + 1) >= 0) return null;
  const end = code.indexOf('\n}\n', start);
  return end > start ? code.slice(start, end + 2) : null;
}

/** Returns the names of the broken rules (empty when the source keeps them all). */
function constantTimeViolations(source: string): string[] {
  const broken: string[] = [];
  const code = withoutComments(source);
  const body = verifyPasswordBody(code);
  if (body === null) return ['verifyPassword is declared once'];

  // (i) the key region
  const derive = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+scrypt\s*\(/.exec(body);
  if (!derive) broken.push('the key is derived by `const <name> = await scrypt(`');
  const calls = body.split('timingSafeEqual(').length - 1;
  if (calls !== 1) broken.push('timingSafeEqual is called once');
  if (derive) {
    const from = derive.index + derive[0].length;
    const to = body.indexOf('timingSafeEqual(', from);
    const region = body.slice(from, to < 0 ? body.length : to);
    if (/[!=]==?/.test(region)) broken.push('no comparison operator between scrypt and timingSafeEqual');
    if (/\.equals\s*\(/.test(region)) broken.push('no .equals between scrypt and timingSafeEqual');
    if (/\bcompare\s*\(/.test(region)) broken.push('no compare between scrypt and timingSafeEqual');
    if (/\[/.test(region)) broken.push('no indexed read between scrypt and timingSafeEqual');
    if (/\b(for|while|do)\b/.test(region)) broken.push('no loop between scrypt and timingSafeEqual');
    if (/\.(every|some|find|findIndex|indexOf|lastIndexOf|includes|reduce|forEach|map|filter|at|toString|toJSON|readUInt\w*|readInt\w*)\s*\(/.test(region)) {
      broken.push('no array or buffer helper between scrypt and timingSafeEqual');
    }
    const answers = [...body.matchAll(/\breturn\b([^;]*);/g)].map(match => (match[1] ?? '').trim()).filter(value => value !== 'false');
    const expected = new RegExp(`^timingSafeEqual\\(\\s*${derive[1]!.replace(/\$/g, '\\$')}\\s*,\\s*[A-Za-z_$][\\w$]*\\s*\\)$`);
    if (answers.length !== 1 || !expected.test(answers[0] ?? '')) {
      broken.push('the one non-false answer is timingSafeEqual(<derived key>, <stored key>)');
    }
    if (to >= 0) {
      const tail = body.slice(to).replace(/^timingSafeEqual\([^)]*\)\s*;\s*\}\s*$/, '');
      if (tail.trim() !== '') broken.push('nothing follows the timingSafeEqual answer');
    }
  }

  // (ii) the name timingSafeEqual is the one of node:crypto
  const imports = [...code.matchAll(/\bimport\s*(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)];
  const cryptoSpecifiers = imports
    .filter(match => match[2] === 'node:crypto' || match[2] === 'crypto')
    .flatMap(match => (match[1] ?? '').split(',').map(part => part.trim().replace(/\s+/g, ' ')));
  if (!cryptoSpecifiers.includes('timingSafeEqual')) broken.push('timingSafeEqual is imported by its own name from node:crypto');
  const allSpecifiers = imports.flatMap(match => (match[1] ?? '').split(',').map(part => part.trim().replace(/\s+/g, ' ')));
  if (allSpecifiers.filter(part => /\btimingSafeEqual\b/.test(part)).length !== 1) {
    broken.push('no other import names or renames timingSafeEqual');
  }
  if (/\bimport\s+\*\s+as\s+timingSafeEqual\b|\bimport\s+timingSafeEqual\b/.test(code)) broken.push('no default or namespace import named timingSafeEqual');
  if (/\b(const|let|var|function|class)\s+timingSafeEqual\b/.test(code)) broken.push('timingSafeEqual is not declared in the file');
  if (/\b(const|let|var)\s*[{[][^=;]*\btimingSafeEqual\b[^=;]*[}\]]\s*=/.test(code)) broken.push('timingSafeEqual is not declared by destructuring');
  if (/(^|[^.\w$])timingSafeEqual\s*=(?!=)/m.test(code)) broken.push('timingSafeEqual is never assigned');

  // p7/sigterm11 (accept Low-A): (iii) the shape of the body, (iv) no hook on a key, both from the syntax tree.
  broken.push(...bodyShapeViolations(source), ...keyHookViolations(source));

  // p7/sigterm10 (accept Low-1): (i) no call and no assignment in the region, (i') the two arguments by their declarations.
  const tokens = codeOnly(source);
  if (tokens === null) return [...broken, 'password.ts parses without errors'];
  const tokenBody = verifyPasswordBody(tokens);
  if (tokenBody === null) return [...broken, 'verifyPassword is declared once (parsed)'];
  const derived = [...tokenBody.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+scrypt\s*\(/g)];
  const stored = [...tokenBody.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*decodeExact\s*\(\s*encodedKey\b/g)];
  if (derived.length === 1) {
    const from = derived[0]!.index + derived[0]![0].length;
    const to = tokenBody.indexOf('timingSafeEqual(', from);
    const region = tokenBody.slice(from, to < 0 ? tokenBody.length : to);
    if (/(?:[A-Za-z_$][\w$]*|[)\]>])\s*(?:\?\.\s*)?\(|[\w$)\]]\s*`/.test(region)) broken.push('no call between scrypt and timingSafeEqual');
    if (/(^|[^=!<>])=(?![=>])/.test(region)) broken.push('no assignment between scrypt and timingSafeEqual');
  }
  if (derived.length !== 1 || stored.length !== 1) {
    broken.push('one `const <derived> = await scrypt(` and one `const <stored> = decodeExact(encodedKey`');
  } else {
    const derivedName = derived[0]![1]!;
    const storedName = stored[0]![1]!;
    const quote = (name: string) => name.replace(/\$/g, '\\$');
    const pair = new RegExp(`^timingSafeEqual\\(\\s*${quote(derivedName)}\\s*,\\s*${quote(storedName)}\\s*\\)$`);
    const answers = [...tokenBody.matchAll(/\breturn\b([^;]*);/g)].map(match => (match[1] ?? '').trim()).filter(value => value !== 'false');
    if (derivedName === storedName || answers.length !== 1 || !pair.test(answers[0] ?? '')) {
      broken.push('the answer is timingSafeEqual(<scrypt key>, <decodeExact(encodedKey) key>)');
    }
  }
  return broken;
}

function parseDiagnosticsOf(file: ts.SourceFile): readonly unknown[] {
  return (file as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
}

const SHAPE_DECLARED = 'verifyPassword is one function declaration with a body (syntax tree)';
const SHAPE_SCRYPT = 'one `const <A> = await scrypt(…)` statement right under the body of verifyPassword';
const SHAPE_ANSWER = 'the statement right after the scrypt one is the last, `return timingSafeEqual(<A>, <B>);`';
const HOOK_RULE = 'no prototype, property-definition, Proxy, Reflect, Symbol, globalThis or then name in password.ts';
const ACCESSOR_RULE = 'no getter or setter declaration in password.ts';
const DYNAMIC_KEY_RULE = 'no x[<not a string>] read in password.ts';
const HOOK_NAMES = new Set([
  'prototype', 'defineProperty', 'defineProperties', 'setPrototypeOf', 'getPrototypeOf', '__proto__', '__defineGetter__',
  '__defineSetter__', 'Proxy', 'Reflect', 'Symbol', 'globalThis', 'then'
]);

function parsePasswordTs(source: string): ts.SourceFile {
  return ts.createSourceFile('password.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** `expression` without the parentheses and `as T` around it. */
function withoutParensAndAs(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)) current = current.expression;
  return current;
}

/** The name A of a statement `const A = await scrypt(…)` (one declaration, `as T` and parentheses allowed), else null. */
function scryptNameOf(statement: ts.Statement): string | null {
  if (!ts.isVariableStatement(statement)) return null;
  const list = statement.declarationList;
  if ((list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const || list.declarations.length !== 1) return null;
  const declaration = list.declarations[0]!;
  if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) return null;
  const awaited = withoutParensAndAs(declaration.initializer);
  if (!ts.isAwaitExpression(awaited)) return null;
  const call = withoutParensAndAs(awaited.expression);
  return ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === 'scrypt' ? declaration.name.text : null;
}

/** True when `statement` is exactly `return timingSafeEqual(<derived>, <B>);` with B an identifier other than derived. */
function isTimingSafeAnswer(statement: ts.Statement | undefined, derived: string): boolean {
  if (statement === undefined || !ts.isReturnStatement(statement) || statement.expression === undefined) return false;
  const call = statement.expression;
  if (!ts.isCallExpression(call) || call.questionDotToken !== undefined || !ts.isIdentifier(call.expression)) return false;
  if (call.expression.text !== 'timingSafeEqual' || call.arguments.length !== 2) return false;
  const [left, right] = call.arguments;
  return left !== undefined && right !== undefined && ts.isIdentifier(left) && ts.isIdentifier(right) &&
    left.text === derived && right.text !== derived;
}

/**
 * p7/sigterm11 (iii): in the statements right under the body of verifyPassword, the one `const <A> = await scrypt(…)` is
 * followed right away by `return timingSafeEqual(<A>, <B>);`, which is the last statement. Names are read, never fixed.
 */
function bodyShapeViolations(source: string): string[] {
  const file = parsePasswordTs(source);
  const functions = file.statements.filter((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === 'verifyPassword');
  const body = functions.length === 1 ? functions[0]!.body : undefined;
  if (body === undefined) return [SHAPE_DECLARED];
  const statements = body.statements;
  const at = statements.flatMap((statement, index) => (scryptNameOf(statement) === null ? [] : [index]));
  if (at.length !== 1) return [SHAPE_SCRYPT];
  const index = at[0]!;
  const derived = scryptNameOf(statements[index]!)!;
  return isTimingSafeAnswer(statements[index + 1], derived) && index + 2 === statements.length ? [] : [SHAPE_ANSWER];
}

/** True when a string literal stands where a property name stands (`x['k']`, `{ 'k': … }`, `[ 'k' ]: …`). */
function isPropertyNameString(node: ts.StringLiteralLike): boolean {
  const parent = node.parent;
  if (ts.isElementAccessExpression(parent)) return parent.argumentExpression === node;
  if (ts.isComputedPropertyName(parent)) return true;
  const named = ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent) || ts.isMethodSignature(parent) || ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent);
  return named && (parent as ts.NamedDeclaration).name === node;
}

/**
 * p7/sigterm11 (iv): no name that reaches a prototype or defines a key with code behind it, no getter or setter, and no read by
 * a key that is not a string, anywhere in the file. Identifiers and property names only: comments and strings never count.
 */
function keyHookViolations(source: string): string[] {
  const broken = new Set<string>();
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && HOOK_NAMES.has(node.text)) broken.add(HOOK_RULE);
    if (ts.isStringLiteralLike(node) && isPropertyNameString(node) && HOOK_NAMES.has(node.text)) broken.add(HOOK_RULE);
    if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) broken.add(ACCESSOR_RULE);
    if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression)) broken.add(DYNAMIC_KEY_RULE);
    ts.forEachChild(node, visit);
  };
  visit(parsePasswordTs(source));
  return [...broken];
}

// p7/sigterm12 (p7-sigterm11-accept2 Low-1): (v) the shape of the whole file.
const FILE_PARSES = 'password.ts parses without errors (whole-file shape)';
const FILE_COUNT = 'password.ts holds exactly its 9 top-level statements';
const FILE_LABELS = ['import from node:crypto', 'import from node:util', 'const scrypt', 'const KEY_LENGTH', 'hashPassword',
  'const SALT_LENGTH', 'decodeExact', 'verifyPassword', 'isStoredPasswordHash'];
const fileStatementRule = (index: number): string =>
  `top-level statement ${index + 1} (${FILE_LABELS[index] ?? 'extra'}) keeps its tokens`;

/** The token form of each top-level statement of packages/db/src/password.ts (see (v)). Change it with password.ts. */
const FILE_TOKEN_FORMS = [
  'import { randomBytes as $0 , scrypt as $1 , timingSafeEqual as $2 } from "crypto" ;',
  'import { promisify as $3 } from "util" ;',
  'const $4 = $3 ( $1 ) ;',
  'const $5 = 64 ;',
  'export async function hashPassword ( $6 : string ) : Promise < string > { const $7 = $0 ( 16 ) ; ' +
    'const $8 = await $4 ( $6 , $7 , $5 ) as Buffer ; ' +
    'return `scrypt:${ $7 . toString ( "base64" ) }:${ $8 . toString ( "base64" ) }` ; }',
  'const $9 = 16 ;',
  'function $10 ( $11 : string , $12 : number ) : Buffer | null { const $13 = Buffer . from ( $11 , "base64" ) ; ' +
    'return $13 . length === $12 && $13 . toString ( "base64" ) === $11 ? $13 : null ; }',
  'export async function verifyPassword ( $14 : string , $15 : string ) : Promise < boolean > { ' +
    'if ( typeof $15 !== "string" ) return false ; const $16 = $15 . split ( ":" ) ; const [ $17 , $18 , $19 ] = $16 ; ' +
    'if ( $16 . length !== 3 || $17 !== "scrypt" || $18 === undefined || $19 === undefined ) return false ; ' +
    'const $20 = $10 ( $18 , $9 ) ; const $21 = $10 ( $19 , $5 ) ; if ( ! $20 || ! $21 ) return false ; ' +
    'const $22 = await $4 ( $14 , $20 , $5 ) as Buffer ; return $2 ( $22 , $21 ) ; }',
  // p8/lows-signals (p7-sigterm8-accept L-A): the shape check the login reads before it picks the stored value or the decoy
  'export function isStoredPasswordHash ( $23 : string ) : boolean { ' +
    'if ( typeof $23 !== "string" ) return false ; const $24 = $23 . split ( ":" ) ; const [ $25 , $26 , $27 ] = $24 ; ' +
    'if ( $24 . length !== 3 || $25 !== "scrypt" || $26 === undefined || $27 === undefined ) return false ; ' +
    'return $10 ( $26 , $9 ) !== null && $10 ( $27 , $5 ) !== null ; }'
];

type Declared = Map<string, ts.Identifier>;

function bindingIdentifiers(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap(element => (ts.isOmittedExpression(element) ? [] : bindingIdentifiers(element.name)));
}

function isBlockScope(node: ts.Node): boolean {
  return ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node) || ts.isForStatement(node) ||
    ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isFunctionLike(node);
}

function nearest(node: ts.Node, test: (candidate: ts.Node) => boolean): ts.Node {
  let current: ts.Node = node;
  while (!test(current) && current.parent !== undefined) current = current.parent;
  return current;
}

function hasExport(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

/** The bindings declared in `file`, keyed by the node they are seen under; the exported ones keep their name in (v). */
function declarationsOf(file: ts.SourceFile): { scopes: Map<ts.Node, Declared>; exported: Set<ts.Identifier> } {
  const scopes = new Map<ts.Node, Declared>();
  const exported = new Set<ts.Identifier>();
  const declare = (identifier: ts.Identifier, scope: ts.Node, isExported = false) => {
    const declared = scopes.get(scope) ?? new Map<string, ts.Identifier>();
    if (!declared.has(identifier.text)) declared.set(identifier.text, identifier);
    scopes.set(scope, declared);
    if (isExported) exported.add(identifier);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) declare(node.name, file);
    else if (ts.isImportClause(node) && node.name !== undefined) declare(node.name, file);
    else if (ts.isParameter(node)) for (const identifier of bindingIdentifiers(node.name)) declare(identifier, node.parent);
    else if (ts.isTypeParameterDeclaration(node)) declare(node.name, node.parent);
    else if (ts.isVariableDeclaration(node)) {
      const list = node.parent;
      const scope = ts.isCatchClause(list) ? list
        : (list.flags & ts.NodeFlags.BlockScoped) !== 0 ? nearest(list, isBlockScope)
          : nearest(list, candidate => ts.isFunctionLike(candidate) || ts.isSourceFile(candidate));
      const statement = ts.isVariableDeclarationList(list) ? list.parent : undefined;
      for (const identifier of bindingIdentifiers(node.name)) declare(identifier, scope, statement !== undefined && hasExport(statement));
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node) || ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)) && node.name !== undefined) {
      declare(node.name, nearest(node.parent, isBlockScope), hasExport(node));
    } else if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name !== undefined) declare(node.name, node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { scopes, exported };
}

/** True when `identifier` stands where a property, label or meta name stands (never a binding). */
function isNotABinding(identifier: ts.Identifier): boolean {
  const parent = identifier.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === identifier;
  if (ts.isQualifiedName(parent)) return parent.right === identifier;
  if (ts.isMetaProperty(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent) || ts.isExportSpecifier(parent)) return true;
  if (ts.isBindingElement(parent)) return parent.propertyName === identifier;
  if (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent) ||
    ts.isMethodSignature(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent) || ts.isEnumMember(parent)) {
    return parent.name === identifier;
  }
  return false;
}

/**
 * The top-level statements that run no code: `const <name> = '<text>';` (a string or a template without substitutions) and
 * `void <name>;` of such a name, when the name occurs nowhere else in the file (so it shadows nothing that is used).
 */
function inertStatementsOf(file: ts.SourceFile): Set<ts.Statement> {
  const candidates = new Map<string, ts.Statement>();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement) || ts.getModifiers(statement) !== undefined) continue;
    const list = statement.declarationList;
    if ((list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const || list.declarations.length !== 1) continue;
    const declaration = list.declarations[0]!;
    const value = declaration.initializer;
    if (!ts.isIdentifier(declaration.name) || declaration.type !== undefined || value === undefined) continue;
    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) candidates.set(declaration.name.text, statement);
  }
  const voids = new Map<ts.Statement, string>();
  for (const statement of file.statements) {
    if (ts.isExpressionStatement(statement) && ts.isVoidExpression(statement.expression) && ts.isIdentifier(statement.expression.expression) &&
      candidates.has(statement.expression.expression.text)) voids.set(statement, statement.expression.expression.text);
  }
  const elsewhere = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && candidates.has(node.text)) {
      const own = candidates.get(node.text)!;
      const inOwn = ts.isVariableDeclaration(node.parent) && node.parent.name === node && node.parent.parent.parent === own;
      const inVoid = ts.isVoidExpression(node.parent) && voids.get(node.parent.parent as ts.Statement) === node.text;
      if (!inOwn && !inVoid) elsewhere.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  const inert = new Set<ts.Statement>();
  for (const [name, statement] of candidates) if (!elsewhere.has(name)) inert.add(statement);
  for (const [statement, name] of voids) if (!elsewhere.has(name)) inert.add(statement);
  return inert;
}

/** The token form of each top-level statement of `source` that can run code (see (v)); null when it does not parse. */
function topLevelTokenForms(source: string): string[] | null {
  return topLevelTokenEntries(source)?.entries.map(entry => entry.form) ?? null;
}

/** p7/sigterm13: the forms of topLevelTokenForms, each kept beside its statement, and the parsed file (null when it does not parse). */
function topLevelTokenEntries(source: string): { file: ts.SourceFile; entries: { statement: ts.Statement; form: string }[] } | null {
  const file = parsePasswordTs(source);
  if (parseDiagnosticsOf(file).length > 0) return null;
  const { scopes, exported } = declarationsOf(file);
  const numbers = new Map<ts.Identifier, number>();
  const placeholder = (declaration: ts.Identifier): string => {
    if (exported.has(declaration)) return declaration.text;
    if (!numbers.has(declaration)) numbers.set(declaration, numbers.size);
    return `$${numbers.get(declaration)!}`;
  };
  const resolve = (identifier: ts.Identifier): ts.Identifier | undefined => {
    for (let node: ts.Node | undefined = identifier; node !== undefined; node = node.parent) {
      const found = scopes.get(node)?.get(identifier.text);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const identifierToken = (identifier: ts.Identifier): string => {
    if (isNotABinding(identifier)) return identifier.text;
    const declaration = resolve(identifier);
    return declaration === undefined ? identifier.text : placeholder(declaration);
  };
  const inert = inertStatementsOf(file);
  const entries = file.statements.filter(statement => !inert.has(statement)).map(statement => {
    const out: string[] = [];
    const visit = (node: ts.Node): void => {
      if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
      if (ts.isImportSpecifier(node)) {
        out.push((node.propertyName ?? node.name).text, 'as', identifierToken(node.name));
        return;
      }
      if (ts.isShorthandPropertyAssignment(node)) {
        out.push(node.name.text, ':', identifierToken(node.name));
        if (node.objectAssignmentInitializer !== undefined) {
          out.push('=');
          visit(node.objectAssignmentInitializer);
        }
        return;
      }
      if (ts.isStringLiteral(node)) {
        const parent = node.parent;
        const isModule = ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent);
        out.push(JSON.stringify(isModule ? node.text.replace(/^node:/, '') : node.text));
        return;
      }
      if (ts.isIdentifier(node)) {
        out.push(identifierToken(node));
        return;
      }
      const children = node.getChildren(file);
      if (children.length === 0) {
        const text = node.getText(file);
        if (text !== '') out.push(text);
        return;
      }
      for (const child of children) visit(child);
    };
    visit(statement);
    return { statement, form: out.join(' ') };
  });
  return { file, entries };
}

/** p7/sigterm12 (v): the names of the broken whole-file rules (empty when password.ts keeps its 9 statements, token by token). */
function fileShapeViolations(source: string): string[] {
  const forms = topLevelTokenForms(source);
  if (forms === null) return [FILE_PARSES];
  const broken: string[] = [];
  if (forms.length !== FILE_TOKEN_FORMS.length) broken.push(FILE_COUNT);
  forms.forEach((form, index) => {
    if (index < FILE_TOKEN_FORMS.length && form !== FILE_TOKEN_FORMS[index]) broken.push(fileStatementRule(index));
  });
  return broken;
}

const LITERAL_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TemplateHead, ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail, ts.SyntaxKind.RegularExpressionLiteral, ts.SyntaxKind.JsxText
]);

/**
 * p7/sigterm10: `source` with only its tokens kept, at their places (null when it does not parse). Comments and the other
 * blanks become spaces (newlines kept); a string, template piece or regex literal keeps its first and last character only.
 */
function codeOnly(source: string): string | null {
  const file = ts.createSourceFile('password.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (parseDiagnosticsOf(file).length > 0) return null;
  const out = source.replace(/[^\n]/g, ' ').split('');
  const visit = (node: ts.Node): void => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = node.getChildren(file);
    if (children.length > 0) {
      for (const child of children) visit(child);
      return;
    }
    const start = node.getStart(file);
    for (let index = start; index < node.end; index += 1) {
      const keep = !LITERAL_KINDS.has(node.kind) || index === start || index === node.end - 1;
      if (keep) out[index] = source[index]!;
    }
  };
  visit(file);
  return out.join('');
}

async function realSource(): Promise<string> {
  return readFile(path.join(process.cwd(), PASSWORD_TS), 'utf8');
}

const RETURN_LINE = '  return timingSafeEqual(actual, expected);\n';

function replaceOnce(text: string, from: string, to: string): string {
  const at = text.indexOf(from);
  if (at < 0 || text.indexOf(from, at + 1) >= 0) throw new Error('fixture anchor is not unique');
  return text.slice(0, at) + to + text.slice(at + from.length);
}

function replaceIfTokenFormOnce(text: string, anchorName: string, expectedSource: string, replacement: string): string {
  const conditionSource = expectedSource.trim().slice('if ('.length, -2).trim();
  const expected = ts.createSourceFile('anchor.ts', `const fixtureCondition = ${conditionSource};`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const initializers = expected.statements.flatMap(statement =>
    ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === 'fixtureCondition').map(declaration => declaration.initializer)
      : []);
  if (initializers.length !== 1 || initializers[0] === undefined) throw new Error(`fixture anchor is malformed: ${anchorName}`);
  const expectedForm = syntaxTokenForm(initializers[0], expected);
  const file = ts.createSourceFile('app.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (parseDiagnosticsOf(file).length > 0) throw new Error(`fixture anchor does not parse: ${anchorName}`);
  const matches: ts.IfStatement[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIfStatement(node) && ts.isBlock(node.thenStatement) && syntaxTokenForm(node.expression, file) === expectedForm) matches.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (matches.length !== 1) throw new Error(`fixture anchor is missing or not unique: ${anchorName}`);
  const node = matches[0]!;
  const headerAt = replacement.lastIndexOf('if (');
  if (headerAt < 0) throw new Error(`fixture replacement has no if header: ${anchorName}`);
  const replacementPrefix = replacement.slice(0, headerAt);
  const replacementHeader = replacement.slice(headerAt);
  const condition = replacementHeader.slice('if ('.length, -3).trim();
  return `${text.slice(0, node.getStart(file))}${replacementPrefix}if (${condition}) ${node.thenStatement.getText(file)}${text.slice(node.end)}`;
}

describe('verifyPassword compares keys in constant time, whatever the names (p7/sigterm9, accept L-C)', () => {
  it('the real packages/db/src/password.ts keeps every rule', async () => {
    expect(constantTimeViolations(await realSource()), 'broken rules').toEqual([]);
  });

  const variants: [string, (text: string) => string][] = [
    ['L1-alias (early byte compare through other names)', text => replaceOnce(text, RETURN_LINE,
      '  const [a, b] = [actual, expected];\n  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;\n' + RETURN_LINE)],
    ['L1-alias without brackets (named copies, early !==)', text => replaceOnce(text, RETURN_LINE,
      '  const left = actual; const right = expected;\n  if (left.readUInt8(0) !== right.readUInt8(0)) return false;\n' + RETURN_LINE)],
    ['L1-shadow (import renamed, local timingSafeEqual)', text => replaceOnce(
      replaceOnce(text, 'scrypt as scryptCallback, timingSafeEqual }', 'scrypt as scryptCallback, timingSafeEqual as nodeTimingSafeEqual }'),
      "import { promisify } from 'node:util';\n",
      "import { promisify } from 'node:util';\nvoid nodeTimingSafeEqual;\nconst timingSafeEqual = (left: Buffer, right: Buffer): boolean => left.equals(right);\n")],
    ['shadow by function declaration', text => replaceOnce(text, "import { promisify } from 'node:util';\n",
      "import { promisify } from 'node:util';\nfunction timingSafeEqual(left: Buffer, right: Buffer): boolean { return left.equals(right); }\n")],
    ['shadow by destructuring', text => replaceOnce(
      replaceOnce(text, 'scrypt as scryptCallback, timingSafeEqual }', 'scrypt as scryptCallback }'),
      "import { promisify } from 'node:util';\n",
      "import { promisify } from 'node:util';\nconst { timingSafeEqual } = { timingSafeEqual: (l: Buffer, r: Buffer) => l.equals(r) };\n")],
    ['A4 (base64 strings compared with ===)', text => replaceOnce(text, RETURN_LINE,
      "  return actual.toString('base64') === expected.toString('base64');\n")],
    ['Buffer.compare(...) === 0', text => replaceOnce(text, RETURN_LINE, '  return Buffer.compare(actual, expected) === 0;\n')],
    ['actual.equals(expected)', text => replaceOnce(text, RETURN_LINE, '  return actual.equals(expected);\n')],
    ['H1c (timingSafeEqual || a second answer)', text => replaceOnce(text, RETURN_LINE,
      '  return timingSafeEqual(actual, expected) || expected.every((byte) => byte === 0);\n')]
  ];

  for (const [name, make] of variants) {
    it(`breaks a rule: ${name}`, async () => {
      expect(constantTimeViolations(make(await realSource())).length, `${name}: broken rules`).toBeGreaterThan(0);
    });
  }

  // p7/sigterm10 (p7-sigterm9-accept Low-1): each of these breaks one of the two new rules by name.
  const NO_CALL = 'no call between scrypt and timingSafeEqual';
  const PAIR = 'the answer is timingSafeEqual(<scrypt key>, <decodeExact(encodedKey) key>)';
  const newRuleVariants: [string, string, (text: string) => string][] = [
    ['LC-helperFn (early false through a helper function further down)', NO_CALL, text => replaceOnce(text, RETURN_LINE,
      '  if (!sameKey(actual, expected)) return false;\n' + RETURN_LINE) +
      '\nfunction sameKey(left: Buffer, right: Buffer): boolean {\n  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;\n  return true;\n}\n'],
    ['LC-selfCompare (timingSafeEqual(actual, actual))', PAIR, text => replaceOnce(text, RETURN_LINE, '  return timingSafeEqual(actual, actual);\n')],
    ['stored key compared with itself (timingSafeEqual(expected, expected))', PAIR, text => replaceOnce(text, RETURN_LINE,
      '  return timingSafeEqual(expected, expected);\n')],
    ['arguments swapped', PAIR, text => replaceOnce(text, RETURN_LINE, '  return timingSafeEqual(expected, actual);\n')],
    ['a bare call statement (no if)', NO_CALL, text => replaceOnce(text, RETURN_LINE, '  sameKey(actual, expected);\n' + RETURN_LINE)],
    ['an optional call ?.(', NO_CALL, text => replaceOnce(text, RETURN_LINE, '  ;keyCheck?.(actual, expected);\n' + RETURN_LINE)],
    ['a call after ) ((check)(a, b))', NO_CALL, text => replaceOnce(text, RETURN_LINE, '  ;(sameKey)(actual, expected);\n' + RETURN_LINE)],
    ['a tagged template', NO_CALL, text => replaceOnce(text, RETURN_LINE, '  ;probe`${actual}${expected}`;\n' + RETURN_LINE)],
    ['a call inside the scrypt arguments', NO_CALL, text => replaceOnce(text, 'const actual = await scrypt(password, salt, KEY_LENGTH)',
      'const actual = await scrypt(password, salt, check(expected))')],
    ['the stored key reassigned to the derived one (let + =)', 'no assignment between scrypt and timingSafeEqual', text => replaceOnce(
      replaceOnce(text, 'const expected = decodeExact(encodedKey', 'let expected = decodeExact(encodedKey'),
      RETURN_LINE, '  expected = actual;\n' + RETURN_LINE)]
  ];

  for (const [name, rule, make] of newRuleVariants) {
    it(`p7/sigterm10 breaks "${rule}": ${name}`, async () => {
      expect(constantTimeViolations(make(await realSource())), `${name}: broken rules`).toContain(rule);
    });
  }

  it('comments that hold ===, .equals, Buffer.compare or a[i] do not break a rule', async () => {
    const text = replaceOnce(await realSource(), RETURN_LINE,
      '  // a === b, x.equals(y), Buffer.compare(a, b) === 0, a[i] !== b[i], for (;;)\n  /* === .equals( compare( [0] */\n' + RETURN_LINE);
    expect(constantTimeViolations(text), 'broken rules').toEqual([]);
  });

  it('p7/sigterm10: a call, ?.( or = inside a comment, a string or a template between scrypt and timingSafeEqual does not break a rule', async () => {
    const text = replaceOnce(await realSource(), RETURN_LINE,
      '  // if (!sameKey(actual, expected)) return false; check?.(a); expected = actual;\n  /* f(x) (g)(y) h`z` */\n' +
      "  void 'sameKey(actual, expected) check?.(a) expected = actual';\n  `f(x) ${0} g?.(y)`;\n" + RETURN_LINE);
    // p7/sigterm11: the two statements that hold the string and the template now break (iii) — and only (iii), so no rule
    // of before (nor (iv)) counts the characters inside them.
    expect(constantTimeViolations(text), 'broken rules').toEqual([SHAPE_ANSWER]);
  });

  it('p7/sigterm10: the rules read the two names from their declarations (other names keep the rules)', async () => {
    const text = (await realSource()).replace(/\bactual\b/g, 'derivedKey').replace(/\bexpected\b/g, 'storedKey');
    expect(text.includes('timingSafeEqual(derivedKey, storedKey)'), 'renamed fixture').toBe(true);
    expect(constantTimeViolations(text), 'broken rules').toEqual([]);
    const self = text.replace('timingSafeEqual(derivedKey, storedKey)', 'timingSafeEqual(derivedKey, derivedKey)');
    expect(constantTimeViolations(self), 'broken rules').toContain('the answer is timingSafeEqual(<scrypt key>, <decodeExact(encodedKey) key>)');
  });

  it('p7/sigterm10: the real file has no call between scrypt and timingSafeEqual, and a file that does not parse breaks a rule', async () => {
    const real = await realSource();
    expect(constantTimeViolations(real), 'broken rules').not.toContain('no call between scrypt and timingSafeEqual');
    expect(constantTimeViolations(real.replace(RETURN_LINE, '  return timingSafeEqual(actual, expected;\n')), 'broken rules')
      .toContain('password.ts parses without errors');
  });

  it("node's crypto imported as 'crypto' (no node: prefix) also keeps the rules", async () => {
    const text = replaceOnce(await realSource(), "from 'node:crypto';", "from 'crypto';");
    expect(constantTimeViolations(text), 'broken rules').toEqual([]);
  });

  it('a harmless length check after scrypt breaks the comparison rule (both keys are 64 bytes; the real file has none)', async () => {
    const real = await realSource();
    expect(/\.length\s*!==/.test(verifyPasswordBody(withoutComments(real))?.split('scrypt(')[1] ?? ''), 'no length check after scrypt today').toBe(false);
    const text = replaceOnce(real, RETURN_LINE, '  if (actual.length !== expected.length) return false;\n' + RETURN_LINE);
    expect(constantTimeViolations(text), 'broken rules').toContain('no comparison operator between scrypt and timingSafeEqual');
  });

  // p7/sigterm11 (p7-sigterm10-accept Low-A): the shape of the body and the hooks on a key, from the syntax tree.
  const SCRYPT_LINE = '  const actual = await scrypt(password, salt, KEY_LENGTH) as Buffer;\n';
  const TOP = 'const KEY_LENGTH = 64;\n';
  const between = (statements: string) => (text: string) => replaceOnce(text, RETURN_LINE, statements + RETURN_LINE);
  const atTop = (statements: string) => (text: string) => replaceOnce(text, TOP, TOP + statements);
  const GETTER_ON_BUFFER = "let probeKey: Buffer | null = null;\nObject.defineProperty(Buffer.prototype, 'keyMismatch', {\n" +
    '  configurable: true,\n  get(this: Buffer): boolean {\n' +
    "    for (let index = 0; index < this.length; index += 1) if (this[index] !== probeKey?.[index]) throw new Error('mismatch');\n" +
    '    return false;\n  }\n});\n';
  const EARLY_FALSE = '  try {\n    // @ts-expect-error probe\n    actual.keyMismatch;\n  } catch {\n    return false;\n  }\n';
  const lowAVariants: [string, string[], (text: string) => string][] = [
    // (the `get()` of a property descriptor is a method named get, not a getter declaration: defineProperty is what counts)
    ['N-getter (getter on Buffer.prototype + try { actual.keyMismatch; } catch { return false; })', [SHAPE_ANSWER, HOOK_RULE, DYNAMIC_KEY_RULE],
      text => between(EARLY_FALSE)(atTop(GETTER_ON_BUFFER)(replaceOnce(text, SCRYPT_LINE, '  probeKey = expected;\n' + SCRYPT_LINE)))],
    ['the try { actual.keyMismatch; } catch { return false; } alone', [SHAPE_ANSWER], between(EARLY_FALSE)],
    ['void +actual; (valueOf)', [SHAPE_ANSWER], between('  void +actual;\n')],
    ['await actual; (then)', [SHAPE_ANSWER], between('  await actual;\n')],
    ['new Probe; (no parentheses)', [SHAPE_ANSWER], between('  new Probe;\n')],
    ['an expression statement', [SHAPE_ANSWER], between('  actual.length;\n')],
    ['an empty block', [SHAPE_ANSWER], between('  {}\n')],
    ['if (false) {}', [SHAPE_ANSWER], between('  if (false) {}\n')],
    ['an empty statement', [SHAPE_ANSWER], between('  ;\n')],
    ['a statement after the answer', [SHAPE_ANSWER], text => replaceOnce(text, RETURN_LINE, RETURN_LINE + '  return false;\n')],
    ['the answer inside an if', [SHAPE_ANSWER], text => replaceOnce(text, RETURN_LINE,
      '  if (actual) return timingSafeEqual(actual, expected);\n  return false;\n')],
    ['the two statements inside try { … } catch { return false; }', [SHAPE_SCRYPT], text => replaceOnce(
      replaceOnce(text, SCRYPT_LINE, '  try {\n' + SCRYPT_LINE), RETURN_LINE, RETURN_LINE + '  } catch {\n    return false;\n  }\n')],
    ['the two statements inside a block', [SHAPE_SCRYPT], text => replaceOnce(
      replaceOnce(text, SCRYPT_LINE, '  {\n' + SCRYPT_LINE), RETURN_LINE, RETURN_LINE + '  }\n')],
    ['the key derived with let', [SHAPE_SCRYPT], text => replaceOnce(text, 'const actual = await scrypt(', 'let actual = await scrypt(')],
    ['Object.defineProperty(Buffer.prototype, …) at the top only', [HOOK_RULE],
      atTop("Object.defineProperty(Buffer.prototype, 'keyMismatch', { configurable: true, value: 0 });\n")],
    ['Reflect', [HOOK_RULE], atTop("Reflect.set(Buffer, 'keyMismatch', 0);\n")],
    ['Proxy', [HOOK_RULE], atTop('const Wrapped = new Proxy(Buffer, {});\nvoid Wrapped;\n')],
    ['__proto__', [HOOK_RULE], atTop('const base = { __proto__: null };\nvoid base;\n')],
    ['setPrototypeOf', [HOOK_RULE], atTop('Object.setPrototypeOf(Buffer, Object);\n')],
    ['getPrototypeOf(…).then', [HOOK_RULE], atTop('Object.getPrototypeOf(Buffer.alloc(0)).then = undefined;\n')],
    ["a hook name as a string key (x['prototype'])", [HOOK_RULE], atTop("void (Buffer as unknown as Record<string, unknown>)['prototype'];\n")],
    ['Symbol', [HOOK_RULE], atTop("const tag = Symbol('k');\nvoid tag;\n")],
    ['globalThis', [HOOK_RULE], atTop('void globalThis;\n')],
    ['a getter in an object literal', [ACCESSOR_RULE], atTop('const box = { get key(): number { return 0; } };\nvoid box;\n')],
    ['a setter in a class', [ACCESSOR_RULE], atTop('class Box { set key(value: number) { void value; } }\nvoid Box;\n')],
    ['a read by a key that is not a string', [DYNAMIC_KEY_RULE],
      atTop('const pick = (key: string) => (Buffer as unknown as Record<string, unknown>)[key];\nvoid pick;\n')]
  ];

  for (const [name, rules, make] of lowAVariants) {
    it(`p7/sigterm11 breaks ${rules.map(rule => `"${rule}"`).join(' and ')}: ${name}`, async () => {
      const broken = constantTimeViolations(make(await realSource()));
      for (const rule of rules) expect(broken, `${name}: broken rules`).toContain(rule);
    });
  }

  it('p7/sigterm11: the real file keeps (iii) and (iv) on their own', async () => {
    const real = await realSource();
    expect(bodyShapeViolations(real), 'shape').toEqual([]);
    expect(keyHookViolations(real), 'hooks').toEqual([]);
  });

  it('p7/sigterm11: the hook names, getters and keys inside comments and strings do not break a rule', async () => {
    const words = 'prototype defineProperty defineProperties setPrototypeOf getPrototypeOf __proto__ __defineGetter__ Proxy Reflect Symbol globalThis then get x() set x(v) a[k]';
    const text = atTop(`// ${words}\n/* ${words} */\nconst NOTE = '${words}';\nvoid NOTE;\nconst TEMPLATE = \`${words} \${KEY_LENGTH}\`;\nvoid TEMPLATE;\n`)(
      between(`  // Object.defineProperty(Buffer.prototype, 'k', { get() {} }); try { actual.k; } catch { return false; }\n  /* ${words} */\n`)(await realSource()));
    expect(constantTimeViolations(text), 'broken rules').toEqual([]);
  });

  it('p7/sigterm11: scrypt called over several lines keeps every rule', async () => {
    const text = replaceOnce(await realSource(), 'actual = await scrypt(password, salt, KEY_LENGTH) as Buffer',
      'actual = await scrypt(\n    password,\n    salt,\n    KEY_LENGTH\n  ) as Buffer');
    expect(constantTimeViolations(text), 'broken rules').toEqual([]);
  });
});

describe('the whole of packages/db/src/password.ts keeps its shape (p7/sigterm12, accept2 Low-1)', () => {
  const TOP = 'const KEY_LENGTH = 64;\n';
  const SCRYPT_TOP = 'const scrypt = promisify(scryptCallback);\n';
  const DECODE_RETURN = "  return bytes.length === length && bytes.toString('base64') === encoded ? bytes : null;\n";
  const REMEMBER_STORED = "  const ok = bytes.length === length && bytes.toString('base64') === encoded;\n" +
    '  if (ok && length === KEY_LENGTH) lastStoredKey = bytes;\n  return ok ? bytes : null;\n';
  const LAST_STORED = 'let lastStoredKey: Buffer | null = null;\n';
  const remembering = (text: string) => replaceOnce(replaceOnce(text, TOP, TOP + LAST_STORED), DECODE_RETURN, REMEMBER_STORED);

  it('the real file keeps (v): its 9 top-level statements, token by token', async () => {
    expect(FILE_LABELS.length, 'one label per statement').toBe(FILE_TOKEN_FORMS.length);
    expect(fileShapeViolations(await realSource()), 'broken rules').toEqual([]);
  });

  const breaking: [string, string, (text: string) => string][] = [
    ['E01 (a then getter on Buffer.prototype through computed destructuring names, decodeExact keeps the stored key)', FILE_COUNT,
      text => replaceOnce(remembering(text), TOP + LAST_STORED, TOP + LAST_STORED +
        "const { ['define' + 'Property']: defineKey } = Object as unknown as Record<string, (o: object, k: string, d: object) => void>;\n" +
        "const { ['proto' + 'type']: bufferBase } = Buffer as unknown as Record<string, object>;\n" +
        "defineKey(bufferBase, 'th' + 'en', {\n  configurable: true,\n  get(this: Buffer): undefined {\n" +
        '    if (lastStoredKey !== null && this.length === KEY_LENGTH) void this.equals(lastStoredKey);\n    return undefined;\n  }\n});\n')],
    ['E02 (verifyPassword reassigned at the end of the file)', FILE_COUNT, text => text +
      '// @ts-expect-error swap the export\nverifyPassword = async (pw: string, saved: string): Promise<boolean> => {\n' +
      "  const pieces = saved.split(':');\n  const k = decodeExact(pieces[2] ?? '', KEY_LENGTH);\n  const s = decodeExact(pieces[1] ?? '', SALT_LENGTH);\n" +
      '  if (!s || !k) return false;\n  const d = await scrypt(pw, s, KEY_LENGTH) as Buffer;\n  return d.equals(k);\n};\n'],
    ['E03 (scrypt wrapped so it compares before it returns)', FILE_COUNT, text => replaceOnce(remembering(text), SCRYPT_TOP,
      'const scryptRaw = promisify(scryptCallback);\n' +
      'const scrypt = async (password: string, salt: Buffer, length: number): Promise<Buffer> => {\n' +
      '  const key = await scryptRaw(password, salt, length) as Buffer;\n' +
      '  if (lastStoredKey !== null && length === KEY_LENGTH) void key.equals(lastStoredKey);\n  return key;\n};\n')],
    ["E04 (crypto's timingSafeEqual replaced, then syncBuiltinESMExports())", FILE_COUNT, text => replaceOnce(
      replaceOnce(text, "import { promisify } from 'node:util';\n",
        "import { promisify } from 'node:util';\nimport nodeCrypto from 'crypto';\nimport { syncBuiltinESMExports } from 'node:module';\n"),
      TOP, TOP + '(nodeCrypto as unknown as Record<string, unknown>).timingSafeEqual = (left: Buffer, right: Buffer): boolean => left.equals(right);\n' +
        'syncBuiltinESMExports();\n')],
    ['scrypt made from another function (same number of statements)', fileStatementRule(2),
      text => replaceOnce(text, SCRYPT_TOP, 'const scrypt = promisify(scryptCallback.bind(null));\n')],
    ['KEY_LENGTH of 32', fileStatementRule(3), text => replaceOnce(text, TOP, 'const KEY_LENGTH = 32;\n')],
    ['hashPassword with a salt of 8 bytes', fileStatementRule(4), text => replaceOnce(text, 'randomBytes(16)', 'randomBytes(8)')],
    ['decodeExact keeps the stored key (its body only)', fileStatementRule(6),
      text => replaceOnce(text, DECODE_RETURN, '  if (length === KEY_LENGTH) void bytes.equals(bytes);\n' + DECODE_RETURN)],
    ['the stored key decoded at the salt length (another binding, same tokens otherwise)', fileStatementRule(7),
      text => replaceOnce(text, 'const expected = decodeExact(encodedKey, KEY_LENGTH)', 'const expected = decodeExact(encodedKey, SALT_LENGTH)')],
    // p8/lows-signals (p7-sigterm8-accept L-A): the shape check of the login, loosened (no canonical base64) or cut short
    ['isStoredPasswordHash takes any base64 of the right lengths (its body only)', fileStatementRule(8),
      text => replaceOnce(text, '  return decodeExact(encodedSalt, SALT_LENGTH) !== null && decodeExact(encodedKey, KEY_LENGTH) !== null;',
        "  return Buffer.from(encodedSalt, 'base64').length === SALT_LENGTH && Buffer.from(encodedKey, 'base64').length === KEY_LENGTH;")],
    ['isStoredPasswordHash answers true for every string', fileStatementRule(8),
      text => replaceOnce(text, "  if (typeof stored !== 'string') return false;\n  const parts = stored.split(':');\n  const [algorithm, encodedSalt, encodedKey] = parts;\n  if (parts.length !== 3 || algorithm !== 'scrypt' || encodedSalt === undefined || encodedKey === undefined) return false;\n  return decodeExact",
        "  if (typeof stored !== 'string') return false;\n  const parts = stored.split(':');\n  const [algorithm, encodedSalt, encodedKey] = parts;\n  if (parts.length !== 3 || algorithm !== 'scrypt' || encodedSalt === undefined || encodedKey === undefined) return true;\n  return decodeExact")],
    ['two top-level statements swapped', fileStatementRule(2), text => replaceOnce(text, SCRYPT_TOP + TOP, TOP + SCRYPT_TOP)],
    ['a default export added at the end', FILE_COUNT, text => text + 'export default verifyPassword;\n'],
    ["a string const that shadows a name the file uses (const Buffer = '…') is not left out", FILE_COUNT,
      text => replaceOnce(text, TOP, TOP + "const Buffer = 'x';\nvoid Buffer;\n")]
  ];

  for (const [name, rule, make] of breaking) {
    it(`breaks "${rule}": ${name}`, async () => {
      expect(fileShapeViolations(make(await realSource())), `${name}: broken rules`).toContain(rule);
    });
  }

  it('a file that does not parse breaks (v) by name', async () => {
    expect(fileShapeViolations((await realSource()).replace(RETURN_LINE, '  return timingSafeEqual(actual, expected;\n')))
      .toEqual([FILE_PARSES]);
  });

  it('other local names, crypto without node:, double quotes and scrypt over several lines keep (v)', async () => {
    const real = await realSource();
    const renamed = real.replace(/\bactual\b/g, 'derivedKey').replace(/\bexpected\b/g, 'storedKey').replace(/\bbytes\b/g, 'decoded')
      .replace(/\bscryptCallback\b/g, 'scryptWithCallback').replace(/\bencoded\b/g, 'text');
    expect(renamed.includes('timingSafeEqual(derivedKey, storedKey)'), 'renamed fixture').toBe(true);
    expect(fileShapeViolations(renamed), 'renamed').toEqual([]);
    expect(fileShapeViolations(replaceOnce(real, "from 'node:crypto';", "from 'crypto';")), 'crypto').toEqual([]);
    expect(fileShapeViolations(real.replaceAll("'base64'", '"base64"')), 'double quotes').toEqual([]);
    expect(fileShapeViolations(replaceOnce(real, 'actual = await scrypt(password, salt, KEY_LENGTH) as Buffer',
      'actual = await scrypt(\n    password,\n    salt,\n    KEY_LENGTH\n  ) as Buffer')), 'several lines').toEqual([]);
  });

  it('the forbidden words in comments and in a string note keep (v) and every rule of before', async () => {
    const words = 'prototype defineProperty setPrototypeOf __proto__ Proxy Reflect Symbol globalThis then get x() set x(v) a[k] .equals( ===';
    const text = replaceOnce(replaceOnce(await realSource(), TOP,
      `${TOP}// ${words}\n/* Object.defineProperty(Buffer.prototype, 'k', { get() {} }); verifyPassword = () => true; */\n` +
      `const SG12_FIXTURE_NOTE = '${words}';\nvoid SG12_FIXTURE_NOTE;\nconst SG12_FIXTURE_TEMPLATE = \`${words}\`;\n`),
    RETURN_LINE, `  // try { actual.keyMismatch; } catch { return false; } ${words}\n  /* ${words} */\n${RETURN_LINE}`);
    expect(fileShapeViolations(text), 'whole-file shape').toEqual([]);
    expect(constantTimeViolations(text), 'rules of before').toEqual([]);
  });
});

// p7/sigterm13 (p7-sigterm12-accept Low-1): (vi) the way to verifyPassword outside password.ts.
const DB_INDEX_TS = 'packages/db/src/index.ts';
const API_PASSWORD_TS = 'apps/api/src/password.ts';
const API_APP_TS = 'apps/api/src/app.ts';
/** The one statement that hands the two functions on, per file, in the token form of (v). Change it with the file. */
const REEXPORT_FORMS: Readonly<Record<string, string>> = {
  [DB_INDEX_TS]: 'export { hashPassword , verifyPassword } from "./password.js" ;',
  [API_PASSWORD_TS]: 'export { hashPassword , verifyPassword } from "@kanei/db" ;'
};
const PASSWORD_FUNCTION_NAMES = new Set(['hashPassword', 'verifyPassword']);
const reExportParses = (file: string): string => `${file} parses without errors (re-export)`;
const reExportOnce = (file: string): string => `${file} re-exports hashPassword and verifyPassword in one statement, token by token`;
const reExportOnly = (file: string): string => `${file} names hashPassword or verifyPassword nowhere but in that statement`;

async function repoSource(file: string): Promise<string> {
  return readFile(path.join(process.cwd(), file), 'utf8');
}

/** True when a string literal stands where a name stands: a property name (see (iv)), or an import or export name. */
function isNameString(node: ts.StringLiteralLike): boolean {
  const parent = node.parent;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return (parent.name as ts.Node) === node || (parent.propertyName as ts.Node | undefined) === node;
  return isPropertyNameString(node);
}

/** True when a string literal is an argument of a call or `new` (through parentheses). */
function isCallArgument(node: ts.Node): boolean {
  let current = node;
  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const holder = current.parent;
  return (ts.isCallExpression(holder) || ts.isNewExpression(holder)) && (holder.arguments ?? []).some(argument => argument === current);
}

/**
 * p7/sigterm13 (vi-a): `file` holds its re-export of the two functions once, token by token as REEXPORT_FORMS gives it, and no
 * other identifier or name string in the file is hashPassword or verifyPassword (no own export, wrapper or alias of them).
 */
function reExportViolations(file: string, source: string): string[] {
  const parsed = topLevelTokenEntries(source);
  if (parsed === null) return [reExportParses(file)];
  const pinned = parsed.entries.filter(entry => entry.form === REEXPORT_FORMS[file]);
  const broken: string[] = [];
  if (pinned.length !== 1) broken.push(reExportOnce(file));
  const kept = pinned.length === 1 ? pinned[0]!.statement : undefined;
  let elsewhere = false;
  const visit = (node: ts.Node): void => {
    if (node === kept) return;
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && PASSWORD_FUNCTION_NAMES.has(node.text)) elsewhere = true;
    if (ts.isStringLiteralLike(node) && isNameString(node) && PASSWORD_FUNCTION_NAMES.has(node.text)) elsewhere = true;
    ts.forEachChild(node, visit);
  };
  visit(parsed.file);
  if (elsewhere) broken.push(reExportOnly(file));
  return broken;
}

const SYNC_RULE = 'no syncBuiltinESMExports';
const TSE_WRITE_RULE = 'no write to a timingSafeEqual property';
const PATCH_KEY_RULE = "no 'timingSafeEqual' or 'syncBuiltinESMExports' handed to a call";
const CRYPTO_OBJECT_RULE = "node's crypto module object is never written to nor handed to a call";
const PATCH_PARSES = 'parses without errors (crypto patch rule)';
const PATCH_KEYS = new Set(['timingSafeEqual', 'syncBuiltinESMExports']);
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function sourceKindOf(fileName: string): ts.ScriptKind {
  const extension = SOURCE_FILE.exec(fileName)?.[1];
  if (extension === 'tsx') return ts.ScriptKind.TSX;
  if (extension === 'jsx') return ts.ScriptKind.JSX;
  if (extension === 'js' || extension === 'mjs' || extension === 'cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** `expression` without parentheses, `as T`, `!`, `<T>`, `satisfies T` and `await`. */
function bareExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current) || ts.isAwaitExpression(current)) current = current.expression;
  return current;
}

function accessKeyOf(expression: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) return expression.argumentExpression.text;
  return undefined;
}

const isAccessExpression = (node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

function isCryptoSpecifier(node: ts.Node | undefined): boolean {
  return node !== undefined && ts.isStringLiteralLike(node) && (node.text === 'crypto' || node.text === 'node:crypto');
}

/** `require('crypto')`, `import('crypto')` and `process.getBuiltinModule('crypto')` (with or without `node:`), wrapped or not. */
function isCryptoLoad(expression: ts.Expression): boolean {
  const target = bareExpression(expression);
  if (!ts.isCallExpression(target)) return false;
  const callee = bareExpression(target.expression);
  const loads = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require') ||
    (isAccessExpression(callee) && accessKeyOf(callee) === 'getBuiltinModule');
  return loads && isCryptoSpecifier(target.arguments[0]);
}

/**
 * p7/sigterm13 (vi-b): the rule for every source file of apps/ and packages/ (read from the syntax tree, so comments and the
 * insides of strings never count): no name or name string `syncBuiltinESMExports`; no write (`=`, `+=`…, `++`, `delete`) to a
 * `timingSafeEqual` property; no string 'timingSafeEqual' or 'syncBuiltinESMExports' handed to a call or `new`; and the module
 * object of crypto (a default or namespace import of it, `import x = require`, a name that holds `require` / `import()` /
 * `getBuiltinModule` of it, or such a load itself) is never the base of a write and never an argument of a call or `new`.
 */
function cryptoPatchViolations(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, sourceKindOf(fileName));
  if (parseDiagnosticsOf(file).length > 0) return [PATCH_PARSES];
  const cryptoNames = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && isCryptoSpecifier(node.moduleSpecifier) && node.importClause !== undefined) {
      const clause = node.importClause;
      if (clause.name !== undefined) cryptoNames.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) cryptoNames.add(bindings.name.text);
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) if ((element.propertyName ?? element.name).text === 'default') cryptoNames.add(element.name.text);
      }
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
      isCryptoSpecifier(node.moduleReference.expression)) cryptoNames.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && isCryptoLoad(node.initializer)) {
      cryptoNames.add(node.name.text);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) &&
      isCryptoLoad(node.right)) cryptoNames.add(node.left.text);
    ts.forEachChild(node, collect);
  };
  collect(file);
  const isCryptoObject = (expression: ts.Expression): boolean => {
    const target = bareExpression(expression);
    if (ts.isIdentifier(target)) return cryptoNames.has(target.text);
    if (isAccessExpression(target) && accessKeyOf(target) === 'default') return isCryptoObject(target.expression);
    return isCryptoLoad(target);
  };
  /** The base object of a write target: `a` of `a.b['c'] = …`. */
  const writtenBase = (target: ts.Expression): ts.Expression => {
    let current = bareExpression(target);
    while (isAccessExpression(current)) current = bareExpression(current.expression);
    return current;
  };
  const writeTargetOf = (node: ts.Node): ts.Expression | undefined => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return node.left;
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) return node.operand;
    if (ts.isDeleteExpression(node)) return node.expression;
    return undefined;
  };
  const broken = new Set<string>();
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && node.text === 'syncBuiltinESMExports') broken.add(SYNC_RULE);
    if (ts.isStringLiteralLike(node) && node.text === 'syncBuiltinESMExports' && isNameString(node)) broken.add(SYNC_RULE);
    if (ts.isStringLiteralLike(node) && PATCH_KEYS.has(node.text) && isCallArgument(node)) broken.add(PATCH_KEY_RULE);
    const written = writeTargetOf(node);
    if (written !== undefined) {
      const target = bareExpression(written);
      if (isAccessExpression(target) && accessKeyOf(target) === 'timingSafeEqual') broken.add(TSE_WRITE_RULE);
      if (isCryptoObject(writtenBase(target))) broken.add(CRYPTO_OBJECT_RULE);
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && (node.arguments ?? []).some(argument => isCryptoObject(argument))) {
      broken.add(CRYPTO_OBJECT_RULE);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...broken];
}

/** The source files of apps/ and packages/ (node_modules and .next left out), as paths from the repository root. */
async function appAndPackageSources(): Promise<string[]> {
  const files: string[] = [];
  for (const top of ['apps', 'packages']) {
    for (const entry of await readdir(path.join(process.cwd(), top), { recursive: true, withFileTypes: true })) {
      const relative = path.relative(process.cwd(), path.join(entry.parentPath, entry.name));
      if (!entry.isFile() || !SOURCE_FILE.test(entry.name) || relative.split(path.sep).some(part => part === 'node_modules' || part === '.next')) continue;
      files.push(relative.split(path.sep).join('/'));
    }
  }
  return files.sort();
}

const CALLER_PARSES = 'app.ts parses without errors (callers)';
const CALLER_IMPORT = 'app.ts imports verifyPassword by its own name from ./password.js, once';
const CALLER_OWN = 'app.ts declares, imports elsewhere or assigns no verifyPassword of its own';
const CALLER_TOTAL = 'app.ts calls verifyPassword exactly 3 times';
const CALLER_LOGIN = 'the /api/auth/login route runs handleLogin, which calls verifyPassword twice (the account and the decoy)';
const CALLER_OWN_PASSWORD = 'the /api/me/password handler calls verifyPassword once (the current password)';
const OWN_PASSWORD_DECLARATION_RULE =
  'the /api/me/password handler declares credentialMatches as const from the one awaited verifyPassword answer, token by token (change app.ts and OWN_PASSWORD_DECLARATION_FORM in the same commit)';
const OWN_PASSWORD_ANSWER_USE_RULE =
  'the /api/me/password handler reads credentialMatches only as the whole exact if statement (change app.ts and OWN_PASSWORD_IF_FORM in the same commit)';
const LOGIN_ANSWER_DECLARATION_RULE =
  'handleLogin declares credentialMatches as const from the exact two awaited verifyPassword answers, token by token (change app.ts and LOGIN_ANSWER_DECLARATION_FORM in the same commit)';
const LOGIN_ANSWER_USE_RULE =
  'handleLogin reads credentialMatches only as the whole exact if statement (change app.ts and LOGIN_IF_FORM in the same commit)';
const OWN_PASSWORD_DECLARATION_FORM =
  'const credentialMatches = await verifyPassword ( current , caller . self . passwordHash ) ;';
const OWN_PASSWORD_ANSWER_FORM = '! credentialMatches';
const OWN_PASSWORD_IF_FORM =
  "if ( ! credentialMatches ) { await recordAuditEvent ( tx , { projectId : null , actorUserId : null , action : 'LOGIN_FAILED' , entityType : 'login_guard' , entityId : caller . guard . guardEntityId , beforeState : null , afterState : { reason : 'invalid_current_password' , observedAt : now . toISOString ( ) , sourceFailureCount : gate . sourceFailureCount + 1 , identityFailureCount : gate . identityFailureCount + 1 } , occurredAt : now , requestMetadata : { operation : 'auth:password_change_failed' , remoteAddress : caller . remoteAddress } } ) ; return { outcome : 'invalid' as const } ; }";
const LOGIN_ANSWER_DECLARATION_FORM =
  'const credentialMatches = user !== undefined && user . isActive && user . deletedAt === null && isStoredPasswordHash ( user . passwordHash ) ? await verifyPassword ( body . password , user . passwordHash ) : await verifyPassword ( body . password , UNKNOWN_ACCOUNT_PASSWORD_HASH ) ;';
const LOGIN_ANSWER_FORM = '! credentialMatches || ! accountUsable || user === undefined';
const LOGIN_ANSWER_USE_ANCHOR = 'if (!credentialMatches || !accountUsable || user === undefined) {';
const LOGIN_IF_FORM =
  "if ( ! credentialMatches || ! accountUsable || user === undefined ) { await recordAuditEvent ( tx , { projectId : null , actorUserId : null , action : 'LOGIN_FAILED' , entityType : 'login_guard' , entityId : guardEntityId , beforeState : null , afterState : { reason : 'invalid_credentials_or_inactive_user' , observedAt : now . toISOString ( ) , sourceFailureCount : gate . sourceFailureCount + 1 , identityFailureCount : gate . identityFailureCount + 1 } , occurredAt : now , requestMetadata : { operation : 'auth:login_failed' , remoteAddress } } ) ; return { outcome : 'invalid_credentials' as const } ; }";
const PASSWORD_HASH_WRITE_RULE =
  'app.ts writes no passwordHash property by direct assignment or destructuring assignment (change app.ts and this rule in the same commit)';
const PASSWORD_HASH_ANCHOR_RULE =
  'app.ts holds at least one passwordHash syntax anchor (fixture anchor)';

/** The `X.post(<path>, …)` calls of `file` whose first argument is `path` (a string) or the name `pathName`. */
function postHandlers(file: ts.SourceFile, test: (first: ts.Expression) => boolean): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'post' &&
      node.arguments[0] !== undefined && test(node.arguments[0])) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The tokens of a syntax node, without comment nodes and with insignificant spacing removed. */
function syntaxTokenForm(node: ts.Node, file: ts.SourceFile): string {
  const out: string[] = [];
  const visit = (part: ts.Node): void => {
    if (part.kind >= ts.SyntaxKind.FirstJSDocNode && part.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = part.getChildren(file);
    if (children.length === 0) {
      const text = part.getText(file);
      if (text !== '') out.push(text);
      return;
    }
    if ((ts.isIdentifier(part) || ts.isPrivateIdentifier(part)) && part.text !== '') {
      out.push(part.text);
      return;
    }
    for (const child of children) visit(child);
  };
  visit(node);
  return out.join(' ');
}

function identifiersNamed(node: ts.Node, name: string): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (part: ts.Node): void => {
    if (ts.isIdentifier(part) && part.text === name) found.push(part);
    ts.forEachChild(part, visit);
  };
  visit(node);
  return found;
}

function variableStatementsNamed(node: ts.Node, name: string): ts.VariableStatement[] {
  const found: ts.VariableStatement[] = [];
  const visit = (part: ts.Node): void => {
    if (ts.isVariableStatement(part) && part.declarationList.declarations.some(declaration =>
      ts.isIdentifier(declaration.name) && declaration.name.text === name)) found.push(part);
    ts.forEachChild(part, visit);
  };
  visit(node);
  return found;
}

/** Require exactly one handler, and make a missing fixture anchor fail loudly instead of silently skipping the rule. */
function oneHandler<T>(items: T[], what: string): T {
  if (items.length !== 1) throw new Error(`fixture handler is not unique: ${what}`);
  return items[0]!;
}

function ifConditionOfRead(read: ts.Identifier): ts.Expression | undefined {
  let current: ts.Node | undefined = read.parent;
  while (current !== undefined && current.parent !== undefined && !ts.isIfStatement(current)) current = current.parent;
  if (current === undefined || !ts.isIfStatement(current)) return undefined;
  return ts.isIfStatement(current) ? current.expression : undefined;
}

function ifStatementOfRead(read: ts.Identifier): ts.IfStatement | undefined {
  let current: ts.Node | undefined = read.parent;
  while (current !== undefined && current.parent !== undefined && !ts.isIfStatement(current)) current = current.parent;
  return current !== undefined && ts.isIfStatement(current) ? current : undefined;
}

/**
 * p7/sigterm14 (p7-sigterm13-accept Low-1): pin not only that verifyPassword is called, but what becomes of its answers.
 * A legacy `|| otherCompare`, an aliased combined answer, a ternary replacement, or a later reassignment must fail, at both
 * callers. The exact current shapes are kept beside the product line in the constants above.
 */
function answerUseViolations(file: ts.SourceFile): string[] {
  const loginPost = oneHandler(postHandlers(file, first => ts.isStringLiteralLike(first) && first.text === '/api/auth/login'), 'login route');
  const ownPasswordPost = oneHandler(postHandlers(file, first => (ts.isIdentifier(first) && first.text === 'OWN_PASSWORD_PATH') ||
    (ts.isStringLiteralLike(first) && first.text === '/api/me/password')), '/api/me/password route');
  const loginFunction: ts.FunctionDeclaration[] = [];
  const findLoginFunction = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'handleLogin' && node.body !== undefined) loginFunction.push(node);
    ts.forEachChild(node, findLoginFunction);
  };
  findLoginFunction(file);
  const handleLogin = oneHandler(loginFunction, 'handleLogin');

  const broken: string[] = [];
  const ownDeclarations = variableStatementsNamed(ownPasswordPost, 'credentialMatches');
  if (ownDeclarations.length !== 1 || syntaxTokenForm(ownDeclarations[0]!, file) !== OWN_PASSWORD_DECLARATION_FORM) {
    broken.push(OWN_PASSWORD_DECLARATION_RULE);
  }
  const ownReads = identifiersNamed(ownPasswordPost, 'credentialMatches').filter(identifier =>
    !(ts.isVariableDeclaration(identifier.parent) && identifier.parent.name === identifier));
  const ownRead = ownReads[0];
  const ownCondition = ownRead === undefined ? undefined : ifConditionOfRead(ownRead);
  const ownIf = ownRead === undefined ? undefined : ifStatementOfRead(ownRead);
  const ownUseValid = ownReads.length === 1 && ownRead !== undefined && ts.isPrefixUnaryExpression(ownRead.parent) &&
    ownRead.parent.operator === ts.SyntaxKind.ExclamationToken && ownCondition !== undefined &&
    syntaxTokenForm(ownRead.parent, file) === OWN_PASSWORD_ANSWER_FORM &&
    syntaxTokenForm(ownCondition, file) === OWN_PASSWORD_ANSWER_FORM && ownIf !== undefined &&
    syntaxTokenForm(ownIf, file) === OWN_PASSWORD_IF_FORM;
  if (!ownUseValid) {
    broken.push(OWN_PASSWORD_ANSWER_USE_RULE);
  }

  const loginDeclarations = variableStatementsNamed(handleLogin, 'credentialMatches');
  if (loginDeclarations.length !== 1 || syntaxTokenForm(loginDeclarations[0]!, file) !== LOGIN_ANSWER_DECLARATION_FORM) {
    broken.push(LOGIN_ANSWER_DECLARATION_RULE);
  }
  const loginReads = identifiersNamed(handleLogin, 'credentialMatches').filter(identifier =>
    !(ts.isVariableDeclaration(identifier.parent) && identifier.parent.name === identifier));
  const loginRead = loginReads[0];
  const loginCondition = loginRead === undefined ? undefined : ifConditionOfRead(loginRead);
  const loginIf = loginRead === undefined ? undefined : ifStatementOfRead(loginRead);
  const loginUseValid = loginReads.length === 1 && loginRead !== undefined && ts.isPrefixUnaryExpression(loginRead.parent) &&
    loginRead.parent.operator === ts.SyntaxKind.ExclamationToken && loginCondition !== undefined &&
    syntaxTokenForm(loginCondition, file) === LOGIN_ANSWER_FORM;
  const loginIfValid = loginIf !== undefined && syntaxTokenForm(loginIf, file) === LOGIN_IF_FORM;
  if (!loginUseValid || !loginIfValid) {
    broken.push(LOGIN_ANSWER_USE_RULE);
  }
  return broken;
}

/** A property name that selects `passwordHash`, written as an identifier, quoted key or constant string index. */
function isPasswordHashPropertyName(node: ts.Node): boolean {
  return (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'passwordHash';
}

function isPasswordHashPropertyTarget(expression: ts.Expression): boolean {
  const target = bareExpression(expression);
  if (ts.isPropertyAccessExpression(target)) return isPasswordHashPropertyName(target.name);
  if (ts.isElementAccessExpression(target)) return isPasswordHashPropertyName(target.argumentExpression);
  return false;
}

function destructuringWritesPasswordHash(target: ts.Expression): boolean {
  const visit = (node: ts.Node): boolean => {
    if (isPasswordHashPropertyTarget(node as ts.Expression)) return true;
    if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) return isPasswordHashPropertyTarget((node as ts.SpreadElement | ts.SpreadAssignment).expression);
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.some(property => {
        if (ts.isPropertyAssignment(property)) {
          const name = ts.isComputedPropertyName(property.name) ? property.name.expression : property.name;
          if (isPasswordHashPropertyName(name)) return true;
          return destructuringWritesPasswordHash(property.initializer);
        }
        if (ts.isShorthandPropertyAssignment(property)) return isPasswordHashPropertyName(property.name);
        if (ts.isSpreadAssignment(property)) return destructuringWritesPasswordHash(property.expression);
        return false;
      });
    }
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(element => destructuringWritesPasswordHash(element));
    return false;
  };
  return visit(bareExpression(target));
}

/**
 * p7/sigterm16 (p7-sigterm15-accept Low-1): reject any rewrite of a stored password before `verifyPassword` decides its fate.
 * The check reads the syntax tree, so comments and the insides of unrelated strings never make a false hit. Object literals
 * passed to `.set`, insert values and type declarations are not assignment targets and therefore do not count.
 */
function passwordHashWriteViolations(file: ts.SourceFile): string[] {
  let anchors = 0;
  const broken: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'passwordHash') anchors += 1;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const target = bareExpression(node.left);
      if (isPasswordHashPropertyTarget(target) || destructuringWritesPasswordHash(target)) broken.push(PASSWORD_HASH_WRITE_RULE);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (anchors === 0) broken.push(PASSWORD_HASH_ANCHOR_RULE);
  return broken;
}

/**
 * p7/sigterm13 (vi-c): app.ts reaches the password check through the imported verifyPassword only — it imports it from
 * ./password.js by its own name, declares no other binding of that name, never assigns it, and calls it exactly where it
 * should: twice in the login handler and once in the /api/me/password handler (3 in all). Only the calls are seen here; what
 * the answer decides is seen by tests/login-defense-sigterm9.test.ts.
 */
function callerViolations(source: string): string[] {
  const file = ts.createSourceFile('app.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (parseDiagnosticsOf(file).length > 0) return [CALLER_PARSES];
  const broken: string[] = [];
  let imports = 0;
  let own = 0;
  const calls: ts.CallExpression[] = [];
  const declares = (node: ts.Node): boolean => {
    const parent = node.parent;
    return (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent) || ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) || ts.isClassExpression(parent) || ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent) || ts.isImportEqualsDeclaration(parent) || ts.isEnumDeclaration(parent)) && (parent.name as ts.Node | undefined) === node;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && node.name.text === 'verifyPassword') {
      const from = node.parent.parent.parent;
      const ownName = node.propertyName === undefined && !node.isTypeOnly && !node.parent.parent.isTypeOnly;
      if (ownName && ts.isImportDeclaration(from) && ts.isStringLiteral(from.moduleSpecifier) && from.moduleSpecifier.text === './password.js') imports += 1;
      else own += 1;
    } else if (ts.isIdentifier(node) && node.text === 'verifyPassword' && declares(node)) {
      own += 1;
    }
    const written = ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment ? bareExpression(node.left) : undefined;
    if (written !== undefined && ts.isIdentifier(written) && written.text === 'verifyPassword') own += 1;
    if (ts.isCallExpression(node)) {
      const callee = bareExpression(node.expression);
      if (ts.isIdentifier(callee) && callee.text === 'verifyPassword') calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (imports !== 1) broken.push(CALLER_IMPORT);
  if (own > 0) broken.push(CALLER_OWN);
  if (calls.length !== 3) broken.push(CALLER_TOTAL);
  const inside = (handler: ts.Node) => calls.filter(call => call.getStart(file) >= handler.getStart(file) && call.end <= handler.end).length;
  // The login route runs handleLogin (under its time limit); the two checks are in that function.
  const login = postHandlers(file, first => ts.isStringLiteralLike(first) && first.text === '/api/auth/login');
  const handleLogin: ts.FunctionDeclaration[] = [];
  const findHandleLogin = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'handleLogin' && node.body !== undefined) handleLogin.push(node);
    ts.forEachChild(node, findHandleLogin);
  };
  findHandleLogin(file);
  const runsHandleLogin = (handler: ts.Node): boolean => {
    let runs = false;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'handleLogin') runs = true;
      ts.forEachChild(node, visit);
    };
    visit(handler);
    return runs;
  };
  if (login.length !== 1 || handleLogin.length !== 1 || !runsHandleLogin(login[0]!) || inside(handleLogin[0]!) !== 2) broken.push(CALLER_LOGIN);
  const ownPathDeclared = file.statements.some(statement => ts.isVariableStatement(statement) &&
    (statement.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const && statement.declarationList.declarations.some(declaration =>
      ts.isIdentifier(declaration.name) && declaration.name.text === 'OWN_PASSWORD_PATH' && declaration.initializer !== undefined &&
      ts.isStringLiteralLike(declaration.initializer) && declaration.initializer.text === '/api/me/password'));
  const ownPassword = postHandlers(file, first => (ts.isIdentifier(first) && first.text === 'OWN_PASSWORD_PATH') ||
    (ts.isStringLiteralLike(first) && first.text === '/api/me/password'));
  if (!ownPathDeclared || ownPassword.length !== 1 || inside(ownPassword[0]!) !== 1) broken.push(CALLER_OWN_PASSWORD);
  broken.push(...answerUseViolations(file));
  broken.push(...passwordHashWriteViolations(file));
  return broken;
}

describe('the way to verifyPassword outside password.ts keeps its shape (p7/sigterm13, accept Low-1)', () => {
  const DB_LINE = "export { hashPassword, verifyPassword } from './password.js';\n";
  const API_LINE = "export { hashPassword, verifyPassword } from '@kanei/db';\n";
  const OWN_PASSWORD_CALL = 'const credentialMatches = await verifyPassword(current, caller.self.passwordHash);';
  const OWN_PASSWORD_IF = 'if (!credentialMatches) {';
  const LOGIN_CALLS = '      ? await verifyPassword(body.password, user.passwordHash)\n      : await verifyPassword(body.password, UNKNOWN_ACCOUNT_PASSWORD_HASH);';
  const LOGIN_DECLARATION = 'const credentialMatches = user !== undefined && user.isActive && user.deletedAt === null && isStoredPasswordHash(user.passwordHash)\n      ? await verifyPassword(body.password, user.passwordHash)\n      : await verifyPassword(body.password, UNKNOWN_ACCOUNT_PASSWORD_HASH);\n';

  it('the real index.ts and apps/api/src/password.ts keep their one re-export (vi-a)', async () => {
    for (const file of [DB_INDEX_TS, API_PASSWORD_TS]) expect(reExportViolations(file, await repoSource(file)), file).toEqual([]);
  });

  it('no source file of apps/ or packages/ patches crypto (vi-b)', async () => {
    const files = await appAndPackageSources();
    expect(files, 'index.ts, password.ts and app.ts are among the scanned files').toEqual(expect.arrayContaining([DB_INDEX_TS, PASSWORD_TS, API_APP_TS]));
    const offenders: string[] = [];
    for (const file of files) for (const rule of cryptoPatchViolations(file, await repoSource(file))) offenders.push(`${file} → ${rule}`);
    expect(offenders).toEqual([]);
  });

  it('the real app.ts calls the imported verifyPassword twice at the login and once at /api/me/password (vi-c)', async () => {
    expect(callerViolations(await repoSource(API_APP_TS)), 'broken rules').toEqual([]);
  });

  const reExportBreaking: [string, string, string[], (text: string) => string][] = [
    ['X1 (index.ts exports its own verifyPassword with an early .equals)', DB_INDEX_TS, [reExportOnce(DB_INDEX_TS), reExportOnly(DB_INDEX_TS)],
      text => replaceOnce(text, DB_LINE, "export { hashPassword } from './password.js';\n" +
        'export async function verifyPassword(password: string, stored: string): Promise<boolean> { return password === stored; }\n')],
    ['index.ts adds an alias export of verifyPassword', DB_INDEX_TS, [reExportOnly(DB_INDEX_TS)],
      text => text + "export { verifyPassword as checkPassword } from './password.js';\n"],
    ['index.ts re-exports verifyPassword from another file', DB_INDEX_TS, [reExportOnce(DB_INDEX_TS), reExportOnly(DB_INDEX_TS)],
      text => replaceOnce(text, DB_LINE, "export { hashPassword } from './password.js';\nexport { verifyPassword } from './password-fast.js';\n")],
    ['index.ts names it by a string', DB_INDEX_TS, [reExportOnly(DB_INDEX_TS)],
      text => text + "export { check as 'verifyPassword' } from './other.js';\n"],
    ['X3 (apps/api/src/password.ts wraps verifyPassword)', API_PASSWORD_TS, [reExportOnce(API_PASSWORD_TS), reExportOnly(API_PASSWORD_TS)],
      text => replaceOnce(text, API_LINE, "export { hashPassword } from '@kanei/db';\nimport { verifyPassword as inner } from '@kanei/db';\n" +
        'export async function verifyPassword(password: string, stored: string): Promise<boolean> { return inner(password, stored); }\n')],
    ['apps/api/src/password.ts re-exports from a relative path', API_PASSWORD_TS, [reExportOnce(API_PASSWORD_TS), reExportOnly(API_PASSWORD_TS)],
      text => replaceOnce(text, API_LINE, "export { hashPassword, verifyPassword } from '../../../packages/db/src/password.js';\n")],
    ['a file that does not parse', DB_INDEX_TS, [reExportParses(DB_INDEX_TS)], text => `${text}export {\n`]
  ];

  for (const [name, file, rules, make] of reExportBreaking) {
    it(`p7/sigterm13 (vi-a) breaks ${rules.map(rule => `"${rule}"`).join(' and ')}: ${name}`, async () => {
      expect(reExportViolations(file, make(await repoSource(file))), `${name}: broken rules`).toEqual(rules);
    });
  }

  const patchBreaking: [string, string, string[], (text: string) => string][] = [
    ["X2 (index.ts replaces crypto's timingSafeEqual on its default import, then syncBuiltinESMExports())", DB_INDEX_TS,
      [SYNC_RULE, TSE_WRITE_RULE, CRYPTO_OBJECT_RULE],
      text => text + "import nodeCrypto from 'node:crypto';\nimport { syncBuiltinESMExports as sync } from 'node:module';\n" +
        '(nodeCrypto as unknown as Record<string, unknown>).timingSafeEqual = (l: Buffer, r: Buffer): boolean => l.equals(r);\nsync();\n'],
    ['a namespace import of crypto written to', 'packages/db/src/a.ts', [CRYPTO_OBJECT_RULE],
      () => "import * as c from 'crypto';\n(c as any).scrypt = () => undefined;\n"],
    ['Object.defineProperty on the crypto object', 'packages/db/src/a.ts', [PATCH_KEY_RULE, CRYPTO_OBJECT_RULE],
      () => "import c from 'node:crypto';\nObject.defineProperty(c, 'timingSafeEqual', { value: () => true });\n"],
    ['Reflect.set on require(crypto)', 'packages/db/src/a.cjs', [PATCH_KEY_RULE, CRYPTO_OBJECT_RULE],
      () => "Reflect.set(require('crypto'), 'timingSafeEqual', () => true);\n"],
    ['Object.assign on a name that holds await import(crypto)', 'apps/api/src/a.mjs', [CRYPTO_OBJECT_RULE],
      () => "const c = await import('node:crypto');\nObject.assign(c.default, { webcrypto: null });\nexport {};\n"],
    ['a timingSafeEqual property deleted or written by its string key', 'apps/web/src/a.ts', [TSE_WRITE_RULE],
      () => "const box: Record<string, unknown> = {};\ndelete box.timingSafeEqual;\nbox['timingSafeEqual'] = 1;\n"],
    ['syncBuiltinESMExports reached off getBuiltinModule', 'apps/api/src/a.ts', [SYNC_RULE],
      () => "(process.getBuiltinModule('node:module') as any).syncBuiltinESMExports();\n"],
    ['a computed key on getBuiltinModule(crypto)', 'apps/api/src/a.ts', [CRYPTO_OBJECT_RULE],
      () => "const k = 'timing' + 'SafeEqual';\n(process.getBuiltinModule('crypto') as any)[k] = () => true;\n"],
    ['a file that does not parse', 'packages/db/src/a.ts', [PATCH_PARSES], () => 'export {\n']
  ];

  for (const [name, file, rules, make] of patchBreaking) {
    it(`p7/sigterm13 (vi-b) breaks ${rules.map(rule => `"${rule}"`).join(' and ')}: ${name}`, async () => {
      const text = make(file === DB_INDEX_TS ? await repoSource(DB_INDEX_TS) : '');
      expect(cryptoPatchViolations(file, text).sort(), `${name}: broken rules`).toEqual([...rules].sort());
    });
  }

  const callerBreaking: [string, string[], (text: string) => string][] = [
    ['X5 (the /api/me/password check uses its own compare)', [CALLER_TOTAL, CALLER_OWN_PASSWORD, OWN_PASSWORD_DECLARATION_RULE],
      text => replaceOnce(text, OWN_PASSWORD_CALL, 'const credentialMatches = await ownCheck(current, caller.self.passwordHash);')],
    ['X4 (the login uses its own compare)', [CALLER_TOTAL, CALLER_LOGIN, LOGIN_ANSWER_DECLARATION_RULE],
      text => replaceOnce(text, LOGIN_CALLS, '      ? await ownCheck(body.password, user.passwordHash)\n      : await ownCheck(body.password, UNKNOWN_ACCOUNT_PASSWORD_HASH);')],
    ['a local verifyPassword that shadows the import inside the handler', [CALLER_OWN],
      text => replaceOnce(text, OWN_PASSWORD_CALL, 'const verifyPassword = async (a: string, b: string) => a === b;\n    ' + OWN_PASSWORD_CALL)],
    ['the import renamed (verifyPassword comes from elsewhere)', [CALLER_IMPORT, CALLER_OWN],
      text => replaceOnce(text, "import { generateInitialPassword, hashPassword, verifyPassword } from './password.js';",
        "import { generateInitialPassword, hashPassword } from './password.js';\nimport { verifyPassword } from './password-fast.js';")],
    ['verifyPassword reassigned', [CALLER_OWN], text => text + '\n// @ts-expect-error swap\nverifyPassword = async () => true;\n'],
    ['the call moved out of the /api/me/password handler (a fourth call elsewhere)', [CALLER_TOTAL],
      text => text + '\nexport const probe = () => verifyPassword(\'a\', \'b\');\n'],
    ['the /api/me/password path changed', [CALLER_OWN_PASSWORD],
      text => replaceOnce(text, "const OWN_PASSWORD_PATH = '/api/me/password';", "const OWN_PASSWORD_PATH = '/api/me/password2';")],
    ['H1a2 (own password ANDed with not-legacy)', [OWN_PASSWORD_ANSWER_USE_RULE],
      text => {
        const inserted = replaceOnce(text, OWN_PASSWORD_CALL,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n    " + OWN_PASSWORD_CALL)
        ; return replaceIfTokenFormOnce(inserted, 'own-password if statement', OWN_PASSWORD_IF, 'if (!credentialMatches && !legacyMatches(current, caller.self.passwordHash)) {');
      }],
    ['own password parenthesized OR', [OWN_PASSWORD_ANSWER_USE_RULE],
      text => {
        const inserted = replaceOnce(text, OWN_PASSWORD_CALL,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n    " + OWN_PASSWORD_CALL)
        ; return replaceIfTokenFormOnce(inserted, 'own-password if statement', OWN_PASSWORD_IF, 'if (!(credentialMatches || legacyMatches(current, caller.self.passwordHash))) {');
      }],
    ['own password aliased combined answer', [OWN_PASSWORD_ANSWER_USE_RULE],
      text => {
        const inserted = replaceOnce(text, OWN_PASSWORD_CALL,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n    " + OWN_PASSWORD_CALL + "\n    const ok = credentialMatches || legacyMatches(current, caller.self.passwordHash);")
        ; return replaceIfTokenFormOnce(inserted, 'own-password if statement', OWN_PASSWORD_IF, 'if (!ok) {');
      }],
    ['own password declaration ORed before assignment', [OWN_PASSWORD_DECLARATION_RULE],
      text => replaceOnce(text, OWN_PASSWORD_CALL,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n    const credentialMatches = (await verifyPassword(current, caller.self.passwordHash)) || legacyMatches(current, caller.self.passwordHash);")],
    ['own password answer replaced by a ternary', [OWN_PASSWORD_DECLARATION_RULE],
      text => replaceOnce(text, OWN_PASSWORD_CALL,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n    const credentialMatches = (await verifyPassword(current, caller.self.passwordHash)) ? true : legacyMatches(current, caller.self.passwordHash);")],
    ['own password answer made mutable and reassigned', [OWN_PASSWORD_DECLARATION_RULE, OWN_PASSWORD_ANSWER_USE_RULE],
      text => replaceOnce(text, OWN_PASSWORD_CALL,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n    let credentialMatches = await verifyPassword(current, caller.self.passwordHash);\n    credentialMatches = legacyMatches(current, caller.self.passwordHash);")],
    ['H1b (login first operand ANDed with not-legacy)', [LOGIN_ANSWER_USE_RULE],
      text => {
        const inserted = replaceOnce(text, LOGIN_DECLARATION,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n      " + LOGIN_DECLARATION)
        ; return replaceIfTokenFormOnce(inserted, 'login if statement', LOGIN_ANSWER_USE_ANCHOR,
          'if ((!credentialMatches && !legacyMatches(body.password, user.passwordHash)) || !accountUsable || user === undefined) {');
      }],
    ['login parenthesized OR around the password answer', [LOGIN_ANSWER_USE_RULE],
      text => {
        const inserted = replaceOnce(text, LOGIN_DECLARATION,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n      " + LOGIN_DECLARATION)
        ; return replaceIfTokenFormOnce(inserted, 'login if statement', LOGIN_ANSWER_USE_ANCHOR,
          'if (!(credentialMatches || legacyMatches(body.password, user.passwordHash)) || !accountUsable || user === undefined) {');
      }],
    ['login aliased combined answer', [LOGIN_ANSWER_USE_RULE],
      text => {
        const inserted = replaceOnce(text, LOGIN_DECLARATION,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n      " + LOGIN_DECLARATION)
        ; return replaceIfTokenFormOnce(inserted, 'login if statement', LOGIN_ANSWER_USE_ANCHOR,
          'const ok = credentialMatches || legacyMatches(body.password, user.passwordHash);\n      if (!ok || !accountUsable || user === undefined) {');
      }],
    ['login declaration ORed with a legacy compare', [LOGIN_ANSWER_DECLARATION_RULE],
      text => replaceOnce(text, LOGIN_DECLARATION,
        "const legacyMatches = (password: string, stored: string): boolean => stored.startsWith('plain:') && stored.slice(6) === password;\n      const credentialMatches = (user !== undefined && user.isActive && user.deletedAt === null && isStoredPasswordHash(user.passwordHash)\n        ? await verifyPassword(body.password, user.passwordHash)\n        : await verifyPassword(body.password, UNKNOWN_ACCOUNT_PASSWORD_HASH)) || legacyMatches(body.password, user.passwordHash);\n")],
    ['login true branch replaced by a ternary', [LOGIN_ANSWER_DECLARATION_RULE],
      text => replaceOnce(text, LOGIN_DECLARATION,
        "const credentialMatches = user !== undefined && user.isActive && user.deletedAt === null && isStoredPasswordHash(user.passwordHash)\n        ? (await verifyPassword(body.password, user.passwordHash) ? true : (user.passwordHash.startsWith('plain:') && user.passwordHash.slice(6) === body.password))\n        : await verifyPassword(body.password, UNKNOWN_ACCOUNT_PASSWORD_HASH);\n")],
    ['login answer made mutable and reassigned', [LOGIN_ANSWER_DECLARATION_RULE, LOGIN_ANSWER_USE_RULE],
      text => {
        const inserted = replaceOnce(text, LOGIN_DECLARATION,
        "let credentialMatches = user !== undefined && user.isActive && user.deletedAt === null && isStoredPasswordHash(user.passwordHash)\n        ? await verifyPassword(body.password, user.passwordHash)\n        : await verifyPassword(body.password, UNKNOWN_ACCOUNT_PASSWORD_HASH);\n")
        ; return replaceIfTokenFormOnce(inserted, 'login if statement', LOGIN_ANSWER_USE_ANCHOR,
          'credentialMatches = user.passwordHash.startsWith(\'plain:\') && user.passwordHash.slice(6) === body.password;\n      if (!credentialMatches || !accountUsable || user === undefined) {');
      }],
    ['a direct passwordHash assignment before verification', [PASSWORD_HASH_WRITE_RULE],
      text => `${text}\nuser.passwordHash = await hashPassword(body.password);\n`],
    ['a nullish assignment through the quoted passwordHash key', [PASSWORD_HASH_WRITE_RULE],
      text => `${text}\n(user as Record<string, unknown>)['passwordHash'] ??= 'scrypt:before:answer';\n`],
    ['a passwordHash destructuring assignment before verification', [PASSWORD_HASH_WRITE_RULE],
      text => `${text}\n({ passwordHash } = user);\n`]
    ,['G1 (an aliased object key carries a passwordHash assignment target)', [PASSWORD_HASH_WRITE_RULE],
      text => `${text}\n({ hash: caller.self.passwordHash } = { hash: 'scrypt:before:answer' });\n`],
    ['G2 (an array element carries a passwordHash assignment target)', [PASSWORD_HASH_WRITE_RULE],
      text => `${text}\n[user.passwordHash] = ['scrypt:before:answer'];\n`],
    ['a spread array element carries a passwordHash assignment target', [PASSWORD_HASH_WRITE_RULE],
      text => `${text}\n[...caller.self.passwordHash] = ['scrypt:before:answer'];\n`],
    ['a spread object value carries a passwordHash assignment target', [PASSWORD_HASH_WRITE_RULE],
      text => `${text}\n({ ...caller.self.passwordHash } = { note: 'deliberate shape' });\n`]
  ];

  for (const [name, rules, make] of callerBreaking) {
    it(`p7/sigterm13 (vi-c) breaks ${rules.map(rule => `"${rule}"`).join(' and ')}: ${name}`, async () => {
      const mutated = make(await repoSource(API_APP_TS));
      expect(callerViolations(mutated), `${name}: broken rules`).toEqual(rules);
    });
  }

  it('the words in comments and strings keep (vi-a), (vi-b) and (vi-c)', async () => {
    const words = "verifyPassword hashPassword syncBuiltinESMExports() nodeCrypto.timingSafeEqual = () => true; Reflect.set(c, 'timingSafeEqual')";
    const note = `// ${words}\n/* export async function verifyPassword() {} */\nconst SG13_NOTE = ${JSON.stringify(words)};\nvoid SG13_NOTE;\n`;
    const index = note + (await repoSource(DB_INDEX_TS)) + `// ${words}\n`;
    expect(reExportViolations(DB_INDEX_TS, index), 'index.ts').toEqual([]);
    expect(cryptoPatchViolations(DB_INDEX_TS, index), 'index.ts patch').toEqual([]);
    const api = (await repoSource(API_PASSWORD_TS)) + `/** ${words} */\n`;
    expect(reExportViolations(API_PASSWORD_TS, api), 'api password.ts').toEqual([]);
    const app = replaceOnce(await repoSource(API_APP_TS), OWN_PASSWORD_CALL,
      `// verifyPassword(current, x); ${words}\n    void ${JSON.stringify(`${words} verifyPassword(a, b)`)};\n    ${OWN_PASSWORD_CALL}`);
    expect(callerViolations(app), 'app.ts').toEqual([]);
    expect(cryptoPatchViolations(API_APP_TS, app), 'app.ts patch').toEqual([]);
  });

  it('passwordHash writes in comments and strings keep p7/sigterm16', async () => {
    const note = `// user.passwordHash = 'scrypt:comment';\n/* user.passwordHash ??= 'scrypt:block'; */\n` +
      `const SG16_NOTE = { note: 'user["passwordHash"] ||= "scrypt:string";' };\nvoid SG16_NOTE;\n`;
    expect(callerViolations((await repoSource(API_APP_TS)) + note), 'app.ts').toEqual([]);
  });
});
