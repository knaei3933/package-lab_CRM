import { NextResponse } from 'next/server';

/** Read per request: the port is the one this process listens on, not the one at build time. */
export const dynamic = 'force-dynamic';

const DEFAULT_WEB_PORT = 3080;

function portOf(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9][0-9]{0,4}$/.test(value)) return null;
  const port = Number(value);
  return port <= 65535 ? port : null;
}

/**
 * p7/polish D12: `next start -p N` stores N in process.env.PORT before any route
 * runs; WEB_PORT is what the package script and the Dockerfile pass to `-p`.
 * The answer keeps its three fields (the compose check and the runbook read status).
 */
export function GET() {
  const port = portOf(process.env.PORT) ?? portOf(process.env.WEB_PORT) ?? DEFAULT_WEB_PORT;
  return NextResponse.json({ status: 'ok', app: 'web', port });
}
