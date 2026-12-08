// One pass that replaces every needle of a text with its own replacement.
//
// The ranges the needles cover are merged, so a shorter secret that sits
// inside a longer form of another one can never break the match of the longer
// one, and nothing a replacement changed can hide another match. Every needle
// must be a text that is not empty.

/**
 * Replaces every needle of `text` with its replacement, in one pass.
 *
 * A range that overlaps one already covered takes the replacement of that one
 * and extends it: one secret shows as one replacement, however many needles
 * cover it.
 *
 * @param {string} text
 * @param {Array<[string, string]>} needles pairs of a needle and what replaces it
 * @returns {string}
 */
export function replaceNeedles(text, needles) {
  const ranges = [];
  for (const [needle, replacement] of needles) {
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      ranges.push([at, at + needle.length, replacement]);
    }
  }
  ranges.sort((a, b) => (a[0] - b[0]) || (b[1] - a[1]));
  let out = '';
  let cursor = 0;
  for (const [start, end, replacement] of ranges) {
    if (end <= cursor) continue;
    if (start >= cursor) out += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  return out + text.slice(cursor);
}
