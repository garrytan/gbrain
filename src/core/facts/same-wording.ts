/**
 * #13216, #13167: whether two claims say the same thing in the same words. An embedding puts "leaves before breakfast"
 * and "leaves after breakfast" as close together as two rewordings, in every language, so closeness alone never proves
 * that a fact is already saved: a merge drops one of the two for good. Only case, spacing and the punctuation around a
 * word may differ. No smaller change is safe: "is in the red" is not "is in red", and "On Monday Alice denied leaving"
 * is not "Alice denied leaving on Monday".
 */
const EDGE_PUNCTUATION = /^[\s"'“”‘’«»„‚(\[{「『【《〈¿¡]+|[\s"'“”‘’«»„‚)\]}」』】》〉.,;:!…。、]+$/gu;

const words = (claim: string): string =>
  claim.normalize('NFKC').toLowerCase().split(/\s+/u).map(word => word.replace(EDGE_PUNCTUATION, '').replace(/’/g, "'")).filter(Boolean).join(' ');

export function sameWording(a: string, b: string): boolean {
  const left = words(a);
  return left !== '' && left === words(b);
}
