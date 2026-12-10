export interface DiffPart {
  text: string;
  kind: 'same' | 'removed' | 'added';
}

/** Above this many tokens per side, skip the word diff (it's O(n·m)). */
export const MAX_DIFF_TOKENS = 1500;

function tokenize(s: string): string[] {
  // Words and the whitespace between them, so joining tokens gives back s.
  return s.match(/\s+|[^\s]+/g) ?? [];
}

/**
 * Word-level diff (longest common subsequence) for showing what changed in
 * long text like `body`. Returns null when the texts are too long to diff
 * quickly; callers then show both values whole.
 */
export function wordDiff(before: string, after: string): DiffPart[] | null {
  const a = tokenize(before);
  const b = tokenize(after);
  if (a.length > MAX_DIFF_TOKENS || b.length > MAX_DIFF_TOKENS) return null;

  // lcs[i][j] = LCS length of a[i:] and b[j:]
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }

  const parts: DiffPart[] = [];
  const push = (text: string, kind: DiffPart['kind']) => {
    const last = parts.at(-1);
    if (last?.kind === kind) last.text += text;
    else parts.push({ text, kind });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push(a[i]!, 'same');
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      push(a[i++]!, 'removed');
    } else {
      push(b[j++]!, 'added');
    }
  }
  while (i < a.length) push(a[i++]!, 'removed');
  while (j < b.length) push(b[j++]!, 'added');
  return parts;
}
