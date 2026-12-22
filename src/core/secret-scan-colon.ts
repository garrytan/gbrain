/**
 * secret-scan-colon.ts: credential values that carry a `:` (#13182), which the
 * `bearer` and unquoted `high_entropy_assignment` value classes stop at.
 * secret-scan.ts compiles these shapes; nothing else imports this module.
 *
 * - `telegram_bot_token`: `<bot id>:<35 characters>`, the first of them `A`,
 *   with a hard right edge. The left edge also accepts `bot` (the Bot API puts
 *   the token right after it: `/bot<token>/getMe`), and the colon may be
 *   percent-encoded. A body made only of words (an identifier or a slug after a
 *   line number) and an AWS ARN's resource name are not tokens.
 * - `bearer`: `Bearer <id>:<secret>`, claimed whole. Compiled before the plain
 *   rule, which claimed nothing when the id was under 20 characters and only
 *   the id when it was longer. A sentence's full stop stays outside, so a bare
 *   copy of the value still scrubs as its echo.
 * - `high_entropy_assignment`: an unquoted `KEY=<id>:<secret>`, claimed whole
 *   for the same reason. The id must be 5+ characters with a digit and the
 *   value exactly two parts, so timestamps, `host:port`, URLs, URNs, digests
 *   and cache keys stay intact.
 *
 * Every quantifier is bounded, so each start does constant work.
 */

/** The gbrain version that added `telegram_bot_token`. */
export const TELEGRAM_SINCE = '0.60.882.0';

const BODY_CHARS = 35;
const TELEGRAM_VALUE = `([0-9]{5,16}(?::|%3[Aa])A[A-Za-z0-9_-]{${BODY_CHARS - 1}}(?![A-Za-z0-9_-]))`;
const TELEGRAM_HEAD = '(?:bot)?(?=[0-9]{5})(?<!\\barn:[A-Za-z0-9:-]{1,64})';
const TELEGRAM_PRECHECK_RE = /[0-9](?::|%3[Aa])A/;
const BEARER_ATOM = '(?:[A-Za-z0-9._~+/=-]|\\\\/)';
const BEARER_VALUE = `[Bb](?:earer|EARER)\\s+)(${BEARER_ATOM}{1,512}(?::${BEARER_ATOM}{1,2048}){1,4}(?<!\\.))`;

/** One dictionary-like piece: a word, CamelCase words, capitals or a number, with trailing digits. */
const WORD_RE = /^(?:[A-Z]?[a-z]+(?:[A-Z][a-z]+)*|[A-Z]+)?[0-9]{0,8}$/;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** What follows the colon of a `host:port/path`, a `scheme://` or a `key:<ISO time>`. */
const REFERENCE_RE = /^(?:[0-9]{2,5}\/|\/\/|[0-9]{4}-?[0-9]{2}-?[0-9]{2}T[0-9])/;
const DIGEST_NAME_RE = /^(?:sha|md|blake)[0-9]/i;
const MIN_SECRET_CHARS = 16;
const MIN_DISTINCT_CHARS = 8;

const isWords = (s: string): boolean => s.split(/[-_./~+=]+/).every((piece) => WORD_RE.test(piece));

function telegramBodyIsRandom(value: string): boolean {
  const body = value.slice(-BODY_CHARS);
  return /[a-z]/.test(body) && !isWords(body);
}

/** A machine-minted secret: long, with a letter, a digit and enough distinct characters, and not words, a reference or a UUID. */
function isSecretPart(part: string): boolean {
  return part.length >= MIN_SECRET_CHARS && /[A-Za-z]/.test(part) && /[0-9]/.test(part)
    && new Set(part).size >= MIN_DISTINCT_CHARS && !REFERENCE_RE.test(part) && !UUID_RE.test(part) && !isWords(part);
}

function bearerColonValueIsCredential(value: string): boolean {
  return value.length >= 20 && value.split(':').slice(1).some(isSecretPart);
}

/** Group 1 = the assignment key, group 2 = `<id>:<secret>`; `key` is `assignmentKey(boundary)`. */
export const assignmentColonSource = (key: string) =>
  `(${key}(?<!%3[AaDd]))([A-Za-z0-9_.~-]{5,512}:[A-Za-z0-9+/_=.~!#$%*@^-]{15,2047}[A-Za-z0-9+/_=#$%*@^~-])` +
  '(?![.!]{0,8}[A-Za-z0-9+/_=#$%*@^~-]|:\\S)';

/** `<id>:<secret>` where the id has a digit and is not a digest name. */
function assignmentColonValueIsCredential(value: string): boolean {
  const colon = value.indexOf(':');
  const id = value.slice(0, colon);
  return /[0-9]/.test(id) && !DIGEST_NAME_RE.test(id) && isSecretPart(value.slice(colon + 1));
}

/** The gates secret-scan.ts compiles `assignmentColonSource` with. */
export const ASSIGNMENT_COLON_GATES = { precheck: (line: string) => line.includes(':'), validate: assignmentColonValueIsCredential };

/** The core rules, in the shape of secret-scan.ts's `CorePattern`. */
export function colonCredentialPatterns(escapeBoundary: string) {
  return [
    {
      name: 'telegram_bot_token',
      prebuilt: true,
      source: `((?:^|[^A-Za-z0-9_])${TELEGRAM_HEAD})${TELEGRAM_VALUE}`,
      escaped: `(${escapeBoundary}${TELEGRAM_HEAD})${TELEGRAM_VALUE}`,
      precheck: (line: string) => TELEGRAM_PRECHECK_RE.test(line),
      validate: telegramBodyIsRandom,
      since: TELEGRAM_SINCE,
    },
    {
      name: 'bearer',
      prebuilt: true,
      source: `((?:^|[^A-Za-z0-9_])${BEARER_VALUE}`,
      escaped: `(${escapeBoundary}${BEARER_VALUE}`,
      precheck: (line: string) => line.includes(':') && (line.includes('earer') || line.includes('EARER')),
      validate: bearerColonValueIsCredential,
    },
  ];
}
