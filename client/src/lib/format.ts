/**
 * The sample data stores line breaks as the two characters "\n". They are
 * kept that way in the database (faithful to the source, DESIGN.md §6) and
 * turned into real line breaks only for display.
 */
export function displayText(s: string): string {
  return s.replace(/\\n/g, '\n');
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? word : pluralWord}`;
}

export const FIELD_LABELS = {
  postId: 'Post ID',
  name: 'Name',
  email: 'Email',
  body: 'Body',
} as const;
