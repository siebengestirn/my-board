/**
 * @fileoverview Inverted-index search over the note collection.
 *
 * Design:
 *
 * - One posting map: token → (note id → precomputed field-weighted score).
 *   Field weights favor title (10) > labels (8) > checklist (5) >
 *   attachment names (4) > body text (3), with term-frequency saturation
 *   (`1 + ln(1 + count)`, count capped) so a word repeated 50 times in a
 *   body does not outrank a title hit.
 * - The vocabulary is kept as a sorted array, so prefix queries
 *   ("shop" → shopping, shops, shopify) are a binary search plus a short
 *   range scan instead of a full dictionary walk.
 * - Typo tolerance: terms of 4+ characters also match near neighbors
 *   within edit distance 1–2, restricted to same-length±2 buckets.
 * - Multiple terms use AND semantics (Google Keep behavior), phrases in
 *   double quotes add a substring bonus, and remaining ties break by
 *   recency (`updatedAt`).
 *
 * Maintenance is incremental: the plugin re-indexes only notes whose
 * `updatedAt` changed (the same signal the file store uses to skip
 * unchanged writes), so per-keystroke searches hit only posting lists.
 */

import type { Note } from './types';

/** A search query: free-text tokens plus quoted phrases. */
export interface SearchQuery {
  tokens: string[];
  phrases: string[];
}

const FIELD_WEIGHTS = {
  title: 10,
  labels: 8,
  checklist: 5,
  attachments: 4,
  text: 3,
} as const;

const MAX_TERM_COUNT = 8;

interface Posting {
  title: number;
  labels: number;
  checklist: number;
  attachments: number;
  text: number;
}

/** Split any script's text into lowercase word/number tokens. Marks (\\p{M}) stay attached so
 * Devanagari and other combining scripts tokenize as words.
 */
export function tokenizeWords(text: string): string[] {
  if (!text) return [];
  const lowered = text.normalize('NFC').toLocaleLowerCase();
  return lowered.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’ʼ][\p{L}\p{M}\p{N}]+)*/gu) ?? [];
}

/** Double-quoted spans of the raw query, lowercased, for phrase bonuses. */
export function extractPhrases(rawQuery: string): string[] {
  const phrases: string[] = [];
  const re = /"([^"]{2,})"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawQuery)) !== null) {
    phrases.push(match[1].trim().toLocaleLowerCase());
  }
  return phrases;
}

/** Levenshtein distance with an early-exit cap (returns > cap if exceeded). */
export function editDistanceWithin(a: string, b: string, cap: number): number {
  if (a === b) return 0;
  // Trimming the common prefix/suffix leaves the distance unchanged and
  // shrinks the DP table for near-identical strings.
  let start = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (start < aEnd && start < bEnd && a[start] === b[start]) start += 1;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }
  if (start > 0 || aEnd < a.length || bEnd < b.length) {
    return editDistanceWithin(a.slice(start, aEnd), b.slice(start, bEnd), cap);
  }
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (longer.length - shorter.length > cap) return cap + 1;
  let previous: number[] = Array.from({ length: shorter.length + 1 }, (_, i) => i);
  let current: number[] = new Array<number>(shorter.length + 1);
  for (let j = 1; j <= longer.length; j += 1) {
    current[0] = j;
    let rowMin = current[0];
    for (let i = 1; i <= shorter.length; i += 1) {
      const cost = shorter[i - 1] === longer[j - 1] ? 0 : 1;
      current[i] = Math.min(previous[i] + 1, current[i - 1] + 1, previous[i - 1] + cost);
      if (current[i] < rowMin) rowMin = current[i];
    }
    if (rowMin > cap) return cap + 1;
    [previous, current] = [current, previous];
  }
  return previous[shorter.length];
}

/** Inverted index over the note collection with field-weighted posting scores. */
export class SearchIndex {
  private postings = new Map<string, Map<string, Posting>>();
  private noteTokens = new Map<string, Set<string>>();
  private vocab: string[] = [];
  private vocabByLength = new Map<number, string[]>();
  // Symmetric-delete candidates avoid scanning every vocabulary token for
  // each typo-tolerant query. Exact edit distance is still verified below.
  private vocabDeleteIndex = new Map<string, string[]>();
  private vocabDirty = true;
  private fuzzyIndexDirty = true;
  private indexedNotes = 0;

  get noteCount(): number {
    return this.indexedNotes;
  }

  get tokenCount(): number {
    return this.postings.size;
  }

  rebuild(notes: Note[]): void {
    this.postings.clear();
    this.noteTokens.clear();
    for (const note of notes) this.setNote(note);
    this.indexedNotes = notes.length;
    this.vocabDirty = true;
    this.fuzzyIndexDirty = true;
  }

  /** Insert or replace one note (full rebuild and incremental sync). */
  setNote(note: Note): void {
    this.removeById(note.id);
    const fields = new Map<string, Posting>();
    const add = (text: string, field: keyof Posting) => {
      for (const token of tokenizeWords(text)) {
        let posting = fields.get(token);
        if (!posting) {
          posting = { title: 0, labels: 0, checklist: 0, attachments: 0, text: 0 };
          fields.set(token, posting);
        }
        posting[field] += 1;
      }
    };
    add(note.title, 'title');
    add(note.labels.join(' '), 'labels');
    add(note.checklist.map((item) => item.text).join(' '), 'checklist');
    add(note.attachments.map((item) => item.name).join(' '), 'attachments');
    add(note.text, 'text');

    const tokens = new Set<string>();
    for (const [token, counts] of fields) {
      const weighted: Posting = {
        title: saturate(counts.title) * FIELD_WEIGHTS.title,
        labels: saturate(counts.labels) * FIELD_WEIGHTS.labels,
        checklist: saturate(counts.checklist) * FIELD_WEIGHTS.checklist,
        attachments: saturate(counts.attachments) * FIELD_WEIGHTS.attachments,
        text: saturate(counts.text) * FIELD_WEIGHTS.text,
      };
      let byNote = this.postings.get(token);
      if (!byNote) {
        byNote = new Map();
        this.postings.set(token, byNote);
      }
      byNote.set(note.id, weighted);
      tokens.add(token);
    }
    this.noteTokens.set(note.id, tokens);
    this.vocabDirty = true;
    this.fuzzyIndexDirty = true;
  }

  removeById(noteId: string): void {
    const tokens = this.noteTokens.get(noteId);
    if (!tokens) return;
    for (const token of tokens) {
      const byNote = this.postings.get(token);
      if (!byNote) continue;
      byNote.delete(noteId);
      if (!byNote.size) this.postings.delete(token);
    }
    this.noteTokens.delete(noteId);
    this.vocabDirty = true;
    this.fuzzyIndexDirty = true;
  }

  /**
   * Rank `candidates` against the query. Returns a new array ordered by
   * relevance (score, then most recently updated). With no free-text
   * terms the candidates come back in their incoming order.
   */
  search(
    candidates: Note[],
    query: SearchQuery,
    _lookup?: (id: string) => Note | undefined,
  ): Note[] {
    const terms = [...new Set(query.tokens.flatMap((token) => tokenizeWords(token)))];
    const phrases = query.phrases.filter((phrase) => phrase.length >= 2);
    if (!terms.length && !phrases.length) return candidates;

    this.ensureVocab();
    const termScores = terms.map((term) => this.scoresForTerm(term));
    if (termScores.some((scores) => !scores.size)) return [];
    // Intersect from the rarest term first. This avoids walking a broad
    // posting map repeatedly when a query contains one selective term.
    termScores.sort((a, b) => a.size - b.size);

    let scores: Map<string, number>;
    if (termScores.length) {
      scores = termScores[0];
      for (let index = 1; index < termScores.length; index += 1) {
        const extraScores = termScores[index];
        for (const [id, total] of scores) {
          const extra = extraScores.get(id);
          if (extra === undefined) scores.delete(id);
          else scores.set(id, total + extra);
        }
        if (!scores.size) return [];
      }
    } else {
      scores = new Map(candidates.map((note) => [note.id, 0]));
    }

    if (phrases.length) {
      for (const note of candidates) {
        const score = scores.get(note.id);
        if (score === undefined) continue;
        const title = note.title.toLocaleLowerCase();
        let nextScore = score;
        for (const phrase of phrases) {
          if (title.includes(phrase)) {
            nextScore += 22;
            continue;
          }
          const labels = note.labels.join(' ').toLocaleLowerCase();
          if (labels.includes(phrase) || note.text.toLocaleLowerCase().includes(phrase)) {
            nextScore += 14;
          }
        }
        if (nextScore !== score) scores.set(note.id, nextScore);
      }
    }

    // Candidates already carry the canonical note objects. Scanning this
    // list avoids an additional allowed-id Set plus id->note lookup/map pass.
    const ranked: Array<{ note: Note; score: number }> = [];
    for (const note of candidates) {
      const score = scores.get(note.id);
      if (score !== undefined) ranked.push({ note, score });
    }
    ranked.sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt);
    return ranked.map((entry) => entry.note);
  }

  /** Scores for one term: exact + prefix + (for longer terms) fuzzy. */
  private scoresForTerm(term: string): Map<string, number> {
    const scores = new Map<string, number>();
    const offer = (token: string, factor: number) => {
      const byNote = this.postings.get(token);
      if (!byNote) return;
      for (const [id, posting] of byNote) {
        const value =
          (posting.title +
            posting.labels +
            posting.checklist +
            posting.attachments +
            posting.text) *
          factor;
        const existing = scores.get(id);
        if (existing === undefined || value > existing) scores.set(id, value);
      }
    };

    const exact = this.postings.get(term);
    if (exact) offer(term, 1);

    if (term.length >= 3) {
      const start = lowerBound(this.vocab, term);
      for (let i = start; i < this.vocab.length; i += 1) {
        const token = this.vocab[i];
        if (!token.startsWith(term)) break;
        if (token !== term) offer(token, 0.55);
      }
    }

    if (term.length >= 4) {
      const cap = term.length <= 5 ? 1 : 2;
      this.ensureFuzzyIndex();
      const candidates = new Set<string>();
      for (const key of deletionKeys(term, cap)) {
        for (const token of this.vocabDeleteIndex.get(key) ?? []) {
          if (Math.abs(token.length - term.length) <= cap) candidates.add(token);
        }
      }
      for (const token of candidates) {
        if (token === term || editDistanceWithin(term, token, cap) > cap) continue;
        const byNote = this.postings.get(token);
        if (!byNote) continue;
        for (const [id, posting] of byNote) {
          if (exact?.has(id)) continue; // exact hit already scored higher
          const value =
            (posting.title +
              posting.labels +
              posting.checklist +
              posting.attachments +
              posting.text) *
            0.4;
          const existing = scores.get(id);
          if (existing === undefined || value > existing) scores.set(id, value);
        }
      }
    }
    return scores;
  }

  private ensureVocab(): void {
    if (!this.vocabDirty) return;
    this.vocab = [...this.postings.keys()].sort();
    this.vocabByLength.clear();
    for (const token of this.vocab) {
      const bucket = this.vocabByLength.get(token.length);
      if (bucket) bucket.push(token);
      else this.vocabByLength.set(token.length, [token]);
    }
    this.vocabDirty = false;
    this.fuzzyIndexDirty = true;
  }

  private ensureFuzzyIndex(): void {
    if (!this.fuzzyIndexDirty) return;
    this.vocabDeleteIndex.clear();
    for (const token of this.vocab) {
      if (token.length < 3) continue;
      for (const key of deletionKeys(token, 2)) {
        let bucket = this.vocabDeleteIndex.get(key);
        if (!bucket) {
          bucket = [];
          this.vocabDeleteIndex.set(key, bucket);
        }
        bucket.push(token);
      }
    }
    this.fuzzyIndexDirty = false;
  }
}

/** All unique strings reachable by deleting up to `maxDepth` UTF-16 code units. */
function deletionKeys(value: string, maxDepth: number): string[] {
  const seen = new Set<string>([value]);
  let frontier = [value];
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const next: string[] = [];
    for (const item of frontier) {
      for (let index = 0; index < item.length; index += 1) {
        const shortened = item.slice(0, index) + item.slice(index + 1);
        if (seen.has(shortened)) continue;
        seen.add(shortened);
        next.push(shortened);
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return [...seen];
}

function saturate(count: number): number {
  return count <= 0 ? 0 : 1 + Math.log1p(Math.min(count, MAX_TERM_COUNT));
}

/** First index whose element is >= value (classic binary search). */
function lowerBound(sorted: string[], value: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
