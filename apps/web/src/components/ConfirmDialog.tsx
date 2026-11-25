'use client';

import { useEffect, useId, useRef } from 'react';
import { useRenderedContext } from './RenderedContext';

export interface ConfirmSummaryItem {
  label: string;
  value: string;
}

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  body: string;
  /** Korean gloss; shown in the bilingual / Korean modes like other dialog copy. */
  bodyKo?: string | undefined;
  summary: readonly ConfirmSummaryItem[];
  confirmLabel: string;
  confirmLabelKo?: string | undefined;
  cancelLabelKo?: string | undefined;
  tone?: 'primary' | 'danger' | undefined;
  onConfirm: () => void;
  /** Esc, the キャンセル button, or any other close. */
  onCancel: () => void;
}

/**
 * UI batch C (1-③): the confirmation before a consequential record. A native
 * <dialog> opened with showModal() — the browser supplies the focus trap, Esc
 * and the inert page behind it. キャンセル takes focus first, so Enter never
 * confirms by accident. The closed element stays in the markup (hidden by the
 * browser) so the form keeps one stable tree.
 */
export function ConfirmDialog({ open, title, body, bodyKo, summary, confirmLabel, confirmLabelKo, cancelLabelKo, tone = 'primary', onConfirm, onCancel }: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const context = useRenderedContext();
  const showKorean = context?.showKorean === true || context?.lang === 'ko';
  const bodyChildren = bodyKo && showKorean
    ? <>{body}<span className="p1-ko" lang="ko">{bodyKo}</span></>
    : body;
  const cancelLabelChildren = cancelLabelKo && showKorean
    ? <>キャンセル<span className="p1-ko" lang="ko">{cancelLabelKo}</span></>
    : 'キャンセル';
  const confirmLabelChildren = confirmLabelKo && showKorean
    ? <>{confirmLabel}<span className="p1-ko" lang="ko">{confirmLabelKo}</span></>
    : confirmLabel;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      cancelRef.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className={tone === 'danger' ? 'confirm-dialog confirm-dialog--danger' : 'confirm-dialog'}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onClose={() => {
        if (open) onCancel();
      }}
    >
      <div className="confirm-dialog-body">
        <h2 id={titleId}>{title}</h2>
        <p id={bodyId} className="confirm-dialog-text">{bodyChildren}</p>
        {summary.length > 0 ? (
          <dl className="confirm-dialog-summary">
            {summary.map((item, index) => (
              <div key={`${item.label}-${index}`}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        <div className="confirm-dialog-actions">
          <button ref={cancelRef} type="button" className="ui-button--subtle" onClick={onCancel}>{cancelLabelChildren}</button>
          <button type="button" className={tone === 'danger' ? 'ui-button--danger' : 'ui-button'} onClick={onConfirm}>
            {confirmLabelChildren}
          </button>
        </div>
      </div>
    </dialog>
  );
}
