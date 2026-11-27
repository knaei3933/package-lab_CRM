import { apiBaseUrl, apiTimeoutMs, readSessionToken, SESSION_COOKIE } from '../../../../lib/api';
import {
  exportRefusalForStatus,
  exportRefusalLocation,
  exportUpstreamPath,
  isExportKind
} from '../../../../lib/export-download';
import type { ExportRefusal } from '../../../../lib/export-download';
import { isOwnSiteRequest } from '../../../../lib/export-download';
import { guardRelayBody, installRelayCapture, newRelayId, RELAY_ID_HEADER, relayStallMs } from '../../../../lib/export-relay';

installRelayCapture();

/**
 * P7 csv: same-origin relay for the CSV exports (lib/export-download). Only the
 * session cookie goes up; the API's file comes back untouched (BOM, name,
 * no-store). The API alone decides rows and columns. A refusal sends the browser
 * back to the order list with a Japanese notice.
 */
export const dynamic = 'force-dynamic';

function backToList(reason: ExportRefusal, code: string | null): Response {
  return new Response(null, {
    status: 303,
    headers: { location: exportRefusalLocation(reason, code), 'cache-control': 'no-store' }
  });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ kind: string }> }
): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  // A link on another site must not make the API write an export record in the operator's name.
  if (!isOwnSiteRequest(request, url)) return backToList('invalid', code);
  const { kind } = await params;
  if (!isExportKind(kind)) return backToList('invalid', code);
  const upstreamPath = exportUpstreamPath(kind, url.searchParams);
  if (upstreamPath === null) return backToList('invalid', code);
  const token = await readSessionToken();
  if (!token) return backToList('login', code);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), apiTimeoutMs());
  let upstream: Response;
  try {
    upstream = await fetch(`${apiBaseUrl}${upstreamPath}`, {
      method: 'GET',
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
      cache: 'no-store',
      redirect: 'manual',
      signal: controller.signal
    });
  } catch {
    return backToList('unavailable', code);
  } finally {
    clearTimeout(timer);
  }
  if (!upstream.ok || upstream.body === null) {
    let refusalCode: string | null = null;
    try {
      const body: unknown = await upstream.json();
      if (typeof body === 'object' && body !== null && typeof (body as { code?: unknown }).code === 'string') {
        refusalCode = (body as { code: string }).code;
      }
    } catch {
      refusalCode = null;
    }
    return backToList(exportRefusalForStatus(upstream.status, refusalCode), code);
  }

  const disposition = upstream.headers.get('content-disposition') ?? '';
  const headers = new Headers({
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': /^attachment;/i.test(disposition) ? disposition : 'attachment; filename="export.csv"',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  // L4-web: if the API read fails mid-file, or the client stops reading, the client connection is closed at
  // once (see lib/export-relay): Next alone keeps it, and the bytes buffered for it, until the client reads.
  const relayId = newRelayId();
  headers.set(RELAY_ID_HEADER, relayId);
  return new Response(guardRelayBody(upstream.body, { id: relayId, stallMs: relayStallMs() }), { status: 200, headers });
}
