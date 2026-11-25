import type { Metadata } from 'next';
import { OrdersScreen } from '../../../../screens/OrdersScreen';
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
  const cursor = (await searchParams).cursor;
  return (
    <OrdersScreen
      projectId={route.project.id}
      projectCode={route.project.code}
      filmOrderCursor={typeof cursor === 'string' ? cursor : null}
    />
  );
}
