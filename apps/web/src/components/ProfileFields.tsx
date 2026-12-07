import { TextField } from './fields';

/** The three optional company fields a customer, セブン化学 and (p8/small Q6) a maker account carry. */
export interface ProfileValues {
  postalCode: string | null;
  address: string | null;
  phone: string | null;
}

/**
 * P7 (moved out of PartnerContacts.tsx in p8/small Q6): the postal code / address / telephone inputs of the
 * customer forms on /partners and the maker forms on /makers — the same names, hints and widths on both, so
 * the server actions read them alike. The API is the gate; these are the representative's screens only.
 */
export function ProfileFields({ account }: { account?: ProfileValues }) {
  return (
    <>
      <TextField name="postalCode" label="郵便番号" width={140} autoComplete="off" spellCheck={false} inputMode="numeric"
        defaultValue={account?.postalCode ?? ''} placeholder="100-0005" hint="7 桁の数字。空にすると消えます。" />
      <TextField name="address" label="住所" width={480} autoComplete="off" defaultValue={account?.address ?? ''}
        placeholder="東京都千代田区丸の内1-2-3" hint="300 文字まで。" />
      <TextField name="phone" label="電話番号" width={200} autoComplete="off" spellCheck={false} inputMode="tel"
        defaultValue={account?.phone ?? ''} placeholder="03-1234-5678" hint="数字とハイフン。空にすると消えます。" />
    </>
  );
}
