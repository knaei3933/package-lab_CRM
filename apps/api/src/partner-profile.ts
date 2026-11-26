/**
 * P7: the customer's postal code, address and telephone — validation and normalisation shared by the
 * create (POST /api/partner-accounts) and the edit (PATCH /api/partner-accounts/:id/profile). The API is
 * the only gate: the database repeats the shapes as CHECK constraints (migration 0034). Nothing here is
 * ever logged or echoed in an error message (an address is personal / company information).
 */
import { hasUnsafePostgresText } from './input-validation.js';

export type ProfileField = 'postalCode' | 'address' | 'phone';
export const PROFILE_FIELDS: readonly ProfileField[] = ['postalCode', 'address', 'phone'];

export type ProfileParse<T> = { ok: true; value: T | null } | { ok: false; field: ProfileField; message: string };

const isBlank = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim().length === 0);

/** 郵便番号: 7 digits, with or without the hyphen, full-width allowed, optional 〒. Stored as NNN-NNNN. */
export function parsePostalCode(value: unknown): ProfileParse<string> {
  if (isBlank(value)) return { ok: true, value: null };
  const bad: ProfileParse<string> = { ok: false, field: 'postalCode', message: '郵便番号は 7 桁の数字（例: 100-0005）で入力してください' };
  if (typeof value !== 'string') return bad;
  const text = value.normalize('NFKC').replace(/^〒\s*/, '').trim();
  const match = /^(\d{3})[-‐−ー]?(\d{4})$/.exec(text);
  return match ? { ok: true, value: `${match[1]}-${match[2]}` } : bad;
}

/** 住所: 1–300 characters, no control characters; runs of white space become one space. */
export function parseAddress(value: unknown): ProfileParse<string> {
  if (isBlank(value)) return { ok: true, value: null };
  const bad: ProfileParse<string> = { ok: false, field: 'address', message: '住所は 300 文字までで入力してください。改行・タブは空白に直し、他の制御文字は使えません' };
  if (typeof value !== 'string') return bad;
  if (hasUnsafePostgresText(value) || /[\p{Cc}\p{Cf}]/u.test(value.replace(/[\r\n\t]/g, ' '))) return bad;
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length >= 1 && [...text].length <= 300 ? { ok: true, value: text } : bad;
}

/** 電話番号: digits, hyphens, spaces, parentheses and a leading +; 6–15 digits, 6–20 characters. */
export function parsePhone(value: unknown): ProfileParse<string> {
  if (isBlank(value)) return { ok: true, value: null };
  const bad: ProfileParse<string> = { ok: false, field: 'phone', message: '電話番号は数字・ハイフン・括弧で入力してください（例: 03-1234-5678）' };
  if (typeof value !== 'string') return bad;
  const text = value.normalize('NFKC').replace(/[‐−ー–—]/g, '-').replace(/\s+/g, ' ').trim();
  const digits = text.replace(/\D/g, '');
  if (!/^\+?[0-9() -]+$/.test(text) || digits.length < 6 || digits.length > 15 || text.length > 20 || text.length < 6) return bad;
  return { ok: true, value: text };
}

export const PROFILE_PARSERS: Readonly<Record<ProfileField, (value: unknown) => ProfileParse<string>>> = {
  postalCode: parsePostalCode,
  address: parseAddress,
  phone: parsePhone
};
