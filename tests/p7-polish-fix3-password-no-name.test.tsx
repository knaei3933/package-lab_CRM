import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 3, review Low-3: the initial password box is an <input> inside the
 * 利用者を追加する form. It must carry no `name`: with one, the next submit from the
 * same screen (the next person) would put the previous person's initial password into
 * the FormData posted to the server action. Nothing pinned this (review mutant R2,
 * `name="initialPassword"`, survived). The form is drawn after a success (the box is
 * shown) and its named controls are read from the markup: the three typed fields only.
 * The password here is a test stand-in.
 */
const answer = vi.hoisted(() => ({ state: null as unknown }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useActionState: () => [answer.state, () => undefined, false] };
});

const { PasswordOnce, UserCreateForm } = await import('../apps/web/src/components/UserForms.js');

const STAND_IN = 'q'.repeat(24);
const inputs = (html: string) => [...html.matchAll(/<input\b[^>]*>/g)].map((match) => match[0]);
const names = (html: string) => [...html.matchAll(/<(?:input|select|textarea|button)\b[^>]*\bname="([^"]*)"/g)]
  .map((match) => match[1]!)
  .filter((name) => !name.startsWith('$ACTION'));

describe('Low-3: the initial password never joins a later submit', () => {
  it('PasswordOnce: the box shows the value, read-only, and has no name (and no form= to join another form)', () => {
    const html = renderToStaticMarkup(<PasswordOnce password={STAND_IN} />);
    const boxes = inputs(html).filter((tag) => tag.includes('p7-users-password-value'));
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toContain(`value="${STAND_IN}"`);
    expect(boxes[0]).toContain('readOnly');
    expect(boxes[0]).not.toMatch(/\sname=/);
    expect(boxes[0]).not.toMatch(/\sform=/);
  });

  it('after a success the form shows the box, and its named controls are username・displayName・role only', () => {
    answer.state = { ok: true, message: '利用者を追加しました。', oneTimePassword: STAND_IN, settled: true };
    const html = renderToStaticMarkup(<UserCreateForm action={async () => ({ ok: true, message: '' })} />);
    expect(html).toContain('p7-users-password-value');
    expect(names(html)).toEqual(['username', 'displayName', 'role']);
    // the one input that carries the value is the unnamed box
    const carrying = inputs(html).filter((tag) => tag.includes(STAND_IN));
    expect(carrying).toHaveLength(1);
    expect(carrying[0]).not.toMatch(/\sname=/);
    answer.state = null;
  });
});
