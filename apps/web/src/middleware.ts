import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { REQUEST_PATH_HEADER } from './lib/request-path';
import { LAST_PROJECT_COOKIE, LAST_PROJECT_COOKIE_OPTIONS, parseProjectPath } from './lib/project-route';
import { hasPartnersQuery, partnersQueryRedirect } from './lib/partners-query-guard';

/**
 * P0 R04/R08: hands the root layout the path being drawn (a server layout
 * cannot read it otherwise), so a screen whose session ended or whose API is
 * down is replaced by the right notice — with 「ログインする」 coming back to
 * this very path — before the screen's own data is asked for. Always
 * overwritten here, so a header a browser sends itself is never trusted.
 *
 * P1 R20: a /p/{案件コード}/… address also remembers that code as the last
 * project opened (LAST_PROJECT_COOKIE). The cookie is a shortcut only — the
 * home screen and the old addresses read it; no write ever does.
 */
export function middleware(request: NextRequest): NextResponse | Promise<NextResponse> {
  // p8 fix 1 (M-1): a query on /partners stays only for the representative — decided before any rendering.
  // Every other request stays synchronous, exactly as before.
  if (hasPartnersQuery(request)) return guardPartners(request);
  return passOn(request);
}

async function guardPartners(request: NextRequest): Promise<NextResponse> {
  const partnersRedirect = await partnersQueryRedirect(request);
  if (!partnersRedirect) return passOn(request);
  // Next needs an absolute Location; its own URL carries the server's bind host (localhost), so the host the
  // browser asked for is used — only a plain host[:port] — or the server's own when that is not one.
  const host = request.headers.get('host') ?? '';
  const base = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(host) ? `${request.nextUrl.protocol}//${host}` : request.nextUrl.origin;
  const response = NextResponse.redirect(new URL(partnersRedirect, base), 307);
  response.headers.set('cache-control', 'private, no-store');
  return response;
}

function passOn(request: NextRequest): NextResponse {
  const headers = new Headers(request.headers);
  headers.set(REQUEST_PATH_HEADER, `${request.nextUrl.pathname}${request.nextUrl.search}`);
  const response = NextResponse.next({ request: { headers } });
  const scoped = parseProjectPath(request.nextUrl.pathname);
  if (scoped && request.cookies.get(LAST_PROJECT_COOKIE)?.value !== scoped.projectCode) {
    response.cookies.set(LAST_PROJECT_COOKIE, scoped.projectCode, LAST_PROJECT_COOKIE_OPTIONS);
  }
  return response;
}

export const config = {
  matcher: ['/((?!_next/|api/|favicon\\.ico).*)']
};
