import { describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';

describe('the isolated test database URL guard', () => {
  it('accepts only the shared base name on the fixed host and port', () => {
    const accepted = [
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_test',
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_test?application_name=test',
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_test_p7impact?application_name=test',
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_test_a_0?application_name=test'
    ];
    expect(accepted.map(isIsolatedTestDatabaseUrl)).toEqual([true, true, true, true]);
  });

  it('refuses demo names, bad suffixes, and other hosts or ports', () => {
    const rejected = [
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp',
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_testx',
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_test_',
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_test_A',
      'postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_test_a-b',
      `postgresql://kanei:***@127.0.0.1:5434/kanei_crm_mvp_test_${'a'.repeat(41)}`,
      'postgresql://kanei:***@127.0.0.2:5434/kanei_crm_mvp_test',
      'postgresql://kanei:***@localhost:5434/kanei_crm_mvp_test',
      'postgresql://kanei:***@127.0.0.1:5432/kanei_crm_mvp_test'
    ];
    expect(rejected.map(isIsolatedTestDatabaseUrl)).toEqual(rejected.map(() => false));
  });
});
