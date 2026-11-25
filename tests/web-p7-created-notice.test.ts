import { describe, expect, it } from 'vitest';
import { PROJECT_CREATED_NOTICE_WINDOW_MS, isRecentCreatedEvent, isRecentProjectCreatedBy } from '../apps/web/src/lib/project-create.js';

const CREATED_AT = '2026-11-25T04:00:00.000Z';

describe('the server-checked project-created notice', () => {
  it('shows only the creator, on the same project creation, inside a short server-side window', () => {
    const now = new Date('2026-11-25T04:00:30.000Z');
    expect(PROJECT_CREATED_NOTICE_WINDOW_MS).toBe(60_000);
    expect(isRecentProjectCreatedBy({ id: 'p1', createdByUserId: 'u1', createdAt: CREATED_AT }, 'u1', now)).toBe(true);
  });

  it.each([
    ['another user', 'u2', new Date('2026-11-25T04:00:30.000Z')],
    ['after the window', 'u1', new Date('2026-11-25T04:01:01.000Z')],
    ['a future creation timestamp', 'u1', new Date('2026-11-25T03:59:59.000Z')],
    ['no creator', undefined, new Date('2026-11-25T04:00:30.000Z')],
    ['an unreadable creation timestamp', 'u1', new Date('2026-11-25T04:00:30.000Z')]
  ])('hides the notice for %s', (_label, userId, now) => {
    const project = _label === 'an unreadable creation timestamp'
      ? { id: 'p1', createdByUserId: userId, createdAt: 'not-a-time' }
      : { id: 'p1', createdByUserId: userId, createdAt: CREATED_AT };
    expect(isRecentProjectCreatedBy(project, 'u1', now)).toBe(false);
  });

  it('also matches the PROJECT_CREATED audit capability, actor and project', () => {
    const project = { id: 'p1', createdByUserId: 'u1', createdAt: CREATED_AT };
    const events = [{ id: 'e1', action: 'PROJECT_CREATED', entityType: 'project', entityId: 'p1', actor: { id: 'u1' } }];
    const now = new Date('2026-11-25T04:00:30.000Z');
    expect(isRecentCreatedEvent(project, events, 'u1', 'e1', now)).toBe(true);
    expect(isRecentCreatedEvent(project, events, 'u2', 'e1', now)).toBe(false);
    expect(isRecentCreatedEvent(project, [{ ...events[0], id: 'e2' }], 'u1', 'e1', now)).toBe(false);
    expect(isRecentCreatedEvent(project, [{ ...events[0], entityId: 'p2' }], 'u1', 'e1', now)).toBe(false);
    expect(isRecentCreatedEvent(project, [{ ...events[0], action: 'PROJECT_UPDATED' }], 'u1', 'e1', now)).toBe(false);
    expect(isRecentCreatedEvent(project, events, 'u1', undefined, now)).toBe(false);
  });

  it('hides the notice when the audit event was recorded by another actor than the creator', () => {
    const project = { id: 'p1', createdByUserId: 'u1', createdAt: CREATED_AT };
    const events = [{ id: 'e1', action: 'PROJECT_CREATED', entityType: 'project', entityId: 'p1', actor: { id: 'u2' } }];
    const now = new Date('2026-11-25T04:00:30.000Z');
    expect(isRecentCreatedEvent(project, events, 'u1', 'e1', now)).toBe(false);
  });
});
