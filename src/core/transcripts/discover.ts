/**
 * discover.ts — harness-root discovery + the status gap table (cathedral-4).
 *
 * Discovery is CONFINED to the static harness roots (detect.ts) — this is
 * the untrusted-enumeration side of the trust split, so symlinks are
 * lstat-rejected and only the expected extensions are picked up. Consumer
 * exports have no canonical root and never appear here.
 *
 * The status table derives its "imported" side from PAGES (one paginated
 * listPages walk, client-side transcript_import filtering, distinct
 * session ids) — durable truth that catches late-arriving sessions no
 * watermark can. File↔session matching for the gap column uses the
 * session-id-in-filename property of the JSONL harnesses (and the parent
 * directory UUID for Grok, whose basename is always `chat_history.jsonl`);
 * the Hermes store is one file holding many sessions, so its gap is
 * reported at session granularity only.
 */

import { lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { TranscriptFormat } from './types.ts';
import { harnessRoots, type HarnessRoot } from './detect.ts';
import { isOpenclawArchivedFile, isOpenclawCheckpointFile, isOpenclawSkippedArtifact } from './openclaw.ts';
import { isGrokChatHistoryFile } from './grok.ts';
import { isGeminiCliSessionFile } from './gemini-cli.ts';
import { isClaudeCodeSubagentFile, isClaudeCodeWorkflowArtifactFile } from './claude-code.ts';
import { isCodexGuardianRolloutFile, resumedCodexRollout } from './codex.ts';
import { isClaudeCliSelfTranscriptPath } from '../ai/providers/claude-cli-scratch.ts';

export interface DiscoveredFile {
  format: TranscriptFormat;
  path: string;
  bytes: number;
}

export interface DiscoverOpts {
  /**
   * #4472 — include gbrain's OWN claude-cli subprocess sessions. The
   * claude-cli provider spawns `claude --print` from a per-PID tmpdir cwd
   * (gbrain-claude-cli-cwd-<pid>), and Claude Code records each of those
   * calls as a session under ~/.claude/projects/<slugified-cwd>/. Importing
   * them is a self-ingestion feedback loop (gbrain's prompt scaffolding +
   * page content re-entering the brain as "conversations"), so discovery
   * skips them by default. `gbrain transcripts ingest --include-self` is the
   * escape hatch for deliberately auditing the provider's own calls.
   */
  includeSelf?: boolean;
  /**
   * GST-2768: also list OpenClaw's retained session files (`.jsonl.reset.*`, `.jsonl.deleted.*.zst`, `.jsonl.bak.*`).
   * They share a session id with the live file, so only the conversation archive, which merges every file of one
   * session, asks for them; ingest keeps one file per session.
   */
  includeArchived?: boolean;
  /**
   * #12830: include Codex `guardian_review` approval rollouts in discovery and
   * status counts. Off by default to match `codexAdapter.parse()` so skipped
   * guardian rollouts never appear as permanent phantom gaps in `transcripts status`.
   */
  includeGuardian?: boolean;
  /** Called for each folder or file that is there but could not be looked at, so its sessions are missing from the list. */
  onUnreadable?: () => void;
}

const isGone = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

/** Recursively list regular files under root (lstat: symlinks are skipped). */
function walk(dir: string, out: string[], onUnreadable?: () => void, depth = 0): void {
  if (depth > 6) return; // harness layouts are shallow; don't wander
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    if (!isGone(err)) onUnreadable?.();
    return;
  }
  for (const name of entries) {
    const p = join(dir, name);
    let st;
    try {
      st = lstatSync(p);
    } catch (err) {
      if (!isGone(err)) onUnreadable?.();
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(p, out, onUnreadable, depth + 1);
    else if (st.isFile()) out.push(p);
  }
}

/**
 * #12766: Codex moves an archived rollout out of `<codex home>/sessions/` into
 * the flat `<codex home>/archived_sessions/` beside it. For a Codex `sessions`
 * root, that sibling is part of the same store; other roots have none.
 */
export function codexArchivedSibling(root: string): string | undefined {
  return basename(root) === 'sessions' ? join(dirname(root), 'archived_sessions') : undefined;
}

/** A real directory (lstat: symlinks are never followed), for the archived store walk. */
function isRealDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

export function discoverTranscriptFiles(roots?: HarnessRoot[], opts: DiscoverOpts = {}): DiscoveredFile[] {
  const out: DiscoveredFile[] = [];
  for (const { format, root, extension, extensions } of harnessRoots(roots)) {
    if (format === 'hermes') {
      const store = join(root, 'state.db');
      try {
        const st = lstatSync(store);
        if (st.isFile()) out.push({ format, path: store, bytes: st.size });
      } catch {
        // No store — hermes simply absent from discovery.
      }
      continue;
    }
    if (format === 'gemini-cli') {
      try {
        const rootStat = lstatSync(root);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      } catch {
        continue;
      }
    }
    const exts = extensions && extensions.length > 0 ? extensions : [extension];
    const files: string[] = [];
    walk(root, files, opts.onUnreadable);
    if (format === 'codex') {
      const archived = codexArchivedSibling(root);
      if (archived && isRealDir(archived)) walk(archived, files, opts.onUnreadable);
    }
    for (const p of files) {
      if (!exts.some((ext) => p.endsWith(ext)) && !(opts.includeArchived && format === 'openclaw' && isOpenclawArchivedFile(p))) continue;
      if (isOpenclawCheckpointFile(p) || (format === 'openclaw' && isOpenclawSkippedArtifact(p))) continue;
      // Grok: only chat_history.jsonl is a session; updates/events/rewind
      // JSONL next to it would otherwise inflate found-counts and freeze
      // the watermark as host-format drift. SCOPED to the grok root — a
      // bare-UUID directory segment in another harness's tree must never
      // hide that harness's legitimate sessions.
      if (format === 'grok' && !isGrokChatHistoryFile(p)) continue;
      // Gemini CLI: only chats/*.{jsonl,json} and depth-1 subagent chats under tmp/<project>/chats/.
      if (format === 'gemini-cli' && !isGeminiCliSessionFile(p, root)) continue;
      // #4796: Claude Code subagent logs (<session>/subagents/agent-*.jsonl)
      // are all-isSidechain — they parse to zero turns and carry the PARENT
      // session id, so they can never import. Left in, each one is a
      // permanent gap-table phantom + a false DRIFT WARNING every ingest.
      if (format === 'claude-code' && isClaudeCodeSubagentFile(p)) continue;
      // Workflow run bookkeeping (agent logs + a journal.jsonl that matches no
      // adapter format). Discoverable, it errored every ingest and froze the
      // shared --since watermark via cleanScan.
      if (format === 'claude-code' && isClaudeCodeWorkflowArtifactFile(p)) continue;
      // #12830: skip Codex guardian_review approval rollouts unless opted in,
      // matching codexAdapter.parse() so status gap counts stay truthful.
      if (format === 'codex' && !opts.includeGuardian && isCodexGuardianRolloutFile(p)) continue;
      // #4472: skip gbrain's own claude-cli subprocess sessions (see
      // DiscoverOpts.includeSelf) — the scratch-cwd fingerprint survives
      // Claude Code's project-dir slugification.
      if (!opts.includeSelf && isClaudeCliSelfTranscriptPath(p)) continue;
      let bytes = 0;
      try {
        bytes = lstatSync(p).size;
      } catch {
        continue;
      }
      out.push({ format, path: p, bytes });
    }
  }
  return out;
}

export interface ImportedSessionIndex {
  /** harness → distinct imported session ids. */
  byHarness: Map<string, Set<string>>;
  pagesScanned: number;
}

/**
 * ONE frontmatter-only query — never a query per harness, and never
 * `SELECT p.*`: a conversation page holds a whole session (up to the page
 * ceiling; sessions split before Wave B keep ~45KB parts), so a full-page
 * walk at backfill scale (thousands of sessions) would stream hundreds of MB
 * just to read two frontmatter keys. Both engines serve executeRaw.
 */
export async function indexImportedSessions(
  engine: BrainEngine,
  sourceId: string,
): Promise<ImportedSessionIndex> {
  const byHarness = new Map<string, Set<string>>();
  let pagesScanned = 0;
  const rows = await engine.executeRaw<{ frontmatter: unknown }>(
    `SELECT frontmatter FROM pages
     WHERE type = 'conversation' AND source_id = $1 AND deleted_at IS NULL`,
    [sourceId],
  );
  for (const row of rows) {
    pagesScanned++;
    const fm = (typeof row.frontmatter === 'string' ? JSON.parse(row.frontmatter) : row.frontmatter) as
      | Record<string, unknown>
      | null;
    const ti = fm?.transcript_import as { harness?: string; session_id?: string; format?: string } | undefined;
    if (!ti || typeof ti.harness !== 'string' || typeof ti.session_id !== 'string' || ti.format !== undefined) continue;
    let set = byHarness.get(ti.harness);
    if (!set) {
      set = new Set();
      byHarness.set(ti.harness, set);
    }
    set.add(ti.session_id);
  }
  return { byHarness, pagesScanned };
}

/**
 * Normalize a session identifier so the two names the pipeline gives the same
 * session compare equal. The conversation page stamps
 * `transcript_import.session_id` (`20260720_071844_e91dbe`); the corpus file
 * on disk is named from the same parts with a different separator
 * (`2026-07-20-071844-e91dbe.md`). Dropping separators and case makes them
 * comparable without teaching this module either harness's naming scheme.
 * Identity-safe for the JSONL harnesses too, where the basename stem already
 * IS the session id (normalizing both sides is a no-op on a match).
 */
export function sessionKey(raw: string): string {
  return raw.toLowerCase().replace(/[-_]/g, '');
}

export interface TranscriptPageIndex {
  /**
   * normalized session key → conversation page slugs. A session imported
   * before Wave B may be split across parts, one page per part, all stamped
   * with the same session_id, so this is one-to-many by design.
   */
  bySessionKey: Map<string, string[]>;
  pagesScanned: number;
}

/**
 * Reverse of `indexImportedSessions`: maps a session back to the conversation
 * PAGE(S) it was rendered into, so a caller holding only a transcript file
 * path can find the page to attribute it to. Same one-query, frontmatter-only
 * discipline — a conversation body can hold a whole session and must not be
 * streamed to read two keys.
 */
export async function indexTranscriptPages(
  engine: BrainEngine,
  sourceId: string,
): Promise<TranscriptPageIndex> {
  const bySessionKey = new Map<string, string[]>();
  let pagesScanned = 0;
  const rows = await engine.executeRaw<{ slug: string; frontmatter: unknown }>(
    `SELECT slug, frontmatter FROM pages
     WHERE type = 'conversation' AND source_id = $1 AND deleted_at IS NULL`,
    [sourceId],
  );
  for (const row of rows) {
    pagesScanned++;
    const fm = (typeof row.frontmatter === 'string' ? JSON.parse(row.frontmatter) : row.frontmatter) as
      | Record<string, unknown>
      | null;
    const ti = fm?.transcript_import as { session_id?: string } | undefined;
    if (!ti || typeof ti.session_id !== 'string' || ti.session_id === '') continue;
    const key = sessionKey(ti.session_id);
    if (key === '') continue;
    const slugs = bySessionKey.get(key);
    if (slugs) slugs.push(row.slug);
    else bySessionKey.set(key, [row.slug]);
  }
  return { bySessionKey, pagesScanned };
}

/**
 * The conversation page(s) a transcript file was rendered into, or [] when the
 * transcript has not been imported as a page. Matches on the basename stem,
 * which every supported harness derives from the session id. That
 * includes the `<session_id>.txt` corpus files gbrain's own hook capture writes
 * (hook.ts); compaction segments (`<sid>.seg-<hash>.txt`) are not matched.
 */
export function resolveTranscriptPageSlugs(
  filePath: string,
  index: TranscriptPageIndex,
): string[] {
  const base = filePath.split(/[/\\]/).pop() ?? '';
  const stem = base.replace(/\.(md|markdown|txt|jsonl|json)$/i, '');
  if (stem === '') return [];
  return index.bySessionKey.get(sessionKey(stem)) ?? [];
}

/**
 * JSONL harnesses name the session in the file basename (claude-code /
 * openclaw uuid.jsonl, codex rollout-<id>.jsonl). Grok does not: the
 * basename is always `chat_history.jsonl` and the session id is the parent
 * directory UUID (or summary.json `info.id`, which matches that UUID).
 */
function pathMatchesImportedSession(path: string, sessionIds: Set<string>, format: TranscriptFormat): boolean {
  const segs = path.split(/[/\\]/);
  const base = segs[segs.length - 1] ?? '';
  // Fast path: for claude-code/openclaw the basename stem IS the session id
  // — a Set hit avoids the O(ids) substring scan.
  const stem = base.replace(/\.jsonl?$/, '');
  if (sessionIds.has(stem)) return true;
  // A resumed rollout's name also holds the thread id, whose page is the first rollout's (#12714).
  const resumed = format === 'codex' ? resumedCodexRollout(base) : null;
  if (resumed) return sessionIds.has(resumed.rolloutId);
  if (format === 'grok') {
    const parent = segs[segs.length - 2] ?? '';
    if (sessionIds.has(parent)) return true;
  }
  const geminiShort = format === 'gemini-cli' ? /^session-.+-([0-9a-f]{8})$/i.exec(stem)?.[1]?.toLowerCase() : undefined;
  for (const id of sessionIds) {
    if (!id) continue;
    if (base.includes(id)) return true;
    if (geminiShort && id.toLowerCase().startsWith(geminiShort)) return true;
  }
  return false;
}

export interface StatusRow {
  format: TranscriptFormat;
  /** Files (stores, for hermes) found under the harness root. */
  found: number;
  /** Distinct imported session ids for this harness. */
  importedSessions: number;
  /** Found files with no imported session id in their basename (JSONL harnesses; null for hermes). */
  gapFiles: number | null;
}

export function buildStatusRows(
  discovered: DiscoveredFile[],
  imported: ImportedSessionIndex,
  roots?: HarnessRoot[],
): StatusRow[] {
  // The harness list derives from the ONE registry (harnessRoots) — a new
  // adapter added there appears in status automatically instead of silently
  // vanishing from the gap table.
  const formats = [...new Set(harnessRoots(roots).map((r) => r.format))];
  return formats.map((format) => {
    const files = discovered.filter((d) => d.format === format);
    const sessionIds = imported.byHarness.get(format) ?? new Set<string>();
    let gapFiles: number | null = null;
    if (format !== 'hermes') {
      gapFiles = files.filter((f) => !pathMatchesImportedSession(f.path, sessionIds, format)).length;
    }
    return { format, found: files.length, importedSessions: sessionIds.size, gapFiles };
  });
}
