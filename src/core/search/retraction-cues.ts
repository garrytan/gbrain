/**
 * Cues that withdraw what was said, so they correct without stating a new figure.
 * Lives in a zero-import leaf module so `saved-facts-match.ts` and `fact-relevance.ts`
 * can both reference it without a circular-import TDZ crash (GST-5272).
 */
export const RETRACTION = String.raw`retract(s|ed|ing|ion)?|disregard|scratch that|i misspoke|i was wrong|not what (i|we) (posted|said|wrote)|ignore (the|my|that|what)`;
