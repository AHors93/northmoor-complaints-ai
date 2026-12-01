/** Common English words that carry no meaning for matching a question to a policy. */
const STOPWORDS = new Set(
  `a about after all also am an and any are as at be been before being but by can could did do
  does doing done for from get got had has have he her here his how i if in into is it its just
  many may me might more most much must my no not now of off on or our ours over shall she should
  so some than that the their them then there these they this those to too us very was we were
  what when where which while who whom why will with would you your`.split(/\s+/),
);

/** Lower-cases, drops stopwords and strips a few common English endings, so "fees" matches "fee". */
export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((t) => !STOPWORDS.has(t))
    .map((t) => (t.length > 3 ? t.replace(/(?:ing|ed|s)$/, '') : t))
    .map((t) => (t.length > 3 ? t.replace(/e$/, '') : t));
}

/** The share of the question's distinct terms that appear in the text, from 0 to 1. */
export function termCoverage(question: string, text: string): number {
  const asked = new Set(tokens(question));
  if (asked.size === 0) return 0;
  const present = new Set(tokens(text));
  return [...asked].filter((t) => present.has(t)).length / asked.size;
}
