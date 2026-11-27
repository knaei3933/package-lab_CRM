/**
 * P1 R20: what every project-scoped screen is drawn for — the project the URL
 * names (/p/{code}/…), already resolved against the operator's project list.
 * The screens never read the project from a cookie.
 */
export interface ProjectScreenProps {
  projectId: string;
  projectCode: string;
  /** P7 R06: opaque keyset cursor for the film-order list's next page. */
  filmOrderCursor?: string | null;
  /** P7 csv: the refusal reason a CSV export came back with (?export=…), shown as a notice. */
  exportNotice?: string | null;
}
