import { describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const credentials = `${'kanei'}:${'test-only-placeholder'}@`;
function testDatabaseUrl(database: string, host = '127.0.0.1', port = '5434'): string {
  return new URL(`postgresql://${credentials}${host}:${port}/${database}`).toString();
}

describe('the isolated test database URL guard', () => {
  it('accepts only the shared base name on the fixed host and port', () => {
    const accepted = [
      testDatabaseUrl('kanei_crm_mvp_test'),
      testDatabaseUrl('kanei_crm_mvp_test?application_name=test'),
      testDatabaseUrl('kanei_crm_mvp_test_p7impact?application_name=test'),
      testDatabaseUrl('kanei_crm_mvp_test_a_0?application_name=test')
    ];
    expect(accepted.map(isIsolatedTestDatabaseUrl)).toEqual([true, true, true, true]);
  });

  it('refuses demo names, bad suffixes, and other hosts or ports', () => {
    const rejected = [
      testDatabaseUrl('kanei_crm_mvp'),
      testDatabaseUrl('kanei_crm_mvp_testx'),
      testDatabaseUrl('kanei_crm_mvp_test_'),
      testDatabaseUrl('kanei_crm_mvp_test_A'),
      testDatabaseUrl('kanei_crm_mvp_test_a-b'),
      testDatabaseUrl(`kanei_crm_mvp_test_${'a'.repeat(41)}`),
      testDatabaseUrl('kanei_crm_mvp_test', '127.0.0.2'),
      testDatabaseUrl('kanei_crm_mvp_test', 'localhost'),
      testDatabaseUrl('kanei_crm_mvp_test', '127.0.0.1', '5432')
    ];
    expect(rejected.map(isIsolatedTestDatabaseUrl)).toEqual(rejected.map(() => false));
  });
});
