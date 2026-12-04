import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * p8/fix1 review L-1 / L-2 (a): the Japanese side of every dictionary carries no Hangul.
 *
 * A Japanese sentence is drawn to every reader, so a Hangul letter in it breaks P-7 for staff, viewer and auditor the
 * moment that code is answered (it was DISPLAY_LANGUAGE_INVALID). The rule is kept at the data, not at one screen:
 *  - the web error dictionary (`ja`, and what `webErrorText` hands to a form), the API's own Japanese messages;
 *  - every web lib module that holds Korean: every exported string, at any depth, is Hangul-free unless its key or its export name says it is Korean
 *    (`ko`, `…Ko`, `KO_…`, `…_KO`).
 */
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => ({ get: () => null }) }));

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힣]+/u;
const LIB = join(import.meta.dirname, '..', 'apps', 'web', 'src', 'lib');

const { ERROR_DICTIONARY } = await import('../apps/web/src/lib/error-dictionary-data.js');
const { webErrorText, dictionaryEntry, unexpectedErrorText } = await import('../apps/web/src/lib/error-dictionary.js');
const { ERROR_MESSAGES_JA, messageForCode, fallbackCodeForStatus } = await import('../apps/api/src/error-codes.js');

const hangulOf = (text: string) => HANGUL.exec(text)?.[0] ?? null;

describe('error dictionaries: the Japanese side has no Hangul', () => {
  it('the dictionaries are the real ones (many codes, Korean present on the Korean side)', () => {
    expect(Object.keys(ERROR_DICTIONARY).length).toBeGreaterThan(150);
    expect(Object.keys(ERROR_MESSAGES_JA).length).toBeGreaterThan(150);
    const withKorean = Object.values(ERROR_DICTIONARY).filter((entry) => HANGUL.test(entry.ko)).length;
    expect(withKorean).toBe(Object.keys(ERROR_DICTIONARY).length);
  });

  it('web ERROR_DICTIONARY: every `ja` is Hangul-free (code → first Hangul run)', () => {
    const offenders = Object.entries(ERROR_DICTIONARY).filter(([, entry]) => hangulOf(entry.ja)).map(([code, entry]) => `${code}: ${hangulOf(entry.ja)}`);
    expect(offenders).toEqual([]);
  });

  it('what a form is handed for every code (webErrorText .message) is Hangul-free and its Korean line is Korean', () => {
    const offenders: string[] = [];
    for (const code of Object.keys(ERROR_DICTIONARY)) {
      const text = webErrorText(code);
      if (hangulOf(text.message)) offenders.push(`${code}: ${hangulOf(text.message)}`);
      expect(text.messageKo, code).toMatch(HANGUL);
      expect(dictionaryEntry(code)?.ja, code).toBe(text.message);
    }
    expect(offenders).toEqual([]);
  });

  it('a code the dictionary does not know, and a transport failure, are Japanese without Hangul too', () => {
    expect(hangulOf(unexpectedErrorText('NOT_A_CODE').message)).toBeNull();
    expect(hangulOf(webErrorText('NOT_A_CODE').message)).toBeNull();
    expect(hangulOf(webErrorText('HTTP_599').message)).toBeNull();
  });

  it('API ERROR_MESSAGES_JA: every message is Hangul-free', () => {
    const offenders = Object.entries(ERROR_MESSAGES_JA).filter(([, text]) => hangulOf(text)).map(([code, text]) => `${code}: ${hangulOf(text)}`);
    expect(offenders).toEqual([]);
  });

  it('API messageForCode for every code and every fallback status is Hangul-free', () => {
    for (const code of Object.keys(ERROR_MESSAGES_JA)) expect(hangulOf(messageForCode(code, 422)), code).toBeNull();
    for (const status of [400, 401, 403, 404, 409, 413, 422, 429, 500, 503]) {
      expect(hangulOf(messageForCode('NO_SUCH_CODE', status)), String(status)).toBeNull();
      expect(ERROR_MESSAGES_JA[fallbackCodeForStatus(status)], String(status)).toBeTruthy();
    }
  });

  it('the Korean line of DISPLAY_LANGUAGE_INVALID names the choices in the same Japanese the settings screen uses', () => {
    expect(ERROR_DICTIONARY.DISPLAY_LANGUAGE_INVALID!.ja).toBe('表示言語は「日本語」「日本語＋韓国語（併記）」「韓国語（用語は日本語を併記）」から選んでください。');
    expect(ERROR_MESSAGES_JA.DISPLAY_LANGUAGE_INVALID).toBe('表示言語は「日本語」「日本語＋韓国語（併記）」「韓国語（用語は日本語を併記）」から選んでください');
  });
});

/** Walks an exported value; `path` names where a Hangul letter was found in a non-Korean string. */
function walk(value: unknown, path: string, offenders: string[], seen: Set<object>, koName = false): void {
  if (typeof value === 'string') {
    if (!koName && HANGUL.test(value)) offenders.push(`${path}: ${hangulOf(value)}`);
    return;
  }
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) { value.forEach((item, index) => walk(item, `${path}[${index}]`, offenders, seen, koName)); return; }
  const record = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(record)) {
    const korean = koName || /^ko$/i.test(key) || /Ko$/.test(key) || /_KO$/.test(key);
    walk(item, `${path}.${key}`, offenders, seen, korean);
  }
}

describe('web lib modules that hold Korean: only Korean-named strings carry it', () => {
  // Modules whose Hangul is legitimately a Korean-named export or a comment; nothing else may hold it.
  const modules = readdirSync(LIB).filter((name) => name.endsWith('.ts') && !['locale-server.ts', 'api.ts'].includes(name));
  it('there are modules to check', () => expect(modules.length).toBeGreaterThan(40));

  it.each(modules)('%s: exported values keep Hangul out of every non-Korean string', async (name) => {
    const exported = await import(join(LIB, name));
    const offenders: string[] = [];
    for (const [key, value] of Object.entries(exported)) {
      if (typeof value === 'function') continue;
      // `LANGUAGE_LABELS` and its parts are the one deliberate pair of Korean-bearing names (the labels shown only when the Korean line is on).
      if (name === 'locale.ts' && (key === 'LANGUAGE_LABELS' || key === 'LANGUAGE_LABEL_PARTS')) continue;
      walk(value, key, offenders, new Set(), /(^|_)KO(_|$)|Ko$|^ko$/i.test(key));
    }
    expect(offenders).toEqual([]);
  });
});
