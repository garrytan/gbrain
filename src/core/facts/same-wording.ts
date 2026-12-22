/**
 * #13216, #13167: whether two claims say the same thing in the same words. An embedding puts "leaves before breakfast"
 * and "leaves after breakfast" as close together as two rewordings, in every language, so closeness alone never proves
 * that a fact is already saved: a merge drops one of the two for good. Two changes still count as the same words: "the"
 * left out, and an opening phrase of a one-clause English claim moved to its end ("On Monday Alice swims" / "Alice swims
 * on Monday"). Anything else keeps both facts, without having to guess the language.
 */
const EDGE_PUNCTUATION = /^[\s"'“”‘’«»„‚(\[{「『【《〈¿¡]+|[\s"'“”‘’«»„‚)\]}」』】》〉.,;:!…。、]+$/gu;
const OPENERS = new Set(['in', 'on', 'at', 'every', 'each', 'since', 'until', 'till', 'after', 'before', 'because', 'during', 'between', 'by', 'for', 'from', 'to', 'with', 'when', 'while', 'starting', 'as', 'next', 'last', 'tomorrow', 'yesterday', 'today']);
/** A word that gives the rest of the claim a second verb, so the phrase may belong to either: "In March Alice said Bob quit" / "Alice said Bob quit in March". */
const SECOND_VERB = new Set(('that who whom whose which where when while if because since until before after and or but then '
  + 'said says say told tells thinks thought believes believed knows knew heard hears hopes hoped claims claimed announced announces confirmed confirms reported reports wrote writes '
  + 'mentioned mentions promised promises agreed agrees decided decides learned learns saw sees found finds noted notes expects expected suggested suggests recommended recommends '
  + 'plans planned wants wanted intends intended asked asks offered offers refused refuses tried tries invited invites ordered orders allowed allows scheduled schedules needs needed forgot remembered reminded').split(' '));

function words(claim: string): string[] {
  return claim.normalize('NFKC').toLowerCase().split(/\s+/u).map(word => word.replace(EDGE_PUNCTUATION, '').replace(/’/g, "'")).filter(word => word && word !== 'the');
}

function openerMoved(from: readonly string[], to: string): boolean {
  return OPENERS.has(from[0]!) && from.some((_, i) => i > 0 && [...from.slice(i), ...from.slice(0, i)].join(' ') === to
    && !from.slice(i).some(word => SECOND_VERB.has(word)));
}

export function sameWording(a: string, b: string): boolean {
  const left = words(a), right = words(b);
  if (left.length === 0 || left.length !== right.length) return false;
  const l = left.join(' '), r = right.join(' ');
  return l === r || openerMoved(left, r) || openerMoved(right, l);
}
