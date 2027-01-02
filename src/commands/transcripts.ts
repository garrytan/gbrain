/**
 * gbrain transcripts — session transcripts: recent corpus reads and the
 * cathedral-4 import lane.
 *
 *   gbrain transcripts recent   — dream-corpus .txt reader (v0.29 surface).
 *   gbrain transcripts ingest   — import dead session logs (Claude Code,
 *                                 Codex, OpenClaw, Hermes, Grok) and consumer
 *                                 chat exports (ChatGPT, Claude.ai) into
 *                                 conversation pages. Local-only, explicit
 *                                 paths are trusted CLI input; embedding is
 *                                 OFF by default (bulk imports defer to the
 *                                 embed backfill lane).
 *
 * PGLite note: like every engine-opening command, ingest cannot run while
 * `gbrain serve` holds the single-writer lock — the lock error names the PID.
 */

import { homedir } from 'node:os';
import type { BrainEngine } from '../core/engine.ts';
import { helpFlagRequested } from '../cli/subcommands.ts';
import type { CliDispatchContext } from '../cli/command-table.ts';
import type { RecentTranscript } from '../core/transcripts.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { parseTranscriptMaxBytes } from '../core/transcripts/byte-cap.ts';
import { TOOL_RESULTS_MISSING } from '../core/libraries/session-mark.ts';
import { TRANSCRIPT_PROVIDER_ERROR, TRANSCRIPT_PROVIDER_RE, unclearRemovalsNote, type TranscriptFormat } from '../core/transcripts/types.ts';
import { ownerDecides } from '../core/transcripts/known-conversations.ts';
import { onOlderPagesElsewhere, runTranscriptsIngest, type TranscriptsIngestResult } from '../core/transcripts/ingest.ts';
import { isOpenclawCheckpointFile } from '../core/transcripts/openclaw.ts';
import { isGrokSessionSidecarStrict } from '../core/transcripts/grok.ts';
import {
  isClaudeCodeSubagentFile,
  isClaudeCodeWorkflowArtifactFile,
  isClaudeCodeRemoteControlStateFile,
  isClaudeCodeSessionsIndexFile,
} from '../core/transcripts/claude-code.ts';

interface RecentOpts {
  days?: number;
  full?: boolean;
  limit?: number;
  json?: boolean;
}

function parseRecentArgs(args: string[]): RecentOpts | { help: true } {
  const opts: RecentOpts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--full') { opts.full = true; continue; }
    if (a === '--days') {
      const n = parseInt(args[++i] ?? '', 10);
      if (Number.isFinite(n) && n >= 0) opts.days = n;
      continue;
    }
    if (a === '--limit') {
      const n = parseInt(args[++i] ?? '', 10);
      if (Number.isFinite(n) && n > 0) opts.limit = n;
      continue;
    }
  }
  return opts;
}

const FORMATS: readonly TranscriptFormat[] = [
  'claude-code',
  'codex',
  'openclaw',
  'hermes',
  'grok',
  'gemini-cli',
  'chatgpt',
  'claude-export',
  'perplexity',
];

interface IngestCliOpts {
  paths: string[];
  format?: TranscriptFormat;
  provider?: string;
  dryRun?: boolean;
  limit?: number;
  since?: string;
  source?: string;
  facts?: boolean;
  maxCostUsd?: number;
  /** gbrain#4149: explicit per-format byte-cap override; undefined = adapter-native defaults. */
  maxBytes?: number;
  embed?: boolean;
  all?: boolean;
  json?: boolean;
  quiet?: boolean;
  /** #4472: include gbrain's own claude-cli subprocess sessions in discovery. */
  includeSelf?: boolean;
  /** #12830: opt in to importing Codex guardian_review approval rollouts (skipped by default). */
  includeGuardian?: boolean;
  /** Chats to save on a page of their own although an older page looks like them. */
  asNew?: string[];
}

/**
 * gbrain#4149: the checkpoint fingerprint input, extracted so the cap
 * dimension is unit-testable — a `--since last` watermark written under one
 * cap must never be reused under another (or the auto defaults).
 */
export function ingestCheckpointFingerprintInput(args: {
  sourceId: string;
  pathspec: string | string[];
  format: string;
  provider?: string;
  version: string | number;
  maxBytes?: number;
  includeGuardian?: boolean;
}): Record<string, string | number | boolean | string[]> {
  return {
    sourceId: args.sourceId,
    pathspec: args.pathspec,
    format: args.format,
    ...(args.provider !== undefined ? { provider: args.provider } : {}),
    version: args.version,
    // Key present ONLY for an explicit cap / opt-in: an unconditional key
    // would re-hash EVERY pre-existing watermark at upgrade and silently force
    // a one-time full rescan. Omitting it keeps the default path on the legacy
    // fingerprint; every explicit cap or guardian opt-in gets its own scope.
    ...(args.maxBytes != null ? { maxBytes: args.maxBytes } : {}),
    ...(args.includeGuardian ? { includeGuardian: true } : {}),
  };
}

export function parseIngestArgs(args: string[]): IngestCliOpts | { help: true } | { error: string } {
  const opts: IngestCliOpts = { paths: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--quiet') { opts.quiet = true; continue; }
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (a === '--embed') { opts.embed = true; continue; }
    if (a === '--facts') { opts.facts = true; continue; }
    if (a === '--all') { opts.all = true; continue; }
    if (a === '--include-self') { opts.includeSelf = true; continue; }
    if (a === '--include-guardian') { opts.includeGuardian = true; continue; }
    if (a === '--format') {
      const v = args[++i] as TranscriptFormat | undefined;
      if (!v || !FORMATS.includes(v)) {
        return { error: `unknown format '${v ?? ''}' (expected one of: ${FORMATS.join(', ')})` };
      }
      opts.format = v;
      continue;
    }
    if (a === '--provider') {
      const v = args[++i];
      if (!v || !TRANSCRIPT_PROVIDER_RE.test(v)) {
        return { error: TRANSCRIPT_PROVIDER_ERROR };
      }
      opts.provider = v;
      continue;
    }
    if (a === '--limit') {
      const n = parseInt(args[++i] ?? '', 10);
      if (!Number.isFinite(n) || n <= 0) return { error: 'limit must be a positive integer' };
      opts.limit = n;
      continue;
    }
    if (a === '--since') {
      const v = args[++i];
      if (!v) return { error: 'since needs an ISO timestamp or the word last' };
      if (v !== 'last') {
        // Validate + Z-normalize: the filter compares lexicographically
        // against Z-form ISO, so an offset-form or garbage value would
        // silently mis-filter (and a filtered-everything run would still
        // look clean).
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) {
          return { error: `since needs a parseable ISO timestamp or the word last (got '${v}')` };
        }
        opts.since = d.toISOString();
        continue;
      }
      opts.since = v;
      continue;
    }
    if (a === '--source-id' || a === '--source') {
      const v = args[++i];
      if (!v) return { error: 'source-id needs a value' };
      opts.source = v;
      continue;
    }
    if (a === '--as-new') {
      const ids = (args[++i] ?? '').split(',').map((id) => id.trim()).filter(Boolean);
      if (!ids.length || ids[0]!.startsWith('-')) return { error: 'as-new needs chat ids separated by commas' };
      opts.asNew = [...(opts.asNew ?? []), ...ids];
      continue;
    }
    if (a === '--max-cost-usd') {
      const n = parseFloat(args[++i] ?? '');
      if (!Number.isFinite(n) || n <= 0) return { error: 'max-cost-usd must be a positive number' };
      opts.maxCostUsd = n;
      continue;
    }
    if (a === '--max-bytes') {
      // gbrain#4149, #10853: validated override up to the 16 GiB ceiling.
      // Omission preserves each adapter's native default.
      const parsed = parseTranscriptMaxBytes(args[++i], 'max-bytes');
      if (!parsed.ok) return { error: parsed.error };
      opts.maxBytes = parsed.bytes;
      continue;
    }
    if (a.startsWith('-')) return { error: `unknown flag ${a}` };
    opts.paths.push(a);
  }
  return opts;
}

const HELP = `Usage:
  gbrain transcripts ingest <path-or-glob>... [options]
  gbrain transcripts ingest              # discovery: show found session logs
  gbrain transcripts ingest --all        # import everything discovered
  gbrain transcripts status              # found vs imported gap table
  gbrain transcripts recover codex       # restore user turns lost to #5163 (preview; --apply)
  gbrain transcripts audit-secrets       # list imported pages that still carry a credential (read-only)
  gbrain transcripts audit-unwritten     # measure unkept memory promises & unwritten corrections (read-only, engine-free)
  gbrain transcripts accept-fences       # review fence rows on imported transcripts in one pass (preview; --yes --expect)
  gbrain transcripts archive run|backfill|status|adopt-legacy|on|off   # day-sliced conversation archive (on by default on a personal brain, offered on a shared one)
  gbrain transcripts recent [options]

ingest — import dead session logs and chat exports as conversation pages
(readable text-turn archive: user/assistant text only, secrets redacted,
long sessions split into searchable parts). Re-runs are free (content-hash
skip). Embedding is OFF by default; run the embed backfill later or opt in.

  --all             Import every session log discovered under the harness
                    roots (claude/codex/openclaw/grok/gemini-cli + the hermes store)
  --include-self    Also discover gbrain's OWN claude-cli subprocess sessions
                    (recorded by Claude Code for the provider's scratch cwds;
                    excluded by default to avoid a self-ingestion loop)
  --include-guardian Also import Codex guardian_review approval rollouts
                    (skipped by default; or set transcripts.codex.include_guardian true)
  --format F        claude-code | codex | openclaw | hermes | grok |
                    gemini-cli | chatgpt | claude-export | perplexity (auto-detected when omitted)
  --provider SLUG   Label the origin of a converted transcript, without
                    changing its format (e.g. muse-example; up to 40
                    lowercase letters or digits with single hyphens)
  --dry-run         Parse + redact + report; writes nothing
  --limit N         Max sessions this run
  --since T         Only sessions newer than ISO time T; the word "last"
                    resumes from the previous clean run
  --as-new ID,ID    Save these chats on a page of their own, although an older
                    page from another program looks like them
  --source-id S     Target source (default: the canonical 6-tier resolution)
  --embed           Embed pages at import (default: defer to embed backfill)
  --facts           Extract facts from imported pages (budget-capped)
  --max-cost-usd F  Facts budget cap (default 5)
  --max-bytes N     Override the per-format file/store byte caps (e.g. 4gb
                    for a multi-GB hermes store; up to 16gb). Omit to keep each
                    format's native safety default. Changing it starts a
                    fresh --since last scope (caps are part of the
                    checkpoint fingerprint). Adapters differ over budget:
                    codex degrades to a bounded head+tail read, while
                    claude-code, openclaw, hermes and grok reject the file
                    outright — so LOWERING this can drop those formats
  --json            Machine-readable result
  --quiet           Suppress the human summary

recent — read recent raw dream-corpus transcripts (.txt), newest first:
  --days N          Window in days (default 7)
  --limit N         Max transcripts (default 50)
  --full            Full content, capped 100KB/file (default: short summary)
  --json            JSON output for agents
  Dream-generated outputs (frontmatter dream_generated: true) are skipped.

Notes: consumer exports must be unzipped first (pass conversations.json).
On PGLite, stop gbrain serve first (single-writer lock).
`;

/** Extensions the importer understands; directory expansion filters to these. */
const IMPORTABLE_EXTENSIONS = ['.jsonl', '.db', '.json'];

/**
 * Expand path-or-glob args. Directory specs filter to importable extensions —
 * without the filter, every stray file in a real directory (macOS Finder
 * metadata, editor backups, READMEs) becomes a permanent per-file error that
 * breaks cleanScan on every run, silently killing the since-last resume for
 * directory scopes. Checkpoint snapshots and Grok session sidecars
 * (updates.jsonl, summary.json, prompt_history.jsonl, …) are never imported —
 * via the STRICT (evidence-checked) grok predicate: these are user-supplied
 * paths with no format scope, and the broad bare-UUID heuristic silently
 * dropped explicit sessions that merely lived under a UUID-named directory.
 * Claude Code Remote Control state files (`<uuid>.ccr-tip.json`,
 * `bridge-pointer.json`) are excluded the same way (#5597): they match the
 * `.json` importable extension, are not transcripts, and would otherwise
 * fail every run with `unknown format`. Exported for tests.
 */
/**
 * Shell-style tilde expansion for a user path spec: a bare `~` or a leading
 * `~/` (or `~\\`) resolves against the home dir. `~user` forms and a `~`
 * anywhere else in the string are left untouched (they are literal path
 * characters). Exported for tests.
 */
export function expandTilde(raw: string): string {
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return homedir() + raw.slice(1);
  return raw;
}

export async function expandPaths(specs: string[]): Promise<string[]> {
  const { statSync } = await import('node:fs');
  const out: string[] = [];
  for (const raw of specs) {
    const spec = expandTilde(raw);
    let matched = false;
    try {
      if (statSync(spec).isFile()) {
        out.push(spec);
        continue;
      }
      if (statSync(spec).isDirectory()) {
        const glob = new Bun.Glob('**/*');
        for (const p of glob.scanSync({ cwd: spec, absolute: true, onlyFiles: true })) {
          if (IMPORTABLE_EXTENSIONS.some((ext) => p.endsWith(ext))) out.push(p);
        }
        continue;
      }
    } catch {
      // Not a literal path — try as a glob below.
    }
    const glob = new Bun.Glob(spec);
    for (const p of glob.scanSync({ cwd: process.cwd(), absolute: true, onlyFiles: true })) {
      out.push(p);
      matched = true;
    }
    if (!matched && !out.includes(spec)) {
      // Keep the unmatched spec so the per-file error names it.
      out.push(spec);
    }
  }
  return [...new Set(out)].filter(
    (p) =>
      !isOpenclawCheckpointFile(p) &&
      !isGrokSessionSidecarStrict(p) &&
      !isClaudeCodeSubagentFile(p) &&
      !isClaudeCodeWorkflowArtifactFile(p) &&
      !isClaudeCodeRemoteControlStateFile(p) &&
      !isClaudeCodeSessionsIndexFile(p),
  );
}

const PURGED_NAMED = 5;
const UNDECIDED_NAMED = 10;

export function fmtSummary(r: TranscriptsIngestResult, sourceId = 'default'): string {
  const byHarness = new Map<string, number>();
  for (const f of r.files) {
    for (const s of f.sessions) {
      if (!s.error && !s.skipped && !s.pending) byHarness.set(s.harness, (byHarness.get(s.harness) ?? 0) + 1);
    }
  }
  const lines: string[] = [];
  const counts = [...byHarness.entries()].map(([h, n]) => `${h}: ${n}`).join(', ');
  lines.push(
    `sessions: ${r.sessionsImported} imported (${counts || 'none'}), ` +
      `${r.sessionsFiltered} filtered, ${r.sessionsErrored} errored, ` +
      (r.sessionsPending ? `${r.sessionsPending} pending, ` : '') +
      (r.sessionsSkippedNoTimestamp ? `${r.sessionsSkippedNoTimestamp} skipped (no timestamps), ` : '') +
      (r.sessionsSkippedPurged ? `${r.sessionsSkippedPurged} left out (purged), ` : '') +
      `${r.sessionsSeen} seen`,
  );
  lines.push(
    `pages: ${r.pages.imported} imported, ${r.pages.skipped} unchanged` +
      (r.pages.errored ? `, ${r.pages.errored} ERRORED` : '') +
      (r.pages.planned ? `, ${r.pages.planned} planned (dry run)` : '') +
      (r.pages.pending ? `, ${r.pages.pending} accepted and still publishing (the next run finishes them without a second write)` : '') +
      (r.partsDeleted ? `, ${r.partsDeleted} stale parts deleted` : ''),
  );
  if (r.sessionsSkippedPurged) {
    const purged = r.files.flatMap(f => f.sessions).filter(s => s.purgedSlug);
    lines.push(`left out: ${purged.length} chat(s) with a page that was purged. To let one back in, run its command, then import the chat again without --since:`,
      ...purged.slice(0, PURGED_NAMED).map(s => `  gbrain pages unpurge ${s.purgedSlug} --source ${s.purgedSource ?? sourceId}`),
      ...(purged.length > PURGED_NAMED ? [`  and ${purged.length - PURGED_NAMED} more: gbrain pages purges list --source ${sourceId}`] : []));
  }
  if (r.sessionsAlreadyThere) lines.push(`already there: ${r.sessionsAlreadyThere} chat(s) on an older page from another program; nothing was saved for them`);
  if (r.sessionsContinued) lines.push(`continued: ${r.sessionsContinued} chat(s) that an older page from another program holds in part; the messages it lacks are on a page of their own`);
  const elsewhere = onOlderPagesElsewhere(r, sourceId);
  if (elsewhere.length) lines.push(`${elsewhere.length} of those older pages are in another source (${[...new Set(elsewhere.map(page => page.source_id))].sort().join(', ')}). A search finds them only when it reads that source: gbrain search "<words>" --source-id <source>`);
  if (r.sessionsUndecided) {
    const waiting = r.files.flatMap(f => f.sessions).filter(s => ownerDecides(s.code));
    lines.push(`not saved: ${waiting.length} chat(s), because an older page may be the same one. To save one on a page of its own as well, import again with --as-new <ID,ID>:`,
      ...waiting.slice(0, UNDECIDED_NAMED).map(s => `  ${s.sessionId}${s.title ? ` "${s.title}"` : ''}${s.olderPage ? ` and ${s.olderPage.slug} (source ${s.olderPage.source_id})` : ''}`),
      ...(waiting.length > UNDECIDED_NAMED ? [`  and ${waiting.length - UNDECIDED_NAMED} more (--json lists them all)`] : []));
  }
  if (r.redactions > 0) lines.push(`redactions: ${r.redactions} secrets/patterns redacted before write`);
  if (r.imperatives > 0) lines.push(`flagged: ${r.imperatives} agent-directed imperative(s) noted in frontmatter`);
  if (r.keptTurns) lines.push(`kept: ${r.keptTurns} saved turn(s) that the chat files no longer hold`);
  if (r.unclearRemovals) lines.push(unclearRemovalsNote(r.unclearRemovals));
  if (r.subagentRollouts > 0) lines.push(`${r.subagentRollouts} sub-agent rollouts (no user turns by design)`);
  if ((r.guardianReviewSkipped ?? 0) > 0) lines.push(`${r.guardianReviewSkipped} Codex guardian_review rollout(s) skipped by default (pass --include-guardian to import)`);
  if (r.driftFiles > 0) {
    const userless = r.files.filter((f) => f.userTurnsMissing).length;
    const zero = r.driftFiles - userless;
    const shapes = [
      zero > 0 ? `${zero} parsed to zero sessions` : '',
      userless > 0 ? `${userless} parsed to assistant turns with no user turns` : '',
    ].filter(Boolean).join(', ');
    lines.push(
      `DRIFT WARNING: ${r.driftFiles} file(s) drifted (${shapes}) — the host ` +
        `format may have changed; see the adapter SPEC_TARGET runbook`,
    );
  }
  if (r.truncatedFiles > 0) {
    lines.push(
      `TRUNCATED: ${r.truncatedFiles} file(s) only partially scanned (byte cap) — ` +
        `watermark frozen; re-run with a larger --max-bytes to cover the skipped window`,
    );
  }
  for (const f of r.files) {
    if (f.error) lines.push(`error: ${f.path}: ${f.error}`);
    for (const s of f.sessions) {
      if (s.error) lines.push(`error: ${f.path} session ${s.sessionId}: ${s.error}`);
    }
  }
  return lines.join('\n');
}

async function runIngest(engine: BrainEngine, args: string[], dispatch: Pick<CliDispatchContext, 'makeContext'>): Promise<void> {
  const parsed = parseIngestArgs(args);
  if ('help' in parsed) {
    console.log(HELP);
    return;
  }
  if ('error' in parsed) {
    console.error(`gbrain transcripts ingest: ${parsed.error}`);
    setCliExitVerdict(2);
    return;
  }
  // #12641: taken before any file is listed or read. A turn stamped from here on
  // can be in a file this run has already read, so the watermark never passes it.
  const readFrom = new Date(Date.now() - 1).toISOString();
  // The watermark fingerprint binds the USER-STATED spec, captured BEFORE
  // discovery expands it — binding expanded file lists would mint a new
  // fingerprint every time a harness writes a new session, so the all-lane
  // since-last would never resume. Specs are RESOLVED first: the same
  // relative spec from two different cwds names different scopes (must not
  // share a watermark), and equivalent spellings of one dir must not
  // fragment into separate watermarks.
  const { resolve } = await import('node:path');
  const { hostname } = await import('node:os');
  // The all-lane scope is THIS machine's harness roots, so the fingerprint
  // carries host + roots: checkpoints are DB-backed and shared across every
  // machine on the brain — a bare literal would let machine B inherit
  // machine A's watermark and silently skip local sessions it never scanned.
  const { harnessRoots } = await import('../core/transcripts/detect.ts');
  const checkpointSpec =
    parsed.paths.length === 0
      ? ['--all-discovery', hostname(), ...harnessRoots().map((r) => r.root).sort()]
      : [...parsed.paths].map((p) => resolve(p)).sort();

  const { isCodexGuardianIncluded } = await import('../core/transcripts/codex.ts');
  const includeGuardian = parsed.includeGuardian === true || await isCodexGuardianIncluded(engine);

  // No paths: discovery. Without the all flag, show what WOULD be imported
  // and stop (a safe default for a command that can touch five harness
  // histories); with it, import the discovered set.
  let discoveredFormats: Map<string, TranscriptFormat> | undefined;
  if (parsed.paths.length === 0) {
    const { discoverTranscriptFiles } = await import('../core/transcripts/discover.ts');
    // #4472 / #12830: discovery excludes gbrain's own claude-cli subprocess
    // sessions unless --include-self is passed, and Codex guardian_review
    // rollouts unless --include-guardian or transcripts.codex.include_guardian is set.
    const discovered = discoverTranscriptFiles(undefined, { includeSelf: parsed.includeSelf, includeGuardian });
    if (discovered.length === 0) {
      console.log('discovery: no session logs found under the harness roots');
      return;
    }
    if (!parsed.all) {
      const byFormat = new Map<string, { n: number; bytes: number }>();
      for (const d of discovered) {
        const cur = byFormat.get(d.format) ?? { n: 0, bytes: 0 };
        cur.n++;
        cur.bytes += d.bytes;
        byFormat.set(d.format, cur);
      }
      console.log('discovery (nothing imported yet — add the all flag to import):');
      for (const [format, { n, bytes }] of byFormat) {
        console.log(`  ${format.padEnd(12)} ${String(n).padStart(5)} file(s)  ${(bytes / 1024 / 1024).toFixed(1)} MB`);
      }
      console.log('  tip: `gbrain transcripts status` shows found vs imported per harness');
      return;
    }
    parsed.paths = discovered.map((d) => d.path);
    discoveredFormats = new Map(discovered.map((d) => [d.path, d.format]));
  }

  // Source: the canonical 6-tier chain (capture.ts pattern) — one resolved
  // id threads import + raw-data + reconciliation + checkpoint fingerprint.
  let sourceId = 'default';
  try {
    const { resolveSourceWithTier } = await import('../core/source-resolver.ts');
    const r = await resolveSourceWithTier(engine, parsed.source ?? null);
    sourceId = r.source_id;
  } catch (e) {
    console.error(`gbrain transcripts ingest: ${e instanceof Error ? e.message : String(e)}`);
    setCliExitVerdict(1);
    return;
  }

  // Active pack ONCE per command (never per file).
  let activePack: { page_types: ReadonlyArray<{ name: string; path_prefixes: ReadonlyArray<string> }> } | undefined;
  try {
    const { loadActivePack } = await import('../core/schema-pack/load-active.ts');
    const { loadConfig } = await import('../core/config.ts');
    const resolved = await loadActivePack({ cfg: loadConfig(), remote: false, sourceId });
    activePack = { page_types: resolved.manifest.page_types };
  } catch {
    activePack = undefined;
  }

  const paths = await expandPaths(parsed.paths);
  if (paths.length === 0) {
    console.error('gbrain transcripts ingest: 0 files matched');
    return;
  }

  // --since last → op-checkpoint watermark (speed convenience only; the
  // status gap table is the correctness surface). Fingerprint binds
  // source + pathspec + format + adapter version so a second source or a
  // different root never inherits this watermark.
  const { fingerprint, loadOpCheckpoint, recordCompleted } = await import('../core/op-checkpoint.ts');
  const { TRANSCRIPT_IMPORT_VERSION } = await import('../core/transcripts/render.ts');
  const checkpointFormat = parsed.format ?? 'auto';
  const checkpointKey = {
    op: 'transcripts-ingest',
    // gbrain#4149 / #12830: effective cap and (for codex/auto scans) guardian
    // opt-in are part of scan coverage — a checkpoint written under a different
    // cap or guardian setting must not be silently reused, while toggling
    // transcripts.codex.include_guardian leaves other formats' watermarks intact.
    fingerprint: fingerprint(ingestCheckpointFingerprintInput({
      sourceId,
      pathspec: checkpointSpec,
      format: checkpointFormat,
      provider: parsed.provider,
      version: TRANSCRIPT_IMPORT_VERSION,
      maxBytes: parsed.maxBytes,
      includeGuardian: includeGuardian && (checkpointFormat === 'codex' || checkpointFormat === 'auto'),
    })),
  };
  let sinceIso = parsed.since;
  if (parsed.since === 'last') {
    sinceIso = undefined;
    const keys = await loadOpCheckpoint(engine, checkpointKey);
    for (const k of keys) {
      if (k.startsWith('since:')) {
        const v = k.slice('since:'.length);
        if (!sinceIso || v > sinceIso) sinceIso = v;
      }
    }
    // An earlier release recorded a session stamped ahead of the clock as the
    // watermark. It hid sessions no run has read, so it bounds nothing here.
    const aheadOfClock = sinceIso !== undefined && sinceIso > readFrom;
    if (aheadOfClock) sinceIso = undefined;
    if (!sinceIso && !parsed.quiet) {
      console.error(aheadOfClock
        ? 'transcripts ingest: the previous watermark is ahead of the clock — full scan'
        : 'transcripts ingest: no previous clean run for this scope — full scan');
    }
  }

  const { createProgress } = await import('../core/progress.ts');
  const { cliOptsToProgressOptions, getCliOptions } = await import('../core/cli-options.ts');
  const reporter = createProgress(cliOptsToProgressOptions(getCliOptions()));
  reporter.start('transcripts.ingest', paths.length);

  let result: TranscriptsIngestResult;
  const context = await dispatch.makeContext?.(engine, { source: sourceId, dry_run: parsed.dryRun === true });
  try {
    result = await runTranscriptsIngest(engine, {
      paths,
      format: parsed.format,
      provider: parsed.provider,
      discoveredFormats,
      dryRun: parsed.dryRun,
      limit: parsed.limit,
      sinceIso,
      sourceId,
      maxBytes: parsed.maxBytes,
      includeGuardian,
      asNew: parsed.asNew,
      embed: parsed.embed,
      activePack,
      context,
      onFileDone: () => reporter.tick(),
      // Multi-session stores (one hermes state.db = thousands of sessions)
      // need liveness BETWEEN file ticks.
      onSession: (sessionId) => reporter.heartbeat(`session ${sessionId.slice(0, 12)}`),
    });
  } finally {
    reporter.finish();
  }

  if (!parsed.embed && !parsed.dryRun && result.pages.imported > 0 && !parsed.quiet) {
    console.error(
      'note: pages imported without embeddings (default) — run the embed backfill ' +
        'or re-run with the embed flag to make them vector-searchable now',
    );
  }

  // Watermark: advance ONLY on a clean, untruncated, non-dry scan — and only
  // when the run ATTESTED full coverage (no since bound, or since=last). An
  // explicit since run never scanned below its cutoff and must not vouch for
  // sessions there. The newest turn seen can be later than what was read (a
  // file read last holds a turn written during the run, or a clock is ahead),
  // so the watermark stops at the moment the run started reading. Chats that
  // wait for their owner's decision hold it, so the next run names them again.
  const attestsCoverage = parsed.since === undefined || parsed.since === 'last';
  if (result.cleanScan && result.maxSessionTs && attestsCoverage && !result.sessionsUndecided) {
    await recordCompleted(engine, checkpointKey, [`since:${result.maxSessionTs < readFrom ? result.maxSessionTs : readFrom}`]);
  }

  // --facts: ONE extractor invocation over every touched slug (including
  // hash-skipped pages — the extractor's version-token gate dedupes work).
  let factsSummary: import('../core/transcripts/ingest-facts.ts').IngestFactsResult | undefined;
  if (parsed.facts && !parsed.dryRun && result.slugsTouched.length > 0) {
    const { runIngestFacts } = await import('../core/transcripts/ingest-facts.ts');
    factsSummary = await runIngestFacts(engine, {
      sourceId,
      slugs: [...new Set(result.slugsTouched)],
      maxCostUsd: parsed.maxCostUsd,
      quiet: parsed.quiet,
    });
  }

  if (parsed.json) {
    console.log(JSON.stringify({ ...result, facts: factsSummary ?? null, source_id: sourceId }, null, 2));
  } else if (!parsed.quiet) {
    console.log(fmtSummary(result, sourceId));
    if (factsSummary) {
      console.log(
        `facts: attempted ${factsSummary.pages} page(s), ${factsSummary.pagesFailed} failed` +
          (factsSummary.spentUsd !== undefined ? `, ~$${factsSummary.spentUsd.toFixed(2)} spent` : '') +
          (factsSummary.pagesFailed > 0 ? ' (failed pages stay unfinished; stderr names each retry command)' : ''),
      );
      if (factsSummary.budgetExhausted) console.log(factsSummary.budgetReason === 'no_pricing'
        ? 'facts: stopped because a model has no pricing; pages after the stop have no facts yet (raising --max-cost-usd cannot fix this)'
        : `facts: stopped at the ${factsSummary.budgetReason ?? 'cost'} budget; pages after the stop have no facts yet (re-run with a higher --max-cost-usd to continue)`);
      if (factsSummary.pagesSkippedTooLarge) console.log(`facts: ${factsSummary.pagesSkippedTooLarge} page(s) skipped as too large to extract`);
      if (factsSummary.pagesSkippedRetryPaused || factsSummary.pagesRetryPaused) console.log(`facts: ${factsSummary.pagesRetryPaused ?? 0} newly paused, ${factsSummary.pagesSkippedRetryPaused ?? 0} paused and skipped`);
      if (factsSummary.pagesLockSkipped) console.log(`facts: ${factsSummary.pagesLockSkipped} page(s) skipped while another run held them (re-run to finish them)`);
    }
    const firstImported = result.files.flatMap((f) => f.sessions).find((s) => !s.error && s.baseSlug);
    if (firstImported && !parsed.dryRun) {
      console.log(`try it: gbrain get ${firstImported.baseSlug} --source-id ${sourceId}`);
    }
  }

  const unsaved = result.files.flatMap((f) => f.sessions).filter((s) => s.code === TOOL_RESULTS_MISSING).length;
  if (parsed.quiet && !parsed.json && unsaved > 0) {
    console.error(`gbrain transcripts ingest: ${unsaved} conversation(s) not saved, because gbrain could not check them for text from a reference library; run again without --quiet to see which`);
  }

  const allFailed =
    result.files.length > 0 &&
    result.files.every((f) => f.error !== undefined || (f.drift && f.sessions.length === 0));
  if (allFailed || (factsSummary?.pagesFailed ?? 0) > 0) setCliExitVerdict(1);
}

async function runStatus(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  let sourceId = 'default';
  try {
    const { resolveSourceWithTier } = await import('../core/source-resolver.ts');
    sourceId = (await resolveSourceWithTier(engine, null)).source_id;
  } catch {
    // Fall through with default — status is read-only.
  }
  const { buildStatusRows, discoverTranscriptFiles, indexImportedSessions } = await import(
    '../core/transcripts/discover.ts'
  );
  const { isCodexGuardianIncluded } = await import('../core/transcripts/codex.ts');
  const includeGuardian = args.includes('--include-guardian') || await isCodexGuardianIncluded(engine);
  const rows = buildStatusRows(
    discoverTranscriptFiles(undefined, { includeGuardian }),
    await indexImportedSessions(engine, sourceId),
  );
  if (json) {
    console.log(JSON.stringify({ source_id: sourceId, rows }, null, 2));
    return;
  }
  console.log(`transcripts status (source: ${sourceId})`);
  console.log('  harness       found   imported-sessions   not-yet-imported');
  for (const r of rows) {
    const gap = r.gapFiles === null ? '(store-level; run ingest to see)' : String(r.gapFiles);
    console.log(
      `  ${r.format.padEnd(12)} ${String(r.found).padStart(6)} ${String(r.importedSessions).padStart(12)}        ${gap}`,
    );
  }
  const totalGap = rows.reduce((n, r) => n + (r.gapFiles ?? 0), 0);
  if (totalGap > 0) {
    console.log(`  backfill: gbrain transcripts ingest --all   (${totalGap} file(s) waiting)`);
  }
}

export async function runTranscripts(engine: BrainEngine, args: string[], dispatch: Pick<CliDispatchContext, 'makeContext'> = {}): Promise<void> {
  const sub = args[0];
  if (sub === 'ingest') {
    await runIngest(engine, args.slice(1), dispatch);
    return;
  }
  if (sub === 'status') {
    // #6521: `status` has no parser of its own, so its help flag reached runStatus and the (null) engine.
    if (helpFlagRequested(args.slice(1))) { console.log(HELP); return; }
    await runStatus(engine, args.slice(1));
    return;
  }
  if (sub === 'audit-secrets') {
    const { runTranscriptsAuditSecrets } = await import('./transcripts-audit.ts');
    await runTranscriptsAuditSecrets(engine, args.slice(1));
    return;
  }
  if (sub === 'audit-unwritten') {
    const { runTranscriptsAuditUnwritten } = await import('./transcripts-audit-unwritten.ts');
    await runTranscriptsAuditUnwritten(args.slice(1), { engine });
    return;
  }
  if (sub === 'accept-fences') {
    const { runTranscriptsAcceptFences } = await import('./transcripts-accept-fences.ts');
    await runTranscriptsAcceptFences(engine, args.slice(1));
    return;
  }
  if (sub === 'archive') {
    const { runTranscriptsArchive } = await import('./transcripts-archive.ts');
    await runTranscriptsArchive(engine, args.slice(1), dispatch);
    return;
  }
  if (sub === 'recover') {
    const { runTranscriptsRecover } = await import('./transcripts-recover.ts');
    await runTranscriptsRecover(engine, args.slice(1), dispatch);
    return;
  }
  if (sub !== 'recent') {
    if (sub !== '--help' && sub !== '-h' && args.includes('--json')) {
      const { exitCliError, usageError } = await import('../cli/cli-error.ts');
      exitCliError(usageError(sub && !sub.startsWith('-') ? `Unknown transcripts subcommand: ${sub}` : 'gbrain transcripts needs a subcommand: ingest, status, recover, audit-secrets, audit-unwritten, accept-fences, archive or recent.',
        'Run `gbrain transcripts recent --json` to list recent transcripts, or `gbrain transcripts --help`.'), 'transcripts', { json: true });
    }
    console.log(HELP);
    if (sub && sub !== '--help' && sub !== '-h') setCliExitVerdict(2);
    return;
  }

  const parsed = parseRecentArgs(args.slice(1));
  if ('help' in parsed) {
    console.log(HELP);
    return;
  }
  const { listRecentTranscripts } = await import('../core/transcripts.ts');
  const rows = await listRecentTranscripts(engine, {
    days: parsed.days,
    summary: !parsed.full,
    limit: parsed.limit,
  });
  console.log(renderRecentTranscripts(rows, parsed.json === true));
}

function renderRecentTranscripts(rows: RecentTranscript[], json: boolean): string {
  if (json) return JSON.stringify(rows, null, 2);
  if (rows.length === 0) return '(no recent transcripts in the corpus dir)';
  return rows.map(r => `\n--- ${r.date ?? r.mtime.slice(0, 10)} | ${r.path} | ${r.length} bytes ---\n${r.summary}`).join('\n');
}

/**
 * `gbrain transcripts recent` while a live `gbrain serve` owns the PGLite
 * brain: read through the owner's local socket as the trusted CLI (the
 * stdio agent's own connection still cannot call get_recent_transcripts).
 * False when no live owner serves the brain (the caller connects normally).
 */
export async function runDelegatedTranscriptsRecent(args: string[]): Promise<boolean> {
  const parsed = parseRecentArgs(args);
  if ('help' in parsed) return false;
  const { tryLoadConfig } = await import('../cli/safe-config.ts');
  const { getCliOptions } = await import('../core/cli-options.ts');
  const { runDelegatedCliOperation } = await import('./persistence-delegate.ts');
  const params: Record<string, unknown> = {
    ...(parsed.days !== undefined ? { days: parsed.days } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    summary: !parsed.full,
    ...(parsed.json ? { json: true } : {}),
  };
  return runDelegatedCliOperation('get_recent_transcripts', params, tryLoadConfig(), { brain: getCliOptions().brain },
    (_op, result) => `${renderRecentTranscripts(Array.isArray(result) ? result as RecentTranscript[] : [], parsed.json === true)}\n`);
}
