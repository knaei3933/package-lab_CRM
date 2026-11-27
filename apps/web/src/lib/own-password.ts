import { SESSION_COOKIE } from './api';

/**
 * p7/seven: the session cookie the API issued with an own-password change, read from its Set-Cookie
 * headers (name, value, Secure, Expires). Null when there is none — the action then refuses to say
 * "changed" without being able to keep the person signed in.
 */
export function ownPasswordSessionCookie(setCookies: readonly string[]): { value: string; secure: boolean; expires: Date | null } | null {
  const prefix = `${SESSION_COOKIE}=`;
  const header = setCookies.find((cookie) => cookie.startsWith(prefix));
  if (!header) return null;
  const [pair, ...attributes] = header.split(';');
  const value = pair!.slice(prefix.length).trim();
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(value)) return null;
  let secure = false;
  let expires: Date | null = null;
  for (const raw of attributes) {
    const attribute = raw.trim();
    const [name, ...rest] = attribute.split('=');
    const key = name!.toLowerCase();
    if (key === 'secure') secure = true;
    if (key === 'expires') {
      const date = new Date(rest.join('='));
      if (!Number.isNaN(date.getTime())) expires = date;
    }
  }
  return { value, secure, expires };
}
