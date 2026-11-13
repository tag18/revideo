import type {WordBoundary} from '../types';

// 'phrase' segmentation: one sentence at a time, lines are cut where the narration
// pauses (after ，、；：…) rather than wherever the width runs out, and every sentence
// starts a new page. Widths are measured in the subtitle font, so mixed CJK / Latin text
// fills a line correctly. Pure functions (no scene access) so they can be unit-tested.

/** Closing quotes and brackets that may follow the punctuation ending a word. */
const CLOSERS = `["'”’」』）》\\])]*`;
/** Ends a sentence: the next word starts a new page. */
const SENTENCE_END = new RegExp(`[。！？!?]${CLOSERS}$`);
/** Ends a phrase: the preferred place to cut a line inside a sentence. */
const PHRASE_END = new RegExp(`[，、；：,;:…—]${CLOSERS}$`);
/** Dropped from the end of a line when trimming is on. */
const TRAILING = /[，、；：。,;:.]+$/;

/** Cost of one more line (fewer, fuller pages are preferred). */
const LINE_COST = 1;
/** Cost of cutting a line where the narration does not pause. */
const MID_PHRASE_COST = 2;
/** Weight of the unused width (squared fraction) on lines that end inside a sentence… */
const SLACK_COST = 1.5;
/** …and on a sentence's last line, which is naturally shorter. */
const LAST_LINE_SLACK_COST = 0.5;
/** A single word wider than the line: allowed on its own line, at this cost. */
const OVERFLOW_COST = 10;

export interface PhraseLayoutOptions {
  /** Width limit of a line, px */
  maxWidth: number;
  /** Lines per page */
  maxLines: number;
  /** Width of a piece of text in the subtitle font, px */
  measure: (text: string) => number;
  /** Gap rendered between two neighbouring words, px */
  gap: (previous: string, next: string) => number;
  /** Drop ，、；：。 at the end of each line (default true) */
  trimTrailingPunctuation?: boolean;
  /** A sentence narrower than this fraction of maxWidth shares its page with the next one (default 0.3) */
  minSentenceFraction?: number;
  /** Keep a page up through a pause shorter than this before the next page, s (default 0.8) */
  holdGap?: number;
}

export interface PhrasePage {
  /** Seconds */
  startTime: number;
  /** Seconds */
  endTime: number;
  words: WordBoundary[];
  /** The words of each line; a line's last word may carry trimmed text */
  lines: WordBoundary[][];
}

/** Estimated width when no canvas is available: full-width characters 1 em, others 0.55 em. */
export function estimateTextWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) {
    em += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3000-\u303F]/.test(ch) ? 1 : 0.55;
  }
  return em * fontSize;
}

function trimmed(text: string, trim: boolean): string {
  if (!trim) {
    return text;
  }
  const t = text.replace(TRAILING, '');
  return t.length > 0 ? t : text;
}

/** Splits the words into sentences; very short sentences join the next one (or the one before, at the end). */
function sentences(words: WordBoundary[], minWidth: number, width: (ws: WordBoundary[]) => number): WordBoundary[][] {
  const units: WordBoundary[][] = [];
  let current: WordBoundary[] = [];
  for (const word of words) {
    current.push(word);
    if (SENTENCE_END.test(word.text)) {
      units.push(current);
      current = [];
    }
  }
  if (current.length) {
    units.push(current);
  }
  const joined: WordBoundary[][] = [];
  let carry: WordBoundary[] = [];
  for (const unit of units) {
    const merged = [...carry, ...unit];
    if (width(merged) < minWidth) {
      carry = merged;
    } else {
      joined.push(merged);
      carry = [];
    }
  }
  if (carry.length) {
    if (joined.length) {
      joined[joined.length - 1].push(...carry);
    } else {
      joined.push(carry);
    }
  }
  return joined;
}

/** Cuts one sentence into lines with the least total cost (dynamic programming over word breaks). */
function breakLines(words: WordBoundary[], o: Required<Pick<PhraseLayoutOptions, 'maxWidth' | 'measure' | 'gap'>>, trim: boolean): WordBoundary[][] {
  const n = words.length;
  const widths = words.map(w => o.measure(w.text));
  const trimmedWidths = words.map((w, i) => {
    const t = trimmed(w.text, trim);
    return t === w.text ? widths[i] : o.measure(t);
  });
  const gaps = words.map((w, i) => (i === 0 ? 0 : o.gap(words[i - 1].text, w.text)));
  // prefix[k] = width of words[0..k) including the gaps between them
  const prefix = [0];
  for (let k = 0; k < n; k++) {
    prefix.push(prefix[k] + (k === 0 ? 0 : gaps[k]) + widths[k]);
  }
  const lineWidth = (i: number, j: number) =>
    prefix[j] - prefix[i] - (i > 0 ? gaps[i] : 0) - widths[j - 1] + trimmedWidths[j - 1];

  const best = new Array<number>(n + 1).fill(Infinity);
  const from = new Array<number>(n + 1).fill(-1);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = j - 1; i >= 0; i--) {
      const w = lineWidth(i, j);
      if (w > o.maxWidth && j - i > 1) {
        break;
      }
      const last = j === n;
      const slack = Math.max(0, o.maxWidth - w) / o.maxWidth;
      let cost = LINE_COST + (last ? LAST_LINE_SLACK_COST : SLACK_COST) * slack * slack;
      if (w > o.maxWidth) {
        cost += OVERFLOW_COST;
      }
      if (!last && !PHRASE_END.test(words[j - 1].text) && !SENTENCE_END.test(words[j - 1].text)) {
        cost += MID_PHRASE_COST;
      }
      if (best[i] + cost < best[j]) {
        best[j] = best[i] + cost;
        from[j] = i;
      }
    }
  }
  const lines: WordBoundary[][] = [];
  for (let j = n; j > 0; j = from[j]) {
    lines.unshift(words.slice(from[j], j));
  }
  return lines;
}

/** Lays the narration out as subtitle pages, line by line and sentence by sentence. */
export function layoutPhrases(words: WordBoundary[], options: PhraseLayoutOptions): PhrasePage[] {
  if (!(options.maxWidth > 0) || !(options.maxLines >= 1)) {
    throw new Error(`[Subtitle] phrase layout needs maxWidth > 0 and maxLines ≥ 1 (got ${options.maxWidth}, ${options.maxLines}).`);
  }
  const trim = options.trimTrailingPunctuation ?? true;
  const holdGap = options.holdGap ?? 0.8;
  const width = (ws: WordBoundary[]) =>
    ws.reduce((sum, w, i) => sum + options.measure(w.text) + (i === 0 ? 0 : options.gap(ws[i - 1].text, w.text)), 0);
  const pages: PhrasePage[] = [];
  for (const sentence of sentences(words, options.maxWidth * (options.minSentenceFraction ?? 0.3), width)) {
    const lines = breakLines(sentence, options, trim).map(line => {
      const last = line[line.length - 1];
      const text = trimmed(last.text, trim);
      return text === last.text ? line : [...line.slice(0, -1), {...last, text}];
    });
    for (let k = 0; k < lines.length; k += options.maxLines) {
      const pageLines = lines.slice(k, k + options.maxLines);
      const pageWords = pageLines.flat();
      const first = pageWords[0];
      const end = pageWords[pageWords.length - 1];
      pages.push({
        startTime: first.audioOffset / 1000,
        endTime: (end.audioOffset + end.durationMs) / 1000,
        words: pageWords,
        lines: pageLines,
      });
    }
  }
  // Hold a page through a short pause so the line does not blink off between phrases.
  for (let k = 0; k + 1 < pages.length; k++) {
    const next = pages[k + 1].startTime;
    if (next - pages[k].endTime < holdGap) {
      pages[k].endTime = Math.max(pages[k].endTime, next - 0.001);
    }
  }
  return pages;
}
