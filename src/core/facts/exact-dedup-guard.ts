/**
 * Tells apart two claims that share a fact fingerprint but mean different things.
 *
 * `gbrain_fact_fingerprint` folds case and drops punctuation such as `-`, `<`, `>`, `=` and `/`, so `-5ms` and `5ms`,
 * `retries > 0` and `retries < 0`, and `src/App/Config.ts` and `src/app/config.ts` collide. Every write and read that
 * treats one fingerprint as one claim asks this guard first. Capitals count only inside a path or a code symbol: `TEA`
 * and `tea`, `LinkedIn` and `Linkedin`, or `GPT-4` and `gpt-4` are one claim written two ways.
 */
import { evaluateStructuralDiscriminator, type DedupVetoMode, type DedupVetoResult } from './idf-veto.ts';

/** `src/App/Config.ts`, `/etc/App`, `C:\App`, `https://host/A`, `My_Table`, `Std::Map`; not `TCP/IP` or `iOS/Android`. */
const CASE_SENSITIVE_TOKEN_RE = /[_\\]|::|:\/\/|^[~.]*\/|\/.*[./]/;

function caseSensitiveTokens(claim: string): string[] {
  return claim.normalize('NFKC').split(/\s+/u).map(t => t.replace(/^[([{"'‘“«]+|[.,;:!?)\]}"'’”»]+$/gu, '')).filter(t => CASE_SENSITIVE_TOKEN_RE.test(t));
}

/** The tokens on which two same-fingerprint claims differ in meaning, or a result with `vetoed: false`. */
function fingerprintCollision(a: string, b: string): DedupVetoResult {
  const symbols = evaluateStructuralDiscriminator(a, b);
  if (symbols.reason === 'symbol') return symbols;
  const [tokensA, tokensB] = [caseSensitiveTokens(a), caseSensitiveTokens(b)];
  const tokens = tokensA.filter(t => !tokensB.includes(t) && tokensB.some(o => o.toLowerCase() === t.toLowerCase()));
  return tokens.length ? { vetoed: true, reason: 'structural', tokens } : { vetoed: false, reason: null, tokens: [] };
}

/** True when two claims with one fingerprint are the same claim. `facts.dedup_veto` 'off' accepts every pair; 'shadow' only reports. */
export function isSafeExactDuplicateMatch(a: string, b: string, opts: { vetoMode?: DedupVetoMode; onVeto?: (result: DedupVetoResult) => void } = {}): boolean {
  const mode = opts.vetoMode ?? 'on';
  if (mode === 'off') return true;
  const collision = fingerprintCollision(a, b);
  if (!collision.vetoed) return true;
  opts.onVeto?.(collision);
  return mode !== 'on';
}
