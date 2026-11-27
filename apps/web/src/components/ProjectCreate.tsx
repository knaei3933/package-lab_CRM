import Link from 'next/link';
import { ActionForm } from './ActionForm';
import { Bilingual } from './Bilingual';
import { FocusOnMount } from './FocusOnMount';
import { SelectField, TextField } from './fields';
import { createProjectAction } from '../app/projects/new/actions';
import {
  PROJECT_CODE_MAX,
  PROJECT_CREATE_ONLY_NOTICE,
  PROJECT_CREATE_TITLE,
  PROJECT_NAME_MAX
} from '../lib/project-create';
import type { ProjectAccountChoicesRead } from '../lib/project-create';

/**
 * p7/proj: /projects/new — the representative registers a project: code, name, and the three
 * accounts (顧客・セブン化学・メーカー) picked from the lists already kept on 取引先の連絡先 and
 * メーカーの宛先. After the registration the screen opens the new project, where 担当の割り当て is.
 * Any other role gets the notice and nothing else (no account list is asked for).
 */

function Header() {
  return (
    <header>
      <h1 id="project-create-title" className="p1-title"><Bilingual ja={PROJECT_CREATE_TITLE} ko="안건 등록" /></h1>
      <p className="p1-lead">
        <Bilingual
          ja="新しい案件（F1）を登録します。登録した案件は「準備中」で始まります。登録すると案件の画面が開くので、続けて担当者の割り当てができます。"
          ko="새 안건(F1)을 등록합니다. 등록한 안건은 「준비 중」으로 시작합니다. 등록하면 안건 화면이 열리므로 이어서 담당자를 배정할 수 있습니다."
        />
      </p>
    </header>
  );
}

/** A non-representative: the notice only — no account list, no form. */
export function ProjectCreateNotice() {
  return (
    <section className="p1-home p7-proj" aria-labelledby="project-create-title">
      <Header />
      <p className="role-notice">{PROJECT_CREATE_ONLY_NOTICE}</p>
    </section>
  );
}

function MissingAccounts({ label, href, where }: { label: string; href: string; where: string }) {
  return (
    <p className="p1-banner" role="status">
      選べる{label}がありません。<Link className="p7-proj-link" href={href}>{where}</Link>で用意してから、この画面に戻ってください。
    </p>
  );
}

export function ProjectCreateScreen({ read }: { read: ProjectAccountChoicesRead }) {
  if (read.kind === 'forbidden') return <ProjectCreateNotice />;
  return (
    <section className="p1-home p7-proj" aria-labelledby="project-create-title">
      <Header />
      {read.kind === 'error' ? (
        <p className="p1-banner p1-banner--error" role="alert">
          取引先の一覧を読み込めませんでした（{read.error}）。少し待ってから再読み込みしてください。
        </p>
      ) : (
        <ProjectCreatePanel read={read} />
      )}
    </section>
  );
}

function ProjectCreatePanel({ read }: { read: Extract<ProjectAccountChoicesRead, { kind: 'ok' }> }) {
  const { customers, sevens, makers } = read.choices;
  const ready = customers.length > 0 && sevens.length > 0 && makers.length > 0;
  return (
    <section className="p1-panel" aria-labelledby="project-create-form-title">
      <h2 id="project-create-form-title" className="p1-section-title">案件を登録する</h2>
      {customers.length === 0 ? <MissingAccounts label="顧客" href="/partners" where="「取引先の連絡先」" /> : null}
      {sevens.length === 0 ? (
        <p className="p1-banner" role="status" data-missing-seven="">
          選べるセブン化学がありません。<Link className="p7-proj-link" href="/partners#partner-new-seven-title">「取引先の連絡先」でセブン化学を登録</Link>してから、この画面に戻ってください（はじめに 1 回だけです）。
        </p>
      ) : null}
      {makers.length === 0 ? <MissingAccounts label="メーカー" href="/makers" where="「メーカーの宛先」" /> : null}
      {ready ? (
        <ActionForm action={createProjectAction} submitLabel="案件を登録する" submitLabelKo="안건 등록" draft={false}>
          <div className="form-row">
            <TextField
              name="code"
              label="案件コード"
              required
              width={240}
              hint={`英数字・日本語・「.」「_」「-」、${PROJECT_CODE_MAX}文字まで。案件の画面のアドレス（/p/コード）になり、あとから変えられません。`}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
            />
            <TextField name="name" label="案件名" required width={360} hint={`${PROJECT_NAME_MAX}文字まで`} autoComplete="off" />
          </div>
          <div className="form-row">
            <SelectField name="endCustomerAccountId" label="顧客" required includeBlank blankLabel="（選んでください）" choices={customers} width={360} />
            <SelectField name="sevenAccountId" label="セブン化学" required includeBlank blankLabel="（選んでください）" choices={sevens} width={360} />
            <SelectField name="makerAccountId" label="メーカー" required includeBlank blankLabel="（選んでください）" choices={makers} width={360} />
          </div>
        </ActionForm>
      ) : null}
    </section>
  );
}

/** The line shown on the new project's overview right after the registration (?created=1): what to do next. */
export function ProjectCreatedNotice({ code }: { code: string }) {
  return (
    <>
      <p id="project-created-status" tabIndex={-1} className="p1-banner p1-banner--ok p7-proj-created" role="status" data-project-created={code}>
        案件「<span translate="no">{code}</span>」を登録しました。次に、下の「割り当て」で、この案件を開ける担当者を選んでください。
        <a className="p7-proj-link" href="#project-assignments-title">割り当てへ移動</a>
      </p>
      {/* the form that answered is gone: the sentence takes the focus (p5 R9) */}
      <FocusOnMount targetId="project-created-status" signal={code} />
    </>
  );
}
