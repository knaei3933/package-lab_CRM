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
