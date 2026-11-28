/** Result a server action reports back to the form that invoked it. */
export interface ActionState {
  ok: boolean;
  message: string;
  /** P0 R09: the Korean auxiliary sentence (shown to the representative only). */
  messageKo?: string | null | undefined;
  /**
   * P0: the refusal code the form reacts to — PROJECT_CONTEXT_MISMATCH offers
   * 「再読み込み」, SESSION_EXPIRED offers 「ログインする」, DUPLICATE offers the
   * link below.
   */
  code?: string | null | undefined;
  /** P0 R05: where the already-registered record is (「登録済みの記録を開く」). */
  link?: { href: string; label: string } | null | undefined;
  /** P0 R06: the id of the record this success wrote, so its row is highlighted after the refresh. */
  changedId?: string | null | undefined;
  /** P7 users: a generated password, shown once next to the submit that created it. */
  oneTimePassword?: string | null | undefined;
  /** p7/seven fix1: the own-password change's step-2 ticket (step 1 shows a password not yet in effect). */
  confirmToken?: string | null | undefined;
  /**
   * P0 review H1: the API answered this refusal itself (a 4xx it decided), so
   * the submit is over and the next one is a new request with a new
   * Idempotency-Key. Absent for a timeout, an unreachable API, a 5xx or a
   * refusal made on the web before the API was asked: the API may have stored
   * the write (or never saw it), and a retry must carry the same key.
   */
  settled?: boolean | undefined;
  /**
   * P4 N3: a submit that wrote the セブン化学発注書 and then stopped (the 照合 was refused):
   * the id of that registered PO. The wizard re-opens with 「登録済みの発注書に追加する」
   * already chosen, so the retry adds to it instead of registering a second one.
   */
  partialPoId?: string | null | undefined;
  /** p4/web4: a refusal after an earlier write of the same submit was stored (the screen redraws and mounts the step again). */
  chainStored?: true | undefined;
}

export interface Choice {
  value: string;
  label: string;
  /** G6: the stored EML's own Message-ID, when the server could extract one. */
  autoEvidenceIdentifier?: string | null;
  /** UI batch B: rendered inside <optgroup label={group}> after the ungrouped choices. */
  group?: string;
  /** P0 R02: the issuer of an approval-evidence document (customer_generated / seven / …). */
  issuerEntity?: string;
}
