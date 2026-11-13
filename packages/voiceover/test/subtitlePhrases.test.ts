import {describe, expect, it} from 'vitest';
import {estimateTextWidth, layoutPhrases} from '../client/components/subtitlePhrases';
import type {WordBoundary} from '../client/types';

const FONT = 72;

/** Words of 300 ms each, back to back unless a pause (ms) is given after a word. */
function words(tokens: (string | number)[]): WordBoundary[] {
  const out: WordBoundary[] = [];
  let t = 0;
  for (const token of tokens) {
    if (typeof token === 'number') {
      t += token;
      continue;
    }
    out.push({audioOffset: t, durationMs: 300, textOffset: 0, wordLength: token.length, text: token, boundaryType: 'word'});
    t += 300;
  }
  return out;
}

function layout(tokens: (string | number)[], maxChars = 16) {
  return layoutPhrases(words(tokens), {
    maxWidth: maxChars * FONT,
    maxLines: 1,
    measure: text => estimateTextWidth(text, FONT),
    gap: () => 0,
  });
}

const text = (pages: ReturnType<typeof layout>) => pages.map(p => p.lines.map(l => l.map(w => w.text).join('')).join('/'));

describe('layoutPhrases', () => {
  it('cuts a line where the narration pauses, not where the width runs out', () => {
    const pages = layout(['我要', '活捉', '韩信，', '让', '天下', '都', '知道', '我', '陈余', '的', '威名。']);
    expect(text(pages)).toEqual(['我要活捉韩信', '让天下都知道我陈余的威名']);
  });

  it('starts every sentence on a new page, but lets a very short one share', () => {
    expect(text(layout(['我', '号称', '二十万。', '韩信', '号称', '三万。']))).toEqual(['我号称二十万', '韩信号称三万']);
    expect(text(layout(['打——！', '一万', '汉军', '出了', '谷口。']))).toEqual(['打——！一万汉军出了谷口']);
  });

  it('keeps ！ and ？ at the end of a line and drops ，。', () => {
    expect(text(layout(['这', '不是', '送', '大礼', '吗？', '我', '来了，', '你', '跑', '吧。']))).toEqual(['这不是送大礼吗？', '我来了，你跑吧']);
  });

  it('holds a page through a short pause only', () => {
    const short = layout(['出口', '就', '一个，', 300, '口外', '就是', '赵国', '的', '地盘', '和', '城池。'], 8);
    expect(text(short)[0]).toBe('出口就一个');
    expect(short[0].endTime).toBeCloseTo(short[1].startTime - 0.001);
    const long = layout(['出口', '就', '一个。', 1500, '口外', '就是', '赵国。']);
    expect(long[0].endTime).toBeCloseTo(0.9);
  });
});
