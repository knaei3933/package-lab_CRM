import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import '../../users/users.css';
import { OwnPasswordForm } from '../../../components/OwnPasswordForm';
import { KoGloss } from '../../../components/RenderedContext';
import { loadSession } from '../../../lib/api';
import { confirmOwnPasswordAction, prepareOwnPasswordAction } from '../../password-actions';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'パスワードの変更' };

/**
 * p7/seven: /settings/password — every signed-in role changes its own password here (the API has no
 * target: only the caller's own). Linked from the header next to 表示言語 and from /settings.
 */
export default async function OwnPasswordPage() {
  const session = await loadSession();
  if (session.kind === 'anonymous') redirect('/');
  if (session.kind !== 'user') return null;
  return (
    <section className="p1-new p7-users" aria-labelledby="own-password-title">
      <h1 id="own-password-title" className="p1-title">パスワードの変更 <KoGloss ko="비밀번호 변경" /></h1>
      <p className="p1-lead">
        いまのパスワードを入れると、新しいパスワードを作って一度だけ表示します。まだ切りかわっていません。控えた新しいパスワードを打ちこむと切りかわり、ほかの端末のログインはすべて切れます。この画面はそのまま使えます。
        いまのパスワードを続けてまちがえると、ログインと同じく、しばらく試せなくなります。
      </p>
      <OwnPasswordForm prepare={prepareOwnPasswordAction} confirm={confirmOwnPasswordAction} />
    </section>
  );
}
