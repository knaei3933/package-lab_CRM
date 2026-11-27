import type { Workspace } from '../lib/project-data';

/** Entity types of the records read, in the words of the screens. */
const TYPE_LABELS: Readonly<Record<string, string>> = {
  film_supply_order: 'フィルム発注',
  film_supply_order_line: '発注の明細',
  filling_order: '充填発注',
  filling_order_line: '充填発注の明細',
  seven_purchase_order: 'セブン化学の発注書',
  document: '書類',
  document_version: '書類の版',
  artwork_revision: '校正ゲラ',
  artwork_approval_event: '承認の記録',
  film_delivery: 'フィルムの納品',
  filling_delivery: '充填品の納品',
  delivery_confirmation: '納品の確認',
  maker_po_event: 'メーカー発注書の記録'
};

/**
 * p7/search R06: a list that the records read cut at its per-type cap says so — it never
 * passes for the complete list. Nothing is shown when every type was read whole.
 */
export function RecordsTruncatedNote({ workspace }: { workspace: Pick<Workspace, 'recordsTruncated'> }) {
  const types = workspace.recordsTruncated ?? [];
  if (types.length === 0) return null;
  return (
    <div className="ui-info" role="status" data-records-truncated="true">
      記録が多いため、次の一覧は途中までしか表示していません（続きがあります）：
      {types.map((type) => TYPE_LABELS[type] ?? type).join('・')}。
    </div>
  );
}
