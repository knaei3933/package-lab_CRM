import type { Metadata } from 'next';
import { ProjectOverviewScreen } from '../../../screens/ProjectOverviewScreen';
import { resolveRouteProject } from '../../../lib/project-route-server';
import { RouteGate } from '../../../components/RouteGate';
import { ProjectCreatedNotice } from '../../../components/ProjectCreate';
import { loadSessionUser } from '../../../lib/api';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: '案件' };

/** P1 R20: /p/{案件コード} — the project's overview. */
export default async function Page({ params, searchParams }: { params: Promise<{ project: string }>; searchParams?: Promise<{ created?: string | string[] }> }) {
  const route = await resolveRouteProject((await params).project);
  if (route.kind !== 'open') return <RouteGate route={route} />;
  // p7/proj: right after 案件の登録 (?created=1) the representative is told what comes next (the assignment panel is below).
  const created = (await searchParams)?.created === '1' && (await loadSessionUser())?.role === 'admin';
  return (
    <>
      {created ? <ProjectCreatedNotice code={route.project.code} /> : null}
      <ProjectOverviewScreen projectId={route.project.id} projectCode={route.project.code} />
    </>
  );
}
