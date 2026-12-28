import { describe, expect, it } from 'vitest';

import {
  applyParagraphReplacements,
  extractSelectedParagraphs,
  splitParagraphs,
} from '@pen/state/ui';

describe('line-based paragraph handling', () => {
  it('treats every non-empty line as a paragraph', () => {
    expect(splitParagraphs('第一行\n第二行\n\n  第三行  \r\n   \r\n第四行')).toEqual([
      { id: 1, text: '第一行' },
      { id: 2, text: '第二行' },
      { id: 3, text: '第三行' },
      { id: 4, text: '第四行' },
    ]);
  });

  it('replaces a numbered non-empty line without changing surrounding line breaks', () => {
    const replacements = new Map([[2, '替换后的第二行']]);

    expect(applyParagraphReplacements('第一行\r\n\r\n  第二行  \r\n第三行', replacements)).toBe(
      '第一行\r\n\r\n  替换后的第二行  \r\n第三行',
    );
  });

  it('removes the selected physical line when replacement is empty', () => {
    const replacements = new Map([[2, '']]);

    expect(applyParagraphReplacements('第一行\n第二行\n第三行', replacements)).toBe(
      '第一行\n第三行',
    );
  });

  it('extracts selected paragraphs preserving original line breaks for contiguous blocks', () => {
    const source = '第一行\n\n第二行\n第三行\r\n\r\n  第四行';

    // 连续选中的段落保留原文之间的空行与单换行
    expect(extractSelectedParagraphs(source, [3, 1, 2])).toBe('第一行\n\n第二行\n第三行');
    // 跨过未选段落时按段落双换行分隔，且顺序按原文而非点击顺序
    expect(extractSelectedParagraphs(source, [4, 1])).toBe('第一行\n\n  第四行');
    expect(extractSelectedParagraphs(source, [4, 3])).toBe('第三行\r\n\r\n  第四行');
    expect(extractSelectedParagraphs(source, [])).toBe('');
  });
});
