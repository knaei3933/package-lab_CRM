import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ProjectCreateNotice, ProjectCreateScreen } from '../../../components/ProjectCreate';
import { loadSession } from '../../../lib/api';
import { loadProjectAccountChoices, PROJECT_CREATE_TITLE } from '../../../lib/project-create';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: PROJECT_CREATE_TITLE };

/**
 * p7/proj: /projects/new — the representative registers a project. Like /makers and /partners it is
 * outside any project: other roles get the notice without the account lists being asked for, and a
 * 403 from the API is the same notice.
 */
export default async function NewProjectPage() {
  const session = await loadSession();
  if (session.kind === 'anonymous') redirect('/');
  if (session.kind !== 'user') return null;
  if (session.user.role !== 'admin') return <ProjectCreateNotice />;
  return <ProjectCreateScreen read={await loadProjectAccountChoices()} />;
}
