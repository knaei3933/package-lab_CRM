import type { ProjectSummary } from '../lib/project-data';
import type { ProjectSelection } from '../lib/project-selection';
import { projectPath } from '../lib/project-route';
import { Bilingual } from './Bilingual';
import { ActionForm } from './ActionForm';
import { updateProjectActivationAction } from '../app/project-actions';
import { AssignmentRequest } from './AssignmentRequest';
import type { AssignmentRequester } from './AssignmentRequest';

/**
 * ui/fix-project-select: the dashboard before a project is open. Several
 * projects: one large card per project, the whole card is the button that
 * opens it (a plain form post — works before the script loads). None: why,
 * and what to do next for this role. List not readable: what to try.
 */
export const CHOOSE_TITLE = '作業する案件を選んでください';
export const NONE_TITLE = '開ける案件がありません';
export const LIST_FAILED_TITLE = '案件の一覧を読み込めませんでした';
export const OPEN_PROJECT_LABEL = 'この案件を開く';

export function chooseLead(count: number): string {
  return `あなたが開ける案件は${count}件です。案件を押すと、その案件の進み具合と、あなたが次にやることが表示されます。あとから画面上部の「案件」でいつでも切り替えられます。`;
}

/** P2 (contract §8-1): viewer and auditor cannot register a project (the API answers 403 READ_ONLY_ROLE). */
export const READ_ONLY_PROJECT_NOTE = '閲覧・監査の権限では案件を登録できません。';

export function noneMessage(role: string): { text: string; next: string } {
  if (role === 'viewer' || role === 'auditor') {
    return {
      text: role === 'auditor' ? '監査する案件が、まだ割り当てられていません。' : 'あなたが閲覧する案件が、まだ割り当てられていません。',
      next: `${READ_ONLY_PROJECT_NOTE}代表者に「${role === 'auditor' ? '監査' : '閲覧'}する案件への割り当て」を依頼してください。割り当てが済んだら、この画面を再読み込みすると案件が表示されます。`
    };
  }
  return role === 'admin'
    ? {
        text: 'この環境には、開ける案件がまだ1件もありません（作成前か、すべて削除済みです）。',
        next: '「案件の登録」から最初の案件を登録してください。登録すると、その案件の画面が開きます。'
      }
    : {
        text: 'あなたが担当する案件が、まだ割り当てられていません。',
        next: '代表者に「担当する案件への割り当て」を依頼してください。割り当てが済んだら、この画面を再読み込みすると案件が表示されます。'
      };
}

export const LIST_FAILED_NEXT = '少し待ってから、この画面を再読み込みしてください。何度も続く場合は、管理者にAPIが動いているか確認を依頼してください。';

export function ProjectChooser({
  selection,
  role,
  requester,
  showArchivedToggle = false,
  showArchived = false,
  archivedError = null
}: {
  selection: Exclude<ProjectSelection, { kind: 'open' }>;
  role: string;
  /** P4 N1: who is asking — an assignable role with no project gets 「代表者に割り当てを依頼」. */
  requester?: AssignmentRequester | undefined;
  /** p7/projedit: the toggle is display-only permission; the API refuses widening for non-admin. */
  showArchivedToggle?: boolean | undefined;
  showArchived?: boolean | undefined;
  archivedError?: string | null | undefined;
}) {
  if (selection.kind === 'choose') {
    return (
      <section className="project-chooser" aria-labelledby="project-chooser-title">
        <h2 id="project-chooser-title" className="project-chooser-title">{CHOOSE_TITLE}</h2>
        <p className="project-chooser-lead">{chooseLead(selection.projects.length)}</p>
        {showArchived && archivedError ? <p className="p1-banner p1-banner--error" role="alert">{archivedError}</p> : null}
        <ul className="project-choice-list">
          {selection.projects.map((project: ProjectSummary) => (
            <li key={project.id}>
              {/* P1 R20: a link to the project's own address (Ctrl+click opens a new tab). */}
              <a className="project-choice" href={projectPath(project.code)}>
                <span className="project-choice-name">{project.name}</span>
                <span className="project-choice-code" translate="no">{project.code}</span>
                {project.status === 'ARCHIVED' ? <span className="p2-maker-tag p2-maker-tag--off">使用停止</span> : null}
                <span className="project-choice-cta" aria-hidden="true">{OPEN_PROJECT_LABEL}</span>
              </a>
              {showArchived && project.status === 'ARCHIVED' && role === 'admin' ? (
                <ActionForm action={updateProjectActivationAction} submitLabel="使用を再開する" submitLabelKo="사용 재개" submitContext={project.name} quiet draft={false}>
                  <input type="hidden" readOnly name="projectId" value={project.id} />
                  <input type="hidden" readOnly name="code" value={project.code} />
                  <input type="hidden" readOnly name="activation" value="restart" />
                </ActionForm>
              ) : null}
            </li>
          ))}
        </ul>
        {showArchivedToggle ? (
          <p><a className="dash-next-link p7-open-create" href={showArchived ? '/dashboard' : '/dashboard?archived=1'}>
            <Bilingual ja={showArchived ? '停止中を隠す' : '停止中も見る'} ko={showArchived ? '정지 항목 숨기기' : '정지 항목도 보기'} />
          </a></p>
        ) : null}
        {role === 'admin' ? <p><a className="dash-next-link p7-open-create" href="/projects/new">新しい案件を登録する</a></p> : null}
      </section>
    );
  }
  const message = selection.kind === 'none'
    ? { title: NONE_TITLE, ...noneMessage(role), detail: null }
    : { title: LIST_FAILED_TITLE, text: 'いまは案件の一覧を取得できません。', next: LIST_FAILED_NEXT, detail: selection.error };
  return (
    <section className="project-chooser project-chooser--empty" aria-labelledby="project-chooser-title">
      <h2 id="project-chooser-title" className="project-chooser-title">{message.title}</h2>
      <p className="project-chooser-lead">{message.text}</p>
      <p className="project-chooser-next"><strong>次にやること:</strong> {message.next}</p>
      {selection.kind === 'none' && requester && requester.role !== 'admin' ? <AssignmentRequest requester={requester} /> : null}
      {selection.kind === 'none' && role === 'admin' ? <p><a className="dash-next-link p7-open-create" href="/projects/new">案件を登録する</a></p> : null}
      <p><a className="dash-next-link" href="/dashboard">再読み込み</a></p>
      {message.detail ? <p className="project-chooser-detail">理由（システムの応答）: {message.detail}</p> : null}
    </section>
  );
}
