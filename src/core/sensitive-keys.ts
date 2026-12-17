/**
 * Single source of truth for sensitive config and trace key matching.
 *
 * Used by experience leaf redaction (src/core/experience/redact.ts) and staged for
 * src/commands/config.ts re-export in PR 1c so CLI config masking and observable-
 * experience scrubbing stay aligned without core -> commands layering violations.
 */

const SECRET_WORD = /^(key|secret|token|password|pwd|passwd|auth)$/;
const SECRET_WORD_8920 = /^(keys|secrets|tokens|passwords|credentials?|authorization|passphrases?|apikeys?)$/;
const COUNT_WORDS = new Set([
  'max', 'min', 'budget', 'limit', 'avg', 'total', 'count', 'num',
  'input', 'output', 'prompt', 'context', 'completion', 'reasoning', 'per',
]);

const BENIGN_TRACE_KEYS = new Set([
  'sessionkey',
  'session_key',
  'dedup_key',
  'dedupkey',
  'token_count',
  'tokencount',
  'token_type',
  'tokentype',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'max_tokens',
  'budget_tokens',
  'key_name',
  'sort_key',
  'partition_key',
  'primary_key',
  'foreign_key',
]);

const TRACE_SENSITIVE_WORD = /^(secret|secrets|token|tokens|password|passwords|pwd|passwd|passphrase|passphrases|authorization|bearer|cookie|cookies|credential|credentials|apikey|apikeys|pin|otp|totp|jwt|private_key|recovery_key)$/;

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[._-]+/)
    .filter(Boolean);
}

export function isSensitiveConfigKey(key: string): boolean {
  const words = splitKeyWords(key);
  return words.some(
    (word, i) =>
      SECRET_WORD.test(word) ||
      (SECRET_WORD_8920.test(word) && !words.slice(0, i).some((w) => COUNT_WORDS.has(w))),
  );
}

export function isSensitiveTraceKey(key: string): boolean {
  const normalized = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/-/g, '_');
  if (BENIGN_TRACE_KEYS.has(normalized)) return false;
  if (isSensitiveConfigKey(key)) return true;
  const words = splitKeyWords(key);
  return words.some((word, i) => {
    if (TRACE_SENSITIVE_WORD.test(word)) {
      if ((word === 'token' || word === 'tokens') && words.slice(0, i).some((w) => COUNT_WORDS.has(w))) {
        return false;
      }
      return true;
    }
    return false;
  });
}
