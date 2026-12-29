/**
 * What an any-word row's vote weighs beside a healthy vector arm, 0..1 (keyword-or-rarity.ts). A symbol, so it stays
 * inside a search and never reaches a caller: it rests on counts over the whole brain.
 */
export const WORD_VOTE: unique symbol = Symbol('gbrain.word_vote');
