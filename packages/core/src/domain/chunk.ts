/**
 * Cutting a page's prose into passages that can be quoted and checked.
 *
 * Two rules shape every decision here. A passage must be *addressable* — a verbatim
 * slice of the document text at a known offset — and it must be *whole*: a reader
 * checking a quote should be reading sentences, not the middle of one. So the
 * text is split into sentences first, and chunks are built out of consecutive
 * sentences. Nothing is ever truncated to fit a length.
 *
 * The policy is a range, not a target: a chunk is emitted only when it is at
 * least `minLength` and never longer than `maxLength`. Paragraph ends are the
 * preferred place to flush, because a paragraph is the unit an author chose; the
 * range only forces a flush when a paragraph is too long to be one passage.
 */

export interface ChunkPolicy {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly maxPassages?: number;
}

/** 200 characters is a claim's worth of prose; 800 is about a paragraph; three passages is a page's share. */
export const CHUNK_DEFAULTS: Required<ChunkPolicy> = {
  minLength: 200,
  maxLength: 800,
  maxPassages: 3,
};

/** One paragraph of the document text, and the offset it starts at. */
export interface TextBlock {
  readonly offset: number;
  readonly text: string;
}

/** A passage as extracted: the quote, and where it sits in the document text. */
export interface TextSpan {
  readonly offset: number;
  readonly quote: string;
}

/**
 * The document text together with the blocks it was built from. One value, not
 * two, because the offsets in `blocks` are only meaningful in *that* `text`:
 * handing them around separately invites a pair that never met.
 */
export interface ComposedText {
  readonly text: string;
  readonly blocks: readonly TextBlock[];
}

/** Sentence-final punctuation that ends a sentence wherever it appears. */
const CJK_TERMINATORS = new Set(["。", "！", "？", "；", "…", "．"]);

/** Latin terminators, which only end a sentence when whitespace or the text does. */
const ASCII_TERMINATORS = new Set([".", "!", "?", ";"]);

/** Punctuation that belongs to the sentence it follows rather than to the next one. */
const CLOSERS = new Set(["”", "’", "\"", "'", "）", ")", "」", "】", "》", "]"]);

const WHITESPACE = /\s/u;
const ANY_WHITESPACE = /\s+/gu;

function normalizeBlock(raw: string): string {
  return raw.replace(ANY_WHITESPACE, " ").trim();
}

/**
 * The document text and the blocks inside it. Blocks are separated by a blank
 * line, which is what makes a paragraph end findable again later without
 * keeping the HTML around.
 */
export function composeBlocks(raw: readonly string[]): ComposedText {
  const texts = raw.map(normalizeBlock).filter((text) => text !== "");
  const blocks: TextBlock[] = [];
  let offset = 0;

  for (const text of texts) {
    blocks.push({ offset, text });
    offset += text.length + 2;
  }

  return { text: texts.join("\n\n"), blocks };
}

function pushSentence(spans: TextSpan[], text: string, from: number, to: number, base: number): void {
  let start = from;
  let end = to;

  while (start < end && WHITESPACE.test(text.charAt(start))) {
    start += 1;
  }
  while (end > start && WHITESPACE.test(text.charAt(end - 1))) {
    end -= 1;
  }

  if (end > start) {
    spans.push({ offset: base + start, quote: text.slice(start, end) });
  }
}

/**
 * The sentences of one block, with absolute offsets. Latin punctuation only ends
 * a sentence when something separates it from the next word — otherwise "Node
 * 22.5.0" and "example.com" would each be three sentences.
 */
function sentencesOf(block: TextBlock): readonly TextSpan[] {
  const text = block.text;
  const spans: TextSpan[] = [];
  let start = 0;
  let index = 0;

  while (index < text.length) {
    const character = text.charAt(index);
    let end = -1;

    if (CJK_TERMINATORS.has(character)) {
      end = index + 1;
    } else if (ASCII_TERMINATORS.has(character)) {
      const next = index + 1 === text.length ? "" : text.charAt(index + 1);

      if (next === "" || WHITESPACE.test(next)) {
        end = index + 1;
      }
    }

    if (end === -1) {
      index += 1;
      continue;
    }

    while (end < text.length && CLOSERS.has(text.charAt(end))) {
      end += 1;
    }

    pushSentence(spans, text, start, end, block.offset);
    start = end;
    index = end;
  }

  pushSentence(spans, text, start, text.length, block.offset);

  return spans;
}

/**
 * The passages of a page: consecutive sentences, between `minLength` and
 * `maxLength` characters, deduplicated, in reading order, at most
 * `maxPassages` of them.
 *
 * A sentence longer than `maxLength` is skipped rather than cut: there is no way
 * to quote part of it without quoting half a sentence, and a passage that lies
 * about where it starts is worse than a missing one.
 */
export function chunkBlocks(composed: ComposedText, policy: ChunkPolicy = {}): readonly TextSpan[] {
  const { text, blocks } = composed;
  const minLength = policy.minLength ?? CHUNK_DEFAULTS.minLength;
  const maxLength = policy.maxLength ?? CHUNK_DEFAULTS.maxLength;
  const maxPassages = policy.maxPassages ?? CHUNK_DEFAULTS.maxPassages;

  const spans: TextSpan[] = [];
  const seen = new Set<string>();
  let start = -1;
  let end = -1;

  const emit = (): void => {
    if (start >= 0 && end - start >= minLength && end - start <= maxLength) {
      const quote = text.slice(start, end);

      if (!seen.has(quote)) {
        seen.add(quote);
        spans.push({ offset: start, quote });
      }
    }

    start = -1;
    end = -1;
  };

  for (const block of blocks) {
    const sentences = sentencesOf(block);

    for (const [position, sentence] of sentences.entries()) {
      const length = sentence.quote.length;

      if (length > maxLength) {
        emit();
        continue;
      }

      if (start < 0) {
        start = sentence.offset;
        end = sentence.offset + length;
      } else if (sentence.offset + length - start <= maxLength) {
        end = sentence.offset + length;
      } else {
        emit();
        start = sentence.offset;
        end = sentence.offset + length;
      }

      // A paragraph end is the natural place to stop, once there is enough.
      if (position === sentences.length - 1 && end - start >= minLength) {
        emit();
      }

      if (spans.length === maxPassages) {
        return spans;
      }
    }
  }

  emit();

  return spans;
}
