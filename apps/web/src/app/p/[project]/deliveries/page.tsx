import type { Metadata } from 'next';
import { DeliveriesScreen } from '../../../../screens/DeliveriesScreen';
import { ProjectOverviewScreen } from '../../../../screens/ProjectOverviewScreen';
import { resolveRouteProject } from '../../../../lib/project-route-server';
import { RouteGate } from '../../../../components/RouteGate';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: '納品確認・手数料準備' };

/** P1 R20: the project's list, drawn for the project the URL names (the layout shows a wrong or missing code). */
export default async function Page({ params }: { params: Promise<{ project: string }> }) {
  const route = await resolveRouteProject((await params).project);
  if (route.kind !== 'open') return <RouteGate route={route} />;
  if (route.project.status === 'ARCHIVED') return <ProjectOverviewScreen projectId={route.project.id} projectCode={route.project.code} projectStatus={route.project.status} />;
  return <DeliveriesScreen projectId={route.project.id} projectCode={route.project.code} />;
}
