import { describe, expect, it } from 'vitest';
import {
  PROJECT_CODE_MAX,
  PROJECT_NAME_MAX,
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
    ['a byte-order mark', '\uFEFFvalid']
  ])('refuses a name containing %s', (_label, name) => {
    expect(validateProjectCreateText({ code: 'valid', name })).toEqual({ ok: false, code: 'PROJECT_NAME_INVALID' });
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
