/**
 * UI nav-dashboard (demo-eml/ui-nav-dashboard/REPORT.md): the left sidebar.
 *
 * The menu is ordered by the F1 film order flow (Workflow v1.3 §4 A-2 / §5 F1):
 * セブン化学発注書 → デザイン入稿・校正 → 校了（顧客＋セブン化学） → メーカー発注書・
 * 代表承認・送信の記録・受入 → 生産・出荷・納品 → 受領確認・手数料準備. Each group is one
 * phase of that flow and is numbered because the phases are a real sequence.
 *
 * Which items a role sees is display only (DESIGN_RULES §0-1): the API keeps
 * refusing what the role may not read. A viewer is not shown 文書 and 承認
 * because the API refuses a viewer document:read and artwork_approval:read
 * (packages/core authorization.ts) — those screens would only say
 * 「閲覧権限なし」. An unknown role (null: GET /api/me did not answer) is shown
 * the viewer menu, never more.
 */

export type NavRole = 'admin' | 'staff' | 'viewer' | 'auditor';

/**
 * Same rule as permissions.normalizeRole (an unknown role reads as viewer),
 * kept here because the sidebar and the guide line are client components and
 * permissions.ts pulls in @kanei/core, which needs Node built-ins.
 */
export function navRole(role: string | null | undefined): NavRole {
  // P2 P-2: the audit-only role has its own menu (contract §7); the write forms still read it as viewer.
  return role === 'admin' || role === 'staff' || role === 'auditor' ? role : 'viewer';
}

export interface NavLinkItem {
  href: string;
  label: string;
  /** P4 N15: the Korean gloss — one source with the label (it used to come from a second table). */
  ko: string;
  /** The roles that see this item in the menu. */
  roles: readonly NavRole[];
}

export interface NavGroup {
  key: string;
  /** Step number of the phase in the flow; null for the groups outside it. */
  step: number | null;
  title: string;
  items: readonly NavLinkItem[];
}

const ALL: readonly NavRole[] = ['admin', 'staff', 'viewer'];
/** P2 P-2: the screens the auditor reads (their APIs answer the auditor; nothing to write there). */
const READERS: readonly NavRole[] = ['admin', 'staff', 'viewer', 'auditor'];

/** P2 R33: the representative's maker master (メーカーと送信先メール). */
export const MAKERS_PATH = '/makers';
/** P5 R5: the registered contact address of the customers / セブン化学 (the sender check reads it). */
export const PARTNERS_PATH = '/partners';
/** p7/proj: the representative registers a project (POST /api/projects). */
export const PROJECT_CREATE_PATH = '/projects/new';
/** P7 users: representative-only account lifecycle. */
export const USERS_PATH = '/users';
/** P2 P-2: the evidence metadata list of a project (GET …/evidence-metadata). */
export const EVIDENCE_PATH = '/evidence';

export const DASHBOARD_PATH = '/dashboard';
export const GUIDE_PATH = '/guide';
export const SEARCH_PATH = '/search';
/** P1 R26: the role's home — 承認箱 (representative), 自分の作業 (staff), 履歴 (viewer). */
export const HOME_PATH = '/home';

/**
 * P4 §0 (audit44 UNRESOLVED §0-3): the menu keeps the lists only. Every record of a
 * film order is made on the order's own screen (/p/{案件}/o/{発注}); for the operators
 * (admin, staff) the old screens 文書・承認・メーカー発注・納品 are read-only lists reached
 * from the order screen and from 発注の一覧, not from the menu (they used to pull people
 * into their old forms). The roles that only read (viewer, auditor) cannot open the order
 * screen (H10①), so they keep the read-only screens they read, named 「（閲覧）」 — P4
 * H10② for the auditor's 承認.
 */
export const NAV_GROUPS: readonly NavGroup[] = [
  {
    key: 'home',
    step: null,
    title: 'ホーム',
    items: [
      { href: HOME_PATH, label: '承認箱', ko: '승인함', roles: ['admin'] },
      { href: HOME_PATH, label: '自分の作業', ko: '내 작업', roles: ['staff'] },
      { href: HOME_PATH, label: '履歴', ko: '이력', roles: ['viewer'] },
      { href: HOME_PATH, label: '監査履歴', ko: '감사 이력', roles: ['auditor'] },
      { href: DASHBOARD_PATH, label: 'ダッシュボード', ko: '대시보드(안건 선택)', roles: ALL }
    ]
  },
  {
    key: 'lists',
    step: null,
    title: '一覧',
    items: [
      { href: '/orders', label: '発注の一覧', ko: '발주 목록', roles: READERS },
      { href: SEARCH_PATH, label: '発注の検索', ko: '발주 검색', roles: READERS },
      { href: '/approvals', label: '承認（閲覧）', ko: '승인(열람)', roles: ['auditor'] },
      { href: '/maker-po', label: 'メーカー発注（閲覧）', ko: '제조사 발주(열람)', roles: ['viewer', 'auditor'] },
      { href: '/deliveries', label: '納品・手数料（閲覧）', ko: '납품·수수료(열람)', roles: ['viewer'] },
      { href: EVIDENCE_PATH, label: '証跡の一覧', ko: '증빙 목록', roles: ['admin', 'staff', 'auditor'] }
    ]
  },
  {
    key: 'master',
    step: null,
    title: '設定',
    items: [
      { href: PROJECT_CREATE_PATH, label: '案件の登録', ko: '안건 등록', roles: ['admin'] },
      { href: MAKERS_PATH, label: 'メーカーの宛先', ko: '제조사 수신처', roles: ['admin'] },
      { href: PARTNERS_PATH, label: '取引先の連絡先', ko: '거래처 연락처', roles: ['admin'] },
      { href: USERS_PATH, label: '利用者の管理', ko: '사용자 관리', roles: ['admin'] }
    ]
  },
  {
    key: 'help',
    step: null,
    title: '参照',
    items: [
      { href: GUIDE_PATH, label: '使い方ガイド', ko: '사용 안내', roles: READERS },
      { href: '/status', label: '状態表示', ko: '상태 표시', roles: READERS }
    ]
  }
];

/** P4 §0: the read-only lists the operators reach from 発注の一覧 and the order screen (not from the menu). */
export const READ_ONLY_LISTS: readonly { href: string; label: string }[] = [
  { href: '/documents', label: '文書の一覧' },
  { href: '/approvals', label: '承認の一覧' },
  { href: '/maker-po', label: 'メーカー発注の一覧' },
  { href: '/deliveries', label: '納品・手数料の一覧' }
];

/**
 * The screens a role can open (its menu, plus — for the operators — the read-only lists
 * that left the menu). A link to any other screen is replaced by 発注の一覧.
 */
export function openableHrefsForRole(role: string | null | undefined): string[] {
  const menu = navHrefsForRole(role);
  const effective = navRole(role);
  return effective === 'admin' || effective === 'staff' ? [...menu, ...READ_ONLY_LISTS.map((list) => list.href)] : menu;
}

/** The menu of one role: groups with only the items it sees, empty groups dropped. */
export function navGroupsForRole(role: string | null | undefined): NavGroup[] {
  const effective = navRole(role);
  return NAV_GROUPS
    .map((group) => ({ ...group, items: group.items.filter((item) => item.roles.includes(effective)) }))
    .filter((group) => group.items.length > 0);
}

/** Every href the role sees, in menu order (tests and the guide read it). */
export function navHrefsForRole(role: string | null | undefined): string[] {
  return navGroupsForRole(role).flatMap((group) => group.items.map((item) => item.href));
}

/** True when `pathname` is the item's screen or one of its sub-paths. */
export function isCurrentPath(pathname: string | null, href: string): boolean {
  if (!pathname) return false;
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** A line under the menu for a role that only reads, or whose role could not be read. */
export function navRoleNote(role: string | null | undefined): string | null {
  if (role === null || role === undefined) return '役割を確認できませんでした。再読み込みしてください。';
  if (navRole(role) === 'auditor') return '監査のため、閲覧のみです。金額・単価とファイルの中身は表示しません。';
  return navRole(role) === 'viewer' ? '閲覧者のため、どの画面でも記録・変更はできません（閲覧のみ）。' : null;
}

/**
 * The one-line 「この画面でやること／次の段階」 above each screen, in the
 * screens' own Japanese wording (screen, button and state names as shown).
 * `next` names the screen that usually follows; null when the screen is not
 * a step of the flow.
 */
export interface ScreenGuide {
  step: number | null;
  phase: string;
  doHere: string;
  /** Korean gloss of a role-specific doHere; rendered beside it in bilingual mode. */
  doHereKo?: string | undefined;
  next: { href: string; label: string; text: string } | null;
}

export const SCREEN_GUIDES: Readonly<Record<string, ScreenGuide>> = {
  // P1 R26: the role homes explain themselves (no guide line, REDESIGN §6-2).
  [DASHBOARD_PATH]: {
    step: null,
    phase: 'ホーム',
    doHere: '「いま自分がやること」を上から順に進めます。項目を押すと、その作業をする画面（該当の発注）が開きます。',
    next: null
  },
  '/orders': {
    step: 1,
    phase: '受付・発注',
    doHere: 'フィルム発注とセブン化学発注書の一覧です（閲覧用）。記録・状態の変更・保留や取消は、各行の「発注の画面」で行います。新しい発注は「新しいフィルム発注を登録する」から。',
    next: null
  },
  [SEARCH_PATH]: {
    step: null,
    phase: '一覧',
    doHere: '全案件のフィルム発注を、案件コード・発注コード、状態、期間（顧客は代表者のみ）で探します。見えるのは自分が開ける案件の発注だけです。ここでは記録しません。',
    next: null
  },
  '/documents': {
    step: 2,
    phase: 'デザイン・校正',
    doHere: 'この案件の書類（発注書・校正ゲラ・各種証跡）の一覧です（閲覧用）。書類の登録と確認は発注の画面の各手順で行います。',
    next: null
  },
  '/approvals': {
    step: 2,
    phase: 'デザイン・校正',
    doHere: 'デザインごとの顧客・セブン化学の承認の状況と記録の一覧です（閲覧用）。承認の記録と証跡の確認は発注の画面の手順6で行います。',
    next: null
  },
  '/maker-po': {
    step: 3,
    phase: 'メーカー発注',
    doHere: 'メーカー発注書の作成・代表承認・送信・受入の状況と履歴の一覧です（閲覧用）。記録は発注の画面の手順7〜10で行います。',
    next: null
  },
  [MAKERS_PATH]: {
    step: 3,
    phase: 'メーカー発注',
    doHere: 'メーカーと、メーカー発注書の送信先メールアドレスを登録します。既定の宛先は発注書の作成時に最初から選ばれます（代表者のみ）。',
    next: { href: '/maker-po', label: 'メーカー発注', text: '宛先を登録したら、メーカー発注書の作成で宛先を選べます。' }
  },
  [PARTNERS_PATH]: {
    step: null,
    phase: '設定',
    doHere: '顧客とセブン化学の連絡先メールアドレスを登録します。承認メールの差出人のドメインをこれと照合し、違うメールは代表の確認に回ります（代表者のみ）。',
    next: null
  },
  [PROJECT_CREATE_PATH]: {
    step: null,
    phase: '設定',
    doHere: '新しい案件のコードと名前を決め、顧客・セブン化学・メーカーを選んで登録します。登録すると案件の画面が開き、続けて担当者を割り当てます（代表者のみ）。',
    next: null
  },
  [USERS_PATH]: {
    step: null,
    phase: '設定',
    doHere: '利用者を追加し、停止・再開・パスワードの出しなおし・役割の変更をします。はじめのパスワードは一度だけ表示します（代表者のみ）。',
    next: null
  },
  [EVIDENCE_PATH]: {
    step: null,
    phase: '証跡',
    doHere: 'この案件の証跡ファイルの記録（種類・ファイル名・SHA-256・登録者と日時・確認の状態）を新しい順に見ます。ファイルの中身はこの画面では開きません。',
    next: null
  },
  '/deliveries': {
    step: 4,
    phase: '納品・手数料',
    doHere: '納品と手数料準備の状態の一覧です（閲覧用）。フィルムの納品の記録と確認は発注の画面の手順12で行います。',
    next: null
  },
  [GUIDE_PATH]: {
    step: null,
    phase: '参照',
    doHere: '初めて使う人のための案内です。作業の順番、役割ごとの一日の流れ、用語、よく止まる場面をまとめています。',
    next: null
  },
  '/status': {
    step: null,
    phase: '参照',
    doHere: '画面に出てくる状態名（日本語ラベル）の一覧です。ここでは記録はしません。',
    next: null
  }
};

/**
 * List guides describe the operators' workflow. A viewer cannot open an order
 * and an auditor may open it only to read, so those two roles need their own
 * facts instead of an action they cannot do. Operator wording stays unchanged.
 */
const ROLE_GUIDE_FACTS: Readonly<Record<NavRole, Partial<Record<string, { doHere: string; doHereKo: string }>>>> = {
  admin: {},
  staff: {},
  viewer: {
    [DASHBOARD_PATH]: {
      doHere: '「止まっている発注」と「進行中の作業（誰が何をするか）」で状況を見ます。行は表示だけです。発注の画面は閲覧権限では開けません。',
      doHereKo: '「止まっている発注」(멈춰 있는 발주)와 「進行中の作業（誰が何をするか）」(진행 중인 작업)에서 상황을 봅니다. 행은 표시만입니다. 발주 화면은 열람 권한으로 열 수 없습니다.'
    },
    '/orders': {
      doHere: 'フィルム発注とセブン化学発注書の一覧です。行は表示だけです。発注の画面は閲覧権限では開けません。',
      doHereKo: '필름 발주와 세븐화학 발주서 목록입니다. 행은 표시만입니다. 발주 화면은 열람 권한으로 열 수 없습니다.'
    },
    '/documents': {
      doHere: 'この案件の書類（発注書・校正ゲラ・各種証跡）の一覧です。行は表示だけです。発注の画面は閲覧権限では開けません。',
      doHereKo: '이 안건의 문서(발주서·교정본·각종 증빙) 목록입니다. 행은 표시만입니다. 발주 화면은 열람 권한으로 열 수 없습니다.'
    },
    '/approvals': {
      doHere: 'デザインごとの顧客・セブン化学の承認の状況と記録の一覧です。行は表示だけです。発注の画面は閲覧権限では開けません。',
      doHereKo: '디자인별 고객·세븐화학 승인 상태와 기록 목록입니다. 행은 표시만입니다. 발주 화면은 열람 권한으로 열 수 없습니다.'
    },
    '/maker-po': {
      doHere: 'メーカー発注書の作成・代表承認・送信・受入の状況と履歴の一覧です。行は表示だけです。発注の画面は閲覧権限では開けません。',
      doHereKo: '제조사 발주서 작성·대표 승인·발송·제조사 접수 확인 상태와 이력 목록입니다. 행은 표시만입니다. 발주 화면은 열람 권한으로 열 수 없습니다.'
    },
    '/deliveries': {
      doHere: '納品と手数料準備の状態の一覧です。行は表示だけです。発注の画面は閲覧権限では開けません。',
      doHereKo: '납품과 수수료 준비 상태 목록입니다. 행은 표시만입니다. 발주 화면은 열람 권한으로 열 수 없습니다.'
    }
  },
  auditor: {
    // p7/polish D28 (lows N-2): the auditor reads the dashboard; 「いま自分がやること」 is not theirs to carry out.
    // fix 1 (review L-2): both read-only lines name the headings the dashboard draws for them (Japanese only, so the Korean quotes them).
    [DASHBOARD_PATH]: {
      doHere: '「止まっている発注」と「進行中の作業（誰が何をするか）」で状況を見ます。発注の画面は開けますが、監査のため記録・変更はできません。',
      doHereKo: '「止まっている発注」(멈춰 있는 발주)와 「進行中の作業（誰が何をするか）」(진행 중인 작업)에서 상황을 봅니다. 발주 화면은 열 수 있지만 감사를 위해 기록·변경은 할 수 없습니다.'
    },
    '/orders': {
      doHere: 'フィルム発注とセブン化学発注書の一覧です。発注の画面は開けますが、監査のため記録・変更はできません。',
      doHereKo: '필름 발주와 세븐화학 발주서 목록입니다. 발주 화면은 열 수 있지만 감사를 위해 기록·변경은 할 수 없습니다.'
    },
    '/documents': {
      doHere: 'この案件の書類（発注書・校正ゲラ・各種証跡）の一覧です。発注の画面は開けますが、監査のため記録・変更はできません。',
      doHereKo: '이 안건의 문서(발주서·교정본·각종 증빙) 목록입니다. 발주 화면은 열 수 있지만 감사를 위해 기록·변경은 할 수 없습니다.'
    },
    '/approvals': {
      doHere: 'デザインごとの顧客・セブン化学の承認の状況と記録の一覧です。発注の画面は開けますが、監査のため記録・変更はできません。',
      doHereKo: '디자인별 고객·세븐화학 승인 상태와 기록 목록입니다. 발주 화면은 열 수 있지만 감사를 위해 기록·변경은 할 수 없습니다.'
    },
    '/maker-po': {
      doHere: 'メーカー発注書の作成・代表承認・送信・受入の状況と履歴の一覧です。発注の画面は開けますが、監査のため記録・変更はできません。',
      doHereKo: '제조사 발주서 작성·대표 승인·발송·제조사 접수 확인 상태와 이력 목록입니다. 발주 화면은 열 수 있지만 감사를 위해 기록·변경은 할 수 없습니다.'
    },
    '/deliveries': {
      doHere: '納品と手数料準備の状態の一覧です。発注の画面は開けますが、監査のため記録・変更はできません。',
      doHereKo: '납품과 수수료 준비 상태 목록입니다. 발주 화면은 열 수 있지만 감사를 위해 기록·변경은 할 수 없습니다.'
    }
  }
};

/**
 * p7/polish fix 2 (review N-a): /dashboard itself is where a project is chosen (two or more
 * projects) or where none can be opened; a project's own dashboard is /p/{code}. Its line
 * names what that screen shows (the chooser's heading, the 「次にやること」 of the no-project
 * screen), the same for every role. The project dashboard keeps the lines above.
 */
export const PROJECT_PICKER_GUIDE: ScreenGuide = {
  step: null,
  phase: 'ホーム',
  doHere: '「作業する案件を選んでください」の一覧から、案件を押して開きます。開ける案件がないときは、画面の「次にやること」に従います。',
  doHereKo: '「作業する案件を選んでください」(작업할 안건을 선택하세요) 목록에서 안건을 눌러 엽니다. 열 수 있는 안건이 없을 때는 화면의 「次にやること」(다음에 할 일)를 따릅니다.',
  next: null
};

/** The guide of the screen at `pathname`, or null (login screen, unknown path). */
export function screenGuideFor(pathname: string | null, role?: string | null | undefined): ScreenGuide | null {
  if (!pathname) return null;
  const guideKey = SCREEN_GUIDES[pathname] ? pathname
    : Object.keys(SCREEN_GUIDES).find((href) => isCurrentPath(pathname, href));
  const guide = guideKey ? SCREEN_GUIDES[guideKey]! : null;
  if (!guide) return null;
  const roleFact = ROLE_GUIDE_FACTS[navRole(role)][guideKey!];
  return roleFact ? { ...guide, ...roleFact } : guide;
}
