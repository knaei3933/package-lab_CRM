import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect, QueryBuilder, pgTable, text } from 'drizzle-orm/pg-core';

// p8/dep-drizzle: drizzle-orm 0.45.2 fixed GHSA-gpj5-g38j-94v9 — identifiers and
// aliases were wrapped in double quotes without doubling an inner `"`, so a name
// carrying `"` could close the quoted identifier and inject SQL. These pin the
// fixed rendering so a downgrade below 0.45.2 is caught here, not by `npm audit`.
const dialect = new PgDialect();
const render = (query: ReturnType<typeof sql>) => dialect.sqlToQuery(query);

describe('drizzle-orm identifier escaping (GHSA-gpj5-g38j-94v9)', () => {
  it('doubles an inner double quote in sql.identifier', () => {
    expect(render(sql`select ${sql.identifier('a"b')}`).sql).toBe('select "a""b"');
  });

  it('keeps an injection attempt inside one quoted identifier', () => {
    const name = 'x" from users; --';
    expect(render(sql`select ${sql.identifier(name)}`).sql).toBe('select "x"" from users; --"');
  });

  it('doubles an inner double quote in an sql.as alias of a select', () => {
    const table = pgTable('t', { id: text('id') });
    const query = new QueryBuilder().select({ x: sql`1`.as('a"b') }).from(table).toSQL();
    expect(query.sql).toBe('select 1 as "a""b" from "t"');
  });

  it('leaves ordinary schema names unchanged', () => {
    const table = pgTable('audit_events', { occurredAt: text('occurred_at') });
    expect(render(sql`select ${table.occurredAt} from ${table}`).sql)
      .toBe('select "audit_events"."occurred_at" from "audit_events"');
    expect(render(sql`select ${sql.identifier('plain_name')}`).sql).toBe('select "plain_name"');
  });
});
