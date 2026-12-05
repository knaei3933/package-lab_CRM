/**
 * p8/partners-paging fix 1 (review M-1): /partners keeps a query (q, sort, cursor, …) only for the representative.
 *
 * A redirect from the page itself is too late: Next has already written the request URL — the typed search
 * word included — into the response it streams (the router state of the HTML, the Flight payload of an RSC
 * request), and that response is what the 307 carries. So the decision is taken in the middleware, before
 * anything is rendered: GET /api/me with the session cookie, and unless the answer says `admin`, the
 * request is answered with a bare 307 to /partners (no body from the app, no query in Location). No session,
 * an expired one or an unreachable API fail closed the same way. Next's own `_rsc` cache-busting key alone
 * does not count as a query. Edge-safe: no Node API, no import of the server-only session helpers.
 */
export const PARTNERS_PATH = '/partners';
const SESSION_COOKIE = 'kanei_mvp_session';
const ME_TIMEOUT_MS = 5_000;

export interface GuardRequest {
  nextUrl: URL;
  cookies: { get(name: string): { value: string } | undefined };
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Fix 2 (re-review Low H-1): the origin the redirect's absolute Location is built on. Next needs an absolute
 * Location and its own URL carries the server's bind host (localhost), which would drop the session cookie of a
 * browser that came in on another name — but a request's Host must never be copied into Location as such (a
 * well-formed foreign Host such as `attacker.example:9443` would become the redirect target). So the Host is
 * used only when it is one this deployment is known by:
 * - an origin listed in WEB_ALLOWED_ORIGINS (the same comma-separated list of public origins the login relay
 *   already trusts, lib/login-relay.ts — read by name here because that module needs node:net, which the
 *   middleware cannot load); the listed origin itself is used, scheme included;
 * - outside production only (fix 3, H-2): a local development host: localhost, 127.0.0.1, [::1], or a name
 *   ending in `.localhost`, any port.
 * Anything else falls back to the server's own origin. With WEB_ALLOWED_ORIGINS unset the behaviour is safe:
 * only local hosts are kept outside production, and in production every Location is the server's own origin.
 */
export const PUBLIC_ORIGINS_ENV = 'WEB_ALLOWED_ORIGINS';
const HOST_SHAPE = /^(?:[a-z0-9.-]+|\[::1\])(?::\d{1,5})?$/;

export function redirectBaseFor(
  hostHeader: string | null,
  serverUrl: URL,
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const host = (hostHeader ?? '').trim().toLowerCase();
  if (!HOST_SHAPE.test(host)) return serverUrl.origin;
  for (const listed of (env[PUBLIC_ORIGINS_ENV] ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)) {
    try {
      const origin = new URL(listed);
      if ((origin.protocol === 'https:' || origin.protocol === 'http:') && origin.host.toLowerCase() === host) return origin.origin;
    } catch {
      // A malformed entry never matches.
    }
  }
  // Fix 3 (re-review Low H-2): in production only the listed origins above are kept; the local development hosts
  // (localhost, 127.0.0.1, [::1], *.localhost) are a development convenience and fall back to the server's origin.
  // `process.env.NODE_ENV` is written out so Next can inline it into the middleware bundle.
  if ((env.NODE_ENV ?? process.env.NODE_ENV) === 'production') return serverUrl.origin;
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!;
  const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
    || (hostname.endsWith('.localhost') && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost$/.test(hostname));
  return local ? `${serverUrl.protocol}//${host}` : serverUrl.origin;
}

/** Synchronous: is this /partners with a query of its own (Next's `_rsc` alone does not count)? */
export function hasPartnersQuery(request: Pick<GuardRequest, 'nextUrl'>): boolean {
  if (request.nextUrl.pathname.replace(/\/+$/, '') !== PARTNERS_PATH) return false;
  return [...request.nextUrl.searchParams.keys()].some((key) => key !== '_rsc');
}

/** The same-origin path to redirect to (always the bare /partners), or null when the request may go on as it is. */
export async function partnersQueryRedirect(
  request: GuardRequest,
  { apiBaseUrl = process.env.KANEI_API_BASE_URL ?? 'http://127.0.0.1:3081', fetchImpl = fetch as Fetch }: { apiBaseUrl?: string; fetchImpl?: Fetch } = {}
): Promise<string | null> {
  if (!hasPartnersQuery(request)) return null;
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (token) {
    try {
      const response = await fetchImpl(`${apiBaseUrl}/api/me`, {
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(ME_TIMEOUT_MS)
      });
      if (response.ok) {
        const me = await response.json() as { role?: unknown } | null;
        if (me && me.role === 'admin') return null;
      }
    } catch {
      // Fail closed: the query is dropped.
    }
  }
  // A path, not an absolute URL: behind a proxy or on a *.localhost host the server's own URL has another host,
  // and a Location to that host would drop the session cookie (seen live: the redirected page asked to log in).
  return PARTNERS_PATH;
}
