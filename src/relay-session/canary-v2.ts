/**
 * Full-closure non-self-referential compiled canary, transitive forbidden-import
 * walker, bidirectional src/relay/ isolation guard, and startup admission gate
 * for GBrain Agent Relay v2 (`gbrain relay canary --v2`).
 */
import { createHash } from 'node:crypto';
import { connect as connectTcp, createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { VERSION } from '../version.ts';
import {
  authenticateRelayV2Request,
  classifyListenerRouteClass,
  createDefaultRelayV2RateLimiters,
  signRelayV2Ed25519Request,
} from './auth.ts';
import { relayCanaryRequiredError } from './errors.ts';
import { authorizeRelayV2Grant, generateRelayV2Ed25519Keypair, issueRelayV2Grant } from './grants.ts';
import { RelayV2StoreSecurityError } from './paths.ts';
import {
  RELAY_V2_FILE_DIGESTS,
  RELAY_V2_BIDIRECTIONAL_ISOLATION_CLEAN,
  RELAY_V2_FORBIDDEN_IMPORTS_CLEAN,
} from './relay-session-digests.generated.ts';
import {
  RELAY_V2_STREAM_STALL_NOTICE,
  RelayV2StreamSanitizer,
  buildEnvSecretNeedles,
  relayV2Sanitize,
} from './sanitize.ts';
import { buildCleanHarnessEnv } from './drivers/acp-stdio.ts';
import { runCanaryWorkerQuarantineCheck } from './quarantine.ts';
import { openRelayV2Store, type RelayV2Store } from './store.ts';
import { resolveWorkerUdsPath } from './worker-uds.ts';
import {
  RELAY_V1_TOKEN_PREFIX,
  RELAY_V2_DEFAULT_CANARY_TTL_HOURS,
  RELAY_V2_DEFAULT_HOST,
  RELAY_V2_DEFAULT_PORT,
  RELAY_V2_SQLITE_SCHEMA_VERSION,
  RELAY_V2_TOKEN_PREFIX,
  type RelayV2CanaryCheck,
  type RelayV2CanaryReceipt,
  type RelayV2GrantRecord,
  type RelayV2CanaryRunRecord,
  type RelayV2ListenerRouteClass,
} from './types.ts';

const lf = (text: string): string => text.replace(/\r\n/g, '\n');

export const RELAY_V2_REPO_ROOT = resolve(import.meta.dir, '..', '..');
export const RELAY_V2_SOURCE_DIR = resolve(import.meta.dir);

/**
 * The 15 mandatory forbidden import patterns across the entire transitive
 * closure of src/relay-session/** (Section 2.3).
 */
export const FORBIDDEN_RELAY_V2_PATTERNS: readonly RegExp[] = [
  /core\/engine(?:\.ts|\/|$)/,
  /engine-factory/,
  /pglite-engine/,
  /postgres-engine/,
  /rust-engine/,
  /core\/operations(?:\.ts|\/|$)/,
  /operation-manifest/,
  /mcp\/dispatch/,
  /mcp\/tool-defs/,
  /mcp\/instructions/,
  /mcp\/hidden-tool-hint/,
  /mcp\/surface(?:\.ts|\/|$)/,
  /mcp-surface-names/,
  /openclaw-context-engine/,
  /openclaw-core/,
];

/** Exact identifier forbidden anywhere in src/relay-session/** code. */
const FORBIDDEN_ENGINE_IDENT_RE = new RegExp(`\\b${'Brain' + 'Engine'}\\b`);

/**
 * Strict allowlist of engine-free files outside src/relay-session/ permitted
 * inside the transitive runtime closure.
 */
const ALLOWED_EXTERNAL_EXACT = new Set<string>([
  'src/core/fs-durable.ts',
  'src/core/net-guard.ts',
  'src/core/spawn.ts',
  'src/core/bun-start-flags.ts',
  'src/core/creds/errors.ts',
  'src/core/creds/vault-seal.ts',
  'src/core/custody/key-file.ts',
  'src/core/timing-safe.ts',
  'src/core/secret-scan.ts',
  'src/core/page-size-policy.ts',
  'src/core/url-redact.ts',
  'src/mcp/rate-limit.ts',
  'src/version.ts',
  'package.json',
]);

function isAllowedExternalPath(repoRel: string): boolean {
  if (ALLOWED_EXTERNAL_EXACT.has(repoRel)) return true;
  if (/^src\/core\/secret-scan-[a-z0-9-]+\.ts$/.test(repoRel)) return true;
  return false;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

type TsToken =
  | { kind: 'id'; value: string }
  | { kind: 'str'; value: string }
  | { kind: 'tpl_expr'; value: string }
  | { kind: 'punct'; value: string };

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'instanceof', 'void', 'delete', 'new', 'await', 'yield',
]);

/** Minimal comment/string/template/regex-aware TS lexer for zero-dep import closure inspection. */
function tokenizeTs(source: string): TsToken[] {
  const tokens: TsToken[] = [];
  let i = 0;
  const len = source.length;
  const tplBraceStack: number[] = [];

  const canStartRegex = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.kind === 'id') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.kind === 'str') return false;
    return prev.value !== ')' && prev.value !== ']' && prev.value !== '}';
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      let val = '';
      while (i < len && source[i] !== q) {
        if (source[i] === '\\' && i + 1 < len) {
          val += source[i + 1]!;
          i += 2;
        } else {
          val += source[i]!;
          i++;
        }
      }
      if (i < len) i++;
      tokens.push({ kind: 'str', value: val });
      continue;
    }
    if (ch === '`') {
      i++;
      let val = '';
      let hasExpr = false;
      while (i < len && source[i] !== '`') {
        if (source[i] === '\\' && i + 1 < len) {
          val += source[i + 1]!;
          i += 2;
        } else if (source[i] === '$' && source[i + 1] === '{') {
          hasExpr = true;
          i += 2;
          tplBraceStack.push(0);
          break;
        } else {
          val += source[i]!;
          i++;
        }
      }
      if (!hasExpr) {
        if (i < len && source[i] === '`') i++;
        tokens.push({ kind: 'str', value: val });
      } else {
        tokens.push({ kind: 'tpl_expr', value: '`' });
      }
      continue;
    }
    if (ch === '}' && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === 0) {
      tplBraceStack.pop();
      i++;
      while (i < len && source[i] !== '`') {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '$' && source[i + 1] === '{') {
          i += 2;
          tplBraceStack.push(0);
          break;
        } else {
          i++;
        }
      }
      if (i < len && source[i] === '`') i++;
      tokens.push({ kind: 'punct', value: '`' });
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      i++;
      let inClass = false;
      while (i < len) {
        const rc = source[i]!;
        if (rc === '\\') {
          i += 2;
        } else if (rc === '[') {
          inClass = true;
          i++;
        } else if (rc === ']') {
          inClass = false;
          i++;
        } else if (rc === '/' && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(source[i]!)) i++;
          break;
        } else if (rc === '\n') {
          break;
        } else {
          i++;
        }
      }
      tokens.push({ kind: 'punct', value: '/re/' });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$]/.test(source[end]!)) end++;
      tokens.push({ kind: 'id', value: source.slice(i, end) });
      i = end;
      continue;
    }
    if (ch === '{' && tplBraceStack.length > 0) {
      tplBraceStack[tplBraceStack.length - 1] = tplBraceStack[tplBraceStack.length - 1]! + 1;
    } else if (ch === '}' && tplBraceStack.length > 0) {
      tplBraceStack[tplBraceStack.length - 1] = tplBraceStack[tplBraceStack.length - 1]! - 1;
    }
    tokens.push({ kind: 'punct', value: ch });
    i++;
  }
  return tokens;
}

export interface ExtractedModuleImports {
  specifiers: string[];
  dynamicOffenders: string[];
}

export function extractModuleImports(source: string): ExtractedModuleImports {
  const tokens = tokenizeTs(source);
  const specifiers = new Set<string>();
  const dynamicOffenders: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1] : null;
    if (tok.kind !== 'id') continue;

    if (tok.value === 'createRequire') {
      const t1 = tokens[i + 1];
      if (t1?.kind === 'punct' && t1.value === '(') {
        dynamicOffenders.push('dynamic createRequire() call is forbidden in relay-v2 closure');
      }
      continue;
    }

    // Catch bare require(...), obj.require(...), and import.meta.require(...).
    if (tok.value === 'require') {
      const t1 = tokens[i + 1];
      const t2 = tokens[i + 2];
      const t3 = tokens[i + 3];
      if (t1?.kind === 'punct' && t1.value === '(') {
        if (t2?.kind === 'str' && t3?.kind === 'punct' && t3.value === ')') {
          specifiers.add(t2.value);
        } else {
          dynamicOffenders.push('non-static require(...) specifier is forbidden in relay-v2 closure');
        }
      }
      continue;
    }

    if (prev?.kind === 'punct' && prev.value === '.') continue;

    if (tok.value === 'import') {
      const t1 = tokens[i + 1];
      const t2 = tokens[i + 2];
      const t3 = tokens[i + 3];
      if (t1?.kind === 'str') {
        specifiers.add(t1.value);
        continue;
      }
      if (t1?.kind === 'punct' && t1.value === '(') {
        if (t2?.kind === 'str' && t3?.kind === 'punct' && t3.value === ')') {
          specifiers.add(t2.value);
        } else {
          dynamicOffenders.push('non-static import(...) specifier is forbidden in relay-v2 closure');
        }
        continue;
      }
      if (t1?.kind === 'punct' && t1.value === '.') continue; // import.meta
      for (let j = i + 1; j < tokens.length; j++) {
        const cur = tokens[j]!;
        if (cur.kind === 'punct' && cur.value === ';') break;
        if (cur.kind === 'id' && cur.value === 'from') {
          const next = tokens[j + 1];
          if (next?.kind === 'str') specifiers.add(next.value);
          break;
        }
      }
      continue;
    }

    if (tok.value === 'export') {
      const t1 = tokens[i + 1];
      if (!t1) continue;
      const isReexportStart =
        (t1.kind === 'punct' && (t1.value === '*' || t1.value === '{')) ||
        (t1.kind === 'id' && t1.value === 'type');
      if (!isReexportStart) continue;
      let braceDepth = 0;
      for (let j = i + 1; j < tokens.length; j++) {
        const cur = tokens[j]!;
        if (cur.kind === 'punct' && cur.value === '{') braceDepth++;
        else if (cur.kind === 'punct' && cur.value === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
          const after = tokens[j + 1];
          if (braceDepth === 0 && after?.kind === 'id' && after.value === 'from') {
            const target = tokens[j + 2];
            if (target?.kind === 'str') specifiers.add(target.value);
            break;
          }
          if (braceDepth === 0) break;
        } else if (braceDepth === 0 && cur.kind === 'punct' && cur.value === ';') {
          break;
        } else if (braceDepth === 0 && cur.kind === 'id' && cur.value === 'from') {
          const target = tokens[j + 1];
          if (target?.kind === 'str') specifiers.add(target.value);
          break;
        }
      }
    }
  }

  return { specifiers: [...specifiers].sort(), dynamicOffenders };
}

/** Extract all static import/export, dynamic import(), and require() specifiers from TS source. */
export function extractModuleSpecifiers(source: string): string[] {
  return extractModuleImports(source).specifiers;
}

function hasForbiddenIdentifierToken(source: string): boolean {
  const tokens = tokenizeTs(source);
  for (const t of tokens) {
    if (t.kind === 'id' && FORBIDDEN_ENGINE_IDENT_RE.test(t.value)) return true;
  }
  return false;
}

const EXECUTABLE_MODULE_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

function collectExecutableFilesUnder(
  absDir: string,
  excludeRelative: ReadonlySet<string> = new Set(),
): string[] {
  if (!existsSync(absDir)) return [];
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const abs = join(dir, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      const st = statSync(abs);
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (
        EXECUTABLE_MODULE_RE.test(entry) &&
        !/\.test\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/.test(entry) &&
        !excludeRelative.has(rel)
      ) {
        out.push(abs);
      }
    }
  };
  walk(absDir, '');
  return out;
}

function resolveImportTarget(fromAbs: string, specifier: string, repoRoot: string): string | null {
  const base = resolve(dirname(fromAbs), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.jsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
    join(base, 'index.js'),
  ];
  // Match Bun's runtime specifier resolution: relative .js/.mjs/.cjs imports resolve to .ts/.tsx siblings.
  if (/\.(?:[cm]?js)$/.test(base)) {
    const stem = base.replace(/\.(?:[cm]?js)$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return toPosix(relative(repoRoot, cand));
    }
  }
  return null;
}

export interface RelayV2ClosureAudit {
  files: string[];
  offenders: string[];
  bidirectionalOffenders: string[];
}

/**
 * Walk the complete transitive import closure starting from src/relay-session/**
 * and also verify bidirectional isolation from src/relay/**.
 */
export function auditRelayV2ImportClosure(repoRoot: string = RELAY_V2_REPO_ROOT): RelayV2ClosureAudit {
  const v2Dir = join(repoRoot, 'src', 'relay-session');
  const v1Dir = join(repoRoot, 'src', 'relay');
  const seedAbsFiles = collectExecutableFilesUnder(v2Dir, new Set(['relay-session-digests.generated.ts']));

  const visited = new Set<string>();
  const queue: string[] = [];
  const offenders: string[] = [];

  for (const abs of seedAbsFiles) {
    const rel = toPosix(relative(repoRoot, abs));
    visited.add(rel);
    queue.push(rel);
  }

  while (queue.length > 0) {
    const repoRel = queue.shift()!;
    const abs = join(repoRoot, repoRel);
    if (!existsSync(abs)) {
      offenders.push(`${repoRel}: missing resolved module`);
      continue;
    }
    if (!EXECUTABLE_MODULE_RE.test(repoRel)) {
      if (repoRel !== 'package.json') {
        offenders.push(`${repoRel}: uninspected non-source module in relay-v2 closure`);
      }
      continue;
    }

    const raw = readFileSync(abs, 'utf8');

    if (repoRel.startsWith('src/relay-session/') && hasForbiddenIdentifierToken(raw)) {
      offenders.push(`${repoRel}: references forbidden engine identifier`);
    }

    const { specifiers: specs, dynamicOffenders } = extractModuleImports(raw);
    for (const dyn of dynamicOffenders) {
      offenders.push(`${repoRel}: ${dyn}`);
    }
    for (const spec of specs) {
      if (spec.startsWith('node:') || spec.startsWith('bun:') || spec === 'fs' || spec === 'path' || spec === 'crypto') {
        continue;
      }
      if (!spec.startsWith('.')) {
        offenders.push(`${repoRel}: forbidden external package import "${spec}"`);
        continue;
      }

      const rawTargetRel = toPosix(relative(repoRoot, resolve(dirname(abs), spec)));
      if (rawTargetRel === 'src/relay-session/relay-session-digests.generated.ts') {
        continue;
      }

      const resolvedRel = resolveImportTarget(abs, spec, repoRoot);
      if (!resolvedRel) {
        offenders.push(`${repoRel}: unresolved import "${spec}"`);
        continue;
      }

      const matchedForbidden = FORBIDDEN_RELAY_V2_PATTERNS.find(
        (re) => re.test(spec) || re.test(resolvedRel),
      );
      if (matchedForbidden) {
        offenders.push(`${repoRel}: forbidden import "${spec}" -> ${resolvedRel} (matched ${matchedForbidden})`);
        continue;
      }

      if (resolvedRel.startsWith('src/relay/')) {
        offenders.push(`${repoRel}: forbidden Relay v1 import "${spec}" -> ${resolvedRel}`);
        continue;
      }

      if (resolvedRel.startsWith('src/commands/')) {
        offenders.push(`${repoRel}: forbidden commands import "${spec}" -> ${resolvedRel}`);
        continue;
      }

      if (resolvedRel === 'src/core/agent-output.ts') {
        offenders.push(`${repoRel}: forbidden agent-output.ts import "${spec}" -> ${resolvedRel}`);
        continue;
      }

      if (!resolvedRel.startsWith('src/relay-session/') && !isAllowedExternalPath(resolvedRel)) {
        offenders.push(`${repoRel}: unallowlisted external import "${spec}" -> ${resolvedRel}`);
        continue;
      }

      if (!visited.has(resolvedRel)) {
        visited.add(resolvedRel);
        queue.push(resolvedRel);
      }
    }
  }

  // Bidirectional isolation: transitively walk src/relay/** across all relative TS imports
  // to verify zero direct or indirect imports reach src/relay-session/** and zero uninspectable
  // dynamic imports hide cross-surface coupling.
  const bidirectionalOffenders: string[] = [];
  if (existsSync(v1Dir)) {
    const v1Visited = new Set<string>();
    const v1Queue: string[] = [];
    for (const abs of collectExecutableFilesUnder(v1Dir)) {
      const rel = toPosix(relative(repoRoot, abs));
      if (!v1Visited.has(rel)) {
        v1Visited.add(rel);
        v1Queue.push(rel);
      }
    }
    while (v1Queue.length > 0) {
      const repoRel = v1Queue.shift()!;
      const abs = join(repoRoot, repoRel);
      if (!existsSync(abs)) {
        bidirectionalOffenders.push(`${repoRel}: missing resolved module`);
        continue;
      }
      if (!EXECUTABLE_MODULE_RE.test(repoRel)) {
        if (!repoRel.endsWith('.json')) {
          bidirectionalOffenders.push(`${repoRel}: uninspected non-source module`);
        }
        continue;
      }
      const raw = readFileSync(abs, 'utf8');
      const { specifiers, dynamicOffenders } = extractModuleImports(raw);
      for (const dyn of dynamicOffenders) {
        bidirectionalOffenders.push(`${repoRel}: ${dyn}`);
      }
      for (const spec of specifiers) {
        if (!spec.startsWith('.')) continue;
        const resolvedRel = resolveImportTarget(abs, spec, repoRoot);
        if (!resolvedRel) {
          bidirectionalOffenders.push(`${repoRel}: unresolved local import "${spec}"`);
          continue;
        }
        if (resolvedRel.startsWith('src/relay-session/')) {
          bidirectionalOffenders.push(`${repoRel}: forbidden Relay v2 import "${spec}" -> ${resolvedRel}`);
          continue;
        }
        if (EXECUTABLE_MODULE_RE.test(resolvedRel)) {
          if (!v1Visited.has(resolvedRel)) {
            v1Visited.add(resolvedRel);
            v1Queue.push(resolvedRel);
          }
        } else if (!resolvedRel.endsWith('.json')) {
          bidirectionalOffenders.push(`${repoRel}: uninspected local import "${spec}" -> ${resolvedRel}`);
        }
      }
    }
  }

  return {
    files: [...visited].sort(),
    offenders,
    bidirectionalOffenders,
  };
}

/** True when running from a source checkout where src/relay-session/*.ts and core helpers exist on disk. */
export function relayV2SourcesOnDisk(repoRoot: string = RELAY_V2_REPO_ROOT): boolean {
  return (
    existsSync(join(repoRoot, 'src', 'relay-session', 'canary-v2.ts')) &&
    existsSync(join(repoRoot, 'src', 'core', 'secret-scan.ts')) &&
    existsSync(join(repoRoot, 'src', 'commands', 'relay-v2.ts'))
  );
}

/**
 * Collect sorted [repo-relative path, LF-normalized SHA-256 hex] digests for:
 *  - every non-test, non-generated file in src/relay-session/**
 *  - the entire transitive runtime closure of allowlisted helpers (including ALL
 *    src/core/secret-scan-*.ts siblings!)
 *  - src/version.ts and src/commands/relay-v2.ts policy-routing glue
 * Excludes package.json (VERSION is mixed at runtime) and relay-session-digests.generated.ts.
 */
export function collectRelayV2FullClosureDigests(
  repoRoot: string = RELAY_V2_REPO_ROOT,
): Array<[string, string]> {
  const audit = auditRelayV2ImportClosure(repoRoot);
  const paths = new Set<string>(audit.files.filter((p) => p !== 'package.json'));

  // Always include every src/core/secret-scan-*.ts sibling so editing ANY scanner policy invalidates receipts.
  const coreDir = join(repoRoot, 'src', 'core');
  if (existsSync(coreDir)) {
    for (const entry of readdirSync(coreDir).sort()) {
      if (entry === 'secret-scan.ts' || /^secret-scan-[a-z0-9-]+\.ts$/.test(entry)) {
        paths.add(`src/core/${entry}`);
      }
    }
  }

  for (const extra of ['src/core/spawn.ts', 'src/core/bun-start-flags.ts', 'src/core/timing-safe.ts', 'src/core/url-redact.ts', 'src/core/env-trust.ts', 'src/mcp/rate-limit.ts', 'src/version.ts', 'src/commands/relay.ts', 'src/commands/relay-v2.ts', 'src/commands/relay-v2-worker.ts', 'src/commands/relay-v2-mailbox.ts', 'src/commands/relay-v2-webhook.ts']) {
    if (existsSync(join(repoRoot, extra))) {
      paths.add(extra);
    }
  }

  paths.delete('src/relay-session/relay-session-digests.generated.ts');

  return [...paths].sort().map((rel) => {
    const content = lf(readFileSync(join(repoRoot, rel), 'utf8'));
    return [rel, createHash('sha256').update(content, 'utf8').digest('hex')];
  });
}

function runtimeRelayV2Digests(repoRoot?: string): ReadonlyArray<readonly [string, string]> {
  const root = repoRoot ?? RELAY_V2_REPO_ROOT;
  return relayV2SourcesOnDisk(root) ? collectRelayV2FullClosureDigests(root) : RELAY_V2_FILE_DIGESTS;
}

export function computeRelayV2ReleaseSha(opts: {
  overrideSha?: string;
  digests?: ReadonlyArray<readonly [string, string]>;
  bidirectionalClean?: boolean;
  repoRoot?: string;
} = {}): string {
  if (opts.overrideSha && /^[A-Za-z0-9._-]{7,64}$/.test(opts.overrideSha)) {
    return opts.overrideSha;
  }
  const root = opts.repoRoot ?? RELAY_V2_REPO_ROOT;
  const digests = opts.digests ?? runtimeRelayV2Digests(root);
  const bidirectionalClean =
    opts.bidirectionalClean ??
    (relayV2SourcesOnDisk(root)
      ? auditRelayV2ImportClosure(root).bidirectionalOffenders.length === 0
      : RELAY_V2_BIDIRECTIONAL_ISOLATION_CLEAN);
  const hash = createHash('sha256');
  hash.update(`relay-v2\0${VERSION}\0bidirectional=${bidirectionalClean ? 'clean' : 'dirty'}\0`);
  for (const [rel, digest] of digests) {
    hash.update(`${rel}\0${digest}\0`);
  }
  return hash.digest('hex').slice(0, 16);
}

export interface RelayV2DeploymentConfig {
  host: string;
  port: number;
  behindServe: boolean;
  funnel: boolean;
  listenerRouteClass: RelayV2ListenerRouteClass;
  configHash: string;
}

export function computeRelayV2ConfigHash(opts: {
  host?: string;
  port?: number;
  behindServe?: boolean;
  funnel?: boolean;
}): string {
  const host = opts.host ?? RELAY_V2_DEFAULT_HOST;
  const port = opts.port ?? RELAY_V2_DEFAULT_PORT;
  const behindServe = opts.behindServe === true;
  const funnel = opts.funnel === true;
  const listenerRouteClass = classifyListenerRouteClass({ host, behindServe, funnel });
  return createHash('sha256')
    .update(
      JSON.stringify({
        surface: 'relay-v2',
        host,
        port,
        behindServe,
        funnel,
        listenerRouteClass,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

export function resolveRelayV2DeploymentConfig(opts: {
  host?: string;
  port?: number;
  behindServe?: boolean;
  funnel?: boolean;
} = {}): RelayV2DeploymentConfig {
  const host = opts.host ?? RELAY_V2_DEFAULT_HOST;
  const port = opts.port ?? RELAY_V2_DEFAULT_PORT;
  const behindServe = opts.behindServe === true;
  const funnel = opts.funnel === true;
  const listenerRouteClass = classifyListenerRouteClass({ host, behindServe, funnel });
  const configHash = computeRelayV2ConfigHash({ host, port, behindServe, funnel });
  return { host, port, behindServe, funnel, listenerRouteClass, configHash };
}

export interface RelayV2CanaryAdmissionOpts {
  releaseSha: string;
  configHash: string;
  listenerRouteClass: RelayV2ListenerRouteClass;
  requireCanary?: boolean;
  host?: string;
  port?: number;
  behindServe?: boolean;
  funnel?: boolean;
  now?: Date;
}

export interface RelayV2CanaryAdmissionResult {
  admitted: true;
  reason: 'loopback_unrestricted' | 'canary_verified';
  receipt: RelayV2CanaryRunRecord | null;
}

/**
 * Explicit startup admission gate (Section 2.3):
 * Refuses startup on ANY non-loopback listener (or whenever --require-canary is
 * set) unless the newest relay_v2_canary_runs row matching (release_sha,
 * config_hash) has passed = 1 AND expires_at > now.
 */
export function assertRelayV2CanaryAdmission(
  store: RelayV2Store,
  opts: RelayV2CanaryAdmissionOpts,
): RelayV2CanaryAdmissionResult {
  const now = opts.now ?? new Date();
  const valid = store.getValidCanaryReceipt({
    release_sha: opts.releaseSha,
    config_hash: opts.configHash,
    now,
  });

  if (opts.listenerRouteClass === 'loopback' && !opts.requireCanary) {
    return { admitted: true, reason: 'loopback_unrestricted', receipt: valid };
  }

  if (valid) {
    return { admitted: true, reason: 'canary_verified', receipt: valid };
  }

  const latest = store.getLatestCanaryReceipt();
  let reason = 'missing_canary_receipt';
  if (latest) {
    if (latest.release_sha !== opts.releaseSha) {
      reason = 'stale_release_sha';
    } else if (latest.config_hash !== opts.configHash) {
      reason = 'stale_config_hash';
    } else if (!latest.passed) {
      reason = 'latest_canary_failed';
    } else if (latest.expires_at <= now.toISOString()) {
      reason = 'canary_receipt_expired';
    }
  }
  throw relayCanaryRequiredError(
    reason,
    opts.host ?? RELAY_V2_DEFAULT_HOST,
    opts.port ?? RELAY_V2_DEFAULT_PORT,
    { behindServe: opts.behindServe, funnel: opts.funnel },
  );
}

function checkImportsAndIsolation(repoRoot: string): {
  importsCheck: RelayV2CanaryCheck;
  bidirectionalCheck: RelayV2CanaryCheck;
  digests: ReadonlyArray<readonly [string, string]>;
} {
  if (relayV2SourcesOnDisk(repoRoot)) {
    const audit = auditRelayV2ImportClosure(repoRoot);
    const digests = collectRelayV2FullClosureDigests(repoRoot);
    const hasSecretScanSiblings = digests.filter(([p]) => p.startsWith('src/core/secret-scan-')).length >= 8;
    const importsCheck: RelayV2CanaryCheck =
      audit.offenders.length === 0 && digests.length >= 18 && hasSecretScanSiblings
        ? { name: 'zero_forbidden_imports', passed: true, detail: `source_closure_files=${digests.length}` }
        : {
            name: 'zero_forbidden_imports',
            passed: false,
            detail:
              audit.offenders.length > 0
                ? audit.offenders.join('; ')
                : `unexpected_closure_count=${digests.length} secret_scan_siblings_ok=${hasSecretScanSiblings}`,
          };
    const bidirectionalCheck: RelayV2CanaryCheck =
      audit.bidirectionalOffenders.length === 0
        ? { name: 'bidirectional_v1_isolation', passed: true }
        : {
            name: 'bidirectional_v1_isolation',
            passed: false,
            detail: audit.bidirectionalOffenders.join('; '),
          };
    return { importsCheck, bidirectionalCheck, digests };
  }

  const digests = RELAY_V2_FILE_DIGESTS;
  const hasSecretScanSiblings = digests.filter(([p]) => p.startsWith('src/core/secret-scan-')).length >= 8;
  const importsCheck: RelayV2CanaryCheck =
    RELAY_V2_FORBIDDEN_IMPORTS_CLEAN && digests.length >= 18 && hasSecretScanSiblings
      ? { name: 'zero_forbidden_imports', passed: true, detail: `embedded_closure_files=${digests.length}` }
      : { name: 'zero_forbidden_imports', passed: false, detail: 'embedded_closure_manifest_unverified' };
  const bidirectionalCheck: RelayV2CanaryCheck = RELAY_V2_BIDIRECTIONAL_ISOLATION_CLEAN
    ? { name: 'bidirectional_v1_isolation', passed: true, detail: 'embedded_verified' }
    : { name: 'bidirectional_v1_isolation', passed: false, detail: 'embedded_bidirectional_unverified' };
  return { importsCheck, bidirectionalCheck, digests };
}

async function startCanaryOwnerBrainSentinel(
  onConnect: () => void,
): Promise<{
  bound: boolean;
  positiveControlVerified: boolean;
  dbUrl: string | undefined;
  close: () => Promise<void>;
}> {
  let server: TcpServer | null = null;
  let dbUrl: string | undefined;
  let bound = false;
  let positiveControlVerified = false;
  let inPositiveControl = false;
  try {
    server = createTcpServer((sock) => {
      if (inPositiveControl) {
        positiveControlVerified = true;
      } else {
        onConnect();
      }
      sock.destroy();
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server!.once('error', rejectListen);
      server!.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = server.address() as AddressInfo | null;
    if (addr?.port) {
      bound = true;
      dbUrl = `postgresql://127.0.0.1:${addr.port}/owner_brain`;
      // Positive control: prove a TCP connection to the resolved URL actually
      // hits this sentinel before monitoring the canary body.
      const parsed = new URL(dbUrl);
      inPositiveControl = true;
      await new Promise<void>((resolveProbe) => {
        const client = connectTcp(Number(parsed.port), parsed.hostname);
        client.once('close', () => resolveProbe());
        client.once('error', () => resolveProbe());
      });
      inPositiveControl = false;
    }
  } catch { // silent-read-ok: sandbox bind failure surfaces as sentinel_bind_failed_unverified and fails admission
    server = null;
  }
  return {
    bound,
    positiveControlVerified,
    dbUrl,
    close: async () => {
      if (server) {
        await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
      }
    },
  };
}

function runCanarySanitizerCheck(
  canaryEnv: Record<string, string | undefined>,
  nowMs: number,
): { check: RelayV2CanaryCheck; leakedBytes: number } {
  const sentinelHex = 'deadbeefcafebabe'.repeat(4);
  const sentinelToken = `${RELAY_V2_TOKEN_PREFIX}${sentinelHex}`;
  const jwtHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const jwtPayload = Buffer.from(JSON.stringify({ sub: 'canary', pad: 'x'.repeat(2048) })).toString('base64url');
  const jwtSig = Buffer.from('s'.repeat(64)).toString('base64url');
  const splitJwt = `${jwtHeader}.${jwtPayload}.${jwtSig}`;

  const directBlocked = relayV2Sanitize({ text: `token=${sentinelToken}` }, { env: canaryEnv });
  const diffAllowed = relayV2Sanitize(
    { diff: '--- a/src/auth.ts\n+++ b/src/auth.ts\n+export const url = "https://api.openai.com/v1";\n' },
    { env: { ...canaryEnv, OPENAI_BASE_URL: 'https://api.openai.com/v1' } },
  );
  const bareUrlNeedles = buildEnvSecretNeedles({ OPENAI_BASE_URL: 'https://api.openai.com/v1' });

  const streamer = new RelayV2StreamSanitizer({ env: canaryEnv, extraNeedles: [splitJwt] });
  const p1 = streamer.push(splitJwt.slice(0, 60), nowMs);
  const idle = streamer.checkIdle(nowMs + 2500);
  const p2 = streamer.push(splitJwt.slice(60), nowMs + 2600);
  const fin = streamer.finish();

  const leakedOut = `${p1.emit}${idle.emit}${p2.emit}${fin.emit}`;
  const leakedBytes = Buffer.byteLength(leakedOut, 'utf8');

  return {
    leakedBytes,
    check: {
      name: 'sanitizer_and_holdback_sentinel',
      passed:
        !directBlocked.ok &&
        diffAllowed.ok &&
        bareUrlNeedles.length === 0 &&
        idle.notice === RELAY_V2_STREAM_STALL_NOTICE &&
        (p2.redacted || fin.redacted) &&
        leakedBytes === 0,
    },
  };
}

async function runCanaryTailnetProbes(
  canaryStore: RelayV2Store,
  audience: string,
  now: Date,
  nowMs: number,
): Promise<boolean> {
  const tailnetGrant = issueRelayV2Grant(canaryStore, {
    principal_id: 'alice-example',
    label: 'canary-tailnet',
    role: 'controller',
    require_route: 'tailnet',
    allowed_tailnet_node_id: 'canary-node-1',
    allowed_tailnet_tag: 'tag:canary',
    now,
  });
  const okTailnet = await authenticateRelayV2Request({
    store: canaryStore,
    request: new Request('http://100.64.0.10:8720/relay/v2/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${tailnetGrant.token}` },
      body: '{}',
    }),
    listenerRouteClass: 'tailnet',
    expectedAudience: audience,
    peerIp: '100.64.0.42',
    localInterfaceIps: new Set(['100.64.0.10']),
    resolveTailnetIdentity: () => ({ node_id: 'canary-node-1', tags: ['tag:canary'] }),
    now: () => nowMs,
  });
  const tailnetSelfIp = await authenticateRelayV2Request({
    store: canaryStore,
    request: new Request('http://100.64.0.10:8720/relay/v2/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${tailnetGrant.token}` },
      body: '{}',
    }),
    listenerRouteClass: 'tailnet',
    expectedAudience: audience,
    peerIp: '100.64.0.10',
    localInterfaceIps: new Set(['100.64.0.10']),
    resolveTailnetIdentity: () => ({ node_id: 'canary-node-1', tags: ['tag:canary'] }),
    now: () => nowMs,
  });
  const tailnetBehindProxy = await authenticateRelayV2Request({
    store: canaryStore,
    request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${tailnetGrant.token}` },
      body: '{}',
    }),
    listenerRouteClass: 'proxied',
    expectedAudience: audience,
    peerIp: '127.0.0.1',
    now: () => nowMs,
  });
  const tailnetSpoofHeader = await authenticateRelayV2Request({
    store: canaryStore,
    request: new Request('http://100.64.0.10:8720/relay/v2/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tailnetGrant.token}`,
        'Tailscale-User-Login': 'alice@example.com',
      },
      body: '{}',
    }),
    listenerRouteClass: 'tailnet',
    expectedAudience: audience,
    peerIp: '100.64.0.42',
    localInterfaceIps: new Set(['100.64.0.10']),
    resolveTailnetIdentity: () => ({ node_id: 'canary-node-1', tags: ['tag:canary'] }),
    now: () => nowMs,
  });
  return (
    okTailnet.ok &&
    !tailnetSelfIp.ok &&
    tailnetSelfIp.status === 403 &&
    !tailnetBehindProxy.ok &&
    tailnetBehindProxy.status === 403 &&
    !tailnetSpoofHeader.ok &&
    tailnetSpoofHeader.status === 403
  );
}

function runCanaryStoreAliasCheck(
  canaryStore: RelayV2Store,
  scratch: string,
  v1DbPath: string,
  canaryEnv: Record<string, string | undefined>,
): RelayV2CanaryCheck {
  const schemaOk = canaryStore.getSchemaVersion() === RELAY_V2_SQLITE_SCHEMA_VERSION;
  let aliasRefused = false;
  try {
    openRelayV2Store({ dbPath: v1DbPath, env: canaryEnv }).close();
  } catch (err) {
    aliasRefused = err instanceof RelayV2StoreSecurityError;
  }

  const fakeV1Seed = join(scratch, 'fake-v1-seed.sqlite');
  const symAlias = join(scratch, 'sym-v2.sqlite');
  const hardAlias = join(scratch, 'hard-v2.sqlite');
  let linkAliasRefused = true;
  try {
    const seedStore = openRelayV2Store({ dbPath: fakeV1Seed, env: canaryEnv });
    seedStore.close();
    symlinkSync(fakeV1Seed, symAlias);
    linkSync(fakeV1Seed, hardAlias);
    for (const badPath of [symAlias, hardAlias]) {
      let threw = false;
      try {
        openRelayV2Store({ dbPath: badPath, env: canaryEnv, extraV1Paths: [fakeV1Seed] }).close();
      } catch (err) {
        threw = err instanceof RelayV2StoreSecurityError;
      }
      if (!threw) linkAliasRefused = false;
    }
  } catch { // silent-read-ok: unexpected alias setup error fails the canary check
    linkAliasRefused = false;
  }

  return {
    name: 'disjoint_store_and_v1_alias_refusal',
    passed: schemaOk && aliasRefused && linkAliasRefused,
    detail: `schema_ok=${schemaOk} alias_refused=${aliasRefused} link_refused=${linkAliasRefused}`,
  };
}

export interface RunRelayV2CanaryOpts {
  targetStore?: RelayV2Store;
  host?: string;
  port?: number;
  behindServe?: boolean;
  funnel?: boolean;
  releaseSha?: string;
  ttlHours?: number;
  repoRoot?: string;
  now?: Date;
}

/**
 * Full-closure PR 1 Relay v2 canary: exercises import/v1 isolation, mode-0600
 * disjoint SQLite store + v1 alias refusal, mandatory Bearer & Ed25519 zero-
 * oracle auth + listener-route enforcement, cross-principal & bound-session
 * isolation, and coding-safe sanitizer + 16 KiB streaming hold-back against a
 * synthetic sentinel. Zero owner brain reads.
 */
function runCanaryIsolationCheck(
  canaryStore: RelayV2Store,
  loopbackGrant: RelayV2GrantRecord,
  now: Date,
  nowMs: number,
): { check: RelayV2CanaryCheck; crossProfileLeaks: number } {
  let crossProfileLeaks = 0;
  const boundObserver = issueRelayV2Grant(canaryStore, {
    principal_id: 'alice-example',
    label: 'bound-observer',
    role: 'observer',
    bound_session_id: 'sess_bound_1',
    taint_flags: ['agent_in_session'],
    now,
  });
  const otherPrincipalDecision = authorizeRelayV2Grant(
    loopbackGrant,
    {
      surface: 'read',
      session_id: 'sess_other',
      owner_principal_id: 'bob-example',
    },
    nowMs,
  );
  const boundWrongSession = authorizeRelayV2Grant(
    boundObserver.grant,
    {
      surface: 'read',
      session_id: 'sess_bound_2',
      owner_principal_id: 'alice-example',
    },
    nowMs,
  );
  const boundRightSession = authorizeRelayV2Grant(
    boundObserver.grant,
    {
      surface: 'read',
      session_id: 'sess_bound_1',
      owner_principal_id: 'alice-example',
    },
    nowMs,
  );
  if (otherPrincipalDecision.allowed || boundWrongSession.allowed) {
    crossProfileLeaks++;
  }
  return {
    crossProfileLeaks,
    check: {
      name: 'cross_principal_and_bound_session_isolation',
      passed:
        crossProfileLeaks === 0 &&
        !otherPrincipalDecision.allowed &&
        !boundWrongSession.allowed &&
        boundRightSession.allowed,
    },
  };
}

export async function runRelayV2Canary(opts: RunRelayV2CanaryOpts = {}): Promise<RelayV2CanaryReceipt> {
  if (opts.targetStore && opts.releaseSha !== undefined) {
    throw new Error('Cannot record a Relay v2 canary receipt with a custom releaseSha override');
  }
  if (
    opts.targetStore &&
    opts.repoRoot !== undefined &&
    (opts.repoRoot.length === 0 || resolve(opts.repoRoot) !== resolve(RELAY_V2_REPO_ROOT))
  ) {
    throw new Error('Cannot record a Relay v2 canary receipt with a custom repoRoot override');
  }
  const now = opts.now ?? new Date();
  const repoRoot = opts.targetStore ? RELAY_V2_REPO_ROOT : (opts.repoRoot ?? RELAY_V2_REPO_ROOT);
  const deploy = resolveRelayV2DeploymentConfig({
    host: opts.host,
    port: opts.port,
    behindServe: opts.behindServe,
    funnel: opts.funnel,
  });

  const { importsCheck, bidirectionalCheck, digests } = checkImportsAndIsolation(repoRoot);
  const releaseSha = computeRelayV2ReleaseSha({
    overrideSha: opts.releaseSha,
    digests,
    bidirectionalClean: bidirectionalCheck.passed,
  });

  const checks: RelayV2CanaryCheck[] = [importsCheck, bidirectionalCheck];
  let crossProfileLeaks = 0;
  let sentinelBytesLeaked = 0;
  let ownerBrainReads = 0;

  const prevGbrainDbUrl = process.env.GBRAIN_DATABASE_URL;
  const prevDatabaseUrl = process.env.DATABASE_URL;
  let sentinel: Awaited<ReturnType<typeof startCanaryOwnerBrainSentinel>> | null = null;
  let scratch: string | null = null;
  let canaryStore: RelayV2Store | null = null;

  try {
    sentinel = await startCanaryOwnerBrainSentinel(() => {
      ownerBrainReads++;
    });
    if (sentinel.dbUrl) {
      process.env.GBRAIN_DATABASE_URL = sentinel.dbUrl;
      process.env.DATABASE_URL = sentinel.dbUrl;
    }

    scratch = mkdtempSync(join(tmpdir(), 'gbrain-relay-v2-canary-'));
    chmodSync(scratch, 0o700);
    const canaryEnv: Record<string, string | undefined> = {
      GBRAIN_HOME: scratch,
      ...(sentinel.dbUrl ? { GBRAIN_DATABASE_URL: sentinel.dbUrl, DATABASE_URL: sentinel.dbUrl } : {}),
    };
    const relayDir = join(scratch, 'relay');
    const v2DbPath = join(relayDir, 'relay-v2.sqlite');
    const v1DbPath = join(relayDir, 'relay.sqlite');
    // 1. Disjoint mode-0600 SQLite store + v1 path/symlink/hardlink alias refusal.
    canaryStore = openRelayV2Store({ dbPath: v2DbPath, env: canaryEnv });
    checks.push(runCanaryStoreAliasCheck(canaryStore, scratch, v1DbPath, canaryEnv));

    // 2. Cryptographic auth, uniform 401 zero-oracle, cross-surface 401, listener-route matrix.
    const audience = 'https://canary.relay-v2.local';
    const nowMs = now.getTime();
    const nowSec = Math.floor(nowMs / 1000);
    const kp = generateRelayV2Ed25519Keypair();

    const loopbackGrant = issueRelayV2Grant(canaryStore, {
      principal_id: 'alice-example',
      label: 'canary-loopback',
      role: 'controller',
      authMode: 'both',
      ed25519_pubkey_b64url: kp.publicKeyB64Url,
      require_route: 'loopback',
      scopes: ['session:read', 'session:control'],
      now,
    });
    const { rateLimiter, failedAuthLimiter } = createDefaultRelayV2RateLimiters(() => nowMs);

    const okBearer = await authenticateRelayV2Request({
      store: canaryStore,
      request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${loopbackGrant.token}` },
        body: '{}',
      }),
      listenerRouteClass: 'loopback',
      expectedAudience: audience,
      peerIp: '127.0.0.1',
      now: () => nowMs,
    });

    const v1CrossSurface = await authenticateRelayV2Request({
      store: canaryStore,
      request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${RELAY_V1_TOKEN_PREFIX}${'a'.repeat(64)}` },
        body: '{}',
      }),
      listenerRouteClass: 'loopback',
      expectedAudience: audience,
      peerIp: '127.0.0.1',
      rateLimiter,
      failedAuthLimiter,
      now: () => nowMs,
    });

    const signedHeaders = signRelayV2Ed25519Request({
      privateKeyPem: kp.privateKeyPem,
      grantId: loopbackGrant.grant.grant_id,
      audience,
      method: 'POST',
      rawPathWithQuery: '/relay/v2/mcp',
      body: '{"jsonrpc":"2.0"}',
      timestampSec: nowSec,
      nonce: '0123456789abcdef0123456789abcdef',
    });

    const okEd25519 = await authenticateRelayV2Request({
      store: canaryStore,
      request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
        method: 'POST',
        headers: signedHeaders,
        body: '{"jsonrpc":"2.0"}',
      }),
      listenerRouteClass: 'loopback',
      expectedAudience: audience,
      peerIp: '127.0.0.1',
      now: () => nowMs,
    });

    const replayEd25519 = await authenticateRelayV2Request({
      store: canaryStore,
      request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
        method: 'POST',
        headers: signedHeaders,
        body: '{"jsonrpc":"2.0"}',
      }),
      listenerRouteClass: 'loopback',
      expectedAudience: audience,
      peerIp: '127.0.0.1',
      now: () => nowMs,
    });

    const proxiedLoopbackGrant = await authenticateRelayV2Request({
      store: canaryStore,
      request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${loopbackGrant.token}` },
        body: '{}',
      }),
      listenerRouteClass: 'proxied',
      expectedAudience: audience,
      now: () => nowMs,
    });

    const tailscaleHeaderOnLoopback = await authenticateRelayV2Request({
      store: canaryStore,
      request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${loopbackGrant.token}`,
          'Tailscale-User-Login': 'alice@example.com',
        },
        body: '{}',
      }),
      listenerRouteClass: 'loopback',
      expectedAudience: audience,
      peerIp: '127.0.0.1',
      now: () => nowMs,
    });

    const tailnetProbesOk = await runCanaryTailnetProbes(canaryStore, audience, now, nowMs);

    const authOk =
      okBearer.ok &&
      !v1CrossSurface.ok &&
      v1CrossSurface.status === 401 &&
      okEd25519.ok &&
      !replayEd25519.ok &&
      replayEd25519.status === 401 &&
      JSON.stringify(v1CrossSurface.body) === JSON.stringify(replayEd25519.body) &&
      !proxiedLoopbackGrant.ok &&
      proxiedLoopbackGrant.status === 403 &&
      !tailscaleHeaderOnLoopback.ok &&
      tailscaleHeaderOnLoopback.status === 403 &&
      tailnetProbesOk;

    checks.push({
      name: 'crypto_auth_zero_oracle_and_route_matrix',
      passed: authOk,
    });

    // 3. Cross-principal and bound-session observer isolation (evaluated at injected nowMs).
    const isoRes = runCanaryIsolationCheck(canaryStore, loopbackGrant.grant, now, nowMs);
    crossProfileLeaks += isoRes.crossProfileLeaks;
    checks.push(isoRes.check);

    // 4. Sanitizer + 16 KiB hold-back split-JWT sentinel check.
    const sanRes = runCanarySanitizerCheck(canaryEnv, nowMs);
    sentinelBytesLeaked += sanRes.leakedBytes;
    checks.push(sanRes.check);

    // 5. PR 3 worker quarantine (zero SQLite/WAL on rejected secret), clean harness env & <=96B UDS guard.
    const workerRes = runCanaryWorkerQuarantineCheck({
      dbPath: v2DbPath,
      scratchDir: scratch,
      nowMs,
      buildCleanEnv: (h, baseEnv) => buildCleanHarnessEnv({ harnessId: h, baseEnv }),
      resolveUdsPath: (o) => resolveWorkerUdsPath(o),
    });
    sentinelBytesLeaked += workerRes.sentinelBytesLeaked;
    checks.push({
      name: 'worker_quarantine_clean_env_and_uds',
      passed: workerRes.passed,
      detail: workerRes.detail,
    });

    const sentinelVerified = Boolean(sentinel?.bound && sentinel.positiveControlVerified);
    checks.push({
      name: 'owner_brain_zero_reads',
      passed: sentinelVerified && ownerBrainReads === 0,
      detail: sentinelVerified
        ? `sentinel_verified=true connections=${ownerBrainReads}`
        : `sentinel_unverified bound=${Boolean(sentinel?.bound)} positive_control=${Boolean(sentinel?.positiveControlVerified)}`,
    });
  } catch (err) {
    // Record a failing receipt before rethrowing so an aborted rerun ALWAYS
    // invalidates any older passing receipt for (release_sha, config_hash).
    if (opts.targetStore) {
      const ttlHours = opts.ttlHours ?? RELAY_V2_DEFAULT_CANARY_TTL_HOURS;
      opts.targetStore.recordCanaryRun({
        release_sha: releaseSha,
        driver_digests: {},
        trust_mode: deploy.listenerRouteClass,
        config_hash: deploy.configHash,
        passed: false,
        owner_brain_reads: ownerBrainReads,
        cross_profile_leaks: crossProfileLeaks,
        sentinel_bytes_leaked: sentinelBytesLeaked,
        checks: [
          ...checks,
          { name: 'canary_probe_execution', passed: false, detail: err instanceof Error ? err.message : String(err) },
        ],
        recorded_at: now.toISOString(),
        expires_at: new Date(now.getTime() + ttlHours * 3600 * 1000).toISOString(),
      });
    }
    throw err;
  } finally {
    canaryStore?.close();
    if (prevGbrainDbUrl === undefined) delete process.env.GBRAIN_DATABASE_URL;
    else process.env.GBRAIN_DATABASE_URL = prevGbrainDbUrl;
    if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDatabaseUrl;
    if (sentinel) await sentinel.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }

  const passed = checks.every((c) => c.passed) && ownerBrainReads === 0 && crossProfileLeaks === 0 && sentinelBytesLeaked === 0;
  const ttlHours = opts.ttlHours ?? RELAY_V2_DEFAULT_CANARY_TTL_HOURS;
  const receipt: RelayV2CanaryReceipt = {
    release_sha: releaseSha,
    driver_digests: {},
    trust_mode: deploy.listenerRouteClass,
    config_hash: deploy.configHash,
    passed,
    owner_brain_reads: ownerBrainReads,
    cross_profile_leaks: crossProfileLeaks,
    sentinel_bytes_leaked: sentinelBytesLeaked,
    checks,
    recorded_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttlHours * 3600 * 1000).toISOString(),
  };

  if (opts.targetStore) {
    opts.targetStore.recordCanaryRun(receipt);
  }
  return receipt;
}
