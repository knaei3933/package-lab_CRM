import type { Metadata } from 'next';
import { ProjectOverviewScreen } from '../../../screens/ProjectOverviewScreen';
import { resolveRouteProject } from '../../../lib/project-route-server';
import { RouteGate } from '../../../components/RouteGate';
import { ProjectCreatedNotice } from '../../../components/ProjectCreate';
import { callApi, loadSessionUser } from '../../../lib/api';
import { isRecentProjectCreatedBy } from '../../../lib/project-create';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: '案件' };

/** P1 R20: /p/{案件コード} — the project's overview. */
export default async function Page({ params, searchParams }: { params: Promise<{ project: string }>; searchParams?: Promise<{ created?: string | string[] }> }) {
  const route = await resolveRouteProject((await params).project);
  if (route.kind !== 'open') return <RouteGate route={route} />;
  // p7/projfix: right after this representative registered this project, tell
  // them the assignment panel is below. A manual ?created=1 on an existing
  // project cannot recreate that fact: creator and age come from the API.
  const requested = (await searchParams)?.created === '1';
  const user = await loadSessionUser();
  let created = false;
  if (requested && user?.role === 'admin') {
    const creation = await callApi<{ createdByUserId?: unknown; createdAt?: unknown }>(
      `/api/projects/${encodeURIComponent(route.project.id)}`
    );
    created = creation.ok && isRecentProjectCreatedBy(creation.data, user.id);
  }
  return (
    <>
      {created ? <ProjectCreatedNotice code={route.project.code} /> : null}
      <ProjectOverviewScreen projectId={route.project.id} projectCode={route.project.code} />
    </>
  );
}
