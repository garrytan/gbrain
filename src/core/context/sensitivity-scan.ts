/**
 * sensitivity-scan.ts — composed detector for compiled-context entries
 * (cathedral-5, plan D4').
 *
 * DETECTOR, NOT REDACTOR: any content hit means the caller drops the whole
 * page entry (compile-view.ts) and reports the finding. Findings NEVER
 * contain the matched text — family + fingerprint only (the caller adds the
 * slug).
 *
 * Composition, IN ORDER:
 *   (a) secret-scan `scanText` (named key prefixes, whole-block PEM) with
 *       the `.gbrain-scan-allow` fingerprint allowlist EXPLICITLY loaded —
 *       `scanText` defaults to an EMPTY allowlist [CX2-15], so the escape
 *       hatch only works if we load and pass it here;
 *   (b) `findPii` over the ordered PII_PATTERNS array
 *       (eval-capture-scrub.ts — phone/SSN/JWT/Bearer/Luhn-gated CC). An
 *       email address is ordinary page content here and is no finding; text
 *       that only looks like one is (address-logins.ts);
 *   (c) the hardcoded private path-shape family + the operator word
 *       blocklist, ported from scripts/check-no-pii-in-agent-voice.sh
 *       (the MECHANISM — pipe-separated case-insensitive word-boundary
 *       alternation — not that script's loosened POSIX-ERE shape regexes);
 *   (d) the operator pattern file via `loadUserPatterns`
 *       (skillpack/harvest-lint.ts). The shipped name, email and channel
 *       patterns there are for publishing a skill, not for the user's own
 *       context.
 *
 * UNIFORM ESCAPE HATCH: every family's findings carry a
 * `sha256:<hex16>` fingerprint of the matched value, honored by the same
 * `<workspaceRoot>/.gbrain-scan-allow` file secret-scan uses (one
 * glob-or-fingerprint per line). An operator can un-drop any false
 * positive, not just secrets.
 *
 * FAILURE TAXONOMY:
 *   - CONTENT hit  → finding in the returned array (caller drops the entry).
 *   - CONFIG/loader failure (malformed operator regex, malformed blocklist,
 *     unreadable-but-present allowlist file, scanner module error during
 *     load) → `SensitivityScanConfigError` THROWN from
 *     `loadSensitivityConfig` — the caller aborts the whole run without
 *     writing. "Drop on config error" could overwrite a good compiled file
 *     with header-only output; aborting cannot.
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { findPii } from '../eval-capture-scrub.ts';
import {
  SCAN_ALLOW_FILENAME,
  scanText,
  TRANSCRIPT_LANE_SCAN_OPTS,
  valueAllowlisted,
} from '../secret-scan.ts';
import { labeledValueIsCredential } from '../secret-scan-labeled.ts';
import { loginAddresses, PASSWORD_WORD } from '../address-logins.ts';
import type { ImportRedactionPattern } from '../transcripts/render.ts';
import { loadUserPatterns } from '../skillpack/harvest-lint.ts';
import { defaultUserPatternsPath } from '../transcripts/render.ts';

// ── Types ───────────────────────────────────────────────────────────────────

export interface SensitivityFinding {
  /**
   * Which detector fired: `secret:<pattern>` (secret-scan name),
   * `pii:<family>` (PII_PATTERNS family), `path`, `blocklist`, or
   * `pattern-file`. Stable vocabulary — consumed by compile meta + stderr.
   */
  family: string;
  /**
   * `sha256:<first-16-hex>` of the matched value — the allowlist key.
   * NEVER the matched text.
   */
  fingerprint: string;
}

export class SensitivityScanConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SensitivityScanConfigError';
  }
}

export interface SensitivityConfigOpts {
  /**
   * Workspace root holding `.gbrain-scan-allow`. Absent file → empty
   * allowlist (valid state); PRESENT but unreadable → config error.
   */
  workspaceRoot?: string;
  /**
   * Operator word blocklist, pipe-separated (`name-a|name-b`). Defaults to
   * the AGENT_VOICE_PII_BLOCKLIST env var — the same contract as the
   * agent-voice CI guard. Empty/unset → family disabled.
   */
  blocklist?: string;
  /** Operator pattern file path (defaults to ~/.gbrain/harvest-private-patterns.txt). */
  userPatternsPath?: string;
}

/** Loaded-and-validated scan configuration. Loading throws; scanning never does. */
export interface SensitivityScanConfig {
  allowlist: string[];
  blocklistRe: RegExp | null;
  patterns: ImportRedactionPattern[];
}

// ── Path-shape family (ported from check-no-pii-in-agent-voice.sh) ──────────

/** Hardcoded private filesystem prefixes. Extend as new deployment shapes emerge. */
export const PATH_SHAPE_RES: readonly RegExp[] = [
  /\/data\/\.openclaw\//g,
  /\/private\/[a-z0-9_-]+\/workspace\//g,
];

// ── Config loading (throws typed errors — the abort lane) ───────────────────

/** Strict allowlist load: absent → []; present-but-unreadable → THROW. */
function loadAllowlistStrict(workspaceRoot?: string): string[] {
  if (!workspaceRoot) return [];
  // workspaceRoot is the operator's own workspace root (trusted local CLI
  // plane; compile-context is refused on thin clients) joined with a literal.
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
  const p = join(workspaceRoot, SCAN_ALLOW_FILENAME);
  if (!existsSync(p)) return [];
  let raw: string;
  try {
    raw = readFileSync(p, 'utf-8');
  } catch (err) {
    throw new SensitivityScanConfigError(
      `Cannot read allowlist ${p}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
}

/** Compile the operator blocklist (pipe-separated words → \b-anchored alternation). */
function compileBlocklist(blocklist: string | undefined): RegExp | null {
  const src = (blocklist ?? '').trim();
  if (!src) return null;
  try {
    // Operator-authored config on the trusted local plane (same posture as
    // the operator pattern file): a malformed pattern throws a typed CONFIG
    // error below and the whole compile run ABORTS without writing — the
    // documented fail-closed lane. Never fed remote/untrusted input.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    return new RegExp(`\\b(?:${src})\\b`, 'gi');
  } catch (err) {
    throw new SensitivityScanConfigError(
      `Malformed operator blocklist: ${(err as Error).message}`,
      { cause: err },
    );
  }
}

/**
 * Load + validate everything the scan needs. EVERY loader failure surfaces
 * here as SensitivityScanConfigError so callers get one abort seam before
 * any content is scanned or any file is written.
 */
export function loadSensitivityConfig(
  opts: SensitivityConfigOpts = {},
): SensitivityScanConfig {
  const allowlist = loadAllowlistStrict(opts.workspaceRoot);
  const blocklistRe = compileBlocklist(opts.blocklist ?? process.env.AGENT_VOICE_PII_BLOCKLIST);
  let patterns: ImportRedactionPattern[];
  try {
    // Malformed regex in the operator pattern file throws at load time
    // (harvest-lint.ts PrivacyLintConfigError) — rewrapped into this
    // module's single typed error.
    patterns = loadUserPatterns(opts.userPatternsPath ?? defaultUserPatternsPath());
  } catch (err) {
    throw new SensitivityScanConfigError(
      `Operator pattern file failed to load: ${(err as Error).message}`,
      { cause: err },
    );
  }
  return { allowlist, blocklistRe, patterns };
}

// ── Scanning (pure; content hits only) ──────────────────────────────────────

export function fingerprintValue(value: string): { fingerprint: string; fullHex: string } {
  const fullHex = createHash('sha256').update(value).digest('hex');
  return { fingerprint: `sha256:${fullHex.slice(0, 16)}`, fullHex };
}

/** Push a finding unless its value is fingerprint-allowlisted. */
function pushUnlessAllowed(
  out: SensitivityFinding[],
  family: string,
  value: string,
  allowlist: string[],
): void {
  const { fingerprint, fullHex } = fingerprintValue(value);
  if (valueAllowlisted(fullHex, allowlist)) return;
  out.push({ family, fingerprint });
}

/** Scan `text` with one global regex, reporting each match under `family`. */
function scanRegexFamily(
  out: SensitivityFinding[],
  text: string,
  re: RegExp,
  family: string,
  allowlist: string[],
): void {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++; // zero-width safety
      continue;
    }
    pushUnlessAllowed(out, family, m[0], allowlist);
  }
}

/**
 * Scan one rendered entry. Returns ALL findings in deterministic family
 * order (secret → pii → path → blocklist → pattern-file); the caller drops
 * the entry on any finding and typically reports the first. Pure — config
 * problems were already surfaced by `loadSensitivityConfig`.
 */
export function scanSensitive(
  text: string,
  config: SensitivityScanConfig,
): SensitivityFinding[] {
  if (!text) return [];
  const out: SensitivityFinding[] = [];

  // (a) Secrets — scanText applies the fingerprint allowlist itself.
  const secretFingerprints = new Set<string>();
  for (const f of scanText(text, { allowlist: config.allowlist })) {
    out.push({ family: `secret:${f.pattern}`, fingerprint: f.fingerprint });
    secretFingerprints.add(f.fingerprint);
  }

  // (b) PII — detection over the ordered PII_PATTERNS families. secret-scan
  // OWNS the credential-shaped families it also matches (jwt, bearer): a
  // value the secret pass already reported is not reported a second time
  // under `pii:*`. Dedupe is by fingerprint, not by family name, so a short
  // bearer token under the secret-scan floor still reaches `pii:bearer`, and
  // `Bearer <vendor key>` collapses onto the vendor finding. The PII bearer
  // match includes the `Bearer ` keyword; the token-only fingerprint is the
  // one secret-scan emits, so both spellings are checked.
  const logins = new Set(loginAddresses(text).map(f => f.start));
  for (const f of findPii(text)) {
    if (f.family === 'email' && !logins.has(f.start)) continue;
    const value = text.slice(f.start, f.end);
    const tokenOnly = value.replace(/^[Bb]earer\s+/, '');
    if (
      secretFingerprints.has(fingerprintValue(value).fingerprint) ||
      secretFingerprints.has(fingerprintValue(tokenOnly).fingerprint)
    ) continue;
    pushUnlessAllowed(out, `pii:${f.family}`, value, config.allowlist);
  }

  // (c1) Private path shapes.
  for (const re of PATH_SHAPE_RES) {
    scanRegexFamily(out, text, re, 'path', config.allowlist);
  }

  // (c2) Operator word blocklist.
  if (config.blocklistRe) {
    scanRegexFamily(out, text, config.blocklistRe, 'blocklist', config.allowlist);
  }

  // (d) Operator pattern file (the user's patterns only).
  for (const { regex } of config.patterns) {
    scanRegexFamily(out, text, regex, 'pattern-file', config.allowlist);
  }

  return out;
}

const LOGIN_WORD = `(?:${PASSWORD_WORD}|(?<![a-z])(?:pass|pw|sshpass|log[ -]?in|creds?|credentials?|secret|token|api[ _-]?key)(?![a-z]))`;
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal; bounded quantifiers
const LOGIN_WORD_RE = new RegExp(LOGIN_WORD, 'i');
/** A password of plain letters: only where the sentence says that it is one. */
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compile-time literal; bounded quantifiers
const SAID_PASSWORD_RE = new RegExp(
  `(?:(?:with|and|mit|und|con|avec|et|/|,)\\s{1,4}(?:the\\s|a\\s)?${PASSWORD_WORD}\\s{1,4}|(?:${PASSWORD_WORD}|(?<![a-z])(?:pass|pw)(?![a-z]))["'\`*_]{0,4}(?:\\s(?:for|of|für|pour|de)\\s\\S{3,128}?)?\\s{0,4}(?:[:=：]|-|–|—|\\s(?:is|was|ist|es|est))["'\`*_(\\s]{0,8})([^\\s"'\`]{3,128})`
  + `|([^\\s"'\`]{3,128})["'\`*_)]{0,4}\\s(?:is|was|ist)\\s(?:[a-z]{1,12}\\s){0,3}${PASSWORD_WORD}(?![a-z])(?!\\s(?:manager|policy))`, 'gi');
/** `pin 4711`. */
const PIN_RE = /(?<![a-z])(?:pin|passcode)["'`*_]{0,4}\s{0,4}(?:[:=：-]|is|was)?\s{0,4}(\d{4,12})(?!\d)/gi;
/** A date, quarter, version, number with a unit or issue reference; a page's name; the password manager. */
const NOT_TYPED_RE = /^(?:q[1-4][-/']?\d{2,4}|\d{2,4}[-/]?q[1-4]|v?\d[\d.,:/-]*|\d+[a-z]{1,4}|\d+(?:st|nd|rd|th)-.*|\d{4}-\d{2}-\d{2}t.*|1password.*|[a-z0-9-]+(?:\/[a-z0-9-]+)+|\S+\.[a-z]{2,4})$/i;
const REFERENCE_RE = /^(?:[A-Z]{1,8}-?\d{1,6}|[@#+].*)$/;
const bare = (word: string) => word.replace(/^["'`(*_[]+|["'`)*_\].,;:?]+$/g, '');
const looksTyped = (value: string) => value.length >= 6 && /[a-z]/i.test(value) && /[\d!$^*~]/.test(value) && !value.includes('@')
  && !NOT_TYPED_RE.test(value) && !REFERENCE_RE.test(value) && labeledValueIsCredential(value, 'pair');

/**
 * A password on an entry that has an email address, for compiled context. The address alone used to keep such a page out
 * of the file; it is ordinary content now, a password typed beside it is not. An entry without an address is read as
 * before, and a page left out for nothing is named with its fingerprint like every other one.
 */
export function scanLogins(text: string, config: SensitivityScanConfig): SensitivityFinding[] {
  const addresses = findPii(text).filter(f => f.family === 'email');
  if (!addresses.length) return [];
  const out: SensitivityFinding[] = scanText(text, { allowlist: config.allowlist, ...TRANSCRIPT_LANE_SCAN_OPTS })
    .map(f => ({ family: `secret:${f.pattern}`, fingerprint: f.fingerprint }));
  const found = (value: string) => pushUnlessAllowed(out, 'secret:labeled_credential', value, config.allowlist);
  for (const [, after, before] of text.matchAll(SAID_PASSWORD_RE)) {
    const value = bare(after ?? before!);
    if (value.length >= 4 && !value.includes('@') && !/^1password/i.test(value) && labeledValueIsCredential(value, 'single')) found(value);
  }
  for (const [, digits] of text.matchAll(PIN_RE)) found(digits!);
  for (const line of text.split('\n')) {
    if (LOGIN_WORD_RE.test(line)) for (const word of line.split(/\s+/)) if (looksTyped(bare(word))) found(bare(word));
  }
  // Right beside the address, whatever stands between them.
  for (const { start, end } of addresses) {
    const next = /^["'`*_>)\]]{0,4}(\s{0,4}[/:|]\s{0,4}|\s{0,4}(?:[,;]|-|–|—|\(|=)?\s{0,4})["'`*_(]{0,4}([^\s"'`|]{4,128})/.exec(text.slice(end, end + 160));
    const last = /([^\s"'`|]{4,128})["'`*_)]{0,4}\s{0,4}(?:[/:|,;-]|–|—)?\s{0,4}["'`*_(<[]{0,4}$/.exec(text.slice(Math.max(0, start - 160), start));
    const value = next ? bare(next[2]!) : '';
    // Plain letters count when they are joined to the address (`ADDRESS:WORD`) or are several words in one (`ADDRESS / WORD-WORD`).
    const joined = next?.[1] === ':' || (/[/:]/.test(next?.[1] ?? '') && /[-_.]/.test(value));
    if (value && (looksTyped(value) || (joined && /^[\w.-]{4,}$/.test(value) && !NOT_TYPED_RE.test(value) && labeledValueIsCredential(value, 'single')))) found(value);
    if (last && looksTyped(bare(last[1]!))) found(bare(last[1]!));
  }
  return out;
}

/**
 * The one diagnostic line for an entry dropped by the scan: reason, family,
 * fingerprint and the recovery hint. Content-free by construction (the slug
 * is the page id the caller already reports; the value is never passed in).
 */
export function formatSensitivityDrop(
  drop: { slug: string; family: string; fingerprint: string },
  workspaceRoot: string,
): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
  const allowPath = join(workspaceRoot, SCAN_ALLOW_FILENAME);
  return `omitted ${drop.slug} from the compiled context (reason: sensitivity_scan, pattern: ${drop.family}, ` +
    `fingerprint: ${drop.fingerprint}). Remove the value from the page; if it is a reviewed false positive, ` +
    `add the line "${drop.fingerprint}" to ${allowPath}.`;
}
