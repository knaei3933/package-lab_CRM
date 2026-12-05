import { callApi } from './api';

/**
 * P5 R5 (audit44b REMAINING §1, the premise of N4): 取引先の連絡先 — the
 * registered contact address of each customer / セブン化学 account. The sender
 * check of an approval mail compares the mail's From domain with it; without
 * it every mail reads 「照合していません」. Reads only; the write is the server
 * action of app/partners/actions.ts. Admin only (the API answers 403 CEO_ONLY
 * to everyone else, shown as a notice — never data).
 */

export interface PartnerAccountView {
  id: string;
  name: string;
  role: 'end_customer' | 'seven';
  externalCode: string | null;
  contactEmail: string | null;
  /** P7 (representative only): the customer's postal code, address and telephone. */
  postalCode: string | null;
  address: string | null;
  phone: string | null;
  isActive: boolean;
  projectCodes: string[];
  /** DRAFT / ACTIVE, non-deleted projects; the API still repeats the stop gate. */
  openProjectCount: number;
}

export type PartnerAccountsRead =
  | { kind: 'ok'; accounts: PartnerAccountView[] }
  | { kind: 'forbidden' }
  | { kind: 'error'; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PARTNER_ROLE_LABELS: Readonly<Record<PartnerAccountView['role'], string>> = {
  end_customer: '顧客',
  seven: 'セブン化学'
};

const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

/** One answered account, or null when the shape is not the contract's (malformed rows are dropped). */
export function partnerAccountOf(value: unknown): PartnerAccountView | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID.test(row.id) || typeof row.name !== 'string') return null;
  if (row.role !== 'end_customer' && row.role !== 'seven') return null;
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    externalCode: typeof row.externalCode === 'string' && row.externalCode.length > 0 ? row.externalCode : null,
    contactEmail: typeof row.contactEmail === 'string' && row.contactEmail.length > 0 ? row.contactEmail : null,
    postalCode: str(row.postalCode),
    address: str(row.address),
    phone: str(row.phone),
    isActive: row.isActive !== false,
    projectCodes: Array.isArray(row.projectCodes) ? row.projectCodes.filter((code): code is string => typeof code === 'string').slice(0, 20) : [],
    openProjectCount: typeof row.openProjectCount === 'number' && Number.isInteger(row.openProjectCount) && row.openProjectCount >= 0 ? row.openProjectCount : 0
  };
}

export async function loadPartnerAccounts(includeInactive = false): Promise<PartnerAccountsRead> {
  try {
    const result = await callApi<{ accounts?: unknown }>(includeInactive ? '/api/partner-accounts?includeInactive=true' : '/api/partner-accounts');
    if (result.status === 403) return { kind: 'forbidden' };
    if (!result.ok) return { kind: 'error', error: result.error ?? '取引先の一覧を取得できませんでした' };
    const accounts = Array.isArray(result.data?.accounts) ? result.data.accounts : null;
    if (!accounts) return { kind: 'error', error: '取引先の一覧の形式を読み取れませんでした' };
    return { kind: 'ok', accounts: accounts.map(partnerAccountOf).filter((account): account is PartnerAccountView => account !== null) };
  } catch {
    return { kind: 'error', error: '取引先の一覧を取得できませんでした' };
  }
}

/** The same e-mail shape the maker PO's typed recipient and /makers are checked with (the API decides). */
export function isContactEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(value);
}

export function isPartnerAccountId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** P7: the same shapes the API checks (the API decides; these only save a round trip). */
export function normalizePostalCode(value: string): string | null {
  const match = /^(\d{3})[-‐−ー]?(\d{4})$/.exec(value.normalize('NFKC').replace(/^〒\s*/, '').trim());
  return match ? `${match[1]}-${match[2]}` : null;
}

export function isPhoneNumber(value: string): boolean {
  const text = value.normalize('NFKC').replace(/[‐−ー–—]/g, '-').replace(/\s+/g, ' ').trim();
  const digits = text.replace(/\D/g, '');
  return /^\+?[0-9() -]+$/.test(text) && digits.length >= 6 && digits.length <= 15 && text.length >= 6 && text.length <= 20;
}

export interface PartnerHistoryEvent {
  id: string;
  action: string;
  accountId: string;
  accountName: string;
  actorDisplayName: string | null;
  occurredAt: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export type PartnerHistoryRead = { kind: 'ok'; events: PartnerHistoryEvent[] } | { kind: 'error' };

export const PARTNER_HISTORY_LABELS: Readonly<Record<string, string>> = {
  PARTNER_ACCOUNT_CREATED: '顧客を登録',
  SEVEN_ACCOUNT_CREATED: 'セブン化学を登録',
  PARTNER_PROFILE_UPDATED: '住所・電話などを変更',
  PARTNER_IDENTITY_UPDATED: '名前・取引先コードを変更',
  PARTNER_ACTIVATION_UPDATED: '使用停止・再開',
  PARTNER_CONTACT_EMAIL_UPDATED: '連絡先メールを変更'
};
/** p8/lows-ui B30: the Korean gloss of each history name (shown by KoGloss, never on a Japanese-only display). */
export const PARTNER_HISTORY_LABELS_KO: Readonly<Record<string, string>> = {
  PARTNER_ACCOUNT_CREATED: '고객 등록',
  SEVEN_ACCOUNT_CREATED: '세븐화학 등록',
  PARTNER_PROFILE_UPDATED: '주소·전화 등 변경',
  PARTNER_IDENTITY_UPDATED: '이름·거래처 코드 변경',
  PARTNER_ACTIVATION_UPDATED: '사용 중지·재개',
  PARTNER_CONTACT_EMAIL_UPDATED: '연락처 메일 변경'
};

const obj = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);

export async function loadPartnerHistory(): Promise<PartnerHistoryRead> {
  try {
    const result = await callApi<{ events?: unknown }>('/api/partner-accounts/history?limit=30');
    if (!result.ok || !Array.isArray(result.data?.events)) return { kind: 'error' };
    const events: PartnerHistoryEvent[] = [];
    for (const raw of result.data.events) {
      const row = obj(raw);
      if (!row || typeof row.id !== 'string' || typeof row.action !== 'string' || typeof row.accountName !== 'string' || typeof row.occurredAt !== 'string') continue;
      events.push({
        id: row.id, action: row.action, accountId: String(row.accountId ?? ''), accountName: row.accountName,
        actorDisplayName: typeof row.actorDisplayName === 'string' ? row.actorDisplayName : null,
        occurredAt: row.occurredAt, before: obj(row.beforeState), after: obj(row.afterState)
      });
    }
    return { kind: 'ok', events };
  } catch {
    return { kind: 'error' };
  }
}
