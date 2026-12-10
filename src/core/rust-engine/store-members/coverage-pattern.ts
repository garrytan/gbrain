import { refuseMember } from './common.ts';

const HEAD = '(^|[^[:alnum:]])';
const TAIL = '([^[:alnum:]]|$)';
const WORD = /^[\p{L}\p{N}'-]+$/u;

export function coveragePatternWord(member: string, pattern: string): string {
  const word = pattern.startsWith(HEAD) && pattern.endsWith(TAIL) ? pattern.slice(HEAD.length, pattern.length - TAIL.length) : '';
  if (!WORD.test(word)) refuseMember(member, 'a relevance pattern that is not one whole-word match');
  return word;
}
