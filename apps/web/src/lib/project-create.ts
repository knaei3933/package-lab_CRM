import { loadMakerAccounts } from './maker-master';
import { loadPartnerAccounts } from './partner-contacts';
import { isRouteCode } from './project-route';
import type { Choice } from './types';

/**
 * p7/proj: 案件の登録 — the representative registers a project (POST /api/projects)
 * from the screen. The project is F1, in DRAFT, and names three accounts: the end
 * customer, セブン化学 and the maker. The API decides everything (admin and staff may
 * POST; viewer / auditor 403 READ_ONLY_ROLE; the three accounts must be active and
 * of their roles; a taken code is 409 DUPLICATE); this file is only the shape of
 * what the screen sends and the choice lists it draws.
 *
 * The code is typed by the representative (no rule numbers it: API and decisions are
 * silent). The API takes any non-empty text, but the project's address is /p/{code},
 * and only a route code (letters, digits, . _ -; 1–64) can stand in it — a project
 * with another code could never be opened from the screen, so the web refuses it first.
 */

export const PROJECT_CODE_MAX = 64;
export const PROJECT_NAME_MAX = 200;

export const PROJECT_CREATE_TITLE = '案件の登録';
export const PROJECT_CREATE_ONLY_NOTICE = 'この画面は代表者だけが使います。案件の登録は代表者に依頼してください。';

export const PROJECT_CODE_INVALID_MESSAGE = `案件コードは、英数字・日本語・「.」「_」「-」だけの${PROJECT_CODE_MAX}文字以内で入力してください（空白や「/」は使えません）。`;
export const PROJECT_NAME_INVALID_MESSAGE = `案件名は${PROJECT_NAME_MAX}文字以内で入力してください。`;
export const PROJECT_CODE_DUPLICATE_MESSAGE = 'この案件コードはすでに使われています。別のコードにするか、登録済みの案件を開いてください。';

export interface ProjectInput {
  code: string;
  name: string;
  endCustomerAccountId: string;
  sevenAccountId: string;
  makerAccountId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

export type ProjectInputCheck = { ok: true; input: ProjectInput } | { ok: false; message: string; code: string | null };

/** The shape check of a submit (the API checks again: roles, active, duplicates). Messages are the dictionary's where one fits. */
export function checkProjectInput(formData: FormData): ProjectInputCheck {
  const code = text(formData, 'code');
  const name = text(formData, 'name');
  const endCustomerAccountId = text(formData, 'endCustomerAccountId');
  const sevenAccountId = text(formData, 'sevenAccountId');
  const makerAccountId = text(formData, 'makerAccountId');
  if (code.length === 0) return { ok: false, message: '案件コードを入力してください。', code: null };
  if (!isRouteCode(code)) return { ok: false, message: PROJECT_CODE_INVALID_MESSAGE, code: null };
  if (name.length === 0) return { ok: false, message: '案件名を入力してください。', code: null };
  if (name.length > PROJECT_NAME_MAX) return { ok: false, message: PROJECT_NAME_INVALID_MESSAGE, code: null };
  if (!endCustomerAccountId) return { ok: false, message: '顧客を選択してください。', code: null };
  if (!sevenAccountId) return { ok: false, message: 'セブン化学を選択してください。', code: null };
  if (!makerAccountId) return { ok: false, message: 'メーカーを選択してください。', code: null };
  if (![endCustomerAccountId, sevenAccountId, makerAccountId].every((id) => UUID.test(id))) {
    return { ok: false, message: '取引先を読み取れませんでした。画面を再読み込みして選び直してください。', code: null };
  }
  return { ok: true, input: { code, name, endCustomerAccountId, sevenAccountId, makerAccountId } };
}

export interface ProjectAccountChoices {
  customers: Choice[];
  sevens: Choice[];
  makers: Choice[];
}

export type ProjectAccountChoicesRead =
  | { kind: 'ok'; choices: ProjectAccountChoices }
  | { kind: 'forbidden' }
  | { kind: 'error'; error: string };

/** The human names of the three account slots, used when one became unusable while the form was open. */
const PROJECT_ACCOUNT_SLOT_LABELS = {
  endCustomerAccountId: '顧客',
  sevenAccountId: 'セブン化学',
  makerAccountId: 'メーカー'
} as const;

/** A stopped account is not offered (the API would answer PROJECT_ACCOUNT_INVALID). The same-name accounts are told apart by their code. */
function labelOf(name: string, externalCode: string | null): string {
  return externalCode ? `${name}（${externalCode}）` : name;
}

/** The three choice lists from the two admin-only account reads (partner accounts: customers and セブン化学; makers). */
export async function loadProjectAccountChoices(): Promise<ProjectAccountChoicesRead> {
  const [partners, makers] = await Promise.all([loadPartnerAccounts(), loadMakerAccounts()]);
  if (partners.kind === 'forbidden' || makers.kind === 'forbidden') return { kind: 'forbidden' };
  if (partners.kind === 'error') return { kind: 'error', error: partners.error };
  if (makers.kind === 'error') return { kind: 'error', error: makers.error };
  const active = partners.accounts.filter((account) => account.isActive);
  return {
    kind: 'ok',
    choices: {
      customers: active.filter((a) => a.role === 'end_customer').map((a) => ({ value: a.id, label: labelOf(a.name, a.externalCode) })),
      sevens: active.filter((a) => a.role === 'seven').map((a) => ({ value: a.id, label: labelOf(a.name, a.externalCode) })),
      makers: makers.makers.filter((m) => m.isActive).map((m) => ({ value: m.id, label: labelOf(m.name, m.externalCode) }))
    }
  };
}

/**
 * p7/b0 integration: `PROJECT_ACCOUNT_INVALID` can mean an account was stopped after the choice lists
 * were rendered. Name the stale slot from the freshly read lists; `null` means the refusal needs the
 * ordinary dictionary (the submitted id was already wrong, or a race happened after this re-read).
 */
export function staleProjectAccountSlot(
  input: ProjectInput,
  choices: ProjectAccountChoices
): string | null {
  const available = {
    endCustomerAccountId: new Set(choices.customers.map((choice) => choice.value)),
    sevenAccountId: new Set(choices.sevens.map((choice) => choice.value)),
    makerAccountId: new Set(choices.makers.map((choice) => choice.value))
  };
  const missing = (Object.keys(PROJECT_ACCOUNT_SLOT_LABELS) as Array<keyof typeof PROJECT_ACCOUNT_SLOT_LABELS>)
    .filter((slot) => !available[slot].has(input[slot]));
  if (missing.length === 0) return null;
  const label = missing.map((slot) => PROJECT_ACCOUNT_SLOT_LABELS[slot]).join('・');
  return label;
}

/** The project the create answered: only the code is needed to open it. */
export function createdProjectCodeOf(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === 'string' && isRouteCode(code) ? code : null;
}
