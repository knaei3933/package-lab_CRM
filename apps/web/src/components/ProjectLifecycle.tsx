import { ActionForm } from './ActionForm';
import { Bilingual } from './Bilingual';
import { TextField } from './fields';
import { renameProjectAction, updateProjectActivationAction } from '../app/project-actions';

/** One decision point for the lifecycle panel; the API repeats the authority. */
export function canSeeProjectLifecycle(role: string | null | undefined): boolean {
  return role === 'admin';
}

/**
 * p7/projedit: representative-only project master controls, using the same
 * form shell and stop-dialog pattern as /partners. The API repeats every rule;
 * this panel only hides the entry from non-admin screens.
 */
export function ProjectLifecyclePanel({
  projectId,
  code,
  name,
  status,
  orderCount
}: {
  projectId: string;
  code: string;
  name: string;
  status: string;
  orderCount: number;
}) {
  const archived = status === 'ARCHIVED';
  const headingId = `project-lifecycle-${projectId}`;
  return (
    <section className="p1-panel p7-proj" aria-labelledby={headingId} data-project-lifecycle={archived ? 'archived' : 'active'}>
      <h2 id={headingId} className="p1-section-title">
        <span>案件の名前と使用状態</span>
      </h2>
      <p className="p1-muted" data-project-state={status}>
        案件コード <span translate="no">{code}</span> は変更できません。
        {archived
          ? <><Bilingual ja="この案件は使用停止中です。記録は読めますが、新しい書きこみはできません。" ko="이 안건은 사용 정지 중입니다. 기록은 읽을 수 있지만 새로 기록할 수 없습니다." /></>
          : <><Bilingual ja="名前の変更と使用停止は代表者だけが行えます。使用を止めても記録は消しません。" ko="이름 변경과 사용 정지는 대표자만 할 수 있습니다. 사용을 멈춰도 기록은 지워지지 않습니다." /></>}
      </p>

      <div className="p2-maker-add">
        <ActionForm
          action={renameProjectAction}
          submitLabel="案件名を保存する"
          submitLabelKo="안건 이름 저장"
          submitContext={name}
          draft={false}
          hint="前後の空白を除いて200文字まで。"
          hintKo="앞뒤 공백을 제외해 200자까지."
        >
          <input type="hidden" readOnly name="projectId" value={projectId} />
          <input type="hidden" readOnly name="code" value={code} />
          <TextField name="name" label="案件名" required width={360} autoComplete="off" defaultValue={name} />
        </ActionForm>
      </div>

      <div className="p2-maker-add" data-project-activation={archived ? 'inactive' : 'active'}>
        {!archived ? (
          <ActionForm
            action={updateProjectActivationAction}
            submitLabel="使用停止にする"
            submitLabelKo="사용 정지"
            submitContext={name}
            tone="danger"
            draft={false}
            confirm={{
              title: 'この案件の使用を止めますか？',
              body: `${name}（${code}）を選択画面と通常の一覧から外します。既存の記録・履歴・書類は消しません。あとから代表者が再開できます。`,
              confirmLabel: '使用停止にする',
              tone: 'danger',
              facts: [{ label: '発注の件数', value: `${orderCount}件` }]
            }}
          >
            <input type="hidden" readOnly name="projectId" value={projectId} />
            <input type="hidden" readOnly name="code" value={code} />
            <input type="hidden" readOnly name="activation" value="stop" />
          </ActionForm>
        ) : (
          <ActionForm
            action={updateProjectActivationAction}
            submitLabel="使用を再開する"
            submitLabelKo="사용 재개"
            submitContext={name}
            quiet
            draft={false}
          >
            <input type="hidden" readOnly name="projectId" value={projectId} />
            <input type="hidden" readOnly name="code" value={code} />
            <input type="hidden" readOnly name="activation" value="restart" />
          </ActionForm>
        )}
      </div>
    </section>
  );
}

export function ProjectArchivedBanner() {
  return (
    <p className="p1-banner p1-banner--error" role="status" data-project-archived-banner="true">
      <Bilingual
        ja="この案件は使用停止中です。代表者は下で再開できます。"
        ko="이 안건은 사용 정지 중입니다. 대표자는 아래에서 다시 시작할 수 있습니다."
      />
    </p>
  );
}
