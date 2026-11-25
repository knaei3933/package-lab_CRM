import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import './users.css';
import { callApi, loadSession } from '../../lib/api';
import {
  changeRoleAction,
  createUserAction,
  deactivateUserAction,
  resetPasswordAction,
  resumeUserAction
} from '../users-actions';
import { UserCreateForm, UserResetForm, UserRoleForm, UserStateForm } from '../../components/UserForms';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: '利用者の管理' };

interface UserRow {
  id: string;
  username: string;
  displayName: string;
  role: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  assignmentCount: number;
}

const roleText = (role: string) => role === 'staff' ? '担当者' : role === 'viewer' ? '閲覧者' : role === 'auditor' ? '監査' : '代表者';
const dateText = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Tokyo' }).format(date);
};

/** Representative-only directory. A non-admin gets 404: neither menu nor row data. */
export default async function UsersPage() {
  const session = await loadSession();
  if (session.kind === 'anonymous') notFound();
  if (session.kind !== 'user' || session.user.role !== 'admin') notFound();

  const users = await callApi<{ users?: UserRow[] }>('/api/users');
  const rows = users.ok && Array.isArray(users.data?.users) ? users.data.users : null;

  return (
    <section className="p7-users" aria-labelledby="users-title">
      <h1 id="users-title" className="p7-users-title">
        利用者の管理 <span className="p7-users-ko" lang="ko">사용자 관리</span>
      </h1>
      <p className="p7-users-lead">
        追加・停止・再開・パスワードの出しなおし・役割の変更は、代表者だけが行います。
        <span className="p7-users-ko" lang="ko">추가·정지·재개·비밀번호 재발급·역할 변경은 대표만 합니다.</span>
      </p>

      <div className="p7-users-card">
        <h2>利用者を追加する <span className="p7-users-ko" lang="ko">사용자 추가</span></h2>
        <p className="p7-users-note">
          役割は担当者・閲覧者・監査から選びます。代表者をこの画面で追加する道はありません。
          <span className="p7-users-ko" lang="ko">역할은 담당자·열람자·감사에서 고릅니다. 대표 추가 경로는 없습니다.</span>
        </p>
        <UserCreateForm action={createUserAction} />
      </div>

      <div className="p7-users-card">
        <h2>利用者の一覧 <span className="p7-users-ko" lang="ko">사용자 목록</span></h2>
        {rows === null ? (
          <p className="p7-users-error" role="alert">利用者の一覧を読み取れませんでした。画面を再読み込みしてください。</p>
        ) : (
          <div className="p7-users-table-wrap" tabIndex={0} role="region" aria-label="利用者の一覧">
            <table className="p7-users-table">
              <caption className="visually-hidden">利用者のログイン名・表示名・役割・状態と操作</caption>
              <thead>
                <tr>
                  <th scope="col">ログイン名</th>
                  <th scope="col">表示名</th>
                  <th scope="col">役割</th>
                  <th scope="col">状態</th>
                  <th scope="col">割り当て</th>
                  <th scope="col">追加日</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} data-user-id={row.id}>
                    <th scope="row" data-label="ログイン名">{row.username}</th>
                    <td data-label="表示名">{row.displayName}</td>
                    <td data-label="役割">{roleText(row.role)}</td>
                    <td data-label="状態">
                      <span className={row.isActive ? 'p7-users-active' : 'p7-users-inactive'}>
                        {row.isActive ? '使用中' : '停止中'}
                      </span>
                    </td>
                    <td data-label="割り当て">{row.assignmentCount}件</td>
                    <td data-label="追加日">{dateText(row.createdAt)}</td>
                    <td data-label="操作" className="p7-users-actions">
                      {row.role !== 'admin' ? (
                        <>
                          <UserStateForm userId={row.id} displayName={row.displayName} action={row.isActive ? deactivateUserAction : resumeUserAction} suspend={row.isActive} />
                          <UserResetForm userId={row.id} displayName={row.displayName} action={resetPasswordAction} />
                          <UserRoleForm userId={row.id} displayName={row.displayName} currentRole={row.role} action={changeRoleAction} />
                        </>
                      ) : (
                        <span className="p7-users-note">代表者の状態・役割は、この画面では変えません。</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
