/**
 * The local save log (gskills G5): one JSONL line per skill save that GBrain's
 * skill-creator and skillify make, metadata only (never file contents), so a
 * reader such as gskills can follow saves made in folders it does not own.
 *
 * Layout (GBRAIN_HOME/.gbrain/skill-saves/, mode 0700): saves.jsonl (current
 * generation), saves.1.jsonl (the one before it) and .lock. Each file opens
 * with a header line {"skill_saves":1,"generation","prev"}; a record's cursor is
 * v1.<generation>.<line number after the header>. Writers append under an OS
 * lock (released by the kernel when a holder dies, never by deleting a file);
 * readers take no lock and open no brain. Readers ignore unknown event, saver
 * and target.kind values and unknown fields; schema_version changes only on a
 * breaking change (docs/schemas/skill-saves.v1.json).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeSync, type Stats } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Notice } from '../core/agent-output.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { parseSkillFrontmatter } from '../core/skill-frontmatter.ts';
import { acquireNativeLockSync, NativeLockUnavailableError } from '../core/persistence/native-lock.ts';
import { flushFile } from '../core/fs-durable.ts';
import { resolverHome } from '../core/skills/resolver/paths.ts';
import { treeFingerprint } from '../core/skills/tree-fingerprint.ts';
import { startSaveHooks } from '../core/skills/save-hooks.ts';

export const SAVES_SCHEMA_VERSION = 1;
export const SAVES_START_CURSOR = 'v1.0.0';
export const SAVES_ROTATE_BYTES = 5 * 1024 * 1024;
export const SAVE_LINE_CAP_BYTES = 4096;
export const SKILL_MD_CAP_BYTES = 256 * 1024;
export const SAVER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LOCK_WAIT_MS = 5000;
const LIST_DEPTH = 4, LIST_VISIT = 512, LIST_MAX = 64;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

export type SaveEvent = 'created' | 'updated' | 'pending' | 'restored' | 'deleted';

/** One record as the log stores it; readers keep unknown fields. */
export interface SaveRecord {
  id: string;
  at: string;
  event: SaveEvent | string;
  saver: string;
  skill: string;
  dir: string;
  link_path?: string;
  target: { kind: 'folder' | 'brain_source' | string; source_id?: string; pack_id?: string };
  skill_md_sha256: string | null;
  files: string[] | null;
  files_truncated?: boolean;
  save_dir_source: string | null;
  harness: string | null;
  agent: string | null;
  /** gbrain skills activate, undo and retire: the live SKILL.md they replaced or removed, the check that passed, the live version an undo replaced. */
  prev_skill_md_sha256?: string | null;
  check?: { verdict: string; receipt_sha256: string };
  restored_from?: string;
  /** Personal follow / remote save provenance (schema v1 additive). */
  origin?: { kind: 'local' | 'followed' | 'remote'; principal?: string; machine?: string; qualified_id?: string; revision?: string };
  /** Finished saves other than deleted: the folder's content identity (tree-fingerprint.ts), which observed capture compares with the live folder. */
  tree_sha256?: string;
}

export interface RecordSaveInput {
  saver: string;
  /** 'saved' records a finished save (created or updated, decided from finished lines); 'restored' a finished undo; 'deleted' a skill folder gbrain skills retire removed; 'pending' names a folder a save is about to fill. */
  event: 'saved' | 'pending' | 'restored' | 'deleted';
  /** The skill folder. */
  dir: string;
  extra?: { skill?: string; save_dir_source?: string | null; harness?: string | null; agent?: string | null; target?: SaveRecord['target'] } & Pick<SaveRecord, 'prev_skill_md_sha256' | 'check' | 'restored_from' | 'origin'>;
  /** With 'saved': the caller saw this folder hold the skill before (observed capture), so a folder the log has no line for records updated, not created. */
  existed?: boolean;
  /** Set false when the caller batches detached hook delivery (observed capture). Defaults to true. */
  startHooks?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Tests: the rotation size and the lock wait. */
  rotateBytes?: number;
  lockWaitMs?: number;
}

export const saveLogDir = (env: NodeJS.ProcessEnv = process.env) => join(resolverHome(env), 'skill-saves');
const CURRENT = 'saves.jsonl', PREVIOUS = 'saves.1.jsonl', STAGED = 'saves.jsonl.new', LOCK = '.lock';

function ioError(op: string, path: string, e: unknown, written: string): OperationError {
  const errno = (e as NodeJS.ErrnoException)?.code ?? (e instanceof NativeLockUnavailableError ? e.osError ?? 'native_lock' : 'unknown');
  return opError('skill_save_log_io', `The skill save log could not ${op} ${path} (${errno}); ${written}.`,
    'Check that the folder is on a writable local disk with free space, then run the same command again.', { reason: String(errno) });
}

/** POSIX only: every existing log object must be a real file or folder (no symlink) owned by this user, mode no wider than 0700/0600. */
function assertSafe(dir: string): void {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return;
  const uid = process.getuid();
  const check = (path: string, kind: 'dir' | 'file' | 'lock') => {
    let st: Stats;
    try { st = lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw ioError('inspect', path, e, 'nothing was changed'); }
    const why = st.isSymbolicLink() ? 'is a symbolic link'
      : kind === 'dir' ? (!st.isDirectory() ? 'is not a folder' : (st.mode & 0o077) ? `has mode ${(st.mode & 0o777).toString(8)} (wider than 700)` : null)
      : !st.isFile() ? 'is not a regular file' : kind === 'file' && (st.mode & 0o177) ? `has mode ${(st.mode & 0o777).toString(8)} (wider than 600)` : null;
    const owner = st.uid !== uid ? `is owned by user ${st.uid}, not this user (${uid})` : null;
    if (why || owner) {
      throw opError('skill_save_log_unsafe', `${path} ${owner ?? why}, so the skill save log was not used; nothing was changed.`,
        'Set GBRAIN_HOME to a folder you own, or ask the folder\'s owner to fix it; gbrain never changes its permissions.');
    }
  };
  check(dir, 'dir');
  check(join(dir, CURRENT), 'file');
  check(join(dir, PREVIOUS), 'file');
  check(join(dir, LOCK), 'lock');
}

/** A new log's prev when it replaced a headerless file holding lines (never renamed over saves.1.jsonl): no generation matches it, so a reader from the start reports a gap. */
const DAMAGED_PREV = 'damaged';
interface Header { generation: string; prev: string | null }
function parseHeader(line: string | undefined): Header | null {
  if (!line) return null;
  try {
    const h = JSON.parse(line) as { skill_saves?: unknown; generation?: unknown; prev?: unknown };
    if (h.skill_saves !== 1 || typeof h.generation !== 'string' || !/^[0-9a-f]{12}$/.test(h.generation)) return null;
    return { generation: h.generation, prev: typeof h.prev === 'string' ? h.prev : null };
  } catch { return null; }
}

interface LogFile { header: Header | null; lines: string[]; complete: boolean; bytes: number }

/** Lines after the header; a final line without its newline is still being written and is left out. */
function readLogFile(path: string): LogFile | null {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw ioError('read', path, e, 'nothing was changed'); }
  const complete = text.endsWith('\n');
  const parts = text.split('\n');
  parts.pop();
  const header = parseHeader(parts[0]);
  return { header, lines: header ? parts.slice(1) : parts, complete, bytes: Buffer.byteLength(text) };
}

function parseRecord(line: string): SaveRecord | null {
  try {
    const r = JSON.parse(line) as SaveRecord;
    return r && typeof r === 'object' && !Array.isArray(r) && typeof r.id === 'string' && typeof r.dir === 'string' && typeof r.event === 'string' ? r : null;
  } catch { return null; }
}

const FINISHED = new Set(['created', 'updated', 'restored', 'deleted']);

/** Regular files under the skill folder (depth 4, 512 visited, 64 listed, sorted, symlinks not followed). */
function listFiles(root: string): { files: string[]; truncated: boolean } {
  const out: string[] = [];
  let visited = 0, truncated = false;
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { truncated = true; return; }
    for (const name of names) {
      if (++visited > LIST_VISIT) { truncated = true; return; }
      const p = join(dir, name);
      let st: Stats;
      try { st = lstatSync(p); } catch { truncated = true; continue; }
      if (st.isFile()) out.push(relative(root, p));
      else if (st.isDirectory() && !SKIP_DIRS.has(name)) { if (depth < LIST_DEPTH) walk(p, depth + 1); else truncated = true; }
    }
  };
  walk(root, 1);
  out.sort();
  if (out.length > LIST_MAX) truncated = true;
  return { files: out.slice(0, LIST_MAX), truncated };
}

const invalid = (dir: string, what: string) => opError('skill_save_invalid', `${dir} is not a finished skill: ${what}; nothing was recorded.`,
  'Finish SKILL.md (a frontmatter block with a non-empty name, under 256 KB), then record the save again.');

/** Validation and the record's content, all before the critical section. */
function prepare(input: RecordSaveInput, now: Date): SaveRecord {
  if (!SAVER_RE.test(input.saver)) throw opError('skill_save_invalid', `--saver "${input.saver}" is not a saver name (a-z, 0-9, ., _ and -, starting with a letter or digit, at most 64).`, 'Pass a saver such as skill-creator, skillify or manual.', { reason: 'saver' });
  const named = join(input.dir);
  let real: string;
  try { real = realpathSync(named); } catch { real = ''; }
  let skill = input.extra?.skill ?? basename(named);
  let sha: string | null = null;
  let files: string[] | null = null;
  let truncated = false;
  let tree: string | null = null;
  if (input.event !== 'pending' && input.event !== 'deleted') {
    if (!real) throw invalid(named, 'the folder does not exist');
    const md = join(real, 'SKILL.md');
    let st: Stats;
    try { st = lstatSync(md); } catch { throw invalid(real, 'it has no SKILL.md'); }
    if (!st.isFile()) throw invalid(real, 'SKILL.md is not a regular file');
    if (st.size > SKILL_MD_CAP_BYTES) throw invalid(real, `SKILL.md is ${st.size} bytes (over 256 KB)`);
    const bytes = readFileSync(md);
    const fm = parseSkillFrontmatter(bytes.toString('utf8'));
    if (!fm) throw invalid(real, 'SKILL.md does not start with a frontmatter block (--- ... ---)');
    if (!fm.name?.trim()) throw invalid(real, 'its frontmatter has no name');
    skill = fm.name.trim();
    sha = createHash('sha256').update(bytes).digest('hex');
    ({ files, truncated } = listFiles(real));
    tree = treeFingerprint(real);
  }
  const dir = real || named;
  return {
    id: randomUUID(), at: now.toISOString(), event: 'pending', saver: input.saver, skill, dir,
    ...(real && real !== named ? { link_path: named } : {}),
    target: input.extra?.target ?? { kind: 'folder' }, skill_md_sha256: sha, files, ...(truncated ? { files_truncated: true } : {}),
    save_dir_source: input.extra?.save_dir_source ?? null, harness: input.extra?.harness ?? null, agent: input.extra?.agent ?? null,
    ...(input.extra?.prev_skill_md_sha256 !== undefined ? { prev_skill_md_sha256: input.extra.prev_skill_md_sha256 } : {}),
    ...(input.extra?.check ? { check: input.extra.check } : {}), ...(input.extra?.restored_from ? { restored_from: input.extra.restored_from } : {}),
    ...(input.extra?.origin ? { origin: input.extra.origin } : {}),
    ...(tree ? { tree_sha256: tree } : {}),
  };
}

/** The line, with the file list trimmed (never the identity fields) to fit the 4 KB cap. */
function encode(record: SaveRecord): string {
  let line = JSON.stringify(record);
  while (Buffer.byteLength(line) + 1 > SAVE_LINE_CAP_BYTES && record.files && record.files.length) {
    record.files = record.files.slice(0, Math.floor(record.files.length / 2));
    record.files_truncated = true;
    line = JSON.stringify(record);
  }
  if (Buffer.byteLength(line) + 1 > SAVE_LINE_CAP_BYTES) throw opError('skill_save_invalid', `The save record for ${record.dir} is over 4 KB even without its file list; nothing was recorded.`, 'Use a shorter folder path or skill name.', { reason: 'too_long' });
  return line + '\n';
}

function appendWhole(path: string, text: string, create: boolean): void {
  const fd = openSync(path, create ? 'wx' : 'a', 0o600);
  try {
    const buf = Buffer.from(text);
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally { closeSync(fd); }
  flushFile(path);
}

const newGeneration = () => randomBytes(6).toString('hex');

/**
 * Append one save (gskills G5). Throws skill_save_invalid before taking the lock, then skill_save_log_unsafe,
 * skill_save_log_locked (retryable) or skill_save_log_io. Returns the record with its cursor. Once the lock is
 * released, a finished save starts the skill-saved hooks (save-hooks.ts), which never fail or delay it.
 */
export function recordSkillSave(input: RecordSaveInput): SaveRecord & { cursor: string } {
  const env = input.env ?? process.env;
  const base = prepare(input, (input.now ?? (() => new Date()))());
  const dir = saveLogDir(env);
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { throw ioError('create', dir, e, 'nothing was recorded'); }
  assertSafe(dir);
  let lock;
  try { lock = acquireNativeLockSync(join(dir, LOCK), { timeoutMs: input.lockWaitMs ?? LOCK_WAIT_MS }); } catch (e) { throw ioError('lock', join(dir, LOCK), e, 'nothing was recorded'); }
  if (!lock) {
    throw opError('skill_save_log_locked', 'Another save held the skill save log for 5 seconds; nothing was recorded.',
      'Run the same command again in a few seconds. The lock is released when its holder exits; never delete it.', { retryable: true });
  }
  let written = 'nothing was recorded';
  let saved: SaveRecord & { cursor: string };
  try {
    const curPath = join(dir, CURRENT), prevPath = join(dir, PREVIOUS);
    let cur = readLogFile(curPath);
    const prev = readLogFile(prevPath);
    if (cur && !cur.complete) {
      appendWhole(curPath, '\n', false);
      written = 'a torn final line was closed';
      cur = readLogFile(curPath);
    }
    const finished = [...(prev?.lines ?? []), ...(cur?.lines ?? [])].map(parseRecord).filter((r) => r && FINISHED.has(String(r.event)) && r.dir === base.dir);
    const last = finished.at(-1);
    const event: SaveEvent = input.event !== 'saved' ? input.event : (last ? last.event !== 'deleted' : !!input.existed) ? 'updated' : 'created';
    const line = encode({ ...base, event } as SaveRecord);
    let generation: string;
    let ordinal: number;
    if (!cur || !cur.header || cur.bytes + Buffer.byteLength(line) > (input.rotateBytes ?? SAVES_ROTATE_BYTES)) {
      const headerless = !!cur && !cur.header;
      const prevGen = cur?.header?.generation ?? (headerless && cur!.lines.some((x) => x.trim()) ? DAMAGED_PREV : prev?.header?.generation ?? null);
      generation = newGeneration();
      const staged = join(dir, STAGED);
      rmSync(staged, { force: true });
      appendWhole(staged, JSON.stringify({ skill_saves: 1, generation, prev: prevGen }) + '\n' + line, true);
      if (cur?.header) { renameSync(curPath, prevPath); written = 'the full log was rotated to saves.1.jsonl'; }
      renameSync(staged, curPath);
      ordinal = 1;
    } else {
      generation = cur.header.generation;
      ordinal = cur.lines.length + 1;
      appendWhole(curPath, line, false);
    }
    saved = { ...base, event, cursor: `v1.${generation}.${ordinal}` };
  } catch (e) {
    if (e instanceof OperationError) throw e;
    throw ioError('write', join(dir, CURRENT), e, written);
  } finally {
    lock.release();
  }
  if (FINISHED.has(saved.event) && input.startHooks !== false) startSaveHooks(saved.cursor, env);
  return saved;
}

export interface ReadSavesResult {
  schema_version: 1;
  saves: Array<SaveRecord & { cursor: string }>;
  next_cursor: string;
  gap: boolean;
  earliest_cursor: string;
  skipped_corrupt: number;
  /** Folders of retained lines, for the caller's rescan list when gap is true. */
  retained_dirs: string[];
}

type Cursor = { kind: 'start' } | { kind: 'v1'; generation: string; ordinal: number } | { kind: 'unknown' };

export function parseSavesCursor(raw: string | undefined): Cursor {
  if (raw === undefined || raw === SAVES_START_CURSOR) return { kind: 'start' };
  const head = /^v(\d+)\./.exec(raw);
  if (!head) throw opError('skill_saves_cursor_invalid', `"${raw}" is not a save-log cursor (they look like v1.<generation>.<n>).`, 'Pass a next_cursor from an earlier gbrain skills saves --json, or v1.0.0 to read from the oldest save.');
  if (head[1] !== '1') return { kind: 'unknown' };
  const m = /^v1\.([0-9a-f]{12})\.(\d{1,12})$/.exec(raw);
  if (!m) throw opError('skill_saves_cursor_invalid', `"${raw}" is not a v1 save-log cursor (v1.<12 hex>.<n>).`, 'Pass a next_cursor from an earlier gbrain skills saves --json, or v1.0.0 to read from the oldest save.');
  return { kind: 'v1', generation: m[1]!, ordinal: Number(m[2]) };
}

/** Lock-free read of saves after a cursor. Throws skill_saves_cursor_invalid, skill_save_log_unsafe or skill_save_log_io. */
export function readSaves(opts: { after?: string; limit?: number; env?: NodeJS.ProcessEnv } = {}): ReadSavesResult {
  const cursor = parseSavesCursor(opts.after);
  const limit = opts.limit ?? 100;
  const dir = saveLogDir(opts.env ?? process.env);
  assertSafe(dir);
  const stay = opts.after ?? SAVES_START_CURSOR;
  let files: Array<{ generation: string; prev: string | null; lines: string[] }> | null = null;
  for (let attempt = 0; attempt < 3 && !files; attempt++) {
    const prev = readLogFile(join(dir, PREVIOUS));
    const cur = readLogFile(join(dir, CURRENT));
    const again = readLogFile(join(dir, CURRENT));
    if (cur?.header?.generation !== again?.header?.generation) continue;
    const list = [prev, cur].filter((f): f is LogFile => !!f?.header).map((f) => ({ generation: f.header!.generation, prev: f.header!.prev, lines: f.lines }));
    if (list.length === 2 && list[1]!.prev !== list[0]!.generation) {
      if (attempt < 2) continue;
      list.shift();
    }
    files = list;
  }
  if (!files) return { schema_version: 1, saves: [], next_cursor: stay, gap: true, earliest_cursor: SAVES_START_CURSOR, skipped_corrupt: 0, retained_dirs: [] };
  const earliest_cursor = files.length ? `v1.${files[0]!.generation}.0` : SAVES_START_CURSOR;
  let gap = cursor.kind === 'unknown' || (cursor.kind === 'start' && !!files[0]?.prev);
  let fileIdx = 0, startOrdinal = 0;
  if (cursor.kind === 'v1') {
    const at = files.findIndex((f) => f.generation === cursor.generation);
    if (at >= 0 && cursor.ordinal <= files[at]!.lines.length) { fileIdx = at; startOrdinal = cursor.ordinal; }
    else gap = true;
  }
  let next_cursor = gap && cursor.kind !== 'start' ? earliest_cursor : stay;
  const saves: ReadSavesResult['saves'] = [];
  const dirs = new Set<string>();
  let skipped_corrupt = 0;
  for (const f of files) for (const l of f.lines) { const r = parseRecord(l); if (r) dirs.add(r.dir); else skipped_corrupt++; }
  if (limit > 0) {
    outer: for (let i = fileIdx; i < files.length; i++) {
      const f = files[i]!;
      for (let n = i === fileIdx ? startOrdinal : 0; n < f.lines.length; n++) {
        if (saves.length >= limit) break outer;
        const r = parseRecord(f.lines[n]!);
        if (r) saves.push({ ...r, cursor: `v1.${f.generation}.${n + 1}` });
        else gap = true;
        next_cursor = `v1.${f.generation}.${n + 1}`;
      }
    }
  } else next_cursor = stay;
  return { schema_version: 1, saves, next_cursor, gap, earliest_cursor, skipped_corrupt, retained_dirs: [...dirs].sort() };
}

/** The notice a save prints when its files were written but its log line was not. */
export function unrecordedNotice(dir: string, saver: string, e: unknown, pending: boolean): Notice {
  const why = e instanceof Error ? e.message : String(e);
  return { code: 'skill_save_unrecorded', kind: 'degraded', why: `The save of ${dir} was not recorded in the skill save log (${why}); the skill's files are unaffected.`,
    fix: { argv: ['gbrain', 'skills', 'saved', dir, '--saver', saver, ...(pending ? ['--pending'] : [])], consent: [], actor: 'agent', requires_exclusive: false, why: 'Records the save again; writes one log line.' } };
}
