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
 */
import { readFile } from 'node:fs/promises';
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
    expect(constantTimeViolations(text), 'broken rules').toEqual([]);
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
});
