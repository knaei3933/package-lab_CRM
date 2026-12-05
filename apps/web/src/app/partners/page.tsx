import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { PartnerContactsNotice, PartnerContactsScreen, PARTNERS_TITLE } from '../../components/PartnerContacts';
import { loadSession } from '../../lib/api';
import { loadPartnerAccountsPage, loadPartnerHistory, partnerListRequestOf } from '../../lib/partner-contacts';
import { displayLanguage } from '../../lib/locale-server';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: PARTNERS_TITLE };

/**
 * P5 R5: /partners — the registered contact address of the customers and
 * セブン化学 (the sender check of approval mails reads it). Like /makers, only
 * the representative reads it: other roles get the notice without the list
 * being asked for, and a 403 from the API is the same notice.
 */
export default async function PartnersPage(props: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await loadSession();
  if (session.kind === 'anonymous') redirect('/');
  if (session.kind !== 'user') return null;
  // The URL's search is not even read for another role: no list, no echo of what was typed.
  if (session.user.role !== 'admin') return <PartnerContactsNotice />;
  // /partners itself shows stopped customers with a clear tag and a restart action.
  // p8 G6: one page at a time (search / order / page from the URL, narrowed by the API).
  // (props is read defensively: a caller without props reads the first page.)
  const request = partnerListRequestOf((await props?.searchParams) ?? {});
  const display = await displayLanguage(session.user);
  return <PartnerContactsScreen read={await loadPartnerAccountsPage(request)} history={await loadPartnerHistory()} showKorean={display.showKorean} />;
}
