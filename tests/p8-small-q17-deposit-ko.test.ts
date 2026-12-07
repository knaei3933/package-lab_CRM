/**
 * p8/small Q17 (owner answer 2026-12-07): the Korean of 「入金確認」 is 「입금 확인」, never 「수입」
 * (수입 also reads as 輸入 / 収入). This pins every Korean text of 入金確認 in the web source and the error
 * dictionary. The maker-PO guide's 受入 (メーカー受注確認) was the other 「수입 확인」; p8/rc4 (acceptance M-1)
 * words it as the term table does, 「제조사 접수 확인」 (terms.ts MAKER_PO_ACCEPTED), so no 「수입」 is left.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ERROR_DICTIONARY } from '../apps/web/src/lib/error-dictionary-data.js';

const WEB_SRC = path.join(process.cwd(), 'apps/web/src');
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}
const files = sourceFiles(WEB_SRC).map((file) => ({ file: path.relative(process.cwd(), file), lines: readFileSync(file, 'utf8').split('\n') }));

describe('p8/small Q17: 入金確認 is 입금 확인 in Korean', () => {
  it('every error-dictionary entry about 入金確認 says 입금 확인 in Korean and never 수입', () => {
    const entries = Object.entries(ERROR_DICTIONARY).filter(([, entry]) => entry.ja.includes('入金確認'));
    expect(entries.length).toBeGreaterThanOrEqual(2);
    for (const [code, entry] of entries) {
      expect(entry.ko ?? '', code).toContain('입금 확인');
      expect(entry.ko ?? '', code).not.toContain('수입');
    }
  });

  it('every Korean text placed with a 入金確認 Japanese text (Bilingual ja/ko, submitLabel/submitLabelKo) says 입금 확인', () => {
    const pairs: string[] = [];
    for (const { file, lines } of files) {
      lines.forEach((line, index) => {
        if (/ja="[^"]*入金確認/.test(line)) pairs.push(`${file}:${index + 1} ${/ko="([^"]*)"/.exec(line)?.[1] ?? ''}`);
        if (/submitLabel="[^"]*入金確認/.test(line)) {
          const ko = lines.slice(index, index + 4).map((next) => /submitLabelKo="([^"]*)"/.exec(next)?.[1]).find(Boolean) ?? '';
          pairs.push(`${file}:${index + 1} ${ko}`);
        }
      });
    }
    expect(pairs.length).toBeGreaterThanOrEqual(3);
    for (const pair of pairs) {
      expect(pair).toContain('입금 확인');
      expect(pair).not.toContain('수입');
    }
  });

  it('no 「수입」 is left in the web source (필수입니다 「必須です」 is not the word)', () => {
    const hits = files.flatMap(({ file, lines }) => lines.flatMap((line, index) => (/(^|[^가-힣])수입/.test(line) ? [`${file}:${index + 1}`] : [])));
    expect(hits).toEqual([]);
  });

  it('the maker-PO guides word 受入 as the term table does, 제조사 접수 확인', () => {
    const navigation = files.find((entry) => entry.file === 'apps/web/src/lib/navigation.ts')!.lines;
    // The guides with a Korean line (viewer and auditor); the admin/staff line above them is Japanese only.
    const guides = navigation.flatMap((line, index) => (/doHere: '.*送信・受入の状況/.test(line) && /^\s*doHereKo:/.test(navigation[index + 1] ?? '')
      ? [navigation[index + 1]!] : []));
    expect(guides).toHaveLength(2);
    const terms = files.find((entry) => entry.file === 'apps/web/src/lib/terms.ts')!.lines.join('\n');
    expect(terms).toContain("MAKER_PO_ACCEPTED: { ja: 'メーカー受注確認済み', ko: '제조사 접수 확인' }");
    for (const ko of guides) {
      expect(ko).toMatch(/^\s*doHereKo: '.*발송·제조사 접수 확인 상태/);
      expect(ko).not.toContain('입금');
    }
  });
});
