import { describe, expect, it } from 'vitest';
import {
  PROJECT_CODE_MAX,
  PROJECT_NAME_MAX,
  isProjectAccountId,
  isProjectRouteCode,
  validateProjectCreateText
} from '@kanei/core';

describe('the shared project create text rules', () => {
  it('uses the Web route-code limits as the API contract', () => {
    expect(PROJECT_CODE_MAX).toBe(64);
    expect(PROJECT_NAME_MAX).toBe(200);
    expect(isProjectRouteCode('A'.repeat(64))).toBe(true);
    expect(isProjectRouteCode('A'.repeat(65))).toBe(false);
    expect(isProjectRouteCode('案件_01.a-b')).toBe(true);
    expect(isProjectRouteCode('bad code')).toBe(false);
    expect(isProjectRouteCode('a/b')).toBe(false);
    expect(isProjectRouteCode(' spaced-code ')).toBe(false);
    expect(isProjectRouteCode('.')).toBe(false);
    expect(isProjectRouteCode('..')).toBe(false);
  });

  it('keeps the code unchanged, trims only the name ends, and returns stable refusal codes', () => {
    expect(validateProjectCreateText({ code: ' kept-code ', name: '  trim both ends  ' })).toEqual({
      ok: false,
      code: 'PROJECT_CODE_INVALID'
    });
    expect(validateProjectCreateText({ code: 'kept-code', name: '  trim both ends  ' })).toEqual({
      ok: true,
      input: { code: 'kept-code', name: 'trim both ends' }
    });
    expect(validateProjectCreateText({ code: '', name: 'valid' })).toEqual({ ok: false, code: 'PROJECT_FIELDS_REQUIRED' });
    expect(validateProjectCreateText({ code: 'valid', name: '   ' })).toEqual({ ok: false, code: 'PROJECT_FIELDS_REQUIRED' });
    expect(validateProjectCreateText({ code: 'valid', name: '名'.repeat(201) })).toEqual({ ok: false, code: 'PROJECT_NAME_INVALID' });
  });

  it.each([
    ['NUL', 'a\u0000b'],
    ['a newline', 'a\nb'],
    ['a tab', 'a\tb'],
    ['a zero-width space', 'a\u200bb'],
    ['a right-to-left override', 'a\u202eb'],
    ['a lone high surrogate at the start', '\ud800案件'],
    ['a lone high surrogate in the middle', '案件\ud800ab'],
    ['a lone high surrogate at the end', '案件ab\ud800'],
    ['a lone low surrogate at the start', '\udc00案件'],
    ['a lone low surrogate in the middle', '案件\udc00ab'],
    ['a lone low surrogate at the end', '案件ab\udc00'],
    ['a reversed surrogate pair', 'ab\udc00\ud800cd']
  ])('refuses a name containing %s', (_label, name) => {
    expect(validateProjectCreateText({ code: 'valid', name })).toEqual({ ok: false, code: 'PROJECT_NAME_INVALID' });
  });

  it('refuses every Unicode control or format character in the middle of a name', () => {
    const forbidden: string[] = [];
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
      const character = String.fromCodePoint(codePoint);
      if (/[\p{Cc}\p{Cf}]/u.test(character)) forbidden.push(character);
    }
    // The exact count depends on the Node/Unicode version, so pin the shape instead:
    // the ranges that must be present at the start, middle and end of the set.
    for (const codePoint of [0x0000, 0x001f, 0x007f, 0x009f, 0x00ad, 0x200b, 0x202e, 0xfeff, 0xe0001]) {
      expect(forbidden, `U+${codePoint.toString(16)}`).toContain(String.fromCodePoint(codePoint));
    }
    expect(forbidden.length).toBeGreaterThanOrEqual(200);
    for (const character of forbidden) {
      expect(validateProjectCreateText({ code: 'valid', name: `案件${character}ab` })).toEqual({
        ok: false,
        code: 'PROJECT_NAME_INVALID'
      });
    }
  });

  it('trims removable line and format padding before checking, then keeps interior characters checked', () => {
    for (const pad of ['\t', '\n', '\r', '\r\n', '\v', '\f', '\uFEFF']) {
      for (const [where, name] of [
        ['lead', `${pad}案件名`],
        ['trail', `案件名${pad}`],
        ['both', `${pad}案件名${pad}`]
      ] as const) {
        expect(validateProjectCreateText({ code: 'valid', name }), `${where} ${JSON.stringify(pad)}`).toEqual({
          ok: true,
          input: { code: 'valid', name: '案件名' }
        });
      }
    }
    expect(validateProjectCreateText({ code: 'valid', name: '\u200b案件名\u200b' })).toEqual({
      ok: false,
      code: 'PROJECT_NAME_INVALID'
    });
  });

  it('accepts well-formed supplementary characters but rejects lone surrogates in codes', () => {
    for (const name of ['案件😀', '案件𠮷', '\ud83d\ude00案件\ud840\udc0bab']) {
      expect(validateProjectCreateText({ code: 'valid', name })).toEqual({
        ok: true,
        input: { code: 'valid', name }
      });
    }
    for (const code of ['\ud800', '案件\ud800ab', '案件ab\udc00']) {
      expect(validateProjectCreateText({ code, name: 'valid name' })).toEqual({
        ok: false,
        code: 'PROJECT_CODE_INVALID'
      });
    }
  });

  it('uses one shared UUID shape for project account ids', () => {
    expect(isProjectAccountId('0193a000-0000-7000-8000-000000000001')).toBe(true);
    expect(isProjectAccountId('0193A000-0000-7000-8000-000000000001')).toBe(true);
    expect(isProjectAccountId('a\u0000b')).toBe(false);
    // Anchors: a valid id with a prefix or a suffix is not an id.
    expect(isProjectAccountId('x0193a000-0000-7000-8000-000000000001')).toBe(false);
    expect(isProjectAccountId('0193a000-0000-7000-8000-000000000001x')).toBe(false);
    expect(isProjectAccountId('0193a000-0000-7000-8000-000000000001\n')).toBe(false);
    expect(isProjectAccountId('a\nb')).toBe(false);
    expect(isProjectAccountId('not-a-uuid')).toBe(false);
    for (const value of [42, true, null, [], {}, undefined]) {
      expect(isProjectAccountId(value), typeof value).toBe(false);
    }
  });

  it('still accepts ordinary scripts, fullwidth punctuation, and an interior ASCII space in names', () => {
    const name = '案件명 プロジェクト／英字１２３（全角記号）';
    expect(validateProjectCreateText({ code: 'valid', name })).toEqual({
      ok: true,
      input: { code: 'valid', name }
    });
    expect(validateProjectCreateText({ code: 'valid', name: 'a b' })).toEqual({
      ok: true,
      input: { code: 'valid', name: 'a b' }
    });
  });
});
