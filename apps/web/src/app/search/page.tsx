import type { Metadata } from 'next';
import { SearchScreen } from '../../screens/SearchScreen';

export const dynamic = 'force-dynamic';

/** p7/search: per-screen tab title (the layout template adds 「｜KANEI CRM」). */
export const metadata: Metadata = { title: '発注の検索' };

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <SearchScreen params={await searchParams} />;
}
