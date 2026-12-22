/**
 * secret-scan.ts — pattern-based secret detection for USER workspaces
 * (agent-bootstrap plan: ENG-9 as amended by CX2-15, S3#2, D6).
 *
 * Consumers: `gbrain sources push` (block-before-commit gate), bootstrap
 * verify, and the transcript-corpus writer (redact-in-place via
 * `redactFindings`).
 *
 * TWO SCAN POLICIES EXIST DELIBERATELY [CX2-15]: `.gitleaks.toml` is CI
 * fixture policy for THIS public repo (test/, skills/ are allowlisted there
 * because they hold synthetic fixtures). Importing that allowlist here would
 * blind the runtime scanner to real secrets under a user's personal-repo
 * `skills/` tree. This module therefore ships an EMPTY default allowlist
 * plus a per-workspace override file (`<ws>/.gbrain-scan-allow`, one
 * glob-or-fingerprint per line, `#` comments).
 *
 * Every surface prints the one canonical token `<REDACTED:pattern>` [ENG-9]:
 * finding previews splice the token over every claimed span in the preview
 * window, the corpus writer (`redactFindings`, or `planRedaction` +
 * `applyRedaction` for multi-field documents) splices it over each claimed
 * span and then scrubs bare echoes of the bearer / high-entropy values it
 * claimed (bounded, see there) — neither ever contains the secret value, and
 * this module never returns raw matched values.
 *
 * The generic high-entropy assignment heuristic is OFF by default (opt-in
 * via `ScanOpts.highEntropy`) — named-prefix patterns are precise; the
 * entropy heuristic trades false positives for recall and is a caller
 * decision, not a default.
 */

import { existsSync, readFileSync, statSync } from 'fs';
import { isAbsolute, join, relative } from 'path';
import { createHash } from 'crypto';
import {
  LABELED_CREDENTIAL_PATTERNS,
  ECHO_MIN_CHARS_LABELED,
  LABELED_PRECHECK_RE,
  danglingFor,
  netrcStanzaOpen,
  type DanglingForm,
  labeledEchoEligible,
  labeledValueIsCredential,
  neutralizeRedactionMarkers,
  newTableScanState, tableCredentialCells,
} from './secret-scan-labeled.ts';

// ── Types ───────────────────────────────────────────────────────────────────

export interface SecretFinding {
  /** Pattern name, e.g. 'openai', 'github_token', 'private_key_pem'. */
  pattern: string;
  /** 1-based line number within the scanned text/file. */
  line: number;
  /** Line excerpt with the secret replaced by `<REDACTED:pattern>` — NEVER the value. */
  redactedPreview: string;
  /**
   * `sha256:<first-16-hex>` of the matched value. The allowlist key: paste
   * this line into `<ws>/.gbrain-scan-allow` to accept a specific finding.
   */
  fingerprint: string;
  /** Set by scanFiles: the path the finding came from (as given by the caller). */
  file?: string;
  /**
   * The gbrain version that added or last changed this finding's rule
   * (`patternSince`); absent for rules unchanged since before it was tracked.
   */
  since?: string;
  /**
   * private_key_pem findings whose claim now covers key body after a BEGIN
   * fence with no END in view: the fingerprint the pre-wave scanner reported
   * for the same key (header only). An allowlist entry carrying it no longer
   * matches; a refusal can name the replacement line.
   */
  legacyFingerprint?: string;
}

export interface ScanOpts {
  /**
   * Allowlist entries (globs or `sha256:<hex-prefix>` fingerprints). Default
   * EMPTY [CX2-15] — callers merge in `loadWorkspaceAllowlist(root)`.
   */
  allowlist?: string[];
  /** Workspace root: allowlist path-globs match paths relative to this. */
  workspaceRoot?: string;
  /** scanFiles: each finding a `path:<glob> pattern:<rule>` entry allowed, with that entry and its file. */
  onAllowed?: (hit: AllowedHit & { file: string }) => void;
  /** Opt-in generic high-entropy assignment heuristic. Default false. */
  highEntropy?: boolean;
  /**
   * Opt-in `labeled_credential` detector (secret-scan-labeled.ts): a value
   * after a password / login / credentials label. Transcript pages and the
   * transcript audit only. Default false.
   */
  labeledCredentials?: boolean;
  /**
   * Opt-in transcript-lane rules (GST-2768): `cookie_header` (secret-scan-cookie.ts), the `.netrc` password (one line or a
   * multi-line stanza) and the key-label next-line value (secret-scan-labeled.ts). Only via `TRANSCRIPT_LANE_SCAN_OPTS`. Default false.
   */
  transcriptRules?: boolean;
  /** Label form the previous message left dangling (`trailingDanglingLabel`): line 1 here is read as its value. Default none. */
  leadingDangling?: DanglingForm | null;
  /** Work counters the scan fills in (secret-scan-work.ts); absent means no counting. */
  work?: ScanWork;
}

export {
  SCAN_ALLOW_FILENAME, ALLOWLIST_FINGERPRINT_MIN_HEX, loadWorkspaceAllowlist, globToRegExp, matchesGlob, valueAllowlisted, pathAllowlisted,
} from './secret-scan-allowlist.ts';
import { valueAllowlisted, pathAllowlisted, withoutRuleAllowed, type AllowedHit } from './secret-scan-allowlist.ts';
import { PUSH_SCAN_MAX_FILE_BYTES } from './page-size-policy.ts';
import {
  ASSIGNMENT_QUOTED_SOURCE, ASSIGNMENT_UNQUOTED_SOURCE, HIGH_ENTROPY_MIN_BITS_PER_CHAR, HIGH_ENTROPY_REQUIRES_DIGIT_RE,
  HIGH_ENTROPY_REQUIRES_NON_DIGIT_RE, assignmentKey, assignmentValueIsSecretShaped,
} from './secret-scan-assignment.ts';
import type { ScanWork } from './secret-scan-work.ts';
export { createScanWork, type ScanWork } from './secret-scan-work.ts';
import { COOKIE_PRECHECK_RE, ECHO_MAX_UNIQUE_COOKIE, cookieHeaderValues, curlContinues } from './secret-scan-cookie.ts';
import { compileTranscriptPatterns } from './secret-scan-transcript.ts';
import { previewLineSpans, shareLinkPatterns, shareLinkValueForms } from './secret-scan-share-links.ts';
import { edgeWithin, endsWithBotMarker, freeRanges, indexOutsideMarkers, leftoverClaim, markerBitmap, maskMarkers, readsUserinfo, secretAfterClaimedId, textAfterMarkers, VALUE_FILLER, type Neighbour } from './secret-scan-marker.ts';
import { ASSIGNMENT_COLON_GATES, assignmentColonSource, colonCredentialPatterns, isWords } from './secret-scan-colon.ts';
export { TRANSCRIPT_LANE_SCAN_OPTS, trailingDanglingLabel } from './secret-scan-labeled.ts';

// ── Patterns ────────────────────────────────────────────────────────────────
//
// Each core pattern is compiled with a left boundary group `(^|[^A-Za-z0-9_])`
// so prefixes embedded inside longer identifiers ("risk-assessment…",
// "task-…") never fire, plus an escape-boundary twin (ESCAPE_BOUNDARY, #7978). Order matters: 'anthropic' precedes 'openai' and the
// per-line claimed-span set prevents a `sk-ant-…` key from double-reporting
// as a generic `sk-` match.
//
// FORMAT-BASED, not prefix-only. Credentials without a vendor prefix (a JWT,
// an account SID, a connection string carrying its password) are matched on
// their WIRE SHAPE. Fixed-length shapes carry a trailing negative lookahead so
// a longer alphanumeric run (a digest, an identifier) is not cut into a
// false "key". The CATCH-ALLS (`bearer`, `db_url_credentials`,
// `url_credentials`, `basic_auth`) are appended LAST on purpose: the per-line
// claimed-span dedupe is first-wins for ATTRIBUTION, so `Bearer <vendor key>` keeps its vendor attribution and
// a JWT used as a URL password is reported as `jwt` once — while COVERAGE is
// the union: whatever part of the later catch-all span the earlier claim did
// not cover (the userinfo around that JWT) is still claimed by the catch-all
// (see scanInternal).

interface CompiledPattern {
  name: string;
  re: RegExp; // 'g' or 'gi'; group 1 = boundary/anchor, group 2 = the secret value
  /** When true, a match must also pass the Shannon-entropy gate. */
  entropyGated?: boolean;
  /** The value is one `<id>:<secret>`: a match that overlaps an earlier claim or a marker adds only the secret of a claimed id. */
  single?: boolean;
  /** See CorePattern.precheck. */
  precheck?: (line: string) => boolean;
  /** See CorePattern.validate; `head` is the match text before the value. */
  validate?: (value: string, head: string) => boolean;
  /** Runs only on the line after one that ends in a dangling credential label of this form. */
  continuation?: DanglingForm;
  /** The text the regex reads instead of the line, the same length (offsets and reported values come from the line). */
  subject?: (line: string) => string;
  /** An ESCAPE_BOUNDARY twin: runs only on a line ESCAPE_IN_LINE_RE matches. */
  afterEscape?: boolean;
}

interface CorePattern {
  name: string;
  source: string;
  /**
   * When true, `source` already carries the two-group layout (group 1 =
   * boundary/anchor, group 2 = value) and is compiled as-is instead of being
   * wrapped in the default left-boundary group. Used when the anchor is a
   * literal keyword (e.g. `Bearer `) that must NOT be part of the value.
   */
  prebuilt?: boolean;
  /**
   * Prebuilt rules only: the same two-group source anchored on ESCAPE_BOUNDARY
   * instead (#7978). A default-boundary rule gets that twin automatically.
   */
  escaped?: string;
  /** RegExp flags. Default `'g'`; a case-insensitive shape uses `'gi'`. */
  flags?: string;
  single?: boolean; // see CompiledPattern.single
  /**
   * Cheap substring gate run BEFORE the regex on every line: when it returns
   * false the line cannot contain a match and the regex is skipped. Used by
   * the catch-alls, whose alternation + negated classes are the costliest
   * shapes here and whose anchor (`earer`, `@`) is a one-call `includes`.
   */
  precheck?: (line: string) => boolean;
  /**
   * Post-match check on the WHOLE matched value (group 2), run before the
   * claim and before any union split. False drops the match; the regex has
   * already consumed it, so a rejected value is never re-tried from inside.
   * Must be O(value).
   */
  validate?: (value: string) => boolean;
  /**
   * The gbrain version that added or last changed this rule. Copied onto
   * every finding of the pattern (`SecretFinding.since`) so a refusal can say
   * which upgrade started blocking it.
   */
  since?: string;
}

/** `since` for the rules the security fix wave added or changed (`digitalocean`, `url_credentials`, `basic_auth`, split `private_key_pem` bodies). */
const SECURITY_WAVE_SINCE = '0.60.31.0';

/** `since` for the AI-provider key rules added by #7959 (`openrouter`, `groq`, `xai`, `perplexity`, `replicate`). */
const PROVIDER_KEYS_SINCE = '0.60.502.0';

/**
 * #7978: a JSON escape (`\\n`, `\\t`, `\\u0022`) or a percent-escape (`%22`)
 * ends on a word character, so the default boundary never fired after one and
 * a key opening an escaped JSON string or a URL-encoded value went unclaimed
 * in every lane. Each rule gets a twin anchored here, compiled right after it
 * under the same name (attribution order unchanged) and run only on lines
 * holding such an escape, so every other line runs the old pattern list. A
 * backslash or `%` that does not start an escape is not a boundary. #8266 adds
 * `\xNN`, `\UXXXXXXXX`, a quoted-printable `=3D` and a terminal color code
 * (`ESC[…m`, raw or written `\u001b[`, `\x1b[`, `\033[`, `\e[`).
 */
const ESCAPE_BOUNDARY = '(?:\\\\(?:[bfnrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|U[0-9A-Fa-f]{8})|%[0-9A-Fa-f]{2}|=3[Dd]|(?:\\x1b|\\\\(?:u001[bB]|x1[bB]|033|e))\\[[0-9;]{0,32}m)';
const ESCAPE_IN_LINE_RE = /\\[bfnrtuxUe0]|%[0-9A-Fa-f]{2}|=3[Dd]|\x1b\[/;
const JWT_VALUE = '(eyJ[A-Za-z0-9_-]{8,4096}\\.[A-Za-z0-9_-]{8,4096}\\.[A-Za-z0-9_-]{8,4096})';
const BEARER_ANCHOR = '[Bb](?:earer|EARER)\\s+)((?=(?:[A-Za-z0-9._~+/=-]|\\\\/){20})[A-Za-z0-9._~+/=-]*(?:\\\\/[A-Za-z0-9._~+/=-]*)*)';
const BASIC_HEADER = 'authorization\\s{0,16}:\\s{0,16}basic\\s{1,16})([A-Za-z0-9+/=]{4,2048})(?![A-Za-z0-9+/=])';
const BASIC_BARE = 'basic\\s{1,16})([A-Za-z0-9+/=]{16,2048})(?![A-Za-z0-9+/=])';

/**
 * Placeholder passwords in documentation URLs: `<password>`, `${VAR}`,
 * `$VAR`, all-`*` and all-`x` masks. Never a live credential, so
 * `url_credentials` leaves them alone.
 */
const URL_PASSWORD_PLACEHOLDER_RE = /^(?:<[^<>]*>|\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\*+|[xX]+)$/;

/** `url_credentials` validate: the password is not a placeholder; one holding a raw `@` always counts as real. */
function urlPasswordIsReal(value: string): boolean {
  const schemeEnd = value.indexOf('://') + 3;
  const colon = value.indexOf(':', schemeEnd);
  const password = value.slice(colon + 1, -1);
  return password.includes('@') || !URL_PASSWORD_PLACEHOLDER_RE.test(password);
}

/**
 * `basic_auth` validate: the value base64-decodes to printable ASCII that
 * contains a `:` (the user-pass separator). Prose after the word `Basic`
 * decodes to binary noise and is rejected. The value class is bounded at
 * 2048 chars, so the decode is constant work per match.
 */
function basicValueDecodesToUserPass(value: string): boolean {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 3) return false;
  let colon = false;
  for (const b of bytes) {
    if (b < 0x20 || b > 0x7e) return false;
    if (b === 0x3a) colon = true;
  }
  return colon;
}

/** `basic_auth` precheck: the lowercase-insensitive word, no allocation. */
const BASIC_PRECHECK_RE = /basic/i;

const CORE_PATTERNS: ReadonlyArray<CorePattern> = [
  { name: 'anthropic', source: 'sk-ant-[A-Za-z0-9_-]{16,}' },
  // Prefixed OpenAI forms (sk-proj-/sk-svcacct-/sk-None-) allow `_`/`-` in the
  // body, which the bare sk- pattern below deliberately does not. Ordered
  // before it so the claimed-span dedupe attributes the whole key here.
  { name: 'openai', source: 'sk-(?:proj|svcacct|None)-[A-Za-z0-9_-]{20,}' },
  { name: 'openai', source: 'sk-[A-Za-z0-9]{20,}' },
  // Voyage key shape mirrors PROVIDER_KEY_SHAPES in bootstrap/interview.ts.
  { name: 'voyage', source: 'pa-[A-Za-z0-9_-]{20,}' },
  { name: 'github_pat', source: 'github_pat_[A-Za-z0-9_]{22,}' },
  { name: 'github_token', source: 'gh[pousr]_[A-Za-z0-9]{36,}' },
  { name: 'gitlab_pat', source: 'glpat-[A-Za-z0-9_-]{20,}' },
  { name: 'slack', source: 'xox[baprs]-[A-Za-z0-9-]{10,}' },
  // Long-lived (AKIA) and temporary/STS (ASIA) access-key ids: fixed 16 after
  // the prefix, hard right edge.
  { name: 'aws_access_key', source: '(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])' },
  { name: 'google_api_key', source: 'AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])' },
  // Stripe secret/restricted keys + webhook signing secrets.
  { name: 'stripe', source: '[sr]k_(?:live|test)_[0-9a-zA-Z]{20,}' },
  { name: 'stripe', source: 'whsec_[A-Za-z0-9]{24,}' },
  { name: 'sendgrid', source: 'SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}' },
  // Twilio account SID (AC) / API signing key SID (SK): 32 hex, hard right
  // edge so a longer hex digest that happens to start with AC never matches.
  { name: 'twilio', source: '(?:AC|SK)[0-9a-fA-F]{32}(?![0-9A-Za-z])' },
  // Supabase secret (sb_secret_) and management/personal access (sbp_) keys.
  // Deliberately NOT here: `sb_publishable_` (public by design) and the
  // project ref (hostname label or `project_ref=` assignment) — identifiers,
  // not credentials.
  { name: 'supabase_key', source: 'sb_secret_[A-Za-z0-9_-]{20,}' },
  { name: 'supabase_key', source: 'sbp_[a-f0-9]{40}(?![0-9A-Za-z])' },
  { name: 'npm_token', source: 'npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])' },
  { name: 'huggingface', source: 'hf_[A-Za-z0-9]{30,}' },
  // DigitalOcean personal access (dop_), OAuth (doo_) and refresh (dor_)
  // tokens: v1 + 64 lowercase hex, hard right edge.
  { name: 'digitalocean', source: 'do[opr]_v1_[a-f0-9]{64}(?![A-Za-z0-9])', since: SECURITY_WAVE_SINCE },
  // AI-provider keys (#7959): each a fixed-length body with a hard right edge,
  // so a longer run of the same characters is never cut into a false key.
  // OpenRouter: v1 + 64 lowercase hex. The dashes after `sk-or` and `v1` stop
  // the bare sk- rule above, which is why it needs its own entry.
  { name: 'openrouter', source: 'sk-or-v1-[a-f0-9]{64}(?![A-Za-z0-9])', since: PROVIDER_KEYS_SINCE },
  { name: 'groq', source: 'gsk_[A-Za-z0-9]{52}(?![A-Za-z0-9])', since: PROVIDER_KEYS_SINCE },
  { name: 'xai', source: 'xai-[A-Za-z0-9_]{80}(?![A-Za-z0-9_])', since: PROVIDER_KEYS_SINCE },
  { name: 'perplexity', source: 'pplx-[A-Za-z0-9]{48}(?![A-Za-z0-9])', since: PROVIDER_KEYS_SINCE },
  { name: 'replicate', source: 'r8_[A-Za-z0-9_-]{37}(?![A-Za-z0-9_-])', since: PROVIDER_KEYS_SINCE },
  // gbrain's own tokens: generateToken (core/utils.ts) mints 'gbrain_' plus an
  // optional infix (at_/rt_/cs_/code_ OAuth, rl_/rs_ relay, l1_ Level 1 grant)
  // plus 32 random bytes hex. Without this entry the scanner redacts every
  // vendor's keys but ships its own live tokens — MCP client tooling prints
  // the Authorization header verbatim into session logs, and transcript ingest
  // carries it into pages. gbrain_cl_ client ids are public, not listed here.
  { name: 'gbrain_token', source: 'gbrain_(?:at_|rt_|cs_|code_|rl_|rs_|l1_)?[0-9a-f]{64}' },
  // JWT: three base64url segments (header.payload.signature). No vendor
  // prefix — this is the wire format of many service-role / session
  // credentials, so it is matched on shape. Same source as the PII family in
  // eval-capture-scrub.ts; secret-scan is the owner for redaction lanes.
  //
  // Prebuilt so the left boundary can exclude `-` as well as `_`: the value
  // class contains both, so with the default boundary every `-` in a run like
  // `-eyJ-eyJ-eyJ…` was a fresh start that consumed to end-of-line and
  // backtracked — quadratic (a 200 KB run took ~25 s). Each segment is also
  // bounded at 4096 so a start that never finds its `.` does constant work.
  // A JWT immediately preceded by `-` is not a realistic wire shape (headers,
  // JSON, URLs and env files put whitespace, a quote, `=`, `:` or `/` in
  // front of it); a segment over 4096 chars is the accepted miss.
  {
    name: 'jwt',
    source: `(^|[^A-Za-z0-9_-])${JWT_VALUE}`,
    prebuilt: true,
    escaped: `(${ESCAPE_BOUNDARY})${JWT_VALUE}`,
  },
  ...shareLinkPatterns(ESCAPE_BOUNDARY),
  ...colonCredentialPatterns(ESCAPE_BOUNDARY),
  // ── Catch-alls: LAST, so vendor/JWT attribution above claims the span first.
  // Bearer: prebuilt two-group layout — the `Bearer ` keyword is the anchor
  // (group 1), only the token is the value (group 2), so the redacted text
  // reads `Bearer <REDACTED:bearer>` and the fingerprint is the token's.
  // RFC 7235 auth-scheme names are case-insensitive; the three spellings
  // seen on the wire (`Bearer`, `bearer`, `BEARER`) are accepted, and the
  // precheck tests both suffix spellings so an all-caps header line is not
  // skipped before the regex runs.
  {
    name: 'bearer',
    source: `((?:^|[^A-Za-z0-9_])${BEARER_ANCHOR}`,
    prebuilt: true,
    escaped: `(${ESCAPE_BOUNDARY}${BEARER_ANCHOR}`,
    precheck: (line) => line.includes('earer') || line.includes('EARER'),
  },
  // Connection strings with inline credentials: the value is exactly the
  // scheme://user:pass@ span (an empty user is allowed — a redis URL whose
  // userinfo is just a colon and the password still fires),
  // so the host/db survive redaction for context. Database schemes only;
  // `https://user@host` never fires. Literal example spellings are avoided
  // in this comment on purpose (scripts/check-pg-url-redaction.sh).
  //
  // Both userinfo segments are BOUNDED (user 0-128, password 1-256). The
  // user segment stops at `:` and `/`; the password stops ONLY at whitespace,
  // `@` and the two string delimiters `"` `'`. Everything else is a legal
  // password character — every sub-delim (`!$&()*+,;=`), `:`, `%XX` escapes,
  // and the characters real (copy-pasted, unescaped) passwords carry: `/`
  // from base64, `{` `}` `<` `>` `|` `^` `\` and backtick. An earlier cut
  // excluded those on RFC 3986 grounds and let every such password through
  // unredacted, which is the wrong side of the trade for a redaction lane.
  // The cost is that `scheme://host:port/path@x` (an `@` inside a path) now
  // reads as a credential — a rare, harmless over-redaction.
  //
  // The old unbounded `[^\s@]+` ran to the end of the line and backtracked
  // once per scheme occurrence: quadratic on long @-free lines (a 250 KB
  // minified JSON line of credential-less redis URLs took ~4 s, 160 KB of
  // repeated `redis://:` ~5.6 s, 1 MB minutes). It ALSO turned a
  // credential-less URL followed within 256 chars by any `@` (an email in
  // the same minified JSON object) into a bogus finding, because the string
  // delimiters between them were legal password characters — excluding `"`
  // and `'` is what ends that run at the URL's closing quote; the LENGTH
  // bounds, not the exclusions, are the ReDoS fix. With the bounds the work
  // per scheme occurrence is a constant; the precheck skips the regex on
  // lines with no `@` at all. A password over 256 chars is the accepted miss
  // (a JWT that long is still claimed by `jwt` above).
  // Drivers split the userinfo at the LAST `@` of the authority, so a password may
  // carry up to 8 more raw-`@` pieces; a piece cannot cross `/`, `?` or `#`, so
  // an `@` in the path or query never extends the match.
  {
    name: 'db_url_credentials',
    source:
      '(?:postgres(?:ql)?|mysql|mongodb(?:\\+srv)?|redis|rediss|amqp|mssql):\\/\\/' +
      '[^\\s:/@"\']{0,128}:[^\\s@"\']{1,256}(?:@[^\\s@"\'/?#]{0,256}){0,8}@',
    precheck: (line) => line.includes('@'),
  },
  // http(s) userinfo carrying a password: a sibling of db_url_credentials,
  // NOT folded into it, because the password class differs. The value is the
  // same span shape (scheme, user, `:`, password, `@`; host and path kept).
  // The scheme matches case-insensitively. User 0-128 stopping at `:` and
  // `/`; password 1-256 stopping at whitespace, `@`, `"`, `'` and also `/`,
  // `?`, `#` — RFC 3986 requires those percent-encoded in userinfo, and
  // admitting them would read a dev-server or registry path whose segment
  // starts with `@` (after a `host:port` authority) as a credential. A
  // password carrying a literal `/`, `?` or `#` is the accepted miss. A user
  // with no password never fires. Placeholder passwords are rejected by
  // `validate` (URL_PASSWORD_PLACEHOLDER_RE). A raw `@` inside the password runs
  // to the last `@` before the path, where URL parsers split the userinfo.
  {
    name: 'url_credentials',
    source: 'https?:\\/\\/[^\\s:/@"\']{0,128}:[^\\s@"\'/?#]{1,256}(?:@[^\\s@"\'/?#]{0,256}){0,8}@',
    flags: 'gi',
    precheck: (line) => line.includes('@'),
    validate: urlPasswordIsReal,
    since: SECURITY_WAVE_SINCE,
  },
  // HTTP Basic credentials. Two prebuilt two-group forms share the name: the
  // header form (`Authorization:` then `Basic`, value 4+ chars, so the short
  // `u:p` encoding fires) and the bare `Basic <value>` form (16+ chars). Both
  // words match case-insensitively (HTTP/2 lowercase headers, `curl -H`).
  // The value is bounded at 2048 with a hard right edge (a longer base64 run
  // is not a Basic credential — the accepted miss) and must pass `validate`:
  // it decodes to printable ASCII containing `:`. NOT in the bearer family:
  // it joins neither the echo dictionary nor the `secret:bearer` sensitivity
  // family.
  {
    name: 'basic_auth',
    source: `((?:^|[^A-Za-z0-9_])${BASIC_HEADER}`,
    prebuilt: true,
    escaped: `(${ESCAPE_BOUNDARY}${BASIC_HEADER}`,
    flags: 'gi',
    precheck: (line) => BASIC_PRECHECK_RE.test(line),
    validate: basicValueDecodesToUserPass,
    since: SECURITY_WAVE_SINCE,
  },
  {
    name: 'basic_auth',
    source: `((?:^|[^A-Za-z0-9_])${BASIC_BARE}`,
    prebuilt: true,
    escaped: `(${ESCAPE_BOUNDARY}${BASIC_BARE}`,
    flags: 'gi',
    precheck: (line) => BASIC_PRECHECK_RE.test(line),
    validate: basicValueDecodesToUserPass,
    since: SECURITY_WAVE_SINCE,
  },
  // NOTE: private_key_pem is NOT here — a PEM key spans multiple lines and the
  // per-line scanner below cannot see the base64 body. It is matched over the
  // WHOLE text by pemClaims (see scanPemBlocks) so redaction covers the
  // body+footer, not just the header line.
];

/**
 * Private-key claims over the WHOLE text (a PEM key spans lines, so the
 * per-line scanner cannot see its body). One source of truth for the scanner
 * and for `privateKeySpans` (retrieval projection). Three claim kinds:
 *
 * - BLOCK: a `BEGIN … PRIVATE KEY` fence whose next fence is an END fence
 *   within PEM_BODY_MAX_CHARS. The claim is header through END, whatever lies
 *   between (unchanged from the whole-block regex, except that a block never
 *   swallows a later BEGIN: a truncated key followed by a complete one is two
 *   claims, and the prose between them survives).
 * - FORWARD (BEGIN with no END in view: a snippet cap or excerpt cut the key
 *   off): the header plus the body lines that follow it.
 * - BACKWARD (END with no BEGIN in view: a chunk that starts mid-key): the
 *   body lines before the END fence plus the fence. An END fence with no body
 *   line before it (a marker quoted in prose) is no claim at all.
 *
 * A BODY LINE is a whole-line run of base64 characters (`A-Za-z0-9+/=`),
 * optionally indented by up to PEM_INDENT_MAX spaces/tabs and followed by up
 * to that much trailing whitespace. Line ends are `\n`, `\r\n`, or the
 * literal two-character `\n` / four-character `\r\n` escapes of a
 * JSON-serialized key. Interior lines are PEM_LINE_MIN..PEM_LINE_MAX chars;
 * the line adjacent to a fence and a partial line at a cut (the end of the
 * text going forward, the start of the text going backward) may be
 * 1..PEM_LINE_MAX. A line holding anything else after its indentation
 * (prose, a space inside the run) ends the body, and so does a run longer
 * than PEM_LINE_MAX (not claimed). Going forward, optional RFC 1421 header
 * lines (`Proc-Type:`, `DEK-Info:`) and one blank line may follow the BEGIN
 * line. A header followed by no body line (a marker quoted in prose, or text
 * on the header's own line) is claimed alone, as before.
 *
 * Total claimed body stays within PEM_BODY_MAX_CHARS (an RSA-4096 PEM is
 * ~3.3 KB, RSA-16384 ~12.5 KB); past it the remainder is the accepted miss.
 * Accepted misses: body on the header's own line, space-joined single-line
 * keys, blockquoted (`> `) keys, and runs over PEM_LINE_MAX chars.
 *
 * LINEAR TIME. The fences are found by two global regex passes and merged in
 * text order; each walk stops at the neighbouring fence or at the end of the
 * previous claim, so walks never overlap and every character is visited a
 * bounded number of times (20k unterminated BEGIN fences, 20k END-only
 * fences and 1 MB of base64 lines are pinned in
 * test/secret-scan-perf.test.ts). There is no forward regex that starts at
 * every base64 line.
 */
export const PEM_BODY_MAX_CHARS = 16384;
const PEM_LINE_MAX = 128;
const PEM_LINE_MIN = 16;
const PEM_INDENT_MAX = 16;
const PEM_RFC1421_LINE_MAX = 256;
export const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
export const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;

type PemClaimKind = 'block' | 'forward' | 'backward';

interface PemClaim {
  start: number;
  end: number;
  kind: PemClaimKind;
  /** End of the BEGIN fence (block/forward): the pre-wave header-only value ends here. */
  headerEnd: number;
}

function isBase64Code(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47 || c === 61
  );
}

function isIndentCode(c: number): boolean {
  return c === 32 || c === 9;
}

/** Index just past a line end starting at `i`, or -1. */
function lineEndAt(t: string, i: number): number {
  const c = t.charCodeAt(i);
  if (c === 10) return i + 1;
  if (c === 13 && t.charCodeAt(i + 1) === 10) return i + 2;
  if (c === 92) {
    const d = t.charCodeAt(i + 1);
    if (d === 110) return i + 2;
    if (d === 114 && t.charCodeAt(i + 2) === 92 && t.charCodeAt(i + 3) === 110) return i + 4;
  }
  return -1;
}

/** Skip up to PEM_INDENT_MAX trailing spaces/tabs from `i`, then a line end: index past it, or -1. */
function lineEndAfter(t: string, i: number): number {
  let p = i;
  while (p - i < PEM_INDENT_MAX && isIndentCode(t.charCodeAt(p))) p++;
  return lineEndAt(t, p);
}

/** Start of a line end that ends exactly at `p` (never below `floor`), or -1. */
function lineEndBefore(t: string, p: number, floor: number): number {
  if (p - 1 < floor) return -1;
  const c = t.charCodeAt(p - 1);
  if (c === 10) return p - 2 >= floor && t.charCodeAt(p - 2) === 13 ? p - 2 : p - 1;
  if (c === 110 && p - 2 >= floor && t.charCodeAt(p - 2) === 92) {
    return p - 4 >= floor && t.charCodeAt(p - 4) === 92 && t.charCodeAt(p - 3) === 114 ? p - 4 : p - 2;
  }
  return -1;
}

/**
 * True when nothing but trailing whitespace and the start of a line end (`\r`,
 * or a JSON escape cut after its backslash) follows `i`: the text was cut
 * there, so the run before it is a partial last line.
 */
function atCut(t: string, i: number): boolean {
  let p = i;
  while (p - i < PEM_INDENT_MAX && isIndentCode(t.charCodeAt(p))) p++;
  const rest = t.length - p;
  return rest === 0 || (rest <= 3 && ['\r', '\\', '\\r', '\\r\\'].includes(t.slice(p)));
}

/** FORWARD claim end for a BEGIN fence ending at `headerEnd` (== headerEnd when no body line follows). */
export function pemForwardEnd(t: string, headerEnd: number): number {
  const n = t.length;
  const cap = headerEnd + PEM_BODY_MAX_CHARS;
  let pos = lineEndAfter(t, headerEnd);
  if (pos < 0) return headerEnd;
  for (let k = 0; k < 4 && (t.startsWith('Proc-Type:', pos) || t.startsWith('DEK-Info:', pos)); k++) {
    let next = -1;
    for (let j = pos; j < n && j - pos <= PEM_RFC1421_LINE_MAX && next < 0; j++) next = lineEndAt(t, j);
    if (next < 0) return headerEnd;
    pos = next;
  }
  const blank = lineEndAfter(t, pos);
  if (blank >= 0) pos = blank;
  let end = headerEnd;
  for (let first = true; pos < n; first = false) {
    let p = pos;
    while (p - pos < PEM_INDENT_MAX && isIndentCode(t.charCodeAt(p))) p++;
    let q = p;
    while (q < n && q - p <= PEM_LINE_MAX && isBase64Code(t.charCodeAt(q))) q++;
    const len = q - p;
    if (len === 0 || len > PEM_LINE_MAX || q > cap) break;
    if (atCut(t, q)) return q;
    const next = lineEndAfter(t, q);
    if (next < 0) break;
    if (len < PEM_LINE_MIN && !first && next < n) break;
    end = q;
    pos = next;
  }
  return end;
}

/** BACKWARD claim start for an END fence at `endStart`, never below `floor`; -1 when no body line precedes it. */
export function pemBackwardStart(t: string, endStart: number, floor: number): number {
  let p = endStart;
  while (endStart - p < PEM_INDENT_MAX && p > floor && isIndentCode(t.charCodeAt(p - 1))) p--;
  let le = lineEndBefore(t, p, floor);
  let start = -1;
  for (let adjacent = true; le >= 0; adjacent = false) {
    let q = le;
    while (le - q < PEM_INDENT_MAX && q > floor && isIndentCode(t.charCodeAt(q - 1))) q--;
    let r = q;
    while (r > floor && q - r <= PEM_LINE_MAX + 1 && isBase64Code(t.charCodeAt(r - 1))) r--;
    // A run that starts with the `n` of a JSON `\n` escape: the escape is the line end.
    if (r < q && r > floor && t.charCodeAt(r) === 110 && t.charCodeAt(r - 1) === 92) r++;
    const len = q - r;
    if (len === 0 || len > PEM_LINE_MAX || endStart - r > PEM_BODY_MAX_CHARS) break;
    let s = r;
    while (r - s < PEM_INDENT_MAX && s > floor && isIndentCode(t.charCodeAt(s - 1))) s--;
    const atTextStart = s === 0;
    const prev = atTextStart ? -1 : lineEndBefore(t, s, floor);
    if (!atTextStart && prev < 0) break;
    if (len < PEM_LINE_MIN && !adjacent && !atTextStart) break;
    start = r;
    le = prev;
  }
  return start;
}

function pemFences(t: string): Array<{ begin: boolean; start: number; end: number }> {
  const begins = [...t.matchAll(PEM_BEGIN_RE)];
  const ends = [...t.matchAll(PEM_END_RE)];
  const out: Array<{ begin: boolean; start: number; end: number }> = [];
  for (let i = 0, j = 0; i < begins.length || j < ends.length; ) {
    const b = begins[i];
    const e = ends[j];
    if (b && (!e || b.index <= e.index)) {
      out.push({ begin: true, start: b.index, end: b.index + b[0].length });
      i++;
    } else {
      out.push({ begin: false, start: e!.index, end: e!.index + e![0].length });
      j++;
    }
  }
  return out;
}

/** Every private-key claim in `t`, sorted and non-overlapping (see the section comment). */
function pemClaims(t: string): PemClaim[] {
  if (!t.includes('PRIVATE KEY-----')) return [];
  const fences = pemFences(t);
  const claims: PemClaim[] = [];
  let floor = 0;
  for (let i = 0; i < fences.length; i++) {
    const f = fences[i]!;
    if (f.start < floor) continue;
    if (f.begin) {
      const next = fences[i + 1];
      if (next && !next.begin && next.start - f.end <= PEM_BODY_MAX_CHARS) {
        claims.push({ start: f.start, end: next.end, kind: 'block', headerEnd: f.end });
        floor = next.end;
        i++;
        continue;
      }
      floor = pemForwardEnd(t, f.end);
      claims.push({ start: f.start, end: floor, kind: 'forward', headerEnd: f.end });
      continue;
    }
    const start = pemBackwardStart(t, f.start, floor);
    if (start >= 0) claims.push({ start, end: f.end, kind: 'backward', headerEnd: -1 });
    floor = f.end;
  }
  return claims;
}

/**
 * Absolute character spans of every private-key claim in `text` — exactly
 * what the scanner reports as `private_key_pem` (BLOCK, FORWARD and BACKWARD
 * rules above). Sorted, non-overlapping, linear time.
 */
export function privateKeySpans(text: string): Array<{ start: number; end: number }> {
  return pemClaims(text).map((c) => ({ start: c.start, end: c.end }));
}

// The opt-in `high_entropy_assignment` shapes and gates live in secret-scan-assignment.ts.

/**
 * One compiled set per option combination. scanInternal is synchronous and
 * resets each pattern's lastIndex before every line, so the 'g' regexes are
 * safe to share; recompiling them per call cost a search response about a
 * millisecond per scanned field (GBRA-156).
 */
const compiledPatterns = new Map<string, CompiledPattern[]>();

function compilePatterns(opts: ScanOpts): CompiledPattern[] {
  const key = `${opts.highEntropy === true}|${opts.labeledCredentials === true}|${opts.transcriptRules === true}`;
  let compiled = compiledPatterns.get(key);
  if (!compiled) compiledPatterns.set(key, compiled = buildPatterns(opts));
  return compiled;
}

function buildPatterns(opts: ScanOpts): CompiledPattern[] {
  const out: CompiledPattern[] = CORE_PATTERNS.flatMap((p) => {
    const shared = { name: p.name, ...(p.precheck ? { precheck: p.precheck } : {}), ...(p.validate ? { validate: p.validate } : {}), ...(p.single ? { single: true } : {}) };
    const twin = p.prebuilt ? p.escaped : `(${ESCAPE_BOUNDARY})(${p.source})`;
    return [
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- p.source is a compile-time literal from CORE_PATTERNS (never caller input); every pattern uses bounded quantifiers, pinned by test/secret-scan-perf.test.ts
      { ...shared, re: new RegExp(p.prebuilt ? p.source : `(^|[^A-Za-z0-9_])(${p.source})`, p.flags ?? 'g') },
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal (ESCAPE_BOUNDARY + p.source); bounded quantifiers
      ...(twin ? [{ ...shared, re: new RegExp(twin, p.flags ?? 'g'), afterEscape: true }] : []),
    ];
  });
  if (opts.highEntropy) {
    // Group 1 = the keyword anchor through the `=`/`:` (and opening quote), group 2 = value.
    for (const source of [assignmentColonSource, ASSIGNMENT_QUOTED_SOURCE, ASSIGNMENT_UNQUOTED_SOURCE]) {
      for (const afterEscape of [false, true]) {
        out.push({
          name: 'high_entropy_assignment',
          // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal; bounded quantifiers, pinned by test/secret-scan-perf.test.ts
          re: new RegExp(source(assignmentKey(afterEscape ? ESCAPE_BOUNDARY : '(?:^|[^A-Za-z0-9])')), 'gi'),
          entropyGated: true,
          ...(source === assignmentColonSource ? ASSIGNMENT_COLON_GATES : { validate: assignmentValueIsSecretShaped }),
          ...(afterEscape ? { afterEscape } : {}),
        });
      }
    }
  }
  if (opts.labeledCredentials) {
    for (const p of LABELED_CREDENTIAL_PATTERNS) {
      out.push({
        name: 'labeled_credential',
        // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal; bounded quantifiers, pinned by test/secret-scan-perf.test.ts
        re: new RegExp(p.source, 'gi'),
        ...(p.continuation ? { continuation: p.continuation } : { precheck: (line: string) => LABELED_PRECHECK_RE.test(line) }),
        validate: (value: string, head: string) => labeledValueIsCredential(value, p.form, head),
        subject: neutralizeRedactionMarkers,
      });
    }
  }
  if (opts.transcriptRules) out.push(...compileTranscriptPatterns());
  return out;
}

/**
 * Bias-corrected (Miller-Madow) Shannon entropy in bits/char: the raw
 * estimate plus (distinct - 1) / (2 n ln 2). The entropy gate of
 * `high_entropy_assignment` reads this. Exported for tests.
 *
 * One histogram pass: the distinct count is the histogram's size, so the
 * former second pass (`new Set(s).size`, ~80 % of the gate's time on a
 * 4096-char value) is gone. The arithmetic is unchanged and the result is
 * byte-identical to `shannonEntropy(s) + (new Set(s).size - 1) / (2 n ln 2)`
 * (test/secret-scan-entropy-equivalence.test.ts): the same `for…of` code
 * points, the same insertion-ordered sum, the same `s.length` (UTF-16 units)
 * denominator. `work` counts the characters handed to the gate here, at the
 * call, so a second call per candidate doubles `gateChars`.
 */
export function correctedEntropy(s: string, work?: ScanWork): number {
  if (work) work.gateChars += s.length;
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    bits -= p * Math.log2(p);
  }
  return bits + (counts.size - 1) / (2 * s.length * Math.LN2);
}

/** The digit, non-digit and entropy gates of `high_entropy_assignment`. */
const clearsEntropyGate = (value: string, work?: ScanWork): boolean =>
  HIGH_ENTROPY_REQUIRES_DIGIT_RE.test(value) && HIGH_ENTROPY_REQUIRES_NON_DIGIT_RE.test(value) && correctedEntropy(value, work) >= HIGH_ENTROPY_MIN_BITS_PER_CHAR;

/** Shannon entropy in bits/char. Exported for tests. */
export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

// ── Scanning ────────────────────────────────────────────────────────────────

/** One claimed span on a line: where `value` starts within the line text. */
interface LineSpan {
  pattern: string;
  value: string;
  start: number;
}

/**
 * The claimed spans of one scanned line, shared BY REFERENCE between that
 * line's hits (appended to while the line is still being scanned), so
 * buildPreview can redact a hit's neighbours and snap its window to whole
 * spans.
 */
interface LineSpans {
  /** Discovery order (pattern-major). */
  all: LineSpan[];
  /** Lazily built by buildPreview: `all` sorted by `start`. */
  byStart?: LineSpan[];
}

interface RawHit extends LineSpan {
  line: number; // 1-based
  /** Absolute offset of `value` within the scanned text (redactFindings splices on it). */
  abs: number;
  /** Absolute offset where the match that made this claim starts, its anchor included (<= abs). */
  from: number;
  lineText: string;
  spans: LineSpans;
  /** A credential only where it stands (left over beside a marker or another claim), never searched for elsewhere. */
  hereOnly?: boolean;
  /**
   * private_key_pem FORWARD claims only: the header-only value the pre-wave
   * scanner reported for the same key (its fingerprint was the allowlist key).
   */
  legacyValue?: string;
}

/**
 * Whole-text PEM private-key pass over pemClaims. Runs over the FULL text
 * (not per-line) so the base64 body is part of the claimed value and
 * therefore gets redacted, never left behind. `lineText` is set to the whole
 * claim so buildPreview renders the entire span as one
 * `<REDACTED:private_key_pem>` token. A finding's line is the line of the
 * first claimed character (for a BACKWARD claim, its first body line).
 *
 * The 1-based line is counted INCREMENTALLY: the position of the NEXT `\n`
 * is carried as state across claims (they come in ascending order). Each
 * `indexOf` resumes where the previous one stopped and a -1 (no newline left
 * in the text) is sticky, so the newline search touches every character at
 * most once and the pass is O(text) however the newlines are distributed.
 * Two earlier forms were O(hits × text): recomputing
 * `text.slice(0, m.index).split('\n')` per hit, and a cursor that re-ran
 * `text.indexOf('\n', cursor)` per hit — when no `\n` follows the cursor that
 * call rescans to the end of the text and returns -1 once PER HIT (20000
 * header mentions on one line ahead of an 8 MB newline-free tail took ~8 s;
 * ~30 s with a 23 MB tail, inside SCAN_MAX_FILE_BYTES). Pinned in
 * test/secret-scan-perf.test.ts.
 */
function scanPemBlocks(text: string, claims: PemClaim[]): RawHit[] {
  const hits: RawHit[] = [];
  let line = 1;
  let nextNl = text.indexOf('\n');
  for (const c of claims) {
    while (nextNl !== -1 && nextNl < c.start) {
      line++;
      nextNl = text.indexOf('\n', nextNl + 1);
    }
    const value = text.slice(c.start, c.end);
    const span: LineSpan = { pattern: 'private_key_pem', value, start: 0 };
    const hit: RawHit = { ...span, line, abs: c.start, from: c.start, lineText: value, spans: { all: [span] } };
    if (c.kind === 'forward' && c.end > c.headerEnd) hit.legacyValue = text.slice(c.start, c.headerEnd);
    hits.push(hit);
  }
  return hits;
}

/** True when [start, end) lies entirely inside one claim (claims sorted, disjoint). */
function insideClaim(claims: PemClaim[], start: number, end: number): boolean {
  let lo = 0;
  let hi = claims.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (claims[mid]!.end <= start) lo = mid + 1;
    else hi = mid;
  }
  const c = claims[lo];
  return c !== undefined && c.start <= start && end <= c.end;
}

function scanInternal(text: string, opts: ScanOpts): RawHit[] {
  const patterns = compilePatterns(opts);
  const work = opts.work;
  // PEM blocks first: their full-span value must be redacted before any per-line replacement can touch the region
  // (base64 bodies never match the named patterns, so order is a belt-and-suspenders guarantee).
  const pem = pemClaims(text);
  const hits: RawHit[] = scanPemBlocks(text, pem);
  const lines = text.split('\n');
  // No per-line length cap, deliberately: a secret on a 1 MB minified line must still be found, so long lines are
  // scanned in full. What bounds that: every pattern does constant work per candidate (bounded quantifiers on each
  // value class that could run to end-of-line, and jwt's boundary excludes `-`), each catch-all's `precheck` skips its
  // regex on lines without the anchor, the overlap check and the union split are O(value) per hit (claimed-char
  // bitmap), and a preview is O(log hits) per hit and windowed (buildPreview), so a line with tens of thousands of
  // hits costs O(hits × value), not O(hits²) or O(hits × line).
  //
  // `offset`: the line's absolute start (`+ 1` is the split `\n`); a hit's `abs = offset + start` lets redactFindings splice once.
  let offset = 0;
  // W4.1: Markdown table state for the labeled lane (credential columns of the table being scanned).
  const table = opts.labeledCredentials === true ? newTableScanState() : null;
  let leadingLine = 0;
  // GST-2768 follow-up: a multi-line .netrc stanza and a curl command continued with `\` carry to later lines.
  let netrc = false, inCurl = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const lineStart = offset;
    offset += line.length + 1;
    if (opts.transcriptRules === true && i > 0) { netrc = netrcStanzaOpen(lines[i - 1] ?? '', netrc); inCurl = curlContinues(lines[i - 1] ?? '', inCurl); }
    // The previous message's dangling label reads the first non-blank line here.
    if (i === leadingLine && opts.leadingDangling && line.trim() === '') leadingLine = i + 1;
    const dangling = (i === leadingLine ? (opts.leadingDangling ?? null) : i > 0 ? danglingFor(lines[i - 1] ?? '', opts) : null) ?? (netrc ? 'netrc' : null);
    const cells = table ? tableCredentialCells(line, lines[i + 1], table) : [];
    if (line.length < 8 && !dangling && cells.length === 0) continue;
    // ENG-12: a line wholly inside a private-key claim is already redacted by it; hits on it would only double-report.
    if (pem.length > 0 && insideClaim(pem, lineStart, lineStart + line.length)) continue;
    if (work) { work.linesScanned++; work.lineChars += line.length; }
    const spans: LineSpans = { all: [] };
    let escaped: boolean | undefined;
    // Claimed-character bitmap behind the first-wins dedupe: allocated on the line's FIRST hit only, then O(value).
    let taken = null as Uint8Array | null;
    // Store-backed markers are filler to every rule (all markers to the URL userinfo rules), and are never claimed.
    const stored = markerBitmap(line, false), anyMarker = markerBitmap(line, true);
    const masked = stored ? maskMarkers(line, false) : line, userinfoLine = anyMarker ? maskMarkers(line, true) : line;
    let edges = null as Map<number, string> | null; // the rule of the claim that starts or ends at a position
    // A match that reaches into a marker or an earlier claim keeps only what is a credential of its own.
    const claimLeftovers = (p: Pick<CompiledPattern, 'name' | 'validate'>, start: number, end: number, from: number, markers: Uint8Array | null): boolean => {
      let found = false;
      const rule = { name: p.name, isWords, looksRandom: (text: string) => clearsEntropyGate(text, work), ...(p.validate ? { validate: (text: string) => p.validate!(text, line.slice(from, start)) } : {}) };
      const at = (edge: number, inside: number): Neighbour => markers?.[inside] ? 'marker' : edges?.get(edge) === 'telegram_bot_token' ? 'bot' : undefined;
      for (const [a, b] of freeRanges(taken, markers, start, end)) {
        const before = at(a, a - 1), left = leftoverClaim(line.slice(a, b), rule, before === 'marker' && endsWithBotMarker(line, a) ? 'bot' : before, at(b, b));
        if (!left) continue;
        claim(p.name, line.slice(a + left[0], a + left[1]), a + left[0], from, true);
        found = true;
      }
      return found;
    };
    const claim = (pattern: string, value: string, start: number, from: number, hereOnly = false): void => {
      if (work) work.claims++;
      (edges ??= new Map()).set(start, pattern).set(start + value.length, pattern);
      (taken ??= new Uint8Array(line.length)).fill(1, start, start + value.length);
      // A hit entirely inside a private-key claim (a vendor-shaped run in a key body on a line the claim only partly
      // covers) still takes its characters for the first-wins dedupe but is not reported.
      if (pem.length > 0 && insideClaim(pem, lineStart + start, lineStart + start + value.length)) return;
      spans.all.push({ pattern, value, start });
      hits.push({ pattern, value, start, abs: lineStart + start, from: lineStart + from, line: i + 1, lineText: line, spans, ...(hereOnly ? { hereOnly } : {}) });
    };
    for (const p of patterns) {
      if (p.continuation && p.continuation !== dangling) continue;
      if (p.afterEscape && !(escaped ??= ESCAPE_IN_LINE_RE.test(line))) continue;
      if (p.precheck && !p.precheck(line)) continue;
      p.re.lastIndex = 0;
      const subject = p.subject ? p.subject(masked) : readsUserinfo(p.name) ? userinfoLine : stored && (p.single || p.entropyGated) ? maskMarkers(line, false, VALUE_FILLER) : masked;
      let m: RegExpExecArray | null;
      for (;;) {
        if (work) work.regexExecs++;
        m = p.re.exec(subject);
        if (m === null) break;
        if (work) work.candidates[p.name] = (work.candidates[p.name] ?? 0) + 1;
        const start = m.index + m[1].length;
        const value = subject === line ? m[2] : line.slice(start, start + m[2].length);
        const end = start + value.length;
        // Zero-width safety: never loop forever on a pathological pattern.
        if (m[0].length === 0) p.re.lastIndex++;
        const markers = readsUserinfo(p.name) ? anyMarker : stored;
        if (p.single && ((markers && anyTaken(markers, start, end)) || (taken && anyTaken(taken, start, end)))) {
          const at = secretAfterClaimedId(line, taken, markers, start, end, (text) => p.validate!(text, ''));
          if (at > 0) claim(p.name, line.slice(at, end), at, m.index); else if (p.entropyGated) p.re.lastIndex = start;
          continue;
        }
        if (markers && anyTaken(markers, start, end)) {
          const reference = p.entropyGated && p.validate?.(m[2], m[1]) === false; // a URL, with or without a marker in it
          if ((reference || !claimLeftovers(p, start, end, m.index, markers)) && p.entropyGated) p.re.lastIndex = start;
          continue;
        }
        // The entropy gate judges the WHOLE matched value (the rule fired on the assignment's value), before any overlap
        // split. A rejected value resumes the scan at its start: an encoded URL value (`token%3Dhttps%3A%2F%2F…`) can
        // span a later `password=` on the same line, which must still be found (#8265).
        if (p.entropyGated) {
          if (!clearsEntropyGate(value, work)) { p.re.lastIndex = start; continue; }
          if (work) work.gatePassed++;
        }
        if (p.validate) {
          if (work) work.validateCalls++;
          if (!p.validate(value, subject === line ? m[1] : line.slice(m.index, start))) {
            if (p.entropyGated) p.re.lastIndex = start;
            continue;
          }
        }
        if (taken && anyTaken(taken, start, end)) {
          if (work) work.unionSplits++;
          // UNION COVERAGE: an earlier claim keeps its attribution; a credential in the rest (a database URL's PASSWORD) is claimed too.
          claimLeftovers(p, start, end, m.index, null);
          continue;
        }
        // The password of a pair whose user is a marker or a bot token may be a word, so it is claimed only here.
        claim(p.name, value, start, m.index, p.name === 'labeled_credential' && ((stored !== null && anyTaken(stored, m.index, start)) || edgeWithin(edges, 'telegram_bot_token', m.index, start)));
      }
    }
    if (stored && opts.highEntropy) for (const [start, value] of textAfterMarkers(line, stored)) {
      if (isWords(value) || !clearsEntropyGate(value, work) || (taken && anyTaken(taken, start, start + value.length))) continue;
      claim('high_entropy_assignment', value, start, start, true);
    }
    // Credential cells of a Markdown table and cookie values (transcript lane, GST-2768), around anything already claimed.
    const whole = (name: string, start: number, value: string, from: number) => {
      const end = start + value.length, markers = stored && anyTaken(stored, start, end) ? stored : null;
      if (markers || (taken && anyTaken(taken, start, end))) { claimLeftovers({ name }, start, end, from, markers); return; }
      claim(name, value, start, from);
    };
    for (const c of cells) whole('labeled_credential', c.start, c.value, c.start);
    if (opts.transcriptRules === true && COOKIE_PRECHECK_RE.test(line)) for (const c of cookieHeaderValues(masked, inCurl)) whole('cookie_header', c.start, line.slice(c.start, c.start + c.value.length), c.from);
  }
  return hits;
}

/** True when any character in [start, end) is already claimed. */
function anyTaken(taken: Uint8Array, start: number, end: number): boolean {
  for (let k = start; k < end; k++) if (taken[k]) return true;
  return false;
}

const PREVIEW_MAX_CHARS = 160;
/** Raw context kept before / after the hit when the line is longer than the preview. */
const PREVIEW_CONTEXT_BEFORE = 40;
const PREVIEW_CONTEXT_AFTER = 80;

/**
 * Render the finding preview. ENG-9: every claimed span becomes the one
 * canonical `<REDACTED:name>` token — a value never survives into a preview.
 *
 * Only a WINDOW around the hit is rendered, never the whole line: a
 * minified/bundled line can run to hundreds of KB, and redacting the full
 * line once per hit was O(hits × line) (5000 tokens on one 190 KB line took
 * ~2.6 s; 41 ms one-per-line). Lines that fit the preview are rendered whole,
 * so the short-line output is unchanged.
 *
 * Two leak guards on the window: (1) EVERY claimed span on the line that
 * falls inside it is redacted — by POSITION (spans are disjoint and sorted,
 * so each is spliced at its own offset; a union-coverage slice or a value
 * that is a substring of its neighbour needs no replace ordering), so a
 * preview never carries a sibling secret from the same line; (2) the
 * window's edges snap OUTWARD to the boundary of any span they would cut
 * through, so a neighbouring occurrence is redacted whole instead of leaving
 * a fragment at the edge. Ellipses mark whichever edges were cut.
 */
function buildPreview(hit: RawHit): string {
  const { lineText, value, start, pattern } = hit;
  const end = start + value.length;
  let winStart = 0;
  let winEnd = lineText.length;
  if (lineText.length > PREVIEW_MAX_CHARS) {
    winStart = Math.max(0, start - PREVIEW_CONTEXT_BEFORE);
    winEnd = Math.min(lineText.length, end + PREVIEW_CONTEXT_AFTER);
  }
  // Spans never overlap each other (claimed-span dedupe), so sorted by start
  // they are sorted by end too: binary-search the first span ending after
  // winStart, walk while spans begin before winEnd. Snapping an edge to a
  // span boundary cannot pull a further span into the window — one pass.
  const byStart = (hit.spans.byStart ??= previewLineSpans(lineText, hit.spans.all));
  let lo = 0;
  let hi = byStart.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const sp = byStart[mid]!;
    if (sp.start + sp.value.length <= winStart) lo = mid + 1;
    else hi = mid;
  }
  const inWindow: LineSpan[] = [];
  for (let i = lo; i < byStart.length; i++) {
    const span = byStart[i]!;
    if (span.start >= winEnd) break;
    const e = span.start + span.value.length;
    if (span.start < winStart) winStart = span.start;
    if (e > winEnd) winEnd = e;
    inWindow.push(span);
  }
  const pieces: string[] = [];
  let at = winStart;
  for (const span of inWindow) {
    pieces.push(lineText.slice(at, span.start), `<REDACTED:${span.pattern}>`);
    at = span.start + span.value.length;
  }
  pieces.push(lineText.slice(at, winEnd));
  let redacted = pieces.join('').trim();
  let cutLeft = winStart > 0;
  let cutRight = winEnd < lineText.length;
  if (redacted.length > PREVIEW_MAX_CHARS) {
    const at = Math.max(0, redacted.indexOf(`<REDACTED:${pattern}>`));
    const from = Math.max(0, at - PREVIEW_CONTEXT_BEFORE);
    const to = Math.min(redacted.length, from + PREVIEW_MAX_CHARS);
    cutLeft ||= from > 0;
    cutRight ||= to < redacted.length;
    redacted = redacted.slice(from, to);
  }
  return `${cutLeft ? '…' : ''}${redacted}${cutRight ? '…' : ''}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Every named rule the default scan applies (the opt-in `high_entropy_assignment` and `labeled_credential` heuristics excluded), sorted. */
export const NAMED_SECRET_RULES: readonly string[] = [...new Set([...CORE_PATTERNS.map((p) => p.name), 'private_key_pem'])].sort();

const PATTERN_SINCE: ReadonlyMap<string, string> = new Map([
  ...CORE_PATTERNS.flatMap((p): Array<[string, string]> => (p.since ? [[p.name, p.since]] : [])),
  ['private_key_pem', SECURITY_WAVE_SINCE],
]);

/** The gbrain version that added or last changed `pattern`'s rule, if tracked. */
export function patternSince(pattern: string): string | undefined {
  return PATTERN_SINCE.get(pattern);
}

function fingerprintOf(fullHex: string): string {
  return `sha256:${fullHex.slice(0, 16)}`;
}

/** `file` is stamped by scanFiles on the way out, not here. */
function toFinding(hit: RawHit, fullHex: string): SecretFinding {
  const finding: SecretFinding = {
    pattern: hit.pattern,
    line: hit.line,
    redactedPreview: buildPreview(hit),
    fingerprint: fingerprintOf(fullHex),
  };
  const since = PATTERN_SINCE.get(hit.pattern);
  if (since) finding.since = since;
  if (hit.legacyValue !== undefined) finding.legacyFingerprint = fingerprintOf(sha256Hex(hit.legacyValue));
  return finding;
}

/**
 * Scan a text blob. Returns findings with redacted previews — never raw
 * values. Fingerprint-allowlisted values are dropped; path-glob allowlist
 * entries only apply in `scanFiles` (they need a file path).
 */
export function scanText(text: string, opts: ScanOpts = {}): SecretFinding[] {
  const allowlist = opts.allowlist ?? [];
  const out: SecretFinding[] = [];
  for (const hit of scanInternal(text, opts)) {
    const fullHex = sha256Hex(hit.value);
    if (valueAllowlisted(fullHex, allowlist)) continue;
    out.push(toFinding(hit, fullHex));
  }
  return out;
}

/**
 * `scanText` with each claim's absolute span [start, end) in `text` (UTF-16
 * offsets of the claimed value) and `from`, where the match that made it
 * starts: its anchor (`Bearer `, `Authorization: Basic `, an assignment
 * key) or the boundary character before the value. An allowlisted claim keeps
 * its span with `finding: null`, so the windowed scan (secret-scan-stream.ts)
 * can still drop a seam's partial copy of it.
 */
export function scanTextSpans(text: string, opts: ScanOpts = {}): Array<{ start: number; end: number; from: number; hereOnly: boolean; finding: SecretFinding | null }> {
  const allowlist = opts.allowlist ?? [];
  return scanInternal(text, opts).map((hit) => {
    const fullHex = sha256Hex(hit.value);
    return { start: hit.abs, end: hit.abs + hit.value.length, from: hit.from, hereOnly: hit.hereOnly === true, finding: valueAllowlisted(fullHex, allowlist) ? null : toFinding(hit, fullHex) };
  });
}

/** Bytes to sniff for NUL when deciding content is binary. */
export const BINARY_SNIFF_BYTES = 8192;

/** scanFiles skips anything larger (the push gate applies the same cap). */
export const SCAN_MAX_FILE_BYTES = PUSH_SCAN_MAX_FILE_BYTES;

/** True when the first BINARY_SNIFF_BYTES of the buffer contain a NUL byte. */
export function looksBinaryBuffer(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function looksBinary(path: string): boolean {
  try {
    // small files dominate; callers size-cap first
    return looksBinaryBuffer(readFileSync(path));
  } catch {
    return true; // unreadable → skip like a binary
  }
}

/**
 * Scan files on disk. Unreadable and binary (NUL-sniffed) files are skipped.
 * When `opts.workspaceRoot` is set, allowlist path-globs are matched against
 * each file's path relative to that root; fingerprint entries apply as in
 * `scanText`. `finding.file` carries the path exactly as the caller gave it.
 */
export function scanFiles(paths: string[], opts: ScanOpts = {}): SecretFinding[] {
  const allowlist = opts.allowlist ?? [];
  const out: SecretFinding[] = [];
  for (const p of paths) {
    try {
      if (!existsSync(p)) continue;
      const st = statSync(p);
      if (!st.isFile() || st.size > SCAN_MAX_FILE_BYTES) continue;
    } catch {
      continue;
    }
    const rel =
      opts.workspaceRoot && isAbsolute(p) ? relative(opts.workspaceRoot, p) : p;
    if (pathAllowlisted(rel, allowlist)) continue;
    if (looksBinary(p)) continue;
    let text: string;
    try {
      text = readFileSync(p, 'utf-8');
    } catch {
      continue;
    }
    for (const f of withoutRuleAllowed(scanText(text, opts), rel, allowlist, (hit) => opts.onAllowed?.({ ...hit, file: p }))) {
      out.push({ ...f, file: p });
    }
  }
  return out;
}

// ── Corpus-write redaction ──────────────────────────────────────────────────
//
// [S3#2] `redactFindings` replaces every CLAIMED span in place with
// `<REDACTED:pattern>` and reports what was redacted. Allowlisted values are
// left intact — the user declared them safe. The output is rebuilt by
// SPAN-SPLICE, O(text + hits): every hit carries its absolute offset from
// scanInternal, the spans are sorted by offset, and the text between
// consecutive spans is copied through once. (The previous implementation ran
// one full-text `replaceAll` per unique (pattern, value) pair — O(unique
// values × text): a 1 MB transcript with ~5k unique high-entropy values took
// ~3-5 s to redact after a ~70 ms scan.)
//
// `redactions` is one finding per CLAIMED span, in scan order (PEM blocks,
// then line order). A span the union-coverage rule split around an earlier
// claim contributes one record per uncovered slice; an echo (below) adds no
// record — it is not a claim.
//
// SEMANTIC DELTA from the replaceAll form (deliberate): the splice redacts
// exactly the claimed spans, so for every pattern OUTSIDE the echo pass
// `redactFindings(text).text` agrees byte-for-byte with what `scanText(text)`
// reports — a claimed value's bytes at a position the scanner did not claim
// (embedded past its left boundary inside a longer identifier) are left
// as-is, and the corpus write and the push gate see the same findings.
//
// THE ECHO PASS. A `bearer` token is claimed only where its `Bearer ` keyword
// anchors it and a `high_entropy_assignment` value only where its keyword
// does, yet transcripts routinely echo the same value bare (`Authorization:
// Bearer <tok>` in a tool call, then `<tok>` alone in the reply; a pasted
// `PASSWORD=<v>` line, then `<v>` in prose). A vendor or JWT value recurs
// glued to a word (`token_<key>`, `prefix<key>`) where no boundary lets it
// re-match (#7978). So the values those patterns (and `labeled_credential`)
// claim form an ECHO DICTIONARY (value → pattern) and every remaining
// occurrence — bare, or embedded inside a longer identifier — is redacted as
// that pattern's token too. Three bounds keep the pass cheap and
// collision-safe: a value must clear its pattern's floor
// (ECHO_MIN_CHARS_BEARER = ECHO_MIN_CHARS_VENDOR = 20, ECHO_MIN_CHARS_ENTROPY = 12 — the rules' own
// floors, restated so a pattern edit alone can never widen the pass to
// short, collision-prone values; an opted-in `labeled_credential` value
// needs ECHO_MIN_CHARS_LABELED = 8 and must not be a stoplisted word, so
// `pwd: 1234` never scrubs every later "1234"), must be at most
// ECHO_MAX_VALUE_CHARS long,
// and only the first ECHO_MAX_UNIQUE unique bearer, assignment and labeled
// values, the first ECHO_MAX_UNIQUE_VENDOR vendor or jwt values and the first
// ECHO_MAX_UNIQUE_COOKIE cookie values, in claim order, join (three caps, so
// planted vendor strings or a cookie jar never crowd out a bearer's echo). A value past a cap is still redacted at its claimed
// span; only its echoes are the accepted miss.
//
// The pass is a streaming merge over the ORIGINAL text: per value, the
// position of its next occurrence at or beyond the emit cursor (found by
// `indexOf` resuming at the cursor); at each step the leftmost-longest
// occurrence that fits inside the current UNCLAIMED GAP is emitted and the
// cursor advances. Retained state is O(values) however long the text is —
// occurrences are never collected into a list, which on a repetitive tail
// (2 MiB of `A` against 64 claimed values of 20–83 `A`s) meant ~3 M candidate
// objects and ~230 MB of RSS for 64 findings, ahead of message truncation.
// Two earlier forms were also wrong on time: one `replaceAll` per unique
// value was O(unique × text) (why the count cap exists), and a single
// escaped-alternation RegExp was O(text × Σ|values|) on prefix-sharing
// values — 64 claimed bearer values of 4 KB sharing a 4000-char prefix ahead
// of a 1 MB tail of the prefix character took ~24 s (the bearer class is
// unbounded, so an attacker-influenced page can plant them); the per-value
// substring seeks take milliseconds on the same input, and the value-length
// cap bounds each compare. Matching only ever runs over the original text,
// never over emitted `<REDACTED:…>` tokens: a claimed bearer value that
// spells a pattern name (`high_entropy_assignment` is 23 bearer-class
// characters) used to turn a sibling token into `<REDACTED:<REDACTED:bearer>>`
// when the pass ran over the spliced output.
//
// SESSION-WIDE DICTIONARY. A multi-field document (a transcript session:
// message bodies, speaker labels, title, metadata values) must scrub an echo
// in one field of a value claimed in ANOTHER. `planRedaction` scans one
// field and adds its eligible values to a caller-supplied shared map under
// the same floors and the same caps; `applyRedaction` splices later and
// reads the map as it stands THEN — so a caller plans every field first and
// applies afterwards, and a value claimed in the last field is scrubbed from
// the first. `redactFindings` is the one-shot composition for a single text.

/**
 * Floor for a `bearer` value to take part in the echo pass. The `bearer`
 * pattern's own class is `{20,}`, so every claimed value already clears it.
 */
export const ECHO_MIN_CHARS_BEARER = 20;

/**
 * Floor for a `high_entropy_assignment` value to take part in the echo pass —
 * the rule's own value floor (`{12,4096}`), restated.
 */
export const ECHO_MIN_CHARS_ENTROPY = 12;

/**
 * Floor for a vendor-shape or `jwt` value (every core rule but the four
 * catch-alls) to take part in the echo pass (#7978): bearer's floor, so a
 * short, collision-prone value never scrubs its later lookalikes.
 */
export const ECHO_MIN_CHARS_VENDOR = 20;
const NON_ECHO_CORE_PATTERNS = new Set(['bearer', 'db_url_credentials', 'url_credentials', 'basic_auth']);
const VENDOR_ECHO_PATTERNS = new Set(CORE_PATTERNS.map((p) => p.name).filter((name) => !NON_ECHO_CORE_PATTERNS.has(name)));

/**
 * A claimed value longer than this is redacted at its claimed span but does
 * not join the echo dictionary. Bounds the per-candidate compare of the
 * substring sweeps; no real bearer token or assignment value is this long,
 * and an echo of one is the documented, accepted miss.
 */
export const ECHO_MAX_VALUE_CHARS = 512;

/**
 * Cap on the unique bearer, high_entropy_assignment and labeled_credential
 * values (together, claim order, first N) the echo pass will look for. Keeps
 * the pass a bounded number of linear sweeps; an echo of a value past the cap
 * is the documented, accepted miss.
 */
export const ECHO_MAX_UNIQUE = 64;

/**
 * Separate cap on the unique vendor-shape and `jwt` values (claim order, first
 * N) in the echo dictionary. Planted vendor-shaped strings fill only this cap,
 * never ECHO_MAX_UNIQUE, so they cannot crowd out a later bearer token or
 * assignment value whose bare echo only the dictionary scrubs (#7978).
 */
export const ECHO_MAX_UNIQUE_VENDOR = 32;

/** Echo dictionary: claimed value → the pattern that claimed it first. */
export type EchoDictionary = Map<string, string>;

export interface RedactOpts extends ScanOpts {
  /**
   * Shared echo dictionary. `planRedaction` ADDS the eligible values it
   * claims (shared floors and caps, claim order); `applyRedaction` reads the
   * map at apply time. Pass one map across every field of a document for
   * session-wide echo coverage. Default: a fresh map per `planRedaction`.
   */
  echoValues?: EchoDictionary;
}

/** The scan half of a redaction: what `applyRedaction` splices. */
export interface RedactionPlan {
  /** One finding per claimed span, scan order — the receipt count. */
  redactions: SecretFinding[];
  /** The echo dictionary this plan fed (the caller's map when one was given). */
  echoValues: EchoDictionary;
  /** The original text (splice input). */
  text: string;
  /** Claimed spans, sorted by absolute offset. */
  claimed: Array<{ abs: number; end: number; pattern: string; hereOnly?: boolean }>;
  /** The caller's work counters, carried to `applyRedaction` (echo sweeps are counted there). */
  work?: ScanWork;
}

function addEchoValue(into: EchoDictionary, pattern: string, value: string): void {
  if (pattern === 'labeled_credential' && !labeledEchoEligible(value)) return;
  const floor =
    pattern === 'bearer'
      ? ECHO_MIN_CHARS_BEARER
      : pattern === 'high_entropy_assignment'
        ? ECHO_MIN_CHARS_ENTROPY
        : pattern === 'labeled_credential'
          ? ECHO_MIN_CHARS_LABELED
          : pattern === 'cookie_header'
            ? ECHO_MIN_CHARS_ENTROPY
          : VENDOR_ECHO_PATTERNS.has(pattern) ? ECHO_MIN_CHARS_VENDOR : Infinity;
  if (value.length < floor || value.length > ECHO_MAX_VALUE_CHARS || into.has(value)) return;
  const bucket = (p: string): 'cookie' | 'share_link' | 'vendor' | 'shared' => (p === 'cookie_header' ? 'cookie' : p === 'password_manager_share_link' ? 'share_link' : VENDOR_ECHO_PATTERNS.has(p) ? 'vendor' : 'shared');
  let used = 0;
  for (const claimedBy of into.values()) if (bucket(claimedBy) === bucket(pattern)) used++;
  if (used >= { cookie: ECHO_MAX_UNIQUE_COOKIE, share_link: ECHO_MAX_UNIQUE_COOKIE, vendor: ECHO_MAX_UNIQUE_VENDOR, shared: ECHO_MAX_UNIQUE }[bucket(pattern)]) return;
  into.set(value, pattern);
  const alts = pattern === 'password_manager_share_link' ? shareLinkValueForms(value) : value.includes('\\/') ? [value.replaceAll('\\/', '/')] : [];
  for (const alt of alts) addEchoValue(into, pattern, alt);
}

/**
 * Scan `text` for redaction: findings (allowlist applied), the claimed spans
 * to splice, and the eligible echo values added to `opts.echoValues` (or a
 * fresh map). Pure with respect to `text`; the only side effect is feeding
 * the shared dictionary.
 */
export function planRedaction(text: string, opts: RedactOpts = {}): RedactionPlan {
  const allowlist = opts.allowlist ?? [];
  const echoValues = opts.echoValues ?? new Map<string, string>();
  const redactions: SecretFinding[] = [];
  const claimed: RedactionPlan['claimed'] = [];
  for (const hit of scanInternal(text, opts)) {
    const fullHex = sha256Hex(hit.value);
    if (valueAllowlisted(fullHex, allowlist)) continue;
    redactions.push(toFinding(hit, fullHex));
    claimed.push({ abs: hit.abs, end: hit.abs + hit.value.length, pattern: hit.pattern, ...(hit.hereOnly ? { hereOnly: true } : {}) });
    if (!hit.hereOnly) addEchoValue(echoValues, hit.pattern, hit.value);
  }
  claimed.sort((a, b) => a.abs - b.abs);
  return { redactions, echoValues, text, claimed, ...(opts.work ? { work: opts.work } : {}) };
}

/**
 * Echo-sweep state for one `applyRedaction` call: the dictionary values
 * longest-first (a tie at one position resolves to the longest, so a value
 * that is a prefix of another never cuts the longer echo short) and, per
 * value, the position of its next occurrence at or beyond the emit cursor
 * (-1 once exhausted). Occurrences are discovered LAZILY as the cursor
 * advances and are never materialized as a list: a repetitive tail (2 MiB of
 * `A` against 64 claimed values of 20–83 `A`s) has O(text × Σ 1/|value|)
 * non-overlapping occurrences — ~3 M candidate objects, ~230 MB of RSS for
 * 64 findings when they were collected up front — while this state is
 * O(values) however long the text is. Each value's `indexOf` resumes at the
 * cursor and is re-sought only once the cursor has passed its cached
 * position, so the whole sweep stays O(values × text).
 */
interface EchoSweep {
  values: string[];
  tokens: string[];
  next: Int32Array;
}

function startEchoSweep(text: string, dict: EchoDictionary): EchoSweep {
  const entries = [...dict].sort((a, b) => b[0].length - a[0].length);
  const values = entries.map((e) => e[0]);
  const tokens = entries.map((e) => `<REDACTED:${e[1]}>`);
  const next = new Int32Array(values.length);
  for (let k = 0; k < values.length; k++) next[k] = indexOutsideMarkers(text, values[k]!);
  return { values, tokens, next };
}

/**
 * Splice a plan: `<REDACTED:pattern>` over every claimed span, and over every
 * echo-dictionary occurrence that lies ENTIRELY inside an unclaimed gap,
 * leftmost-longest. The dictionary is read now, not at plan time — a caller
 * that planned several fields into one map gets every field's values here.
 * Output is emitted incrementally as the cursor advances; nothing but the
 * output parts and the O(values) sweep state is retained.
 */
export function applyRedaction(plan: RedactionPlan): string {
  const { text, claimed, echoValues } = plan;
  if (claimed.length === 0 && echoValues.size === 0) return text;
  const sweep = echoValues.size > 0 ? startEchoSweep(text, echoValues) : null;
  if (sweep && plan.work) plan.work.echoSweeps++;
  const parts: string[] = [];
  // Copy text[from, to) through, splicing the echo occurrences inside it. At
  // each step the leftmost (then longest) occurrence at or beyond the cursor
  // that fits before `to` is emitted; one that runs into the claimed span
  // ahead is left alone and re-sought past that span — matching never
  // touches an emitted token.
  const emitGap = (from: number, to: number): void => {
    let at = from;
    if (sweep) {
      const { values, tokens, next } = sweep;
      while (at < to) {
        let best = -1;
        let bestPos = to;
        for (let k = 0; k < values.length; k++) {
          let p = next[k]!;
          if (p === -1) continue;
          if (p < at) {
            p = indexOutsideMarkers(text, values[k]!, at);
            next[k] = p;
            if (p === -1) continue;
          }
          if (p >= bestPos || p + values[k]!.length > to) continue;
          best = k;
          bestPos = p;
        }
        if (best === -1) break;
        if (bestPos > at) parts.push(text.slice(at, bestPos));
        parts.push(tokens[best]!);
        at = bestPos + values[best]!.length;
      }
    }
    if (at < to) parts.push(text.slice(at, to));
  };
  let cur = 0;
  for (const c of claimed) {
    if (c.end <= cur) continue; // fully inside an already-emitted span
    if (c.abs > cur) emitGap(cur, c.abs);
    // Per-line spans are disjoint by construction; one can only overlap a
    // whole-text PEM block (a bearer value whose class admits `-` running
    // into the block's `-----BEGIN`). The uncovered tail of the later span is
    // emitted as its own token rather than skipped, so nothing claimed is
    // ever left in the output.
    parts.push(`<REDACTED:${c.pattern}>`);
    cur = c.end;
  }
  emitGap(cur, text.length);
  return parts.join('');
}

/**
 * Corpus-write mode [S3#2] for a single text: plan + apply. Returns the
 * redacted text, one finding per claimed span, and the echo dictionary the
 * call collected (see the section comment above for every bound).
 */
export function redactFindings(
  text: string,
  opts: RedactOpts = {},
): { text: string; redactions: SecretFinding[]; echoValues: EchoDictionary } {
  const plan = planRedaction(text, opts);
  return { text: applyRedaction(plan), redactions: plan.redactions, echoValues: plan.echoValues };
}
