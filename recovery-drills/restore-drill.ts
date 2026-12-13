#!/usr/bin/env bun
/**
 * Rust engine restore drill (dry run). Builds a fresh Rust brain in a temp home, writes to it, backs it up with
 * `gbrain backup create`, writes more, restores with `gbrain backup restore`, and compares the restored brain with the
 * brain at backup time. Then it seeds one refused record family per case and checks that the restore refuses it by name
 * and publishes nothing.
 *
 * Every check ends in one of four states:
 *   pass        the step did what the drill expects
 *   refused     the step refused, and the drill expects that refusal (a named gap or a fail-closed guard)
 *   not_served  the step is not served on a Rust brain at this build (engine_capability_missing); a named gap
 *   fail        anything else; the drill exits 1
 *
 * Usage (from the repository root):
 *   bun recovery-drills/restore-drill.ts [--addon <path to gbrain_engine.<target>.node>] [--out <dir>] [--keep]
 * The addon defaults to $GBRAIN_RUST_ENGINE_ADDON, then rust/target/addon. Output: <out>/drill-report.json and
 * <out>/drill-report.md. Temp brains live under <out>/work and are removed unless --keep is given.
 * The drill is local only: no network, no provider keys, no Postgres.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { openRustStore, verifyStoreDir } from '../src/core/rust-engine/store.ts';
import { revokeLocalWriter } from '../src/core/persistence/identity.ts';

const REPO = resolve(import.meta.dir, '..');
const CLI = join(REPO, 'src', 'cli.ts');

// ---------------------------------------------------------------------------------------------------------------
// Arguments and output

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
const KEEP = argv.includes('--keep');
const target = detectAddonTarget();
const ADDON = resolve(flag('--addon') ?? process.env.GBRAIN_RUST_ENGINE_ADDON ?? join(REPO, 'rust', 'target', 'addon', `gbrain_engine.${target ?? 'unsupported'}.node`));
const OUT = resolve(flag('--out') ?? join('/var/tmp', `gbrain-restore-drill-${new Date().toISOString().replace(/[:.]/g, '-')}`));
const WORK = join(OUT, 'work');
if (!existsSync(ADDON)) { console.error(`restore-drill: addon ${ADDON} not found; run bun run rust:build or pass --addon`); process.exit(2); }
if (existsSync(WORK)) { console.error(`restore-drill: ${WORK} exists; pass a new --out`); process.exit(2); }
mkdirSync(WORK, { recursive: true });

type State = 'pass' | 'refused' | 'not_served' | 'fail';
type Check = { id: string; stage: string; state: State; expected: State; detail: string };
const checks: Check[] = [];
function record(stage: string, id: string, state: State, expected: State, detail: string): void {
  checks.push({ id, stage, state, expected, detail });
  const mark = state === expected ? 'ok ' : 'BAD';
  console.error(`[drill] ${mark} ${stage}/${id}: ${state}${state === expected ? '' : ` (expected ${expected})`} - ${detail.slice(0, 300)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

type CliResult = { code: number; stdout: string; stderr: string; json: Record<string, any> | null };
/** Runs the gbrain CLI from this checkout in a child process with a private home. */
function cli(home: string, args: string[]): CliResult {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: ADDON,
    GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1', NO_COLOR: '1',
  };
  const r = Bun.spawnSync(['bun', CLI, ...args], { cwd: REPO, env, stdout: 'pipe', stderr: 'pipe' });
  const stdout = r.stdout.toString(); const stderr = r.stderr.toString();
  let json: Record<string, any> | null = null;
  const text = stdout.trim();
  const start = text.indexOf('{');
  if (start >= 0) { try { json = JSON.parse(text.slice(start)); } catch { json = null; } }
  return { code: r.exitCode ?? -1, stdout, stderr, json };
}

/** A fresh home with a hand-written Rust config, the only way to make a Rust brain at this build (no init --rust). */
function makeRustHome(name: string): string {
  const home = join(WORK, name);
  mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: brainDir(home), embedding_disabled: true }, null, 2) + '\n', { mode: 0o600 });
  return home;
}
const brainDir = (home: string): string => join(home, '.gbrain', 'brain.rust');

const errorCode = (e: unknown): string => String((e as { code?: string })?.code ?? (e as Error)?.message ?? e);
const isNotServed = (e: unknown): boolean => /engine_capability_missing|capability_missing|does not support/.test(`${errorCode(e)} ${(e as Error)?.message ?? ''}`);

/** One engine write or read that may not be served yet. */
async function attempt<T>(stage: string, id: string, fn: () => Promise<T>, expected: State = 'pass'): Promise<T | undefined> {
  try { const v = await fn(); record(stage, id, 'pass', expected, 'served'); return v; }
  catch (e) {
    const state: State = isNotServed(e) ? 'not_served' : 'fail';
    record(stage, id, state, expected, `${errorCode(e)}: ${(e as Error)?.message ?? e}`);
    return undefined;
  }
}

async function withEngine<T>(addon: RustAddon, home: string, fn: (engine: any) => Promise<T>): Promise<T> {
  const engine: any = openRustEngine({ addon, databasePath: brainDir(home) });
  await engine.connect({ engine: 'rust', database_path: brainDir(home) } as never);
  try { return await fn(engine); } finally { await engine.disconnect(); }
}

const SLUGS: Array<[string, string]> = [['default', 'notes/alpha'], ['default', 'notes/beta'], ['default', 'notes/gamma'], ['ext', 'ext/doc']];
const CONFIG_KEYS = ['drill.marker', 'autopilot.dream.enabled'];

/** What the brain holds, read through the engine's typed members, in a stable order. */
async function dump(addon: RustAddon, home: string): Promise<Record<string, unknown>> {
  return withEngine(addon, home, async engine => {
    const out: Record<string, unknown> = {};
    const safe = async (key: string, fn: () => Promise<unknown>) => {
      try { out[key] = await fn(); } catch (e) { out[key] = { read_error: isNotServed(e) ? 'not_served' : errorCode(e) }; }
    };
    for (const [sourceId, slug] of SLUGS) {
      const k = `${sourceId}:${slug}`;
      await safe(`page ${k}`, async () => {
        const p = await engine.getPage(slug, { sourceId });
        if (!p) return null;
        const { id: _id, ...rest } = p as Record<string, unknown>;
        return rest;
      });
      await safe(`tags ${k}`, async () => [...await engine.getTags(slug, { sourceId })].sort());
      await safe(`links ${k}`, async () => (await engine.getLinks(slug, { sourceId })).map((l: any) => `${l.from_slug}->${l.to_slug}:${l.link_type}`).sort());
      await safe(`backlinks ${k}`, async () => (await engine.getBacklinks(slug, { sourceId })).map((l: any) => `${l.from_slug}->${l.to_slug}:${l.link_type}`).sort());
      await safe(`timeline ${k}`, async () => (await engine.getTimeline(slug, { sourceId })).map((t: any) => `${String(t.date).slice(0, 10)}|${t.summary}|${t.source ?? ''}`).sort());
      await safe(`raw ${k}`, async () => (await engine.getRawData(slug, undefined, { sourceId })).map((r: any) => ({ source: r.source, data: r.data })));
    }
    await safe('facts default:notes/alpha', async () => (await engine.listFactsByEntity('default', 'notes/alpha', { activeOnly: false })).map((f: any) => `${f.kind}|${f.fact}|${f.source}`).sort());
    for (const key of CONFIG_KEYS) await safe(`config ${key}`, () => engine.getConfig(key));
    await safe('sources', async () => (await engine.listAllSources({ includeArchived: true })).map((s: any) => ({ id: s.id, local_path: s.local_path ?? null, archived: s.archived ?? null })).sort((a: any, b: any) => a.id.localeCompare(b.id)));
    await safe('search zebra', async () => (await engine.searchKeyword('zebra', { limit: 10 })).map((h: any) => h.slug).sort());
    await safe('stats', async () => { const s = await engine.getStats(); return { page_count: s.page_count, link_count: s.link_count, tag_count: s.tag_count, timeline_entry_count: s.timeline_entry_count }; });
    return out;
  });
}

/** Key-by-key differences of two dumps: `[key, before, after]`. */
function diff(a: Record<string, unknown>, b: Record<string, unknown>): Array<[string, unknown, unknown]> {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const out: Array<[string, unknown, unknown]> = [];
  for (const k of keys) {
    const x = a[k]; const y = b[k];
    if (x && y && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y) && k.startsWith('page ')) {
      for (const f of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
        if (JSON.stringify((x as any)[f]) !== JSON.stringify((y as any)[f])) out.push([`${k}.${f}`, (x as any)[f], (y as any)[f]]);
      }
    } else if (JSON.stringify(x) !== JSON.stringify(y)) out.push([k, x, y]);
  }
  return out;
}
const short = (v: unknown): string => { const s = JSON.stringify(v); return s === undefined ? 'undefined' : s.length > 160 ? `${s.slice(0, 160)}...` : s; };
const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const uuids = (text: string): string[] => [...new Set(text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [])];

// ---------------------------------------------------------------------------------------------------------------
// The drill

const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } });
const ELSEWHERE = join(WORK, 'elsewhere');
mkdirSync(ELSEWHERE, { recursive: true });

/** The base writes of every brain in the drill, through the engine's typed members (the CLI write path is probed apart). */
async function seed(home: string, stage: string): Promise<void> {
  const store = await openRustStore(addon, brainDir(home));
  try { await store.brain.upsertSource({ id: 'ext', name: 'ext', local_path: ELSEWHERE, config: { federated: false } }); }
  finally { await store.close(); }
  await withEngine(addon, home, async engine => {
    await attempt(stage, 'putPage', async () => {
      await engine.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: 'Alpha body about a zebra crossing.', frontmatter: { tags: ['drill'] } }, { sourceId: 'default' });
      await engine.putPage('notes/beta', { type: 'note', title: 'Beta', compiled_truth: 'Beta body.' }, { sourceId: 'default' });
      await engine.putPage('ext/doc', { type: 'note', title: 'Ext doc', compiled_truth: 'A page in a second source.' }, { sourceId: 'ext' });
    });
    await attempt(stage, 'addTag', () => engine.addTag('notes/alpha', 'alpha', { sourceId: 'default' }));
    await attempt(stage, 'addLink', () => engine.addLink('notes/alpha', 'notes/beta', 'drill link', 'references', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' }));
    await attempt(stage, 'addTimelineEntry', () => engine.addTimelineEntry('notes/alpha', { date: '2026-12-01', summary: 'Alpha started', source: 'drill' }, { sourceId: 'default' }));
    await attempt(stage, 'setConfig', async () => { await engine.setConfig('drill.marker', 'v1'); await engine.setConfig('autopilot.dream.enabled', 'true'); });
    await attempt(stage, 'putRawData', () => engine.putRawData('notes/alpha', 'drill', { k: 1 }, { sourceId: 'default' }));
    await attempt(stage, 'insertFact', () => engine.insertFact({ fact: 'Alpha likes zebras.', kind: 'fact', entity_slug: 'notes/alpha', source: 'cli:drill', embedding: null }, { source_id: 'default' }));
    await attempt(stage, 'createVersion', () => engine.createVersion('notes/alpha', { sourceId: 'default' }));
    // Last: engine putPage does not chunk (import does), and a later page write leaves the text projection unsealed.
    await attempt(stage, 'sealChunks', () => engine.sealChunks('notes/alpha', [{ chunk_index: 0, chunk_text: 'Alpha body about a zebra crossing.', chunk_source: 'compiled_truth' }], { sourceId: 'default' }));
  });
}

// Stage 1: a fresh Rust brain.
const main = makeRustHome('main');
{
  const r = cli(main, ['init', '--non-interactive', '--json']);
  const ok = r.code === 0 && r.json?.engine === 'rust';
  record('init', 'init_keeps_rust_config', ok ? 'pass' : 'fail', 'pass', `exit ${r.code}, ${short(r.json)}`);
  const help = cli(main, ['init', '--rust', '--non-interactive', '--json']);
  // gbrain has no `init --rust` at this build: a hand-written config.json selects the engine (scripts/engine-pregate.ts).
  record('init', 'init_rust_flag', help.code === 0 && help.json?.engine === 'rust' && help.json?.mode !== 'existing' ? 'pass' : 'not_served', 'not_served',
    `gbrain init --rust: exit ${help.code}, ${short(help.json ?? help.stderr.trim().split('\n').pop())}`);
}

// Stage 2: writes through the engine.
await seed(main, 'write');
const atBackup = await dump(addon, main);

// Stage 3: backup.
const archive = join(WORK, 'main.gbrain-backup');
let archivedBrainId: string | undefined;
{
  const r = cli(main, ['backup', 'create', '--output', archive, '--json']);
  archivedBrainId = r.json?.manifest?.store?.brain_id;
  const ok = r.code === 0 && r.json?.ok === true && Array.isArray(r.json?.restore_blockers) && r.json.restore_blockers.length === 0 && r.json?.manifest?.kind === 'gbrain-rust';
  record('backup', 'create', ok ? 'pass' : 'fail', 'pass', `exit ${r.code}, blockers ${short(r.json?.restore_blockers)}, store ${short(r.json?.manifest?.store)}`);
}
const archiveSha = existsSync(archive) ? sha(archive) : '';
const afterBackupDump = await dump(addon, main);
record('backup', 'create_changes_nothing_readable', diff(atBackup, afterBackupDump).length === 0 ? 'pass' : 'fail', 'pass', short(diff(atBackup, afterBackupDump)));

// Stage 4: writes after the backup, which the restore must not bring back.
await withEngine(addon, main, async engine => {
  await attempt('write_after', 'putPage_new', () => engine.putPage('notes/gamma', { type: 'note', title: 'Gamma', compiled_truth: 'Gamma also mentions a zebra.' }, { sourceId: 'default' }));
  await attempt('write_after', 'sealChunks_new', () => engine.sealChunks('notes/gamma', [{ chunk_index: 0, chunk_text: 'Gamma also mentions a zebra.', chunk_source: 'compiled_truth' }], { sourceId: 'default' }));
  await attempt('write_after', 'putPage_edit', () => engine.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: 'Alpha body, edited after the backup.', frontmatter: { tags: ['drill'] } }, { sourceId: 'default' }));
  await attempt('write_after', 'addTag', () => engine.addTag('notes/beta', 'after-backup', { sourceId: 'default' }));
  await attempt('write_after', 'setConfig', () => engine.setConfig('drill.marker', 'v2'));
  await attempt('write_after', 'deletePage', () => engine.deletePage('ext/doc', { sourceId: 'ext' }));
});
const beforeRestore = await dump(addon, main);
// An engine open writes to records.redb (the owner's bookkeeping), so the byte check brackets the restore command alone.
const originalSha = sha(join(brainDir(main), 'records.redb'));
let originalShaAfterRestore = '';

// Stage 5: restore into a new folder.
const into = join(WORK, 'restored-1');
let restoredBrainId: string | undefined;
{
  const r = cli(main, ['backup', 'restore', archive, '--into', into, '--json']);
  originalShaAfterRestore = sha(join(brainDir(main), 'records.redb'));
  restoredBrainId = r.json?.brain_id?.restored;
  record('restore', 'restore_new_brain', r.code === 0 && r.json?.ok === true ? 'pass' : 'fail', 'pass', `exit ${r.code}, ${short(r.json)}`);
  const rotated = !!restoredBrainId && !!archivedBrainId && restoredBrainId !== archivedBrainId && r.json?.brain_id?.archived === archivedBrainId;
  record('restore', 'brain_id_rotated', rotated ? 'pass' : 'fail', 'pass', `archived ${archivedBrainId}, restored ${restoredBrainId}`);
}

// Stage 6: compare.
if (existsSync(join(into, '.gbrain', 'config.json'))) {
  const restored = await dump(addon, into);
  // Differences a restore makes on purpose (RUST_ENGINE.md, restore phase 2): a source outside the managed folders is
  // detached, and automation settings are turned off.
  const EXPECTED: Array<[RegExp, string]> = [
    [/^sources$/, 'a source outside the managed folders is detached by the restore'],
    [/^config autopilot\.dream\.enabled$/, 'the restore turns automation settings off'],
  ];
  const d = diff(atBackup, restored);
  const unexpected = d.filter(([k]) => !EXPECTED.some(([re]) => re.test(k)));
  for (const [k, a, b] of d) {
    const why = EXPECTED.find(([re]) => re.test(k))?.[1];
    record('compare', `diff ${k}`, why ? 'pass' : 'fail', 'pass', `${why ? `expected: ${why}; ` : ''}backup ${short(a)} -> restored ${short(b)}`);
  }
  record('compare', 'restored_equals_backup_time', unexpected.length === 0 ? 'pass' : 'fail', 'pass',
    `${d.length} differing keys, ${unexpected.length} unexpected; ${Object.keys(atBackup).length} keys compared`);
  const gamma = restored['page default:notes/gamma'];
  const alpha = restored['page default:notes/alpha'] as Record<string, unknown> | null;
  record('compare', 'write_after_backup_absent', gamma === null && String(alpha?.compiled_truth ?? '').includes('zebra crossing') ? 'pass' : 'fail', 'pass',
    `gamma ${short(gamma)}, alpha body ${short(alpha?.compiled_truth)}`);
  const hits = atBackup['search zebra'];
  record('compare', 'search_compared_non_empty', Array.isArray(hits) && hits.includes('notes/alpha') ? 'pass' : 'fail', 'pass', `keyword hits at backup time ${short(hits)}, restored ${short(restored['search zebra'])}`);
  const notServed = Object.entries(atBackup).filter(([, v]) => (v as any)?.read_error === 'not_served').map(([k]) => k);
  record('compare', 'reads_not_served', notServed.length === 0 ? 'pass' : 'not_served', notServed.length === 0 ? 'pass' : 'not_served',
    notServed.length === 0 ? 'every compared read is served' : `not compared (read not served on Rust): ${notServed.join(', ')}`);
  const otherErrors = Object.entries(atBackup).filter(([, v]) => (v as any)?.read_error && (v as any).read_error !== 'not_served').map(([k, v]) => `${k}: ${(v as any).read_error}`);
  record('compare', 'reads_without_errors', otherErrors.length === 0 ? 'pass' : 'fail', 'pass', otherErrors.join('; ') || 'no read errors');
  const original = await dump(addon, main);
  record('compare', 'original_untouched_by_restore', diff(beforeRestore, original).length === 0 && originalShaAfterRestore === originalSha ? 'pass' : 'fail', 'pass',
    `records.redb bytes ${originalShaAfterRestore === originalSha ? 'unchanged' : 'CHANGED'} by the restore command; readable diff ${short(diff(beforeRestore, original))}`);
  record('compare', 'archive_untouched_by_restore', sha(archive) === archiveSha ? 'pass' : 'fail', 'pass', `sha256 ${archiveSha.slice(0, 16)}`);
  const verified = await verifyStoreDir(addon, brainDir(into));
  record('compare', 'verify_store_restored', verified.verdict === 'ok' ? 'pass' : 'fail', 'pass', `verdict ${verified.verdict}`);
  const snap = join(into, '.gbrain', 'restore-snapshot.json');
  if (existsSync(snap)) {
    const archived = JSON.parse(readFileSync(snap, 'utf8'));
    const moved = Object.keys({ ...archived.tags, ...verified.tags }).filter(t => archived.tags[t]?.sha256 !== (verified.tags as any)[t]?.sha256).sort();
    // The record families a restore step owns: config C, meta M, pages P, sources S, jobs m, commit sequence o.
    const owned = new Set(['43', '4d', '50', '53', '6d', '6f']);
    const extra = moved.filter(t => !owned.has(t));
    record('compare', 'restore_changed_only_owned_records', extra.length === 0 ? 'pass' : 'fail', 'pass', `moved tags ${moved.join(',')}${extra.length ? `; not owned: ${extra.join(',')}` : ''}`);
  } else record('compare', 'restore_changed_only_owned_records', 'fail', 'pass', 'restore-snapshot.json missing');

  // Stage 7: the CLI on the restored brain.
  // Expected states at this build: `get`, `search` and `list` refuse engine_capability_missing on a Rust brain (named gaps).
  const CLI_READS = [['get', ['get', 'notes/alpha', '--json'], 'not_served'], ['search', ['search', 'zebra', '--json'], 'not_served'], ['stats', ['stats', '--json'], 'pass'], ['list', ['list', '--json'], 'not_served']] as const;
  for (const [id, args, want] of CLI_READS) {
    const r = cli(into, [...args]);
    const nsv = /engine_capability_missing/.test(r.stdout + r.stderr);
    const ok = r.code === 0 && (id !== 'get' || r.stdout.includes('zebra crossing')) && (id !== 'search' || r.stdout.includes('notes/alpha'));
    record('cli_read', id, ok ? 'pass' : nsv ? 'not_served' : 'fail', want, `exit ${r.code}, ${short(r.json?.detail ?? r.json?.code ?? r.stdout.trim().split('\n')[0])}`);
  }
}

// Stage 8: run the restore again, unchanged.
{
  const again = cli(main, ['backup', 'restore', archive, '--into', into, '--json']);
  record('rerun', 'same_target_refused', again.code === 1 && again.json?.reason === 'restore_target_exists' ? 'refused' : 'fail', 'refused', `exit ${again.code}, ${again.json?.reason}`);
  const into2 = join(WORK, 'restored-2');
  const second = cli(main, ['backup', 'restore', archive, '--into', into2, '--json']);
  record('rerun', 'second_target_restores', second.code === 0 && second.json?.ok === true ? 'pass' : 'fail', 'pass', `exit ${second.code}`);
  if (second.code === 0 && existsSync(join(into, '.gbrain', 'config.json'))) {
    const d = diff(await dump(addon, into), await dump(addon, into2));
    record('rerun', 'second_restore_equals_first', d.length === 0 ? 'pass' : 'fail', 'pass', short(d));
    record('rerun', 'second_restore_new_brain_id', second.json?.brain_id?.restored !== restoredBrainId ? 'pass' : 'fail', 'pass', `${restoredBrainId} vs ${second.json?.brain_id?.restored}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 9: refused record families. Each case is a fresh brain with the base writes plus one record a restore does not
// know how to make safe. The backup must name it as a restore blocker; the restore must refuse it by name and publish
// nothing; the original brain and the archive stay as they were.

type RefusalCase = { id: string; what: string; reason: string; names: RegExp; write: (brain: any, pageId: number) => Promise<unknown> };
const REQUEST = '00000000-0000-4000-8000-000000000001';
const CASES: RefusalCase[] = [
  { id: 'guest_source_tag_0', what: 'a guest source (tag 0x30)', reason: 'unclassified_state', names: /tag 0x30/,
    write: async b => { await b.upsertSource({ id: 'guest-a', name: 'guest-a', local_path: null, config: {} }); await b.upsertGuestSource('guest-a', ['w'], 'unknown'); } },
  { id: 'secret_store_tag_3', what: 'a secret store entry (tag 0x33)', reason: 'unclassified_state', names: /tag 0x33/,
    write: b => b.insertSecretEntry({ id: 'ss_0123456789ab', sourceId: 'default', rule: 'drill_rule', ciphertext: '00', nonce: '00', tag: '00', keyId: '0123456789abcdef', keyHost: 'h1', valueMac: 'ab'.repeat(32) }, 'any') },
  { id: 'page_extraction_state_e', what: 'page extraction state (~e)', reason: 'unclassified_state', names: /tag 0x7e/,
    write: (b, pageId) => b.commitPageExtraction({ pageId, pipeline: 'facts_backstop', pipelineVersion: 1, watermarkBytes: 4, watermarkSha256: 'a'.repeat(64), receipt: null, keepReceipt: false }) },
  { id: 'guest_mark_g', what: 'a guest mark (~g)', reason: 'unclassified_state', names: /tag 0x7e/,
    write: b => b.insertGuestMark({ sourceId: 'default', slug: 'notes/alpha', audienceMember: 'alice-example', groupSlug: 'team-a', senderLabel: 'Agent One', writerKind: 'oauth_client', writerId: 'broker-a', requestId: REQUEST }) },
  { id: 'guest_promotion_p', what: 'a guest promotion link (~p)', reason: 'unclassified_state', names: /tag 0x7e/,
    write: (b, pageId) => b.linkGuestPromotion({ guestPageId: pageId, targetSource: 'default', targetSlug: 'notes/beta', byKind: 'oauth_client', byId: 'broker-a', requestId: REQUEST }) },
  { id: 'access_token_jobs_2b', what: 'an access token (jobs 0x2b)', reason: 'unclassified_state', names: /access tokens \(jobs 0x2b\)/,
    write: b => b.insertAccessToken({ name: 'drill-token', token_hash: 'cd'.repeat(32) }) },
  { id: 'oauth_client_and_local_writer', what: 'an OAuth client and a local writer', reason: 'archived_authority', names: /local writers/,
    write: async b => { await b.registerLocalWriter({ id: '0b0b0b0b-0000-4000-8000-000000000001', lane: 'cli', credentialHash: 'ab'.repeat(32), grantCeiling: null }); await b.insertOauthClient({ client_id: 'c1', client_name: 'one', scope: 'read' }); } },
];

async function pageIdOf(home: string): Promise<number> {
  return withEngine(addon, home, async engine => Number((await engine.getPage('notes/alpha', { sourceId: 'default' }))?.id));
}

/** Backup then restore of `home`; checks the refusal names `names` and that nothing was published or changed. */
function refusedRestore(stage: string, home: string, reason: string, names: RegExp): { blockers: string[] } {
  const arch = `${home}.gbrain-backup`;
  const created = cli(home, ['backup', 'create', '--output', arch, '--json']);
  const blockers: string[] = created.json?.restore_blockers ?? [];
  record(stage, 'backup_names_blocker', created.code === 0 && blockers.some(b => b.includes(reason) && names.test(b)) ? 'refused' : 'fail', 'refused',
    `exit ${created.code}, blockers ${short(blockers)}`);
  if (created.code !== 0) return { blockers };
  const before = sha(join(brainDir(home), 'records.redb')); const archSha = sha(arch);
  const target = `${home}-restored`;
  const r = cli(home, ['backup', 'restore', arch, '--into', target, '--json']);
  const text = `${r.json?.message ?? ''} ${r.json?.detail ?? ''}`;
  const named = r.code === 1 && r.json?.refusal_reason === reason && names.test(text);
  record(stage, 'restore_refuses_by_name', named ? 'refused' : 'fail', 'refused', `exit ${r.code}, ${r.json?.refusal_reason ?? r.json?.reason}: ${short(r.json?.detail ?? r.json?.message)}`);
  const published = existsSync(join(target, '.gbrain'));
  record(stage, 'nothing_published', !published && sha(join(brainDir(home), 'records.redb')) === before && sha(arch) === archSha ? 'pass' : 'fail', 'pass',
    `published ${published}; original and archive unchanged`);
  return { blockers };
}

for (const c of CASES) {
  const home = makeRustHome(`refuse-${c.id}`);
  await seed(home, `refuse_${c.id}`);
  const pageId = await pageIdOf(home);
  const store = await openRustStore(addon, brainDir(home));
  try { await c.write(store.brain, pageId); record(`refuse_${c.id}`, 'seed_record', 'pass', 'pass', c.what); }
  catch (e) { record(`refuse_${c.id}`, 'seed_record', 'fail', 'pass', `${c.what}: ${errorCode(e)} ${(e as Error)?.message ?? ''}`); continue; }
  finally { await store.close(); }
  refusedRestore(`refuse_${c.id}`, home, c.reason, c.names);
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 10: an ordinary CLI write. Every CLI write registers a local writer before it runs (persistence/identity.ts
// registerLocalWriter), even one the Rust engine then refuses, and a local writer refuses a restore (archived_authority).

{
  const stage = 'cli_write';
  const home = makeRustHome('cli-write');
  await seed(home, stage);
  const put = Bun.spawnSync(['bun', CLI, 'put', 'notes/cli', '--json'], { cwd: REPO, stdin: Buffer.from('---\ntype: note\ntitle: Cli\n---\nWritten through the CLI.\n'),
    env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: ADDON, GBRAIN_TEST_BLOCK_LIVE_TELEMETRY: '1' }, stdout: 'pipe', stderr: 'pipe' });
  const putOut = put.stdout.toString();
  record(stage, 'cli_put', put.exitCode === 0 ? 'pass' : /engine_capability_missing/.test(putOut) ? 'not_served' : 'fail', 'not_served', `exit ${put.exitCode}, ${short(JSON.parse(putOut.slice(putOut.indexOf('{')) || '{}').detail)}`);
  const src = join(WORK, 'cli-import-src'); mkdirSync(join(src, 'notes'), { recursive: true });
  writeFileSync(join(src, 'notes', 'imp.md'), '---\ntype: note\ntitle: Imported\n---\nImported body.\n');
  const imp = cli(home, ['import', src, '--no-embed', '--json']);
  record(stage, 'cli_import', imp.code === 0 ? 'pass' : /engine_capability_missing/.test(imp.stdout) ? 'not_served' : 'fail', 'not_served', `exit ${imp.code}, ${short(imp.json?.detail)}`);
  const { blockers } = refusedRestore(stage, home, 'archived_authority', /local writers/);
  const writers = uuids(blockers.join(' '));
  // The documented way out (troubleshooting.md#restore-step-unsupported): remove the local writer, back up again.
  const revoke = cli(home, ['auth', 'local-writer', 'revoke', writers[0] ?? '00000000-0000-4000-8000-000000000000', '--json']);
  record(stage, 'cli_local_writer_revoke', revoke.code === 0 ? 'pass' : /engine_capability_missing/.test(revoke.stdout) ? 'not_served' : 'fail', 'not_served', `exit ${revoke.code}, ${short(revoke.json?.detail ?? revoke.json?.message)}`);
  const list = cli(home, ['auth', 'local-writer', 'list', '--json']);
  record(stage, 'cli_local_writer_list', list.code === 0 ? 'pass' : /engine_capability_missing/.test(list.stdout) ? 'not_served' : 'fail', 'not_served', `exit ${list.code}, ${short(list.json?.detail ?? list.json?.message)}`);
  // The same revoke without the CLI: identity.ts revokeLocalWriter (the path the CLI command takes), then the engine's
  // typed member revokeLocalWriterRow. Shows whether the gap is the CLI path or the store.
  await attempt(stage, 'identity_revokeLocalWriter', () => withEngine(addon, home, async engine => {
    for (const id of writers) await revokeLocalWriter(engine, id);
  }), 'not_served');
  const revoked = await attempt(stage, 'engine_revokeLocalWriterRow', () => withEngine(addon, home, async engine => {
    const out: boolean[] = []; for (const id of writers) out.push(await engine.revokeLocalWriterRow(id)); return out;
  }));
  const arch = join(WORK, 'cli-write-after-revoke.gbrain-backup');
  const again = cli(home, ['backup', 'create', '--output', arch, '--json']);
  const left: string[] = again.json?.restore_blockers ?? ['create failed'];
  record(stage, 'backup_after_typed_revoke_clears_blocker', left.length === 0 ? 'pass' : 'refused', 'pass',
    `revoke results ${short(revoked)}; blockers after revoke ${short(left)}`);
  if (left.length === 0) {
    const r = cli(home, ['backup', 'restore', arch, '--into', join(WORK, 'cli-write-after-revoke-restored'), '--json']);
    record(stage, 'restore_after_revoke', r.code === 0 ? 'pass' : 'fail', 'pass', `exit ${r.code}, ${short(r.json?.refusal_reason ?? r.json?.reason)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Report

const unexpected = checks.filter(c => c.state !== c.expected);
const count = (s: State) => checks.filter(c => c.state === s).length;
const gitSha = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: REPO }).stdout.toString().trim();
const report = {
  drill: 'rust-restore-drill', format: 1, finished_at: new Date().toISOString(), gbrain_commit: gitSha,
  addon: { path: ADDON, sha256: sha(ADDON) }, result: unexpected.length === 0 ? 'as_expected' : 'unexpected',
  counts: { total: checks.length, pass: count('pass'), refused: count('refused'), not_served: count('not_served'), fail: count('fail'), unexpected: unexpected.length },
  checks,
};
writeFileSync(join(OUT, 'drill-report.json'), JSON.stringify(report, null, 2) + '\n');
const md = [
  `Rust restore drill: ${report.result}`, '',
  `commit ${gitSha}, addon sha256 ${report.addon.sha256.slice(0, 16)}, ${report.finished_at}`, '',
  `checks ${report.counts.total}: pass ${report.counts.pass}, refused ${report.counts.refused}, not_served ${report.counts.not_served}, fail ${report.counts.fail}, unexpected ${report.counts.unexpected}`, '',
  '| stage | check | state | expected | detail |', '|---|---|---|---|---|',
  ...checks.map(c => `| ${c.stage} | ${c.id} | ${c.state} | ${c.expected} | ${c.detail.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 400)} |`), '',
].join('\n');
writeFileSync(join(OUT, 'drill-report.md'), md);
if (!KEEP) rmSync(WORK, { recursive: true, force: true });
console.error(`[drill] ${report.result}: ${JSON.stringify(report.counts)}; report ${join(OUT, 'drill-report.md')}`);
process.exit(unexpected.length === 0 ? 0 : 1);
