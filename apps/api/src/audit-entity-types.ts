/**
 * The entity types the application writes to audit_events. Built from every `entityType: '…'` literal in
 * apps/ and packages/ and every entity_type value in scripts/ at p7/csv, plus `csv_export` (the CSV export's own).
 * Two guards keep it honest: the writers in TypeScript are typed with `AuditEntityType`, so a value that is not
 * here fails tsc; and tests/p7-csv-unit.test.ts scans apps/, packages/ and scripts/ (.ts, .mjs, .sql) for every
 * value, whatever the expression around it. The CSV export refuses an `entityType` filter outside this list, so
 * the export record can never carry free text.
 */
export const AUDIT_ENTITY_TYPES = [
  'account', 'artwork_approval_event', 'artwork_revision', 'commission_readiness', 'csv_export',
  'delivery_confirmation', 'document', 'document_version', 'film_delivery', 'film_supply_order',
  'film_supply_order_line', 'filling_delivery', 'filling_order', 'filling_order_line', 'login_guard',
  'maker_po_event', 'maker_purchase_order', 'maker_recipient_address', 'pre_order_reference', 'project',
  'project_assignment', 'seven_purchase_order', 'user', 'user_account'
] as const;

export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];

export function isAuditEntityType(value: string): value is AuditEntityType {
  return (AUDIT_ENTITY_TYPES as readonly string[]).includes(value);
}
