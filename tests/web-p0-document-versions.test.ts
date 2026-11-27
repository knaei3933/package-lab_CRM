import { describe, expect, it, vi } from 'vitest';

/** What the stand-in serves as GET /records: the real route returns a version row for an UPLOAD only (never a view or a download). */
const serve = vi.hoisted(() => ({ defensive: false }));

/**
 * P0 integration (found in the end-to-end run): a document version is made by
 * DOCUMENT_VERSION_UPLOADED only. DOCUMENT_VERSION_VIEWED (each Message-ID read
 * of the approvals screen) and DOCUMENT_VERSION_DOWNLOADED on the same entity
 * were listed as extra versions; each render then read every copy again and the
 * list doubled (511 view rows for one EML).
 */
const DOC = '01a1f7d6-78dc-71f1-b81e-0ccc20195fcc';
const VERSION = DOC;
const row = (action: string, entityType: string, entityId: string, after: Record<string, unknown>, minute: number) => ({
  id: `${action}-${minute}`, action, entityType, entityId, beforeState: null, afterState: after,
  occurredAt: `2026-11-20T07:${String(minute).padStart(2, '0')}:00.000Z`, requestMetadata: null, actor: null
});
const events: Record<string, unknown[]> = {
  document: [row('DOCUMENT_CREATED', 'document', DOC, { documentType: 'approval_evidence', issuerEntity: 'seven', originalFilename: 'approval.eml', verificationStatus: 'unverified' }, 1)],
  document_version: [
    row('DOCUMENT_VERSION_UPLOADED', 'document_version', VERSION, { documentId: DOC, versionNumber: 1, originalFilename: 'approval.eml' }, 2),
    ...Array.from({ length: 5 }, (_, i) => row('DOCUMENT_VERSION_VIEWED', 'document_version', VERSION, { documentId: DOC }, 3 + i)),
    row('DOCUMENT_VERSION_DOWNLOADED', 'document_version', VERSION, { documentId: DOC }, 9),
    // A read row of a version id with no upload row in the window: never a version.
    row('DOCUMENT_VERSION_VIEWED', 'document_version', '01a1f7d6-0000-7000-8000-00000000beef', { documentId: DOC }, 10)
  ]
};
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => 'project-a',
  loadSession: async () => ({ kind: 'anonymous' }),
  loadSessionUser: async () => null,
  callApi: async (path: string) => {
    if (path.includes('/records')) {
      const rows = Object.values(events).flat() as Array<{ action: string }>;
      // Realistic by default (uploads only); `defensive` also sends the read rows the audit history used to carry.
      const served = serve.defensive ? rows : rows.filter((entry) => entry.action !== 'DOCUMENT_VERSION_VIEWED' && entry.action !== 'DOCUMENT_VERSION_DOWNLOADED');
      return { ok: true, status: 200, data: { events: served, truncated: [] }, error: null };
    }
    const entity = /entityType=([a-z_]+)/.exec(path)?.[1];
    if (entity) return { ok: true, status: 200, data: { events: events[entity] ?? [] }, error: null };
    if (path.startsWith('/api/projects/')) return { ok: true, status: 200, data: { id: 'project-a', code: 'P', name: 'P', route: 'F1', status: 'active' }, error: null };
    return { ok: true, status: 200, data: {}, error: null };
  }
}));

const { loadWorkspace } = await import('../apps/web/src/lib/project-data.js');

describe('document versions come from uploads only', () => {
  it('one upload is one version (the records read carries uploads only)', async () => {
    serve.defensive = false;
    const workspace = await loadWorkspace('project-a');
    const document = workspace.documents.find((entry) => entry.id === DOC);
    expect(document?.versions.map((version) => version.id)).toEqual([VERSION]);
  });

  it('one upload + views + a download is one version, even if an API sent the read rows too', async () => {
    serve.defensive = true;
    try {
      const workspace = await loadWorkspace('project-a');
      const document = workspace.documents.find((entry) => entry.id === DOC);
      expect(document?.versions.map((version) => version.id)).toEqual([VERSION]);
    } finally {
      serve.defensive = false;
    }
  });
});
