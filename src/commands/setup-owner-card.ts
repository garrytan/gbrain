/**
 * GST-3216 A1: the owner card's file side for `gbrain setup`: the opt-out ledger (<configDir>/owner-card.json), writing and
 * removing the marked card beside the brain-first block, and the setup step that decides whether to. The card itself
 * (what it says, how it renders) is core/setup/owner-card.ts.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { claudeUserMcpConfigPath, codexConfigPath } from '../core/bootstrap/host-specs.ts';
import { inspectCodexTomlTable } from '../core/bootstrap/codex-toml.ts';
import { atomicWriteTextFile } from '../core/bootstrap/atomic-write.ts';
import { configDir, isThinClient, loadConfig } from '../core/config.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import { resolveGbrainBin } from '../core/gbrain-bin.ts';
import { probeBlock, removeBlock, spliceBlock } from '../core/managed-block.ts';
import { spawnSync } from '../core/spawn.ts';
import { chosenBrainEnv } from './setup-brain-layout.ts';
import { sameLedgerPath, writeUnlessChanged, type BrainFirstAccess, type BrainFirstOutcome, type BrainFirstTarget } from '../core/setup/brain-first.ts';
import { OWNER_CARD_MARKERS, renderOwnerCard, type OwnerCard, type OwnerCardOutcome } from '../core/setup/owner-card.ts';

interface LedgerEntry { harness: string; path: string; status: 'declined'; updated_at: string }

function ledgerPath(): string { return join(configDir(), 'owner-card.json'); }

function readLedger(): LedgerEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath(), 'utf8')) as { entries?: LedgerEntry[] };
    return Array.isArray(parsed.entries) ? parsed.entries.filter((e) => e && typeof e.harness === 'string' && typeof e.path === 'string') : [];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/** --owner-card / --no-owner-card, else the opt-out recorded for this harness and file, else on. */
export function ownerCardDecision(flag: boolean | undefined, harness: string, path: string): 'accepted' | 'declined' {
  if (flag !== undefined) return flag ? 'accepted' : 'declined';
  return readLedger().some((e) => e.harness === harness && sameLedgerPath(e.path, path)) ? 'declined' : 'accepted';
}

/** Records an opt-out, or forgets it on opt-in, so a later run without the flag keeps the choice. */
export function recordOwnerCardDecision(harness: string, path: string, value: 'accepted' | 'declined'): void {
  const rest = readLedger().filter((e) => !(e.harness === harness && sameLedgerPath(e.path, path)));
  const entries = value === 'declined' ? [...rest, { harness, path, status: 'declined' as const, updated_at: new Date().toISOString() }] : rest;
  atomicWriteTextFile(ledgerPath(), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

/** Writes the card (with no card, removes one already there), touching nothing outside its markers. */
export function syncOwnerCard(opts: { harness: string; path: string; card: OwnerCard | null; dryRun: boolean }): OwnerCardOutcome {
  const { path } = opts;
  if (!opts.card) return removeOwnerCard({ path, dryRun: opts.dryRun, why: 'the brain names no owner yet' });
  if (!existsSync(path)) return opts.dryRun
    ? { action: 'write', path, detail: `owner card (name, aliases, emails and owner page; no phone numbers) in ${path}, which setup would create` }
    : { action: 'skip', path, detail: `no owner card: ${path} does not exist` };
  const existing = readFileSync(path, 'utf8');
  const probe = probeBlock(OWNER_CARD_MARKERS, existing);
  if (probe.state === 'damaged') return { action: 'skip', path, detail: `owner card left alone: its markers in ${path} were hand-edited; fix or delete them, then re-run` };
  const body = renderOwnerCard(opts.harness, opts.card);
  if (probe.state === 'present' && probe.interior?.trim() === body.trim()) return { action: 'keep', path, detail: `owner card in ${path} is current` };
  if (!opts.dryRun) writeUnlessChanged(path, existing, false, spliceBlock(OWNER_CARD_MARKERS, existing, body));
  return { action: 'write', path, detail: `owner card (name, aliases, emails and owner page; no phone numbers) in ${path}. Anyone who can read that file sees it; leave it out with --no-owner-card` };
}

/** Strips the card and nothing else; the file itself stays (brain-first removal deletes only a file gbrain created). */
export function removeOwnerCard(opts: { path: string; dryRun: boolean; why?: string }): OwnerCardOutcome {
  const { path } = opts;
  const why = opts.why ? ` (${opts.why})` : '';
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const state = existing === null ? 'absent' : probeBlock(OWNER_CARD_MARKERS, existing).state;
  if (existing === null || state === 'absent') return { action: 'skip', path, detail: `no owner card in ${path}${why}` };
  if (state === 'damaged') return { action: 'skip', path, detail: `owner card left alone: its markers in ${path} were hand-edited; delete them by hand` };
  if (!opts.dryRun) {
    writeUnlessChanged(path, existing, false, removeBlock(OWNER_CARD_MARKERS, existing).text);
  }
  return { action: 'remove', path, detail: `owner card from ${path}${why}` };
}

/** One human line per outcome, matching setup's step lines; a quiet skip prints nothing. */
export function describeOwnerCardOutcome(o: OwnerCardOutcome, dryRun: boolean): string | null {
  if (o.action === 'skip' && !o.detail.startsWith('owner card')) return null;
  return `  ${(dryRun && (o.action === 'write' || o.action === 'remove') ? `would ${o.action}` : o.action).padEnd(8)} ${'owner'.padEnd(7)} ${o.detail}`;
}

/** Why the read failed, with the child's error code when it printed one (pglite_busy: a running session holds the brain). */
function childFailure(r: { error?: Error; status: number | null; stderr?: unknown }): string {
  const code = /Error \[([a-z0-9_]+)\]/.exec(String(r.stderr ?? ''))?.[1];
  return `gbrain identity --card ${r.error ? `failed (${r.error.message})` : `exited ${r.status ?? 'on a signal'}`}${code ? ` (${code})` : ''}`;
}

/** The owner card as `gbrain identity --card` reads it from the brain setup pinned, or why it could not. */
export function readOwnerCard(bin: string | null): { card: OwnerCard | null; several?: true } | { error: string } {
  if (!bin) return { error: 'no gbrain binary to read the owner from' };
  const r = spawnSync(bin, ['identity', '--card'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...chosenBrainEnv() } });
  if (r.status !== 0) return { error: childFailure(r) };
  try {
    const got = JSON.parse(String(r.stdout).trim().split('\n').pop() ?? '') as { card: OwnerCard | null; serves: string };
    return got.serves === 'several' ? { card: null, several: true } : { card: got.card ?? null };
  } catch { return { error: 'gbrain identity --card printed no card' }; }
}

type McpHolder = { mcpServers?: Record<string, unknown> } | undefined;
const readHolder = (path: string): Record<string, unknown> | undefined => {
  // silent-read-ok: one unreadable config file must not hide a hosted entry another scope names
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : undefined; } catch { return undefined; }
};

/**
 * The URL of the harness's MCP entry when it is a hosted or HTTP connection, else null: Codex's user table, and every
 * Claude Code scope a session here can load (user, local `projects[<cwd>]`, the project's `.mcp.json`).
 */
export function harnessMcpUrl(harness: string, server: string | null): string | null {
  if (!server) return null;
  try {
    const cwd = realpathSync(process.cwd());
    const user = harness === 'claude-code' ? readHolder(claudeUserMcpConfigPath()) : undefined;
    const entries = harness === 'claude-code'
      ? [(user as McpHolder)?.mcpServers?.[server], ((user?.projects as Record<string, McpHolder> | undefined)?.[cwd])?.mcpServers?.[server], (readHolder(join(cwd, '.mcp.json')) as McpHolder)?.mcpServers?.[server]]
      : harness === 'codex' ? [inspectCodexTomlTable(codexConfigPath(), ['mcp_servers', server]).value] : [];
    const url = entries.map((e) => (e as Record<string, unknown> | undefined)?.url).find((u) => typeof u === 'string');
    return typeof url === 'string' ? url : null;
    // silent-read-ok: an unreadable or unparseable harness config names no hosted entry; setup's own MCP step reports it
  } catch {
    return null;
  }
}

/** The git work tree the file really lives in (after symlinks), or null. */
export function gitRepoOf(path: string): string | null {
  let dir: string;
  // silent-read-ok: a path that cannot be resolved has no directory to write into, so the card step writes nothing there anyway
  try { dir = existsSync(path) ? dirname(realpathSync(path)) : realpathSync(dirname(path)); } catch { return null; }
  const tree = process.env.GIT_WORK_TREE?.trim();
  if (tree) {
    let root = tree;
    // silent-read-ok: a GIT_WORK_TREE that does not resolve is not a work tree this file can sit in
    try { root = realpathSync(tree); } catch { root = ''; }
    if (root && (dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep))) return root;
  }
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * The owner card beside an accepted brain-first block, in user-scope files only and never on a hosted, remote or
 * several-person brain nor in a file that resolves into a git repository. Declining the block (--no-instructions) or
 * the card (--no-owner-card) removes it.
 */
export function ownerCardStep(o: BrainFirstOutcome, target: BrainFirstTarget, access: BrainFirstAccess, flags: { ownerCard?: boolean; dryRun: boolean; gbrainBin?: string },
  read: () => ReturnType<typeof readOwnerCard> = () => readOwnerCard(flags.gbrainBin ?? resolveGbrainBin())): BrainFirstOutcome {
  if (target.project) return o;
  const present = (): boolean => {
    try { return existsSync(o.path) && probeBlock(OWNER_CARD_MARKERS, readFileSync(o.path, 'utf8')).state !== 'absent'; } catch { return true; }
  };
  const skip = (why: string): BrainFirstOutcome => ({ ...o, owner_card: { action: 'skip', path: o.path, detail: present()
    ? `owner card not refreshed in ${o.path}: ${why}; it may be stale (--no-owner-card removes it)`
    : `owner card not written: ${why}` } });
  const remove = (why: string): BrainFirstOutcome => ({ ...o, owner_card: removeOwnerCard({ path: o.path, dryRun: flags.dryRun, why }) });
  const record = () => { if (flags.ownerCard !== undefined && !flags.dryRun) recordOwnerCardDecision(target.harness, o.path, flags.ownerCard ? 'accepted' : 'declined'); };
  try {
    if (o.decision.value === 'declined') { const out = remove('the brain-first block is off'); record(); return out; }
    if (ownerCardDecision(flags.ownerCard, target.harness, o.path) === 'declined') { const out = remove('opted out; --owner-card opts back in'); record(); return out; }
    record();
    const hosted = harnessMcpUrl(target.harness, access.kind === 'mcp' ? access.server : null);
    if (isThinClient(tryLoadConfig()) || hosted || (access.kind === 'mcp' && access.serves === 'several')) return remove('the brain is hosted, remote or serves several people');
    const repo = gitRepoOf(o.path);
    if (repo) {
      const out = remove(`the file resolves into the git repository ${repo}`);
      return out.owner_card?.action !== 'skip' || out.owner_card.detail.startsWith('owner card left alone') ? out
        : { ...o, owner_card: { action: 'skip', path: o.path, detail: `owner card left out: ${o.path} resolves into the git repository ${repo}, and the card never goes into a repository file` } };
    }
    const got = read();
    if ('error' in got) return skip(got.error);
    if (got.several) return remove('the brain serves several people');
    if (o.action !== 'write' && o.action !== 'keep') return o;
    return { ...o, owner_card: syncOwnerCard({ harness: target.harness, path: o.path, card: got.card, dryRun: flags.dryRun }) };
  } catch (e) {
    return skip(e instanceof Error ? e.message : String(e));
  }
}

/** The owner line setup prints under the brain-first line, when there is one. */
export const ownerCardLine = (o: BrainFirstOutcome, dryRun: boolean): string[] => {
  const line = o.owner_card ? describeOwnerCardOutcome(o.owner_card, dryRun) : null;
  return line ? [line] : [];
};
