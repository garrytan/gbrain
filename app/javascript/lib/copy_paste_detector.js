/**
 * Detects when applicants paste Garry's example answers (or partial copies)
 * into essay textareas. Uses word trigram containment similarity.
 *
 * Containment = |intersection| / |userTrigrams|
 * Measures what fraction of the user's text appears in the example.
 * Unlike Jaccard (intersection/union), this isn't diluted by long examples —
 * pasting even one sentence from a 70-word example scores ~0.87.
 *
 * Example text is read from data-example-text attributes on essay divs
 * (rendered from Membership::EXAMPLE_ANSWERS — single source of truth).
 */

export const COPY_PASTE_MESSAGE = "I know this is a long form, but everything about this site relies on knowing more about you so we can give you information that you actually care about. Don't just paste the answers. Write what is true for you."
const CONTAINMENT_THRESHOLD = 0.5

/**
 * Normalize text for comparison: lowercase, strip punctuation, collapse whitespace.
 */
export function normalize(text) {
  return text.toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim()
}

/**
 * Build a Set of 3-consecutive-word windows from normalized text.
 * Returns empty Set if fewer than 3 words.
 */
export function wordTrigrams(text) {
  const words = normalize(text).split(' ')
  if (words.length < 3) return new Set()
  const trigrams = new Set()
  for (let i = 0; i <= words.length - 3; i++) {
    trigrams.add(words[i] + ' ' + words[i + 1] + ' ' + words[i + 2])
  }
  return trigrams
}

/**
 * Containment similarity: what fraction of setA's items appear in setB.
 * Returns 0 if setA is empty (guards division by zero).
 */
export function containmentSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0
  let intersection = 0
  for (const item of setA) {
    if (setB.has(item)) intersection++
  }
  return intersection / setA.size
}

/**
 * Check if user text is a copy of the example answer for this essay.
 * Reads example text from data-example-text attribute on the essay div.
 *
 * @param {Element} essayDiv - The [data-evaluatable-step] div element
 * @param {string} userText - The user's essay text
 * @returns {{ blocked: boolean, similarity: number }}
 */
export function detectCopyPaste(essayDiv, userText) {
  const exampleText = essayDiv?.getAttribute('data-example-text')
  if (!exampleText || !userText) return { blocked: false, similarity: 0 }

  const userTrigrams = wordTrigrams(userText)
  const exampleTrigrams = wordTrigrams(exampleText)
  const similarity = containmentSimilarity(userTrigrams, exampleTrigrams)

  return { blocked: similarity >= CONTAINMENT_THRESHOLD, similarity }
}
