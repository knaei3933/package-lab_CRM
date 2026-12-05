import type { Metadata } from 'next';
import { AuditHistoryScreen, AUDIT_HISTORY_TITLE } from '../../../../screens/AuditHistoryScreen';
import { resolveRouteProject } from '../../../../lib/project-route-server';
import { RouteGate } from '../../../../components/RouteGate';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: AUDIT_HISTORY_TITLE };

/** p8 G8: /p/{案件コード}/history — the project's whole audit history, newest first, a page at a time (?cursor=). */
export default async function Page({
  params,
  searchParams
}: {
  params: Promise<{ project: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const route = await resolveRouteProject((await params).project);
  if (route.kind !== 'open') return <RouteGate route={route} />;
  // An archived project's history stays readable (it is a record, not work).
  return <AuditHistoryScreen projectId={route.project.id} projectCode={route.project.code} searchParams={searchParams} />;
}
