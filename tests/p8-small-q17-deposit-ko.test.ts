/**
 * p8/small Q17 (owner answer 2026-12-07): the Korean of 「入金確認」 is 「입금 확인」, never 「수입 확인」
 * (수입 also reads as 輸入 / 収入). This pins every Korean text of 入金確認 in the web source and the error
 * dictionary. 「수입」 meaning something else is left alone: today that is only the maker-PO guide, where it
 * translates 受入 (acceptance; the Sino-Korean reading of 受入 is 수입) — it is pinned here as that meaning,
 * so a later change of it is a decision, not an accident.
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

  it('the only 「수입」 left in the web source is the maker-PO guide, where its Japanese is 受入 (not 入金)', () => {
    const hits = files.flatMap(({ file, lines }) => lines.flatMap((line, index) => (/(^|[^가-힣])수입/.test(line) ? [{ file, index }] : [])));
    // 2 lines today (the viewer and auditor guides of /maker-po). 수입 as a word: 필수입니다 (「必須です」) is not one.
    expect(hits.map((hit) => hit.file)).toEqual(['apps/web/src/lib/navigation.ts', 'apps/web/src/lib/navigation.ts']);
    for (const { file, index } of hits) {
      const lines = files.find((entry) => entry.file === file)!.lines;
      const japanese = lines[index - 1] ?? '';
      expect(japanese).toMatch(/doHere: '.*受入/);
      expect(japanese).not.toContain('入金');
    }
  });
});
