import { readFileSync } from 'node:fs';
import type { BrainEngine } from '../core/engine.ts';
import { opError } from '../core/ops/contract.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { createProgress } from '../core/progress.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../core/cli-options.ts';
import {
  PUBLISHED_WORK_OWNERSHIPS,
  PUBLISHED_WORK_ROLES,
  PUBLISHED_WORK_SUBTYPES,
  isPublishedWorkOwnership,
  isPublishedWorkRole,
  isPublishedWorkSubtype,
  type OnExistingPolicy,
  type PublishedWorkOrigin,
  type PublishedWorkOwnership,
  type PublishedWorkRole,
  type PublishedWorkSubtype,
} from '../core/published-works/types.ts';
import {
  resolvePublishedWorksSourceId,
  worksAddSingle,
  worksAdopt,
  worksAttachTranscript,
  worksConfirmRole,
  worksFeedsAdd,
  worksFeedsList,
  worksFeedsRemove,
  worksList,
  worksRefresh,
  worksRemove,
  worksRestore,
  worksStatus,
} from '../core/published-works/works-ops.ts';
import { replaceEditedCommand } from '../core/published-works/sync.ts';
import { runWorksImport, type ImportArchiveFormat } from '../core/published-works/import-archive.ts';

export const WORKS_HELP = `Usage: gbrain works <subcommand> [options]   (alias: gbrain published-works)

Manage your deterministic, keyless first-party published-works catalog.

Subcommands:
  feeds add --source <id> (--youtube-channel <X> | --youtube-playlist <X> | --podcast-feed <X> | --blog-feed <X>)
            [--ownership solo|shared|third_party] [--role host|author|guest] [--match-host <name>]
            [--subtype video|podcast|article|essay|blog|talk] [--confirm-owner] [--dry-run] [--json]
  feeds list --source <id> [--json]
  feeds remove --source <id> <feed-id> (--keep-pages | --remove-pages) [--json]

  add <url> [--source <id>] [--role host|author|guest] [--ownership first_party|third_party]
      [--subtype video|podcast|article|essay|blog|talk] [--on-existing skip|alias] [--confirm-public] [--dry-run] [--json]
  refresh <slug|work_key> [--source <id>] [--replace-edited] [--json]
  import <file> [--source <id>] [--format urls|jsonl|csv] [--role host|author|guest]
         [--on-existing skip|alias] [--resume <checkpoint-id>] [--limit <N>] [--dry-run] [--json]
  attach-transcript <slug|work_key> --file <path> [--source <id>] [--json]   (alias: transcript)
  confirm-role <slug|work_key> --role host|author|guest [--source <id>] [--json]
  adopt <source:slug> [--source <id>] [--role host|author|guest] [--subtype <T>] [--json]
  remove <slug|work_key> [--source <id>] [--reason <text>] [--json]
  restore <slug|work_key> [--source <id>] [--json]
  list [--source <id>] [--subtype <T>] [--excluded] [--json]
  status [--source <id>] [--candidates] [--json]

Docs: docs/guides/published-works.md`;

export const WORKS_FEEDS_HELP = `Usage: gbrain works feeds <add|list|remove> --source <id> [options]

  add    Register a YouTube channel/playlist, podcast RSS / Apple Podcasts URL, or blog RSS/homepage
  list   List registered feeds (redacted: public display_url only)
  remove Remove a feed with explicit --keep-pages or --remove-pages`;

export const WORKS_IMPORT_HELP = `Usage: gbrain works import <file> [--source <id>] [options]

Formats (--format urls|jsonl|csv; auto-detected from extension):
  urls   One public URL per line (# comments ignored)
  jsonl  One JSON object per line (url or yt-dlp webpage_url/id + upload_date)
  csv    UTF-8 header row (url or YouTube Takeout "Video ID"; semicolon-delimited guests/topics)

Options:
  --source <id>              Target published-works source
  --format urls|jsonl|csv    Explicit archive format
  --role host|author|guest   Default owner role for rows without a role column
  --on-existing skip|alias   Collision policy for pre-existing URLs (default: skip)
  --resume <checkpoint-id>   Resume an interrupted or --limit-capped import (verifies file SHA-256)
  --limit <N>                Process at most N new rows this run (exits 0 with resume command)
  --dry-run                  Validate URLs without fetching or writing
  --json                     Emit structured JSON receipts`;

function parseFlags(args: readonly string[], valued: ReadonlySet<string>, booleans: ReadonlySet<string>) {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (!tok.startsWith('-')) { positionals.push(tok); continue; }
    if (tok === '-h') { flags.add('help'); continue; }
    if (!tok.startsWith('--')) throw opError('invalid_params', `Unknown option ${tok}.`, 'Run gbrain works --help to see supported flags.');
    const key = tok.slice(2);
    if (booleans.has(key)) {
      flags.add(key);
      continue;
    }
    if (!valued.has(key)) throw opError('invalid_params', `Unknown option --${key}.`, 'Run gbrain works --help to see supported flags.');
    const val = args[++i];
    if (val === undefined || val === '' || val.startsWith('--')) throw opError('invalid_params', `--${key} requires a value.`, `Pass a value after --${key}.`);
    values.set(key, val);
  }
  return { values, flags, positionals };
}

function wantsHelp(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === '--') return false;
    if (a === '--help' || a === '-h') return true;
  }
  return false;
}

export interface RunWorksOpts {
  allowedSourceIds?: readonly string[] | null;
}

export async function runWorks(engine: BrainEngine | null, args: string[], opts: RunWorksOpts = {}): Promise<void> {
  const sub = args[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(WORKS_HELP);
    return;
  }
  if (sub === 'feeds' && (args.length === 1 || args[1] === 'help' || wantsHelp(args.slice(1)))) {
    console.log(WORKS_FEEDS_HELP);
    return;
  }
  if (sub === 'import' && (args[1] === 'help' || wantsHelp(args.slice(1)))) {
    console.log(WORKS_IMPORT_HELP);
    return;
  }
  if (wantsHelp(args.slice(1)) || args[1] === 'help') {
    console.log(WORKS_HELP);
    return;
  }
  if (!engine) {
    throw opError('no_brain', 'No brain engine is connected.', 'Run gbrain works --help for usage, or initialize a brain first.');
  }

  const rest = args.slice(1);
  if (sub === 'feeds') return runWorksFeeds(engine, rest);
  if (sub === 'add') return runWorksAdd(engine, rest);
  if (sub === 'refresh') return runWorksRefresh(engine, rest);
  if (sub === 'import') return runWorksImportCmd(engine, rest);
  if (sub === 'attach-transcript' || sub === 'transcript') return runWorksAttachTranscript(engine, rest);
  if (sub === 'confirm-role') return runWorksConfirmRole(engine, rest);
  if (sub === 'adopt') return runWorksAdopt(engine, rest);
  if (sub === 'remove') return runWorksRemove(engine, rest);
  if (sub === 'restore') return runWorksRestore(engine, rest);
  if (sub === 'list') return runWorksList(engine, rest, opts.allowedSourceIds);
  if (sub === 'status') return runWorksStatus(engine, rest, opts.allowedSourceIds);

  throw opError('invalid_params', `Unknown works subcommand "${sub}".`, 'Run gbrain works --help to see supported subcommands.');
}

async function runWorksFeeds(engine: BrainEngine, args: string[]): Promise<void> {
  const verb = args[0];
  const rest = args.slice(1);
  if (verb === 'list') {
    const p = parseFlags(rest, new Set(['source']), new Set(['json', 'help']));
    const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
    const res = await worksFeedsList(engine, sourceId);
    if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
    if (res.feeds.length === 0) { console.log(`Source "${sourceId}" has no registered feeds.`); return; }
    console.log(`Feeds for "${sourceId}" (${res.feeds.length}):`);
    for (const f of res.feeds) {
      console.log(`  ${f.feed_id}  [${f.kind}] ${f.ownership}/${f.role}/${f.subtype}  ${f.display_url}`);
    }
    return;
  }
  if (verb === 'add') {
    const p = parseFlags(
      rest,
      new Set(['source', 'youtube-channel', 'youtube-playlist', 'podcast-feed', 'blog-feed', 'ownership', 'role', 'match-host', 'subtype']),
      new Set(['confirm-owner', 'dry-run', 'json', 'help']),
    );
    const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
    const ownership = p.values.get('ownership');
    if (ownership && !isPublishedWorkOwnership(ownership)) throw opError('invalid_params', `--ownership must be one of ${PUBLISHED_WORK_OWNERSHIPS.join(', ')}.`, 'Use solo, shared, or third_party.');
    const role = p.values.get('role');
    if (role && !isPublishedWorkRole(role)) throw opError('invalid_params', `--role must be one of ${PUBLISHED_WORK_ROLES.join(', ')}.`, 'Use host, author, or guest.');
    const subtype = p.values.get('subtype');
    if (subtype && !isPublishedWorkSubtype(subtype)) throw opError('invalid_params', `--subtype must be one of ${PUBLISHED_WORK_SUBTYPES.join(', ')}.`, 'Use video, podcast, article, essay, blog, or talk.');
    const res = await worksFeedsAdd(engine, sourceId, {
      youtubeChannel: p.values.get('youtube-channel'),
      youtubePlaylist: p.values.get('youtube-playlist'),
      podcastFeed: p.values.get('podcast-feed'),
      blogFeed: p.values.get('blog-feed'),
      ownership: ownership as PublishedWorkOwnership | undefined,
      role: role as PublishedWorkRole | undefined,
      matchHost: p.values.get('match-host'),
      subtype: subtype as PublishedWorkSubtype | undefined,
      confirmOwner: p.flags.has('confirm-owner'),
      dryRun: p.flags.has('dry-run'),
    });
    if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
    if (res.dry_run) {
      console.log(`Dry run: feed ${res.feed.feed_id} (${res.feed.display_url}) resolved ${'item_count' in res ? res.item_count : 0} item(s); nothing was saved.`);
    } else {
      console.log(`Added feed ${res.feed.feed_id} (${res.feed.display_url}) to source "${sourceId}".`);
      console.log(`  next: gbrain sync --source ${sourceId}`);
    }
    return;
  }
  if (verb === 'remove') {
    const p = parseFlags(rest, new Set(['source']), new Set(['keep-pages', 'remove-pages', 'json', 'help']));
    const feedId = p.positionals[0];
    if (!feedId) throw opError('invalid_params', 'Missing feed ID.', 'Pass a registered feed ID along with --keep-pages or --remove-pages.');
    if (p.flags.has('keep-pages') === p.flags.has('remove-pages')) {
      throw opError('invalid_params', 'Pass exactly one of --keep-pages or --remove-pages.', 'Choose whether to keep existing pages (--keep-pages) or remove pages exclusive to this feed (--remove-pages).');
    }
    const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
    const res = await worksFeedsRemove(engine, sourceId, feedId, p.flags.has('remove-pages') ? 'remove-pages' : 'keep-pages');
    if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
    console.log(`Removed feed ${feedId} from "${sourceId}" (mode: ${res.mode}, removed pages: ${res.removed_pages}).`);
    return;
  }
  throw opError('invalid_params', `Unknown works feeds subcommand "${verb ?? ''}".`, 'Use gbrain works feeds add|list|remove.');
}

async function runWorksAdd(engine: BrainEngine, args: string[]): Promise<void> {
  const p = parseFlags(
    args,
    new Set(['source', 'role', 'ownership', 'subtype', 'on-existing']),
    new Set(['confirm-public', 'dry-run', 'json', 'help']),
  );
  const url = p.positionals[0];
  if (!url) throw opError('invalid_params', 'Missing public URL.', 'Pass a public https URL to add to the catalog.');
  const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
  const role = p.values.get('role');
  if (role && !isPublishedWorkRole(role)) throw opError('invalid_params', `--role must be one of ${PUBLISHED_WORK_ROLES.join(', ')}.`, 'Use host, author, or guest.');
  const ownership = p.values.get('ownership');
  if (ownership && ownership !== 'first_party' && ownership !== 'third_party') throw opError('invalid_params', '--ownership on works add must be first_party or third_party.', 'Pass --ownership first_party or --ownership third_party.');
  const subtype = p.values.get('subtype');
  if (subtype && !isPublishedWorkSubtype(subtype)) throw opError('invalid_params', `--subtype must be one of ${PUBLISHED_WORK_SUBTYPES.join(', ')}.`, 'Use video, podcast, article, essay, blog, or talk.');
  const onExisting = (p.values.get('on-existing') ?? 'skip') as OnExistingPolicy;
  if (onExisting !== 'skip' && onExisting !== 'alias') throw opError('invalid_params', '--on-existing must be skip or alias.', 'Use --on-existing skip or --on-existing alias.');

  const res = await worksAddSingle(engine, sourceId, {
    url,
    role: role as PublishedWorkRole | undefined,
    ownership: ownership as PublishedWorkOrigin | undefined,
    subtype: subtype as PublishedWorkSubtype | undefined,
    confirmPublic: p.flags.has('confirm-public'),
    onExisting,
    dryRun: p.flags.has('dry-run'),
  }, { env: process.env });
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  if (res.dry_run || !('status' in res)) console.log(`Dry run: would import "${res.title}" (${res.work_key}); nothing was written.`);
  else if (res.status === 'kept_edited') console.log(`Kept ${res.slug}: somebody edited it. ${keptEditedAdvice(sourceId, res.slug!)}`);
  else console.log(`${res.status}: ${res.slug ?? res.work_key} (${res.display_url})`);
}

const keptEditedAdvice = (sourceId: string, slug: string): string =>
  `To replace the edited text (page history keeps it), run: ${replaceEditedCommand(sourceId, slug)}`;

async function runWorksRefresh(engine: BrainEngine, args: string[]): Promise<void> {
  const p = parseFlags(args, new Set(['source']), new Set(['replace-edited', 'json', 'help']));
  const target = p.positionals[0];
  if (!target) throw opError('invalid_params', 'Missing page slug or work key.', 'Pass the page slug or canonical work key to refresh.');
  const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
  const res = await worksRefresh(engine, sourceId, target, { env: process.env }, { replaceEdited: p.flags.has('replace-edited') });
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  if (res.status === 'kept_edited') console.log(`Kept ${res.slug}: somebody edited it. ${keptEditedAdvice(sourceId, res.slug)}`);
  else if (res.status === 'updated_on_next_sync') console.log(`${res.slug} has no address of its own; gbrain sync --source ${sourceId} brings the feed's newest version.`);
  else if (res.status === 'replaced_on_next_sync') console.log(`${res.slug} has no address of its own; the next gbrain sync --source ${sourceId} replaces its edited text with the feed's.`);
  else console.log(`Refreshed ${res.slug} (${res.status}).`);
}

async function runWorksImportCmd(engine: BrainEngine, args: string[]): Promise<void> {
  const p = parseFlags(
    args,
    new Set(['source', 'format', 'role', 'on-existing', 'resume', 'limit']),
    new Set(['dry-run', 'json', 'help']),
  );
  const filePath = p.positionals[0];
  if (!filePath) throw opError('invalid_params', 'Missing archive file path.', 'Pass a path to a URL list, JSONL, or CSV archive file.');
  const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
  const fmt = p.values.get('format');
  if (fmt && fmt !== 'urls' && fmt !== 'jsonl' && fmt !== 'csv') throw opError('invalid_params', '--format must be urls, jsonl, or csv.', 'Pass --format urls, --format jsonl, or --format csv.');
  const role = p.values.get('role');
  if (role && !isPublishedWorkRole(role)) throw opError('invalid_params', `--role must be one of ${PUBLISHED_WORK_ROLES.join(', ')}.`, 'Use host, author, or guest.');
  // Left unset when the flag is absent: a fresh import defaults to skip, and --resume reuses its checkpoint's policy.
  const onExisting = p.values.get('on-existing') as OnExistingPolicy | undefined;
  if (onExisting !== undefined && onExisting !== 'skip' && onExisting !== 'alias') throw opError('invalid_params', '--on-existing must be skip or alias.', 'Use skip or alias.');
  const limitRaw = p.values.get('limit');
  let limit: number | undefined;
  if (limitRaw !== undefined) {
    const n = Number(limitRaw);
    if (!Number.isSafeInteger(n) || n <= 0) throw opError('invalid_params', '--limit must be a positive integer.', 'Pass e.g. --limit 50.');
    limit = n;
  }

  const rawBytes = readFileSync(filePath);
  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  const res = await runWorksImport(engine, sourceId, {
    filePath,
    rawBytes,
    format: fmt as ImportArchiveFormat | undefined,
    role: role as PublishedWorkRole | undefined,
    onExisting,
    resumeCheckpointId: p.values.get('resume'),
    limit,
    dryRun: p.flags.has('dry-run'),
    progress,
  }, { env: process.env });
  if (p.flags.has('json')) console.log(JSON.stringify(res, null, 2));
  else {
    console.log(`Import ${res.checkpoint_id} (${res.format}): ${res.imported} imported, ${res.skipped} skipped, ${res.held} held, ${res.failed} failed${res.partial_reason ? ` [${res.partial_reason}]` : ''}`);
    for (const row of res.rows) if (row.reason === 'edited_page_kept') console.log(`  kept ${row.slug}: somebody edited it. ${keptEditedAdvice(sourceId, row.slug!)}`);
    if (res.resume_command) console.log(`  resume: ${res.resume_command}`);
  }
  // Distinguish deliberate --limit cap (exit 0) from row failures/holds (non-zero exit).
  if (!res.dry_run && (res.failed > 0 || res.held > 0)) {
    setCliExitVerdict(1);
  }
}

async function runWorksAttachTranscript(engine: BrainEngine, args: string[]): Promise<void> {
  const p = parseFlags(args, new Set(['source', 'file']), new Set(['json', 'help']));
  const target = p.positionals[0];
  const filePath = p.values.get('file');
  if (!target || !filePath) {
    throw opError('invalid_params', 'Requires a page slug or work key and --file.', 'Pass both the target work slug/work_key and --file pointing to a local text, VTT, or SRT transcript.');
  }
  const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
  const transcriptText = readFileSync(filePath, 'utf8');
  const res = await worksAttachTranscript(engine, sourceId, target, transcriptText);
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  console.log(`Attached owner transcript to ${res.slug} (sha256: ${res.transcript_sha.slice(0, 12)}).`);
}

async function runWorksConfirmRole(engine: BrainEngine, args: string[]): Promise<void> {
  const p = parseFlags(args, new Set(['source', 'role']), new Set(['json', 'help']));
  const target = p.positionals[0];
  const role = p.values.get('role');
  if (!target || !role || !isPublishedWorkRole(role)) {
    throw opError('invalid_params', 'Requires a page slug or work key and --role (host, author, or guest).', 'Pass the work slug or work_key together with --role host, author, or guest.');
  }
  const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
  const res = await worksConfirmRole(engine, sourceId, target, role);
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  console.log(`Confirmed ${res.slug} as first_party (${res.owner_role}).`);
}

async function runWorksAdopt(engine: BrainEngine, args: string[]): Promise<void> {
  const p = parseFlags(args, new Set(['source', 'role', 'subtype']), new Set(['json', 'help']));
  const targetRef = p.positionals[0];
  if (!targetRef) throw opError('invalid_params', 'Missing source:slug page reference.', 'Pass an existing source:slug page reference to adopt.');
  const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
  const role = p.values.get('role');
  if (role && !isPublishedWorkRole(role)) throw opError('invalid_params', `--role must be one of ${PUBLISHED_WORK_ROLES.join(', ')}.`, 'Use host, author, or guest.');
  const subtype = p.values.get('subtype');
  if (subtype && !isPublishedWorkSubtype(subtype)) throw opError('invalid_params', `--subtype must be one of ${PUBLISHED_WORK_SUBTYPES.join(', ')}.`, 'Use video, podcast, article, essay, blog, or talk.');
  const res = await worksAdopt(engine, sourceId, targetRef, {
    role: role as PublishedWorkRole | undefined,
    subtype: subtype as PublishedWorkSubtype | undefined,
  });
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  console.log(`Adopted ${res.adopted_from} into "${sourceId}" as ${res.slug}.`);
}

async function runWorksRemove(engine: BrainEngine, args: string[]): Promise<void> {
  const p = parseFlags(args, new Set(['source', 'reason']), new Set(['json', 'help']));
  const target = p.positionals[0];
  if (!target) throw opError('invalid_params', 'Missing page slug or work key.', 'Pass the page slug or work_key to remove and suppress.');
  const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
  const res = await worksRemove(engine, sourceId, target, p.values.get('reason'));
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  console.log(`Removed ${res.slug} (${res.work_key}) and recorded suppression tombstone.`);
  console.log(`  ${res.note}`);
}

async function runWorksRestore(engine: BrainEngine, args: string[]): Promise<void> {
  const p = parseFlags(args, new Set(['source']), new Set(['json', 'help']));
  const target = p.positionals[0];
  if (!target) throw opError('invalid_params', 'Missing page slug or work key.', 'Pass the suppressed page slug or work_key to restore.');
  const sourceId = await resolvePublishedWorksSourceId(engine, p.values.get('source'));
  const res = await worksRestore(engine, sourceId, target);
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  console.log(`Restored ${res.slug} (${res.work_key}) from suppression.${res.next ? ` Next: ${res.next}` : ''}`);
  if ('note' in res && res.note) console.log(`  ${res.note}`);
}

async function runWorksList(engine: BrainEngine, args: string[], allowedSourceIds?: readonly string[] | null): Promise<void> {
  const p = parseFlags(args, new Set(['source', 'subtype']), new Set(['excluded', 'json', 'help']));
  const res = await worksList(engine, {
    sourceId: p.values.get('source'),
    subtype: p.values.get('subtype'),
    excluded: p.flags.has('excluded'),
    allowedSourceIds,
  });
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  if (res.sources.length === 0) { console.log('No published-works sources registered.'); return; }
  for (const s of res.sources) {
    if (p.flags.has('excluded')) {
      console.log(`Source "${s.source_id}" — ${s.excluded.length} suppressed work(s):`);
      for (const ex of s.excluded) console.log(`  ${ex.slug}  (${ex.work_key})  removed ${ex.removed_at.slice(0, 10)}${ex.reason ? ` — ${ex.reason}` : ''}`);
    } else {
      console.log(`Source "${s.source_id}" — ${s.works.length} indexed work(s):`);
      for (const w of s.works) console.log(`  ${w.slug}  [${w.subtype}/${w.origin}/${w.owner_role}]  ${w.published_at ?? 'undated'}  ${w.title}`);
    }
  }
}

async function runWorksStatus(engine: BrainEngine, args: string[], allowedSourceIds?: readonly string[] | null): Promise<void> {
  const p = parseFlags(args, new Set(['source']), new Set(['candidates', 'json', 'help']));
  const res = await worksStatus(engine, {
    sourceId: p.values.get('source'),
    candidates: p.flags.has('candidates'),
    allowedSourceIds,
  });
  if (p.flags.has('json')) { console.log(JSON.stringify(res, null, 2)); return; }
  if (res.sources.length === 0) { console.log('No published-works sources registered.'); return; }
  for (const s of res.sources) {
    console.log(`Source "${s.source_id}" (record: ${s.record}, owner: ${s.owner_slug ?? 'none'})`);
    console.log(`  works: ${s.works_count}, suppressed: ${s.suppressed_count}, held: ${s.held_count}, review candidates: ${s.review_candidates_count}, adoption candidates: ${s.adoption_candidates.length}`);
    for (const f of s.feeds) {
      console.log(`  feed ${f.feed_id} [${f.kind}/${f.ownership}]: ${f.cursor?.last_item_count ?? 0} item(s)${f.cursor?.last_error_code ? ` ERROR=${f.cursor.last_error_code}` : ''}`);
    }
    if (p.flags.has('candidates') && 'review_candidates' in s && Array.isArray(s.review_candidates)) {
      for (const c of s.review_candidates) {
        console.log(`  candidate ${c.work_key}: "${c.title}" (matched "${c.matched_host}") — confirm with: gbrain works confirm-role ${c.work_key} --source ${s.source_id} --role ${c.suggested_role}`);
      }
    }
  }
}
