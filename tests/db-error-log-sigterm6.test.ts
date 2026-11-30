/**
 * p7/sigterm6 (p7-sigterm5-accept L-1): the `code=` field of a database error log line takes a code that starts with a capital
 * letter only. A value of digits only (a phone number's shape) set as an error's `code` is not written, as any other code that does
 * not fit the shape; the codes of Node and of this app, and the SQLSTATE of pg's DatabaseError (written as sqlstate=), are as before.
 * Nothing here opens a database connection.
 */
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { databaseErrorLogFields } from '@kanei/db';

const PHONE_SHAPED = '09012345678';
const plain = (code: string) => Object.assign(new Error('x'), { code });
const server = (code: string) => Object.assign(new pg.DatabaseError('relation does not exist', 0, 'error'), { code });

describe('code= is written only for a code that starts with a capital letter (p7/sigterm6, accept L-1)', () => {
  it.each([
    { what: 'a phone-number-shaped code of digits only', code: PHONE_SHAPED },
    { what: 'a 2-digit code', code: '42' },
    { what: 'a 48-digit code', code: '1'.repeat(48) },
    { what: 'a code of digits and _ only', code: '0_9' },
    { what: 'a digit-first SQLSTATE shape on an error that is not the server\'s', code: '23505' }
  ])('$what on a plain Error: no code= field (as for any code that does not fit)', ({ code }) => {
    const fields = databaseErrorLogFields(plain(code));
    expect(fields).toBe('sqlstate=none error=Error');
    expect(fields.includes(code), 'the value is not in the line').toBe(false);
  });

  it('a digits-only code inside an AggregateError and as a cause: not written either', () => {
    expect(databaseErrorLogFields(new AggregateError([plain(PHONE_SHAPED)], 'x'))).toBe('sqlstate=none error=AggregateError<-Error');
    expect(databaseErrorLogFields(new Error('x', { cause: plain(PHONE_SHAPED) }))).toBe('sqlstate=none error=Error<-Error');
  });

  it('a digits-only code first in the chain does not hide the next code that fits', () => {
    const chain = new Error('x', { cause: Object.assign(plain(PHONE_SHAPED), { cause: plain('ECONNRESET') }) });
    expect(databaseErrorLogFields(chain)).toBe('sqlstate=none code=ECONNRESET error=Error<-Error<-Error');
  });

  it.each(['EPIPE', 'ECONNREFUSED', 'ETIMEDOUT', 'ERR_X', 'ERR_SOCKET_CLOSED', 'INTERNAL_ERROR', 'E2BIG', 'A1', `A${'9'.repeat(47)}`])(
    'the code %s is written as before', (code) => {
      expect(databaseErrorLogFields(plain(code))).toBe(`sqlstate=none code=${code} error=Error`);
    }
  );

  it('the bounds of before hold: 1 character and 49 characters are not written', () => {
    expect(databaseErrorLogFields(plain('E'))).toBe('sqlstate=none error=Error');
    expect(databaseErrorLogFields(plain(`A${'9'.repeat(48)}`))).toBe('sqlstate=none error=Error');
  });

  it.each(['42P01', '23505', '57P01', '08006', '40001'])('pg\'s DatabaseError %s (starts with a digit) is still sqlstate=', (code) => {
    expect(databaseErrorLogFields(server(code))).toBe(`sqlstate=${code} error=DatabaseError`);
    expect(databaseErrorLogFields(new Error('x', { cause: server(code) }))).toBe(`sqlstate=${code} error=Error<-DatabaseError`);
  });

  it('a server error behind a socket error behind a digits-only code: sqlstate= and the socket code=', () => {
    const chain = new Error('x', { cause: Object.assign(plain(PHONE_SHAPED), { cause: Object.assign(plain('ECONNRESET'), { cause: server('57P01') }) }) });
    expect(databaseErrorLogFields(chain)).toBe('sqlstate=57P01 code=ECONNRESET error=Error<-Error<-Error<-DatabaseError');
  });
});
