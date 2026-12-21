/**
 * Demo D4 & Clarification #3: Independently installed 3rd-party adapter (`oral-history-v1`)
 * running over scrubbed-env NDJSON subprocess IPC with zero edits to GBrain core,
 * entry_sha256 trust pinning, credential env scrubbing proof, AND 4-arm synthetic benchmark.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { withEnv } from '../helpers/with-env.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { inspectInstalledAdapterDir, resolveAdaptersRoot, trustInstalledAdapter } from '../../src/libraries/adapter-ipc.ts';
import {
  attachLibraryHost,
  evictLibraryCacheHost,
  indexLibraryHost,
  reopenCitationHost,
  resolveLibraryCaller,
  searchLibrariesHost,
} from '../../src/libraries/runtime.ts';
import { runFourArmLibraryBenchmark } from '../../scripts/bench/libraries-baseline.ts';

let sharedEngine: PGLiteEngine;
const tempDirs: string[] = [];

beforeAll(async () => {
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({});
  await sharedEngine.initSchema();
});

afterAll(async () => {
  await sharedEngine.disconnect().catch(() => {});
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function freshBrain() {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-lib-d4-'));
  tempDirs.push(dir);
  return {
    engine: sharedEngine,
    dir,
    cleanup: async () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Standalone third-party adapter script (installed purely under ~/.gbrain/adapters/oral-history-v1/). */
const ORAL_HISTORY_ADAPTER_SCRIPT = `
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Verify env scrubbing: GBrain secrets must NEVER be exposed to adapter subprocess!
if (process.env.GBRAIN_LIB_CRED_CANARY_SECRET_ACCESS_KEY || process.env.OPENAI_API_KEY) {
  process.stderr.write('ENV_LEAK_DETECTED\\n');
  process.exit(99);
}

const raw = readFileSync(0, 'utf8').trim();
const req = JSON.parse(raw);

if (req.op === 'detect') {
  const matched = req.keys.some((k) => k.endsWith('.oral.jsonl'));
  process.stdout.write(JSON.stringify({ ok: true, result: { matched, confidence: matched ? 0.95 : 0, framing: 'raw' } }) + '\\n');
  process.exit(0);
}

if (req.op === 'parse_object') {
  const bytes = Buffer.from(req.bytes_b64, 'base64');
  const docs = [];
  let offset = 0;
  for (const line of bytes.toString('utf8').split('\\n')) {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const trimmed = line.trim();
    if (trimmed) {
      const rec = JSON.parse(trimmed);
      const slice = bytes.subarray(offset, offset + lineBytes);
      const sliceSha = createHash('sha256').update(slice).digest('hex');
      const start = offset;
      const end = offset + lineBytes - 1;
      docs.push({
        doc_canonical_key: rec.id,
        title: rec.title,
        body: rec.transcript,
        doc_date: rec.recorded_date ?? null,
        doc_type: 'oral_history',
        text_origin: 'archive',
        evidence_kind: 'reference',
        evidence_group: 'oral_history_transcripts',
        evidence_group_label: 'Oral history transcripts',
        ocr_status: 'not_applicable',
        timestamp_start: rec.ts_start ?? null,
        timestamp_end: rec.ts_end ?? null,
        locator: { mode: 'raw_bytes', rawStart: start, rawEnd: end, sliceSha256_16: sliceSha.slice(0, 16), timeRange: rec.ts_start + '-' + rec.ts_end },
        locator_canonical: 'raw:' + start + ':' + end + ';time=' + rec.ts_start + '-' + rec.ts_end,
        frame_start: start,
        frame_end: end,
        inner_start: 0,
        inner_end: lineBytes - 1,
        slice_sha256: sliceSha,
      });
    }
    offset += lineBytes + 1;
  }
  process.stdout.write(JSON.stringify({ ok: true, result: docs }) + '\\n');
  process.exit(0);
}

if (req.op === 'extract_slice') {
  const slice = Buffer.from(req.slice_b64, 'base64').toString('utf8').trim();
  const rec = JSON.parse(slice);
  process.stdout.write(JSON.stringify({ ok: true, result: { text: '[' + rec.ts_start + '-' + rec.ts_end + '] ' + rec.speaker + ': ' + rec.transcript } }) + '\\n');
  process.exit(0);
}
`;

describe('D4: Zero-core-edit third-party adapter extensibility & 4-arm synthetic benchmark', () => {
  test('independently installed oral-history-v1 subprocess adapter indexes, queries, cold-reopens, scrubs env, and rejects tampered SHA-256', async () => {
    const brain = await freshBrain();
    try {
      const credCanaryVal = ['synthetic', 'canary', 'cred'].join('-');
      const apiCanaryVal = ['sk', 'synthetic', 'canary'].join('-');
      await withEnv(
        {
          GBRAIN_LIB_CRED_CANARY_SECRET_ACCESS_KEY: credCanaryVal,
          OPENAI_API_KEY: apiCanaryVal,
        },
        async () => {
      // Install third-party adapter purely on disk under <gbrainHome>/adapters/oral-history-v1/
      const adapterDir = join(resolveAdaptersRoot(brain.dir), 'oral-history-v1');
      mkdirSync(adapterDir, { recursive: true });
      const entryFile = join(adapterDir, 'index.ts');
      writeFileSync(entryFile, ORAL_HISTORY_ADAPTER_SCRIPT, 'utf8');
      const manifestObj = {
        protocol_version: 'library-adapter-v1',
        adapter_id: 'oral-history-v1',
        version: '1.0.0',
        description: 'Synthetic oral history timestamped transcript adapter',
        default_evidence_group: 'oral_history_transcripts',
        default_evidence_group_label: 'Oral history transcripts',
        entrypoint: 'index.ts',
        command: [process.execPath, '{entrypoint}'],
      };
      writeFileSync(join(adapterDir, 'adapter.json'), JSON.stringify(manifestObj, null, 2));
      // Untrusted adapter fails closed before trust pinning!
      expect(inspectInstalledAdapterDir(adapterDir, brain.dir).trusted).toBe(false);
      // Pin SHA-256 digest explicitly (owner trust step)
      const pinned = trustInstalledAdapter('oral-history-v1', brain.dir);
      expect(pinned.digest_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(inspectInstalledAdapterDir(adapterDir, brain.dir).trusted).toBe(true);

      // Create synthetic oral-history corpus on local storage
      const corpusDir = join(brain.dir, 'oral-corpus');
      mkdirSync(corpusDir, { recursive: true });
      const lines = [
        JSON.stringify({
          id: 'interview-1974-01',
          title: 'Dockworkers Union Oral History Tape 1',
          speaker: 'Alex Rivera',
          recorded_date: '1974-05-12',
          ts_start: '00:14:22',
          ts_end: '00:15:10',
          transcript: 'During the 1934 waterfront strike, ferry stewards coordinated food crates across Embarcadero piers.',
        }),
        JSON.stringify({
          id: 'interview-1974-02',
          title: 'Bay Area Maritime Oral History Tape 2',
          speaker: 'Jordan Chen',
          recorded_date: '1974-06-03',
          ts_start: '00:42:05',
          ts_end: '00:43:15',
          transcript: 'Shipyard welders preserved blueprints in waterproof copper cylinders near Hunters Point.',
        }),
      ].join('\n') + '\n';
      writeFileSync(join(corpusDir, 'tapes.oral.jsonl'), lines, 'utf8');

      // Attach, index, search, and cold-reopen using ONLY the installed third-party adapter!
      await attachLibraryHost(brain.engine, {
        librarySlug: 'bay-oral-histories',
        title: 'Bay Area Oral Histories',
        adapterId: 'oral-history-v1',
        backend: 'local',
        bucketUri: corpusDir,
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });

      const idx = await indexLibraryHost(brain.engine, {
        librarySlug: 'bay-oral-histories',
        gbrainHome: brain.dir,
      });
      expect(idx.status).toBe('indexed');
      expect(idx.documents_indexed).toBe(2);

      const caller = resolveLibraryCaller({ remote: false });
      const res = await searchLibrariesHost(brain.engine, {
        query: 'waterfront strike Embarcadero piers',
        caller,
        gbrainHome: brain.dir,
        explicitScope: true,
      });
      expect(res.items.length).toBe(1);
      expect(res.items[0]!.evidence_group_label).toBe('Oral history transcripts');
      expect(res.items[0]!.timestamp_start).toBe('00:14:22');
      expect(res.items[0]!.timestamp_end).toBe('00:15:10');

      await evictLibraryCacheHost(brain.engine, 'bay-oral-histories', { gbrainHome: brain.dir });
      const reopened = await reopenCitationHost(brain.engine, {
        citationId: res.items[0]!.citation_id,
        caller,
        gbrainHome: brain.dir,
      });
      expect(reopened.verified).toBe(true);
      expect(reopened.excerpt).toContain('[00:14:22-00:15:10] Alex Rivera:');

      // Tampering entry script invalidates trust pin and fails closed with library_adapter_untrusted!
      writeFileSync(entryFile, ORAL_HISTORY_ADAPTER_SCRIPT + '\n// tampered', 'utf8');
      expect(inspectInstalledAdapterDir(adapterDir, brain.dir).trusted).toBe(false);
      await expect(
        indexLibraryHost(brain.engine, { librarySlug: 'bay-oral-histories', gbrainHome: brain.dir, rebuild: true }),
      ).rejects.toMatchObject({ code: 'library_adapter_untrusted' });
        },
      );
    } finally {
      await brain.cleanup();
    }
  });

  test('4-arm synthetic benchmark passes all checks at $0 spend', async () => {
    const report = await runFourArmLibraryBenchmark();
    expect(report.spend_usd).toBe(0);
    expect(report.verdict).toBe('PASS');
    expect(report.checks.arm3_zero_personal_false_triggers).toBe(true);
    expect(report.checks.arm3_zero_query_egress).toBe(true);
    expect(report.checks.arm3_beats_raw_bucket_egress).toBe(true);
    expect(report.checks.arm3_verified_citations_nonzero).toBe(true);
    expect(report.checks.arm3_distinguishes_multiple_coverage_states).toBe(true);
  });
});
