/**
 * gbrain experience — local-only observable experience capture, lookup,
 * Capy Path B bundle export, forget/prune tombstones, and restore verification
 * (GST-5807).
 *
 * Engine-free by construction: reads/writes only under `<gbrain_home>/experience-vault/v1/`
 * and `~/.gbrain/config.json`. Never touches the brain DB or PGLite single-writer lock.
 * Capture is OFF by default (`experience.capture.enabled = false`).
 */
import { existsSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { configDir, loadConfig, loadConfigFileOnly, saveConfig, type GBrainConfig } from '../core/config.ts';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { isConsentRefusal, printConsentRefusal, requireConsent } from '../core/consent.ts';
// Note: GBRAIN_DEBUG_TRACE=1 crash traces are emitted automatically by renderCliError.
import { opError } from '../core/ops/contract.ts';
import { assertValidSourceId } from '../core/source-id.ts';
import { usageError, writeCliError } from '../cli/cli-error.ts';
import { EXPERIENCE_SUBCOMMANDS, ROUTERS, subcommandHelpRequested } from '../cli/subcommands.ts';
import { captureExperience, isExperienceCaptureEnabled } from '../core/experience/capture.ts';
import { exportCapyThreadToBundle } from '../core/experience/capy-bundle.ts';
import { findExperienceMeta, inspectExperienceVault } from '../core/experience/meta-index.ts';
import {
  applyExperiencePurge,
  experiencePurgeLedgerPath,
  readExperiencePurgeLedger,
  replayExperiencePurgeLedger,
  type ExperiencePurgeMatch,
} from '../core/experience/purge.ts';
import { TRANSCRIPT_HARD_CAP_BYTES } from '../core/transcripts/claude-code-jsonl.ts';
import { EXPERIENCE_HARNESSES, parseStrictIsoTimestamp, type ExperienceHarness } from '../core/experience/schema.ts';
import { experienceVaultRoot, listExperienceShards, loadOrCreateVaultHmacKey, localExperiencePresence, readExperienceShard, readRegularFileNoFollow, tryLstatExperience, writePrivateDurableFile } from '../core/experience/vault.ts';

function readStdinChunk(buf: Buffer): number | 'eagain' {
  try {
    return readSync(0, buf, 0, buf.length, null);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EAGAIN') return 'eagain';
    throw err;
  }
}

function readStdinBounded(maxBytes: number): string {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const n = readStdinChunk(buf);
    if (n === 'eagain') continue;
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) {
      throw opError(
        'invalid_params',
        'Experience capture --stdin input exceeds size cap (' + total + ' bytes > ' + maxBytes + ' bytes).',
        'Split or bound the transcript before piping to --stdin.',
      );
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return (chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)).toString('utf8');
}

const HARNESS_SET: ReadonlySet<string> = new Set(EXPERIENCE_HARNESSES);

export const EXPERIENCE_HELP = `Usage: gbrain experience <subcommand> [options] [--json]

Local-only observable experience capture and lookup (private vault under
~/.gbrain/experience-vault/v1/). Capture is OFF by default; nothing leaves
this machine and nothing writes to searchable brain pages.

Subcommands:
  status                     Show capture state, shard counts, quarantine count, and purge ledger health
  on                         Enable local opt-in observable experience capture in config.json
                             [--retention-days N] [--capture-prompt-summary] [--harnesses <list>]
  off                        Disable local observable experience capture (keeps existing shards)
  capture                    Capture one harness log or Capy bundle into the local vault
                             --harness <openclaw|claude-code|codex|capy|...> (--input <path> | --stdin) [--source <id>] [--repo <name>] [--dry-run]
  export-capy-bundle         Build a redacted Capy Path B experience bundle from a local export JSON file
                             --input <path> [--output <path>] [--source <id>] [--repo <name>]
  find                       Search monthly local experience metadata (.meta.json)
                             [--text <q>] [--tool <name>] [--harness <h>] [--session <hash>] [--source <id>] [--verified-only] [--limit N]
  inspect                    Read bounded events from sealed local shards (.ndjson.zst)
                             [--session <hash>] [--vault-ref <ref>] [--day YYYY-MM-DD] [--source <id>] [--refused] [--limit N]
  forget                     Tombstone and rewrite matching local shards (destructive; requires --yes or confirmation)
                             --session <hash> | --slug <slug> | --before <ISO> | --all [--source <id>] [--yes]
  prune                      Tombstone and drop events older than retention window (destructive; requires --yes)
                             [--older-than <Nd>] [--source <id>] [--yes]
  verify-restore             Verify a restored vault against an external/current purge-events.jsonl ledger
                             [--vault <dir>] [--purge-ledger <path>] [--mode verify|restore] [--acknowledge-unverified-post-backup-deletions]

Global flags:
  --json                     Print one JSON document on stdout
  --help, -h                 Show this usage
`;

export const SUBCOMMANDS = EXPERIENCE_SUBCOMMANDS;

export function printUsage(): void {
  console.log(EXPERIENCE_HELP);
}

type ExperienceSubcommand = (typeof EXPERIENCE_SUBCOMMANDS)[number];

const out = (json: boolean, doc: unknown, human: string) =>
  writeStdoutFinal(json ? `${JSON.stringify(doc, null, 2)}\n` : human);

function fail(err: unknown, extra?: Record<string, unknown>): void {
  setCliExitVerdict(writeCliError(err, 'experience', { extra }));
}

function flagValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    if (args[i] === name && args[i + 1] !== undefined) return args[i + 1];
  }
  return undefined;
}

function hasFlag(args: readonly string[], name: string): boolean {
  for (const a of args) {
    if (a === '--') break;
    if (a === name) return true;
  }
  return false;
}

function parseDurationDays(raw: string): number | null {
  const m = raw.trim().match(/^(\d+)d?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function readFilePlaneConfigOrEmpty(): GBrainConfig {
  return loadConfigFileOnly() ?? { engine: 'pglite' };
}

async function runStatus(json: boolean): Promise<void> {
  const cfg = loadConfig();
  const enabled = isExperienceCaptureEnabled(cfg);
  const home = configDir();
  const vaultRoot = experienceVaultRoot(home);
  const presence = localExperiencePresence(home);
  const ledger = readExperiencePurgeLedger(experiencePurgeLedgerPath(vaultRoot));
  let metaEnvelope: ReturnType<typeof findExperienceMeta> | null = null;
  let ledgerError: string | undefined = ledger.state === 'corrupt' ? ledger.error : undefined;
  if (existsSync(vaultRoot) && ledger.state !== 'corrupt') {
    try {
      metaEnvelope = findExperienceMeta(vaultRoot, { limit: 200 });
    } catch (err) {
      ledgerError = err instanceof Error ? err.message : String(err);
    }
  }
  const items = metaEnvelope?.data.items ?? [];
  const quarantinedEvents = items.reduce((acc, item) => acc + item.refused_count, 0);
  const doc = {
    enabled,
    default_state: 'off',
    vault_root: vaultRoot,
    shards: presence.count,
    sessions_indexed: metaEnvelope?.data.total ?? 0,
    quarantined_events: quarantinedEvents,
    retention_days: cfg?.experience?.capture?.retention_days ?? 90,
    capture_prompt_summary: cfg?.experience?.capture?.capture_prompt_summary === true,
    purge_ledger_status: ledgerError ? 'corrupt' : ledger.state,
    ...(ledgerError ? { purge_ledger_error: ledgerError } : {}),
    purge_ledger_entries: ledger.state === 'ok' ? ledger.lines.length : 0,
    deletion_watermark: ledger.state === 'ok' ? ledger.watermark : null,
    debug_trace_enabled: process.env.GBRAIN_DEBUG_TRACE === '1',
  };
  const human = [
    `Experience capture: ${enabled ? 'on' : 'off'} (default: off)`,
    `Vault: ${vaultRoot}`,
    `Shards: ${presence.count} | Sessions indexed: ${doc.sessions_indexed} | Quarantined events: ${quarantinedEvents}`,
    `Retention: ${doc.retention_days}d | Prompt summaries: ${doc.capture_prompt_summary ? 'on' : 'off'}`,
    `Purge ledger: ${doc.purge_ledger_status} (${doc.purge_ledger_entries} line(s), epoch: ${doc.deletion_watermark?.purge_epoch ?? 0})${ledgerError ? ' — ' + ledgerError : ''}`,
  ].join('\n') + '\n';
  await out(json, doc, human);
}

async function runToggle(enabled: boolean, args: string[], json: boolean): Promise<void> {
  const cfg = readFilePlaneConfigOrEmpty();
  const retentionRaw = flagValue(args, '--retention-days');
  const retentionDays = retentionRaw !== undefined ? Number(retentionRaw) : undefined;
  if (retentionRaw !== undefined && (!Number.isFinite(retentionDays) || (retentionDays ?? 0) < 1)) {
    fail(usageError('Invalid --retention-days value.', 'Pass a positive integer such as --retention-days 90.'));
    return;
  }
  const capturePromptSummary = hasFlag(args, '--capture-prompt-summary');
  const harnessesRaw = flagValue(args, '--harnesses');
  const harnesses = harnessesRaw
    ? harnessesRaw.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;
  if (harnesses) {
    for (const h of harnesses) {
      if (!HARNESS_SET.has(h)) {
        fail(usageError(`Unknown harness: ${h}`, `Use a comma-separated list from: ${EXPERIENCE_HARNESSES.join(', ')}.`));
        return;
      }
    }
  }
  const prev = cfg.experience?.capture ?? {};
  const next: GBrainConfig = {
    ...cfg,
    experience: {
      ...(cfg.experience ?? {}),
      capture: {
        ...prev,
        enabled,
        ...(retentionDays !== undefined ? { retention_days: Math.floor(retentionDays) } : {}),
        ...(enabled && capturePromptSummary ? { capture_prompt_summary: true } : {}),
        ...(harnesses ? { harnesses } : {}),
      },
    },
  };
  saveConfig(next);
  const doc = {
    ok: true,
    enabled,
    vault_root: experienceVaultRoot(configDir()),
    capture: next.experience?.capture,
  };
  const human = enabled
    ? `Experience capture enabled (local private vault at ${doc.vault_root}). Turn off any time with gbrain experience off.\n`
    : 'Experience capture disabled. Existing local shards remain until you run gbrain experience forget or prune.\n';
  await out(json, doc, human);
}

async function runCapture(args: string[], json: boolean): Promise<void> {
  const harnessRaw = flagValue(args, '--harness');
  const inputPath = flagValue(args, '--input');
  const useStdin = hasFlag(args, '--stdin');
  const sourceId = flagValue(args, '--source') ?? 'default';
  const repo = flagValue(args, '--repo');
  const dryRun = hasFlag(args, '--dry-run');
  const normalizedHarness = harnessRaw === 'capy-bundle' ? 'capy' : harnessRaw;
  if (!normalizedHarness || !HARNESS_SET.has(normalizedHarness)) {
    fail(usageError('Missing or invalid --harness.', `Pass --harness with one of: ${EXPERIENCE_HARNESSES.join(', ')}.`));
    return;
  }
  if (!inputPath && !useStdin) {
    fail(usageError('Missing --input <path> or --stdin.', 'Pass --input <path-to-session-or-bundle-file> or pipe via --stdin.'));
    return;
  }
  try {
    assertValidSourceId(sourceId);
    const rawText = useStdin && !inputPath ? readStdinBounded(TRANSCRIPT_HARD_CAP_BYTES) : undefined;
    const result = await captureExperience({
      harness: normalizedHarness as ExperienceHarness,
      ...(inputPath ? { inputPath: resolve(inputPath) } : {}),
      ...(rawText !== undefined ? { rawText } : {}),
      sourceId,
      ...(repo ? { repo } : {}),
      dryRun,
      requireOptIn: true,
    });
    if (result.quarantined.length > 0) {
      fail(
        opError(
          'experience_redaction_failed',
          `${result.quarantined.length} event(s) hit a redaction failure and were quarantined with zero raw bytes written; ${result.events_captured} healthy event(s) were captured and the cursor advanced.`,
          'Inspect quarantined event markers with gbrain experience inspect --refused --json.',
        ),
        result as unknown as Record<string, unknown>,
      );
      return;
    }
    const human = `Captured ${result.events_captured} event(s) (${result.quarantined.length} quarantined, ${result.total_redactions} redactions) into ${result.shards_written.length} shard(s).\n`;
    await out(json, result, human);
  } catch (err) {
    fail(err);
  }
}

async function runExportCapyBundle(args: string[], json: boolean): Promise<void> {
  const inputPath = flagValue(args, '--input');
  const outputPath = flagValue(args, '--output');
  const sourceId = flagValue(args, '--source') ?? 'default';
  const repo = flagValue(args, '--repo');
  if (!inputPath) {
    fail(usageError('Missing --input <path>.', 'Pass --input <path-to-capy-thread-export.json>.'));
    return;
  }
  try {
    assertValidSourceId(sourceId);
    const raw = readRegularFileNoFollow(resolve(inputPath), TRANSCRIPT_HARD_CAP_BYTES).toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    const hmacKey = await loadOrCreateVaultHmacKey(experienceVaultRoot(configDir()));
    const bundle = exportCapyThreadToBundle(parsed, {
      sourceId,
      hmacKey,
      ...(repo ? { repo } : {}),
    });
    if (outputPath) {
      const dest = resolve(outputPath);
      const destStat = tryLstatExperience(dest);
      if (destStat !== null && (destStat.isSymbolicLink() || destStat.isDirectory())) {
        throw opError('storage_not_private', 'Refusing symlinked or directory --output path: ' + dest, 'Write exported Capy bundles to a regular file path.');
      }
      await writePrivateDurableFile(dest, Buffer.from(bundle.ndjson, 'utf8'), { skipParentChmod: true });
      const doc = {
        ok: true,
        output: dest,
        header: bundle.header,
        event_count: bundle.events.length,
        quarantined_count: bundle.quarantinedCount,
        redaction_count: bundle.totalRedactions,
      };
      await out(json, doc, `Exported Capy bundle (${bundle.events.length} events, ${bundle.totalRedactions} redactions) to ${dest}.\n`);
      return;
    }
    if (json) {
      await out(true, { header: bundle.header, events: bundle.events, quarantined_count: bundle.quarantinedCount, redaction_count: bundle.totalRedactions }, bundle.ndjson);
    } else {
      await writeStdoutFinal(bundle.ndjson);
    }
  } catch (err) {
    fail(err);
  }
}

async function runFind(args: string[], json: boolean): Promise<void> {
  const sourceId = flagValue(args, '--source');
  const harnessRaw = flagValue(args, '--harness');
  const text = flagValue(args, '--text');
  const tool = flagValue(args, '--tool');
  const sessionIdHash = flagValue(args, '--session');
  const verifiedOnly = hasFlag(args, '--verified-only');
  const limitRaw = flagValue(args, '--limit');
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
  if (sourceId) {
    try { assertValidSourceId(sourceId); } catch (err) { fail(err); return; }
  }
  if (harnessRaw && !HARNESS_SET.has(harnessRaw)) {
    fail(usageError(`Unknown --harness: ${harnessRaw}`, `Use one of: ${EXPERIENCE_HARNESSES.join(', ')}.`));
    return;
  }
  if (limitRaw !== undefined && (!Number.isFinite(limit) || (limit ?? 0) < 1)) {
    fail(usageError('Invalid --limit.', 'Pass a positive integer such as --limit 20.'));
    return;
  }
  try {
    const result = findExperienceMeta(experienceVaultRoot(configDir()), {
      ...(sourceId ? { sourceId } : {}),
      ...(harnessRaw ? { harness: harnessRaw as ExperienceHarness } : {}),
      ...(text ? { text } : {}),
      ...(tool ? { tool } : {}),
      ...(sessionIdHash ? { sessionIdHash } : {}),
      ...(verifiedOnly ? { verifiedOnly: true } : {}),
      ...(limit !== undefined ? { limit: Math.floor(limit) } : {}),
    });
    const lines = result.data.items.length === 0
      ? ['No matching local experience sessions.']
      : result.data.items.map(item =>
          `${item.day}  ${item.harness.padEnd(11)}  ${item.session_id_hash.slice(0, 12)}  ${item.fail_to_pass_transition && !item.has_truncated_or_incomplete ? 'verified' : 'unverified'}  tools=[${item.tool_names.slice(0, 4).join(',')}]  ref=${item.vault_ref}`,
        );
    await out(json, result, `${lines.join('\n')}\n`);
  } catch (err) {
    fail(err);
  }
}

async function runInspect(args: string[], json: boolean): Promise<void> {
  const sourceId = flagValue(args, '--source');
  const sessionIdHash = flagValue(args, '--session');
  const vaultRef = flagValue(args, '--vault-ref');
  const day = flagValue(args, '--day');
  const refusedOnly = hasFlag(args, '--refused');
  const limitRaw = flagValue(args, '--limit');
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
  if (sourceId) {
    try { assertValidSourceId(sourceId); } catch (err) { fail(err); return; }
  }
  if (limitRaw !== undefined && (!Number.isFinite(limit) || (limit ?? 0) < 1)) {
    fail(usageError('Invalid --limit.', 'Pass a positive integer such as --limit 50.'));
    return;
  }
  try {
    const result = await inspectExperienceVault(experienceVaultRoot(configDir()), {
      ...(sourceId ? { sourceId } : {}),
      ...(sessionIdHash ? { sessionIdHash } : {}),
      ...(vaultRef ? { vaultRef } : {}),
      ...(day ? { day } : {}),
      ...(refusedOnly ? { refusedOnly: true } : {}),
      ...(limit !== undefined ? { limit: Math.floor(limit) } : {}),
    });
    const lines = result.data.events.length === 0
      ? ['No matching local experience events.']
      : result.data.events.map(ev =>
          `${ev.timestamp}  ${ev.harness.padEnd(11)}  ${ev.kind.padEnd(14)}  ${ev.session_id_hash.slice(0, 12)}  ${ev.tool_name ?? ev.gap_reason ?? ''}`,
        );
    await out(json, result, `${lines.join('\n')}\n`);
  } catch (err) {
    fail(err);
  }
}

async function runForget(args: string[], json: boolean): Promise<void> {
  const sessionIdHash = flagValue(args, '--session');
  const slug = flagValue(args, '--slug');
  const beforeTs = flagValue(args, '--before');
  const sourceId = flagValue(args, '--source') ?? 'default';
  const all = hasFlag(args, '--all');
  if (!sessionIdHash && !slug && !beforeTs && !all) {
    fail(usageError('Specify a target to forget (--session, --slug, --before, or --all).', 'Example: gbrain experience forget --session <hash> --yes'));
    return;
  }
  let normalizedBeforeTs: string | undefined;
  if (beforeTs !== undefined) {
    const parsedTs = parseStrictIsoTimestamp(beforeTs);
    if (!parsedTs) {
      fail(usageError(`Invalid --before timestamp: ${beforeTs}`, 'Pass a strict ISO-8601 UTC date or timestamp such as --before 2026-12-12T00:00:00Z.'));
      return;
    }
    normalizedBeforeTs = parsedTs;
  }
  try { assertValidSourceId(sourceId); } catch (err) { fail(err); return; }
  const targetLabel = all
    ? `ALL local observable experience shards for source ${sourceId}`
    : [sessionIdHash && `session ${sessionIdHash}`, slug && `citations for ${slug}`, beforeTs && `before ${beforeTs}`].filter(Boolean).join(', ');
  try {
    await requireConsent({
      command: 'experience forget',
      effects: ['destructive'],
      actor: 'user',
      what: `Permanently rewrite/remove matching local experience shards (${targetLabel}) and append a tombstone to experience-vault/v1/purge-events.jsonl.`,
      why: 'Local experience shards are rewritten in place and cannot be undone once purged.',
      risk: 'Removed events are gone from the local vault (and tombstoned so future restores do not resurrect them).',
      user_message: `Confirm removing ${targetLabel} from the local experience vault?`,
      argv: ['gbrain', 'experience', ...args, ...(hasFlag(args, '--yes') ? [] : ['--yes'])],
      args,
    });
  } catch (err) {
    if (isConsentRefusal(err)) {
      setCliExitVerdict(printConsentRefusal(err, { json }));
      return;
    }
    fail(err);
    return;
  }
  try {
    const vaultRoot = experienceVaultRoot(configDir());
    let allCutoffIso: string | undefined;
    const futureEventIds: string[] = [];
    if (all) {
      const nowMs = Date.now();
      allCutoffIso = new Date(nowMs + 1).toISOString();
      // Keep before_ts capped at now+1ms so one clock-skewed future-dated event (e.g., year 2099)
      // never blocks future capture; purge any future-dated events explicitly by event_id.
      const slackDay = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const corruptFutureShards: string[] = [];
      const shards = await listExperienceShards(vaultRoot, { sourceId });
      for (const s of shards) {
        try {
          const evs = await readExperienceShard(vaultRoot, s.key);
          for (const ev of evs) {
            const t = Date.parse(ev.timestamp);
            if (Number.isFinite(t) && t > nowMs) futureEventIds.push(ev.event_id);
          }
        } catch { // silent-read-ok: shards within before_ts slack fail closed in applyExperiencePurge; future-dated corrupt shards recorded below
          if (s.day > slackDay) corruptFutureShards.push(s.key);
        }
      }
      if (corruptFutureShards.length > 0) {
        throw opError(
          'experience_shard_corrupt',
          'Refusing forget --all fail-closed: ' + corruptFutureShards.length + ' future-dated shard(s) unreadable (' + corruptFutureShards.sort().join(', ') + ').',
          'Repair or inspect corrupt shards before completing forget --all.',
        );
      }
    }
    const match: ExperiencePurgeMatch = {
      source_id: sourceId,
      ...(sessionIdHash ? { session_id_hash: sessionIdHash } : {}),
      ...(slug ? { citation_slug: slug } : {}),
      ...(normalizedBeforeTs ? { before_ts: normalizedBeforeTs } : {}),
      ...(allCutoffIso ? { before_ts: allCutoffIso } : {}),
    };
    let result = await applyExperiencePurge(vaultRoot, match);
    if (futureEventIds.length > 0) {
      const futureRes = await applyExperiencePurge(vaultRoot, { source_id: sourceId, event_ids: [...new Set(futureEventIds)] });
      result = {
        ...futureRes,
        events_removed: result.events_removed + futureRes.events_removed,
        shards_deleted: result.shards_deleted + futureRes.shards_deleted,
        shards_rewritten: result.shards_rewritten + futureRes.shards_rewritten,
      };
    }
    const human = `Tombstone ${result.request_id} (epoch ${result.purge_epoch}): removed ${result.events_removed} event(s), rewrote ${result.shards_rewritten} shard(s), deleted ${result.shards_deleted} empty shard(s).\n`;
    await out(json, result, human);
  } catch (err) {
    fail(err);
  }
}

async function runPrune(args: string[], json: boolean): Promise<void> {
  const cfg = loadConfig();
  const defaultDays = cfg?.experience?.capture?.retention_days ?? 90;
  const olderRaw = flagValue(args, '--older-than');
  const days = olderRaw !== undefined ? parseDurationDays(olderRaw) : defaultDays;
  const sourceId = flagValue(args, '--source') ?? 'default';
  if (days === null) {
    fail(usageError(`Invalid --older-than value: ${olderRaw}`, 'Pass a day count such as --older-than 90d.'));
    return;
  }
  try { assertValidSourceId(sourceId); } catch (err) { fail(err); return; }
  try {
    await requireConsent({
      command: 'experience prune',
      effects: ['destructive'],
      actor: 'user',
      what: `Delete local experience events older than ${days} day(s) for source ${sourceId} and append a tombstone to experience-vault/v1/purge-events.jsonl.`,
      why: 'Pruned local experience events are permanently removed from disk.',
      risk: 'Events older than the retention cutoff will be deleted from the local vault.',
      user_message: `Confirm pruning local experience events older than ${days} day(s)?`,
      argv: ['gbrain', 'experience', ...args, ...(hasFlag(args, '--yes') ? [] : ['--yes'])],
      args,
    });
  } catch (err) {
    if (isConsentRefusal(err)) {
      setCliExitVerdict(printConsentRefusal(err, { json }));
      return;
    }
    fail(err);
    return;
  }
  try {
    const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
    const result = await applyExperiencePurge(experienceVaultRoot(configDir()), {
      source_id: sourceId,
      before_ts: cutoffIso,
    });
    const human = `Pruned events before ${cutoffIso}: removed ${result.events_removed} event(s), deleted ${result.shards_deleted} shard(s).\n`;
    await out(json, { ...result, cutoff_ts: cutoffIso }, human);
  } catch (err) {
    fail(err);
  }
}

async function runVerifyRestore(args: string[], json: boolean): Promise<void> {
  const vaultPath = flagValue(args, '--vault') ? resolve(flagValue(args, '--vault')!) : experienceVaultRoot(configDir());
  const externalLedgerPath = flagValue(args, '--purge-ledger') ? resolve(flagValue(args, '--purge-ledger')!) : undefined;
  const modeRaw = flagValue(args, '--mode') ?? 'verify';
  if (modeRaw !== 'verify' && modeRaw !== 'restore') {
    fail(usageError(`Invalid --mode: ${modeRaw}`, 'Use --mode verify or --mode restore.'));
    return;
  }
  const ackUnverified = hasFlag(args, '--acknowledge-unverified-post-backup-deletions');
  try {
    const result = await replayExperiencePurgeLedger({
      restoredVaultRoot: vaultPath,
      ...(externalLedgerPath ? { mirrorPath: externalLedgerPath } : {}),
      mode: modeRaw,
      acknowledgeMissingMirror: ackUnverified,
    });
    if (!result.ok) {
      const code = result.code ?? 'experience_purge_mirror_unavailable';
      fail(
        opError(
          code,
          result.warning ?? 'Experience purge mirror verification failed closed.',
          code === 'experience_purge_mirror_corrupt'
            ? 'Replace the corrupt purge-events.jsonl with a verified copy before exposing restored shards.'
            : 'Supply the current purge-events.jsonl with --purge-ledger <path>, or use --mode restore --acknowledge-unverified-post-backup-deletions if total device loss destroyed post-backup tombstones.',
        ),
        result as unknown as Record<string, unknown>,
      );
      return;
    }
    const human = `Restore ${modeRaw} ok (deletions_after=${result.deletions_after}, post_snapshot_deletions_applied=${result.post_snapshot_deletions_applied}): replayed ${result.replayed_requests} tombstone(s), removed ${result.events_removed} event(s).\n`;
    await out(json, result, human);
  } catch (err) {
    fail(err);
  }
}

export async function runExperience(args: string[]): Promise<void> {
  const json = hasFlag(args, '--json');
  if (subcommandHelpRequested(args, ROUTERS.experience) || args.length === 0) {
    await writeStdoutFinal(EXPERIENCE_HELP);
    return;
  }
  const sub = args[0] as ExperienceSubcommand;
  const rest = args.slice(1);
  switch (sub) {
    case 'status': return runStatus(json);
    case 'on': return runToggle(true, rest, json);
    case 'off': return runToggle(false, rest, json);
    case 'capture': return runCapture(rest, json);
    case 'export-capy-bundle': return runExportCapyBundle(rest, json);
    case 'find': return runFind(rest, json);
    case 'inspect': return runInspect(rest, json);
    case 'forget': return runForget(rest, json);
    case 'prune': return runPrune(rest, json);
    case 'verify-restore': return runVerifyRestore(rest, json);
    default:
      fail(usageError(`Unknown experience subcommand: ${String(sub)}`, `Use one of: ${EXPERIENCE_SUBCOMMANDS.join(', ')}.`));
  }
}
