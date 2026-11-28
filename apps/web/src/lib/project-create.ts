import { loadMakerAccounts } from './maker-master';
import { loadPartnerAccounts } from './partner-contacts';
import { isRouteCode } from './project-route';
import { isProjectAccountId, PROJECT_CODE_MAX, PROJECT_NAME_MAX, validateProjectCreateText } from '@kanei/core/project-input';
import type { Choice } from './types';

/**
 * p7/proj: 案件の登録 — the representative registers a project (POST /api/projects)
 * from the screen. The project is F1, in DRAFT, and names three accounts: the end
 * customer, セブン化学 and the maker. The API decides everything (only admin may
 * POST; viewer / auditor 403 READ_ONLY_ROLE and staff 403 CEO_ONLY; the three accounts must be active and
 * of their roles; a taken code is 409 DUPLICATE); this file is only the shape of
 * what the screen sends and the choice lists it draws.
 *
 * The code is typed by the representative (no rule numbers it: API and decisions are
 * silent). The shared core rule refuses any code that cannot stand in the project's
 * address (/p/{code}); the API applies the same rule before it reads the database.
 */

export { PROJECT_CODE_MAX, PROJECT_NAME_MAX };

export const PROJECT_CREATE_TITLE = '案件の登録';
export const PROJECT_CREATE_ONLY_NOTICE = 'この画面は代表者だけが使います。案件の登録は代表者に依頼してください。';

export const PROJECT_CODE_INVALID_MESSAGE = `案件コードは、英数字・日本語・「.」「_」「-」だけの${PROJECT_CODE_MAX}文字以内で入力してください（空白や「/」は使えません）。`;
export const PROJECT_NAME_INVALID_MESSAGE = `案件名は${PROJECT_NAME_MAX}文字以内で入力してください。`;
export const PROJECT_CODE_DUPLICATE_MESSAGE = 'この案件コードはすでに使われています。別のコードにするか、登録済みの案件を開いてください。';
export const PROJECT_CREATED_NOTICE_WINDOW_MS = 60_000;

export interface ProjectInput {
  code: string;
  name: string;
  endCustomerAccountId: string;
  sevenAccountId: string;
  makerAccountId: string;
}

/**
 * M-1: 「登録しました」 is a fact about the registration just performed, not a
 * fact claimed by the URL. The page asks the API for the project, then accepts
 * only the same creator within this short server-checked window. No secret or
 * environment value is added; `createdByUserId` and `createdAt` already exist.
 */
export function isRecentProjectCreatedBy(
  project: unknown,
  userId: string | undefined,
  now: Date = new Date()
): boolean {
  if (typeof project !== 'object' || project === null || userId === undefined) return false;
  const source = project as { createdByUserId?: unknown; createdAt?: unknown };
  const createdAt = typeof source.createdAt === 'string' ? Date.parse(source.createdAt) : Number.NaN;
  if (source.createdByUserId !== userId || !Number.isFinite(createdAt)) return false;
  const age = now.getTime() - createdAt;
  return age >= 0 && age <= PROJECT_CREATED_NOTICE_WINDOW_MS;
}

/** The project id from a successful create answer (the audit lookup needs it before the code is decoded). */
export function createdProjectIdOf(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const id = (data as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

type CreatedAuditEvent = {
  id?: unknown;
  action?: unknown;
  entityType?: unknown;
  entityId?: unknown;
  actor?: { id?: unknown } | null;
};

/**
 * The audit event is the creation capability: the URL alone is never trusted.
 * The server matches its id, action, project, actor, creator and short age.
 */
export function isRecentCreatedEvent(
  project: unknown,
  events: unknown,
  userId: string | undefined,
  token: string | undefined,
  now: Date = new Date()
): boolean {
  if (!isRecentProjectCreatedBy(project, userId, now) || typeof token !== 'string' || token.length === 0) return false;
  if (typeof project !== 'object' || project === null || !Array.isArray(events)) return false;
  const projectId = (project as { id?: unknown }).id;
  return events.some((event) => {
    const source = (typeof event === 'object' && event !== null ? event : {}) as CreatedAuditEvent;
    return source.id === token
      && source.action === 'PROJECT_CREATED'
      && source.entityType === 'project'
      && source.entityId === projectId
      && source.actor?.id === userId;
  });
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

export type ProjectInputCheck = { ok: true; input: ProjectInput } | { ok: false; message: string; code: string | null };

/** The shape check of a submit (the API checks again: roles, active, duplicates). Messages are the dictionary's where one fits. */
export function checkProjectInput(formData: FormData): ProjectInputCheck {
  // p7/polish D23: the code is checked as typed, as the API does (a padded code is refused, never trimmed).
  const rawCode = formData.get('code');
  const code = typeof rawCode === 'string' ? rawCode : '';
  const name = text(formData, 'name');
  const endCustomerAccountId = text(formData, 'endCustomerAccountId');
  const sevenAccountId = text(formData, 'sevenAccountId');
  const makerAccountId = text(formData, 'makerAccountId');
  const textCheck = validateProjectCreateText({ code, name });
  if (!textCheck.ok) {
    if (textCheck.code === 'PROJECT_CODE_INVALID') return { ok: false, message: PROJECT_CODE_INVALID_MESSAGE, code: null };
    if (textCheck.code === 'PROJECT_NAME_INVALID') return { ok: false, message: PROJECT_NAME_INVALID_MESSAGE, code: null };
    return {
      ok: false,
      message: code.length === 0 ? '案件コードを入力してください。' : '案件名を入力してください。',
      code: null
    };
  }
  if (!endCustomerAccountId) return { ok: false, message: '顧客を選択してください。', code: null };
  if (!sevenAccountId) return { ok: false, message: 'セブン化学を選択してください。', code: null };
  if (!makerAccountId) return { ok: false, message: 'メーカーを選択してください。', code: null };
  if (![endCustomerAccountId, sevenAccountId, makerAccountId].every((id) => isProjectAccountId(id))) {
    return { ok: false, message: '取引先を読み取れませんでした。画面を再読み込みして選び直してください。', code: null };
  }
  return { ok: true, input: { ...textCheck.input, endCustomerAccountId, sevenAccountId, makerAccountId } };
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
