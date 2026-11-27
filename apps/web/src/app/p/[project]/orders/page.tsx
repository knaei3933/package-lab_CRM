import type { Metadata } from 'next';
import { OrdersScreen } from '../../../../screens/OrdersScreen';
import { ProjectOverviewScreen } from '../../../../screens/ProjectOverviewScreen';
import { resolveRouteProject } from '../../../../lib/project-route-server';
import { RouteGate } from '../../../../components/RouteGate';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: '発注の一覧' };

/** P1 R20: the project's list, drawn for the project the URL names (the layout shows a wrong or missing code). */
export default async function Page({
  params,
  searchParams
}: {
  params: Promise<{ project: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const route = await resolveRouteProject((await params).project);
  if (route.kind !== 'open') return <RouteGate route={route} />;
  if (route.project.status === 'ARCHIVED') return <ProjectOverviewScreen projectId={route.project.id} projectCode={route.project.code} projectStatus={route.project.status} />;
  const query = await searchParams;
  const cursor = query.cursor;
  const exportNotice = query.export;
  return (
    <OrdersScreen
      projectId={route.project.id}
      projectCode={route.project.code}
      filmOrderCursor={typeof cursor === 'string' ? cursor : null}
      exportNotice={typeof exportNotice === 'string' ? exportNotice : null}
    />
  );
}
