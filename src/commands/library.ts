/**
 * `gbrain library` — Brain-Host CLI for read-only external reference libraries (Alexandria).
 *
 * Disambiguation:
 * - `gbrain library` manages read-only external B2/S3/local reference corpora (newspapers,
 *   encyclopedias, oral histories) indexed locally with cit:v1 citations.
 * - `gbrain storage` manages shelf cards for archived personal/team files.
 * - `gbrain works` manages published works catalogs.
 */
import type { BrainEngine } from '../core/engine.ts';
import { ROUTERS, subcommandHelpRequested } from '../cli/subcommands.ts';
import { opError } from '../core/ops/contract.ts';
import { resolveReadEligibility } from '../core/eligibility/policy.ts';
import { admitsTrust, trustLabel } from '../core/trust/tier.ts';
import { visibilityScopeOf, type LibraryVisibilityScope } from '../core/libraries/grants.ts';
import { stripUrlSecrets } from '../core/url-redact.ts';
import {
  attachLibraryHost,
  disconnectLibraryHost,
  evictLibraryCacheHost,
  grantLibraryHost,
  indexLibraryHost,
  inspectLibraryHost,
  listAllAttachedLibrariesHost,
  listInstalledAdapters,
  listLibraryGrantsHost,
  reopenCitationHost,
  resolveLibraryCaller,
  revokeLibraryHost,
  trustInstalledAdapter,
} from '../libraries/runtime.ts';
import { getGbrainLibrariesHome, resolveLibraryDir } from '../libraries/fs-guard.ts';
import { catalogPath, openLibraryCatalog, readCatalogState } from '../libraries/catalog.ts';
import { cacheStats } from '../libraries/cache.ts';
import { existsSync } from 'node:fs';

export const LIBRARY_HELP = `gbrain library -- read-only external B2/S3/local reference libraries

USAGE
  gbrain library inspect <uri> [--adapter <id>] [--manifest <path>] [--samples N]
                               [--prefix <p>] [--endpoint <url>] [--region <r>]
                               [--credential-ref <ref>] [--json]
  gbrain library attach <uri> --slug <slug> --title <title> --adapter <id>
                              [--prefix <p>] [--endpoint <url>] [--region <r>]
                              [--credential-ref <ref>] [--manifest <path>]
                              [--visibility private|shared|grant_only] [--json]
  gbrain library index <slug> [--dry-run] [--rebuild] [--drop-history]
                              [--max-egress-bytes N] [--max-requests N]
                              [--max-uncompressed-bytes N] [--max-index-bytes N] [--json]
  gbrain library list [--json]
  gbrain library status <slug> [--json]
  gbrain library cite <citation_id> [--json]
  gbrain library grant <slug> <member:...|group:...|client:...> [--json]
  gbrain library revoke <slug> <principal> [--json]
  gbrain library grants <slug> [--json]
  gbrain library disconnect <slug> --yes [--json]
  gbrain library cache status|evict <slug> [--json]
  gbrain library adapters list|trust [<adapter_id|dir>] [--json]

DISAMBIGUATION
  gbrain library   Read-only external reference corpora (B2/S3/local) with cit:v1 citations.
  gbrain storage   Shelf cards for archived files (storage-find / storage-register).
  gbrain works     Published works catalog.
`;

export { LIBRARY_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

export function printUsage(): void { console.log(LIBRARY_HELP); }

const VALID_VISIBILITIES = new Set<LibraryVisibilityScope>(['private', 'shared', 'grant_only']);
const VALID_PRINCIPAL_RE = /^(?:member|group|client):[^\s]+$/;

function flagVal(args: readonly string[], name: string): string | undefined {
  const eqPrefix = `${name}=`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith(eqPrefix)) {
      return a.slice(eqPrefix.length);
    }
    if (a === name) {
      if (i + 1 < args.length && !args[i + 1]!.startsWith('--')) return args[i + 1];
      return '';
    }
  }
  return undefined;
}

function flagNum(args: readonly string[], name: string): number | undefined {
  const raw = flagVal(args, name);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const n = Number(trimmed);
  if (!trimmed || !Number.isFinite(n) || n <= 0) {
    throw opError(
      'invalid_params',
      `Invalid numeric cap for ${name}: "${raw}" (must be a positive number).`,
      `Pass a positive integer for ${name}, e.g. ${name} 1024.`,
    );
  }
  return Math.floor(n);
}

function positionals(args: readonly string[]): string[] {
  const out: string[] = [];
  const valFlags = new Set([
    '--adapter', '--manifest', '--samples', '--endpoint', '--region', '--credential-ref',
    '--slug', '--title', '--prefix', '--visibility', '--max-egress-bytes', '--max-requests',
    '--max-uncompressed-bytes', '--max-index-bytes', '--home',
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      if (!a.includes('=') && valFlags.has(a)) i++;
      continue;
    }
    if (a === '-h') continue;
    out.push(a);
  }
  return out;
}

function inferBackend(uri: string): 's3' | 'b2' | 'local' {
  if (/^b2:\/\//i.test(uri)) return 'b2';
  if (/^s3:\/\//i.test(uri)) return 's3';
  return 'local';
}

export async function runLibrary(engine: BrainEngine | null, args: string[]): Promise<void> {
  const sub = args.find((a) => !a.startsWith('-'));
  if (!sub || subcommandHelpRequested(args, ROUTERS.library)) { printUsage(); return; }

  const json = args.includes('--json');
  const rest = args.slice(args.indexOf(sub) + 1);
  const pos = positionals(rest);
  const gbrainHome = flagVal(rest, '--home');

  const emit = (obj: unknown, humanLines?: string[]) => {
    if (json) console.log(JSON.stringify(obj, null, 2));
    else if (humanLines) console.log(humanLines.join('\n'));
    else console.log(JSON.stringify(obj, null, 2));
  };

  if (sub === 'inspect') {
    const uri = pos[0];
    if (!uri) throw new Error('Usage: gbrain library inspect <uri> [--adapter <id>] [--manifest <path>] [--json]');
    const safeUri = stripUrlSecrets(uri);
    const res = await inspectLibraryHost({
      backend: inferBackend(uri),
      bucketUri: uri,
      adapterId: flagVal(rest, '--adapter') ?? null,
      prefix: flagVal(rest, '--prefix'),
      endpoint: flagVal(rest, '--endpoint') ?? null,
      region: flagVal(rest, '--region') ?? null,
      credentialRef: flagVal(rest, '--credential-ref') ?? null,
      localManifestPath: flagVal(rest, '--manifest') ?? null,
      sampleLimit: flagNum(rest, '--samples') ?? 3,
      gbrainHome,
    });
    emit(res, [
      `Library preview for ${safeUri}:`,
      `  Objects: ${res.contents.object_count} (${res.contents.total_bytes} bytes), manifest: ${res.contents.has_manifest ? 'present' : 'absent (will synthesize)'}`,
      `  Adapter: ${res.contents.recognized_adapter ? `${res.contents.recognized_adapter.id}@${res.contents.recognized_adapter.version} (framing=${res.contents.recognized_adapter.framing})` : 'none recognized'}`,
      `  Samples: ${res.samples.length}`,
      ...res.samples.map((s) => `    - ${s.title} [${s.evidence_group_label}] ${s.citation_id}`),
      `  Coverage: inventory_complete=${String(res.coverage.inventory_complete)}, missing=${res.coverage.known_missing_issues}, incomplete_ocr=${res.coverage.incomplete_ocr_issues}`,
      `  Estimates: index_disk=~${res.estimates.estimated_index_disk_bytes}B, egress=~${res.estimates.estimated_egress_bytes}B, requests=~${res.estimates.estimated_requests}, cost_usd=${res.estimates.provider_egress_cost_usd}`,
      `  Resume note: ${res.estimates.nonseekable_resume_egress_note}`,
    ]);
    return;
  }

  if (sub === 'adapters') {
    const [action, target] = pos;
    const home = getGbrainLibrariesHome(gbrainHome);
    if (!action || action === 'list') {
      const installed = listInstalledAdapters(home);
      const summary = installed.map((a) => ({
        adapter_id: a.descriptor.adapter_id,
        version: a.descriptor.version,
        description: a.descriptor.description,
        trusted: a.trusted,
        digest_sha256: a.digestSha256,
        dir: a.dir,
      }));
      emit(
        { adapters: summary, total: summary.length },
        summary.length === 0
          ? ['No third-party library adapters installed under ~/.gbrain/library-adapters/.']
          : summary.map((a) => `${a.adapter_id}@${a.version}\t${a.trusted ? 'trusted' : 'untrusted'}\t${a.digest_sha256.slice(0, 16)}\t${a.description}`),
      );
      return;
    }
    if (action === 'trust') {
      if (!target) throw new Error('Usage: gbrain library adapters trust <adapter_id|dir>');
      const rec = trustInstalledAdapter(target, home);
      emit(rec, [`Trusted library adapter "${rec.adapter_id}@${rec.version}" (sha256=${rec.digest_sha256}).`]);
      return;
    }
    throw new Error(`Unknown adapters action: ${action} (expected list or trust)`);
  }

  if (!engine) throw new Error('Database engine required for this gbrain library subcommand.');

  if (sub === 'attach') {
    const uri = pos[0];
    const slug = flagVal(rest, '--slug');
    const title = flagVal(rest, '--title') ?? slug;
    const adapterId = flagVal(rest, '--adapter');
    if (!uri || !slug || !adapterId) {
      throw new Error('Usage: gbrain library attach <uri> --slug <slug> --title <title> --adapter <id>');
    }
    const rawVis = flagVal(rest, '--visibility');
    if (rawVis !== undefined && !VALID_VISIBILITIES.has(rawVis as LibraryVisibilityScope)) {
      throw opError(
        'invalid_params',
        `Invalid --visibility "${rawVis}" (expected private, shared, or grant_only).`,
        'Pass --visibility private, --visibility shared, or --visibility grant_only.',
      );
    }
    const vis = (rawVis ?? 'private') as LibraryVisibilityScope;
    const rec = await attachLibraryHost(engine, {
      librarySlug: slug,
      title: title!,
      adapterId,
      backend: inferBackend(uri),
      bucketUri: uri,
      prefix: flagVal(rest, '--prefix') ?? '',
      endpoint: flagVal(rest, '--endpoint') ?? null,
      region: flagVal(rest, '--region') ?? null,
      credentialRef: flagVal(rest, '--credential-ref') ?? null,
      manifestPath: flagVal(rest, '--manifest') ?? null,
      visibilityScope: vis,
      gbrainHome,
    });
    emit(rec, [`Attached library "${rec.library_slug}" (${rec.title}) via adapter ${rec.adapter_id}.`]);
    return;
  }

  if (sub === 'index') {
    const slug = pos[0];
    if (!slug) throw new Error('Usage: gbrain library index <slug> [--dry-run] [--rebuild] [--json]');
    const res = await indexLibraryHost(engine, {
      librarySlug: slug,
      gbrainHome,
      dryRun: rest.includes('--dry-run'),
      rebuild: rest.includes('--rebuild'),
      dropHistory: rest.includes('--drop-history'),
      maxEgressBytes: flagNum(rest, '--max-egress-bytes'),
      maxRequests: flagNum(rest, '--max-requests'),
      maxUncompressedBytes: flagNum(rest, '--max-uncompressed-bytes'),
      maxIndexBytes: flagNum(rest, '--max-index-bytes'),
    });
    emit(res, [
      `Library "${res.library_slug}" [${res.status}]: snapshot=${res.snapshot_id}, docs=${res.documents_indexed}, objects=${res.objects_indexed}/${res.objects_total}, bytes_read=${res.bytes_read}`,
      ...(res.files_without_records ? [`No records found in ${res.files_without_records.length} file(s), so they can't be searched: ${res.files_without_records.slice(0, 10).join(', ')}${res.files_without_records.length > 10 ? ', ...' : ''}`] : []),
    ]);
    return;
  }

  if (sub === 'list') {
    const libs = await listAllAttachedLibrariesHost(engine);
    emit(
      { libraries: libs, total: libs.length },
      libs.length === 0
        ? ['No reference libraries attached. Run gbrain library inspect <uri> to preview one.']
        : libs.map((l) => `${l.library_slug}\t${l.adapter_id}\t${l.active_snapshot_id ?? 'unindexed'}\t${visibilityScopeOf(l)}\t${l.title}`),
    );
    return;
  }

  if (sub === 'status') {
    const slug = pos[0];
    if (!slug) throw new Error('Usage: gbrain library status <slug> [--json]');
    const libs = await listAllAttachedLibrariesHost(engine);
    const lib = libs.find((l) => l.library_slug === slug || l.library_id === slug);
    if (!lib) {
      throw opError('library_not_found', `Library "${slug}" is not attached.`, 'Run gbrain library list to see attached libraries.');
    }
    const dir = resolveLibraryDir(getGbrainLibrariesHome(gbrainHome), lib.library_id);
    let cache = { entries: 0, total_bytes: 0 };
    if (existsSync(catalogPath(dir))) {
      const db = openLibraryCatalog(dir, { readonly: true });
      try {
        if (readCatalogState(db).library_id === lib.library_id) {
          const usage = cacheStats(db);
          cache = { entries: usage.entries, total_bytes: usage.bytes };
        }
      } finally {
        db.close();
      }
    }
    emit(
      { library: lib, visibility_scope: visibilityScopeOf(lib), cache },
      [
        `Library "${lib.library_slug}" (${lib.title})`,
        `  Status: ${lib.status}, adapter=${lib.adapter_id}, visibility=${visibilityScopeOf(lib)}`,
        `  Snapshot: ${lib.active_snapshot_id ?? 'unindexed'}, epochs: access=${lib.access_epoch}, disconnect=${lib.disconnect_epoch}`,
        `  Cache: ${cache.entries} entries, ${cache.total_bytes} bytes`,
      ],
    );
    return;
  }

  if (sub === 'cite') {
    const citId = pos[0];
    if (!citId) throw new Error('Usage: gbrain library cite <citation_id> [--json]');
    const { floor } = await resolveReadEligibility({ engine });
    if (floor && !admitsTrust('external_untrusted', floor)) {
      throw opError(
        'permission_denied',
        `library_cite cannot satisfy the active trust floor (${trustLabel(floor)} or higher).`,
        'Switch trust.read_policy to label before reopening untrusted archive citations.',
        { why: 'External reference libraries are untrusted archive content (external_untrusted) and cannot be reopened under a stricter trust floor.' },
      );
    }
    const res = await reopenCitationHost(engine, {
      citationId: citId,
      caller: resolveLibraryCaller({ remote: false }),
      gbrainHome,
    });
    emit(res, [
      `${res.title} (${res.evidence_group_label}${res.doc_date ? `, ${res.doc_date}` : ''}) [verified=${res.verified}, cache=${res.from_cache}]`,
      res.excerpt,
    ]);
    return;
  }

  if (sub === 'grant') {
    const [slug, principal] = pos;
    if (!slug || !principal) throw new Error('Usage: gbrain library grant <slug> <member:...|group:...|client:...>');
    if (!VALID_PRINCIPAL_RE.test(principal)) {
      throw opError(
        'invalid_params',
        `Invalid principal "${principal}" (must be prefixed with member:, group:, or client:).`,
        'Pass a prefixed principal such as member:alice-example, group:research, or client:<id from gbrain auth list>.',
      );
    }
    const res = await grantLibraryHost(engine, slug, principal);
    emit(res, [`Granted "${principal}" access to library "${slug}" (access_epoch=${res.access_epoch}).`]);
    return;
  }

  if (sub === 'revoke') {
    const [slug, principal] = pos;
    if (!slug || !principal) throw new Error('Usage: gbrain library revoke <slug> <principal>');
    const res = await revokeLibraryHost(engine, slug, principal);
    emit(res, [`Revoked "${principal}" from library "${slug}" (access_epoch=${res.access_epoch}).`]);
    return;
  }

  if (sub === 'grants') {
    const slug = pos[0];
    if (!slug) throw new Error('Usage: gbrain library grants <slug>');
    const grants = await listLibraryGrantsHost(engine, slug);
    emit({ library_slug: slug, grants }, grants.map((g) => `${g.principal}\t${g.revoked_at ? 'revoked' : 'active'}\t${g.granted_at}`));
    return;
  }

  if (sub === 'disconnect') {
    const slug = pos[0];
    if (!slug) throw new Error('Usage: gbrain library disconnect <slug> --yes');
    if (!rest.includes('--yes')) {
      throw opError(
        'library_disconnect_confirmation',
        `Disconnecting library "${slug}" revokes all active access grants on the brain and removes local indexes/caches on this host (remote archive is never modified).`,
        'Confirm with the user that revoking all grants and removing local index and cache copies is intended before proceeding.',
      );
    }
    const res = await disconnectLibraryHost(engine, slug, { gbrainHome });
    emit(res, [`Disconnected library "${slug}" (local_files_removed=${res.local_files_removed}; remote bucket untouched).`]);
    return;
  }

  if (sub === 'cache') {
    const [action, slug] = pos;
    if (!action || !slug) throw new Error('Usage: gbrain library cache status|evict <slug>');
    if (action === 'evict') {
      const res = await evictLibraryCacheHost(engine, slug, { gbrainHome });
      emit(res, [`Evicted ${res.removed_entries} cached slice(s) (${res.freed_bytes} bytes) for "${slug}".`]);
      return;
    }
    if (action === 'status') {
      const libs = await listAllAttachedLibrariesHost(engine);
      const lib = libs.find((l) => l.library_slug === slug || l.library_id === slug);
      const dir = lib ? resolveLibraryDir(getGbrainLibrariesHome(gbrainHome), lib.library_id) : null;
      if (!lib || !dir || !existsSync(catalogPath(dir))) {
        emit({ library_slug: slug, entries: 0, total_bytes: 0, bytes: 0 }, [`Library "${slug}" has no local cache directory.`]);
        return;
      }
      const db = openLibraryCatalog(dir, { readonly: true });
      try {
        const state = readCatalogState(db);
        if (state.library_id !== lib.library_id) {
          emit({ library_slug: slug, entries: 0, total_bytes: 0, bytes: 0 }, [`Library "${slug}" has no local cache directory.`]);
          return;
        }
        const usage = cacheStats(db);
        emit(
          { library_slug: slug, entries: usage.entries, total_bytes: usage.bytes, bytes: usage.bytes },
          [`Library "${slug}" cache: ${usage.entries} entries, ${usage.bytes} bytes.`],
        );
      } finally {
        db.close();
      }
      return;
    }
    throw new Error(`Unknown cache action: ${action} (expected status or evict)`);
  }

  throw new Error(`Unknown library subcommand: ${sub}. Run gbrain library --help.`);
}
