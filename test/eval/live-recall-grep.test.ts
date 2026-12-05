/**
 * Live recall phase 2 read-only grep+read baseline arm (GST-4552), keyless.
 *
 * Verifies:
 *  (a) Read-only Postgres/PGLite SQL visibility filter (private, soft-deleted, other-source,
 *      privacy-alias, readable_by, pinned_question pages and private facts/takes fences never exported).
 *  (b) R60 signed-URL stripping before any Markdown byte touches disk.
 *  (c) Symlink, path-traversal, glob-traversal and shell/flag-injection refusal on grep, read_file and list_files.
 *  (d) Export byte cap, 80% disk usage cap, 0700/0600 permissions, --dry-run-export, and verified deletion on
 *      normal exit, error/abort, and SIGTERM signal trap.
 *  (e) End-to-end tool loop against a keyless mock model server + synthetic Markdown directory + full
 *      fixture runTaskSet + redactTaskScorecard / redactTaskMarkdown leak verification.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, installPaidRequestGuard } from '../../eval/runner/budget-ledger.ts';
import { resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { LiveRecallAbort, checkSchema, installGuards, verifyReadOnly, type GuardCounters } from '../../eval/runner/live-recall/brain.ts';
import {
  ConfinedPathError,
  GREP_PROMPT,
  GrepArm,
  compileGlobMatcher,
  indexConfinedFiles,
  listConfinedFiles,
  readConfinedFile,
  readExportedPage,
  resolveConfinedPath,
  resolveRipgrepBin,
  runConfinedRipgrep,
} from '../../eval/runner/live-recall/grep-arm.ts';
import {
  EXPORT_DIGEST_VERSION_PREFIX,
  REDACTED_SIGNED_URL,
  assertDiskUsageWithinCap,
  computeExportDigest,
  createConfinedExportDir,
  deleteAndVerifyExportDir,
  exportRemoteAccessiblePages,
  openExportedBrain,
  slugToRelativeMdPath,
  stripSignedUrls,
  type DiskSpaceInfo,
} from '../../eval/runner/live-recall/grep-export.ts';
import { PUBLIC_NOTE, redactTaskMarkdown, redactTaskScorecard } from '../../eval/runner/live-recall/redact-scorecard.ts';
import { buildFixtureBrain } from '../../eval/runner/live-recall/run.ts';
import {
  PROMPTS,
  judgeEpisode,
  runEpisode,
  type EpisodeContext,
  type Task,
} from '../../eval/runner/live-recall/task-arms.ts';
import { JUDGE_SYSTEM, LABELLERS, judgeFor } from '../../eval/runner/live-recall/task-judge.ts';
import { judgeCheck, renderTaskMarkdown, validateTaskScorecard } from '../../eval/runner/live-recall/task-scorecard.ts';
import {
  FIXTURE_TASKS,
  PHASE2_PAGES,
  acquireRunDirLock,
  estimateCost,
  freezeSummary,
  loadRecords,
  main as tasksMain,
  parseTasks,
  paths as taskPaths,
  reconcileTrackedExportDirs,
  runJudgeCheck,
  runTaskSet,
  spread,
  type Paid,
} from '../../eval/runner/live-recall/tasks.ts';

const gut = resolveGbrainUnderTest(null);
const fixtureText = readFileSync(FIXTURE_TASKS, 'utf8');
const fixtureTasks = parseTasks(fixtureText).map(t => t.task);
const PRIVATE_SLUG = 'notes/board-compensation';

type Wire = 'anthropic' | 'openai' | 'particle';

function conversation(wire: Wire, body: any) {
  if (wire === 'anthropic') {
    const system = Array.isArray(body.system) ? body.system.map((s: any) => s.text).join('') : String(body.system ?? '');
    const msgs = (body.messages ?? []) as any[];
    const first = msgs[0]?.content;
    const user = Array.isArray(first) ? String(first[0]?.text ?? '') : String(first ?? '');
    const results = msgs.flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type === 'tool_result').length;
    return { system, user, results };
  }
  if (wire === 'openai') {
    const input = (body.input ?? []) as any[];
    const results = input.filter((i: any) => i.type === 'function_call_output').length;
    return { system: String(body.instructions ?? ''), user: String(input[0]?.content ?? ''), results };
  }
  const msgs = (body.messages ?? []) as any[];
  return {
    system: String(msgs.find((m: any) => m.role === 'system')?.content ?? ''),
    user: String(msgs.find((m: any) => m.role === 'user')?.content ?? ''),
    results: msgs.filter((m: any) => m.role === 'tool').length,
  };
}

function wireReply(wire: Wire, model: string, call: { name: string; args: Record<string, unknown> }, step: number) {
  const args = JSON.stringify(call.args);
  if (wire === 'anthropic') {
    return {
      id: 'msg_' + step,
      type: 'message',
      role: 'assistant',
      model,
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_' + step, name: call.name, input: call.args }],
      usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
  }
  if (wire === 'openai') {
    return {
      id: 'resp_' + step,
      object: 'response',
      model,
      status: 'completed',
      output: [
        { type: 'reasoning', id: 'rs_' + step, encrypted_content: 'opaque', summary: [] },
        { type: 'function_call', id: 'fc_' + step, call_id: 'call_' + step, name: call.name, arguments: args },
      ],
      usage: { input_tokens: 120, output_tokens: 40, input_tokens_details: { cached_tokens: 0 } },
    };
  }
  return {
    id: 'chatcmpl-' + step,
    object: 'chat.completion',
    model: 'particle-ai/particle-1',
    service_tier: 'default',
    system_fingerprint: 'fp_x',
    metadata: { weight_version: 'default' },
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_' + step, type: 'function', function: { name: call.name, arguments: args } }],
      },
    }],
    usage: { prompt_tokens: 120, completion_tokens: 40 },
  };
}

function scriptedGrepProviders(tasks: Task[], opts: { includeMdSuffix?: boolean } = {}) {
  const sent: Array<{ wire: Wire; url: string; body: any }> = [];
  const findTask = (user: string) => tasks.find(t => user.includes(t.forms.paraphrase) || user.includes(t.forms.exact))!;

  const nextCall = (c: ReturnType<typeof conversation>) => {
    if (c.system === JUDGE_SYSTEM) {
      const task = findTask(c.user);
      const pages = [...c.user.matchAll(/Page \[([^\]]+)\]:\n<<<QUOTED\n([\s\S]*?)\nQUOTED>>>/g)].map(m => ({ slug: m[1]!, found: m[2] !== '(page not found)' }));
      return {
        name: 'submit_answer',
        args: {
          facts: task.gold_answer.required_facts.map(f => ({ id: f.id, verdict: 'present' })),
          abstained: false,
          citations: pages.map(p => ({ slug: p.slug, verdict: p.found ? 'supported' : 'not_a_page' })),
        },
      };
    }
    const task = findTask(c.user);
    const gold = task.gold_pages[0]!;
    if (c.system === GREP_PROMPT) {
      if (c.results === 0) return { name: 'list_files', args: { path: '.', limit: 50 } };
      if (c.results === 1) return { name: 'grep', args: { pattern: gold.split('/').at(-1)!.split('-').at(-1)!, path: '.', max_matches: 20 } };
      if (c.results === 2) return { name: 'read_file', args: { path: gold + '.md', offset: 1, limit: 100 } };
      const citeRef = opts.includeMdSuffix ? gold + '.md' : gold;
      return { name: 'submit_answer', args: { answer: task.gold_answer.text + ' [' + citeRef + ']', sources: [citeRef] } };
    }
    if (c.system === PROMPTS.B) {
      if (c.results === 0) return { name: 'query', args: { query: c.user } };
      if (c.results === 1) return { name: 'get_page', args: { slug: gold } };
      return { name: 'submit_answer', args: { answer: task.gold_answer.text + ' [' + gold + ']', sources: [gold] } };
    }
    return { name: 'submit_answer', args: { answer: task.gold_answer.text, sources: [] } };
  };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    const wire: Wire = url.includes('anthropic.com') ? 'anthropic' : url.includes('openai.com') ? 'openai' : 'particle';
    sent.push({ wire, url, body });
    const conv = conversation(wire, body);
    const model = String(body.model ?? 'claude-opus-5-5');
    return Response.json(wireReply(wire, model, nextCall(conv), sent.length));
  }) as unknown as typeof fetch;

  return { fetchImpl, sent };
}

function scriptedPaid(dir: string, fetchImpl: typeof fetch, capUsd: number): Paid {
  const ledgerPath = join(dir, 'ledger.sqlite');
  const run = BudgetRun.open({ runner: 'live-recall-grep-test', budgetUsd: capUsd, ledgerPath, programCapUsd: 100 });
  return { run, guard: installPaidRequestGuard(run, { fetchImpl }), runner: 'live-recall-grep-test', capUsd, ledgerPath };
}

async function abortCode(fn: () => Promise<unknown> | unknown): Promise<string> {
  try {
    await fn();
    return 'none';
  } catch (e) {
    return e instanceof LiveRecallAbort ? e.code : String(e);
  }
}

const savedKeys: Record<string, string | undefined> = {};
const KEY_NAMES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY'];

beforeAll(() => {
  for (const k of KEY_NAMES) {
    savedKeys[k] = process.env[k];
    process.env[k] = 'scripted-keyless';
  }
});

afterAll(() => {
  for (const k of KEY_NAMES) {
    if (savedKeys[k] === undefined) delete process.env[k];
    else process.env[k] = savedKeys[k];
  }
});

// ─── (b) R60 signed-URL hygiene ───────────────────────────────────────────────────────────────────────────────────

describe('R60 signed-URL hygiene (stripSignedUrls)', () => {
  test('strips S3/R2, GCS, Supabase, Azure SAS, CloudFront, Discord, HTML-escaped and token-bearing signed URLs while preserving normal links', () => {
    const samples = [
      'AWS SigV4: https://my-bucket.s3.us-west-2.amazonaws.com/docs/a.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE&X-Amz-Date=20261201T000000Z&X-Amz-Expires=3600&X-Amz-Signature=deadbeef1234567890',
      'R2 link: [chart](https://acct.r2.cloudflarestorage.com/uploads/pic(1).png?X-Amz-Signature=r2sig9999&X-Amz-Expires=900)',
      'AWS SigV2: https://s3.amazonaws.com/b/f.pdf?AWSAccessKeyId=AKIAOLD&Expires=999999999&Signature=sigv2secret%3D',
      'GCS V4: https://storage.googleapis.com/b/o.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=gcssig8888',
      'Supabase full: https://xyzproject.supabase.co/storage/v1/object/sign/attachments/img.jpg?token=eyJhbGciOiJIUzI1NiJ9.secretpayload.sig',
      'Supabase render: https://xyzproject.supabase.co/storage/v1/render/image/sign/bucket/a.png?token=tok123&width=800',
      'Supabase relative: /storage/v1/object/sign/bucket/rel.png?token=reltok456',
      'Azure SAS: https://acct.blob.core.windows.net/c/f.png?sv=2022-11-02&se=2026-12-02&sp=r&sig=azuresassecret%2B123',
      'CloudFront: https://d111111abcdef8.cloudfront.net/private.mp4?Expires=999999999&Signature=cfsig777&Key-Pair-Id=APKAI123',
      'Discord CDN: https://cdn.discordapp.com/attachments/1/2/pic.png?ex=674d1234&is=674bc0b4&hm=discordhmac999',
      'HTML escaped: https://s3.amazonaws.com/b/x.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&amp;X-Amz-Signature=escapedsig555',
      'Userinfo cred: ' + 'https://alice:' + 'supersecretpass' + '@host.example.test/report.pdf',
      'Generic token: https://files.example.com/dl/1?token=opaque_secret_tok_77',
      'Normal GitHub: https://github.com/garrytan/gbrain/pull/10721?tab=files',
      'Normal docs: [guide](https://docs.example.com/search?q=memory&page=2) and https://youtu.be/abc123?t=45.',
    ].join('\n');

    const { text, redactedCount } = stripSignedUrls(samples);
    expect(redactedCount).toBe(13);

    const forbiddenNeedles = [
      'deadbeef1234567890',
      'AKIAEXAMPLE',
      'r2sig9999',
      'sigv2secret',
      'gcssig8888',
      'secretpayload',
      'tok123',
      'reltok456',
      'azuresassecret',
      'cfsig777',
      'discordhmac999',
      'escapedsig555',
      'supersecretpass',
      'opaque_secret_tok_77',
      'X-Amz-Signature',
      'X-Goog-Signature',
      '/storage/v1/object/sign/',
    ];
    for (const needle of forbiddenNeedles) {
      expect(text).not.toContain(needle);
    }

    // Markdown link structure preserved around redacted target.
    expect(text).toContain('[chart](' + REDACTED_SIGNED_URL + ')');
    // Ordinary non-signed URLs remain untouched.
    expect(text).toContain('https://github.com/garrytan/gbrain/pull/10721?tab=files');
    expect(text).toContain('[guide](https://docs.example.com/search?q=memory&page=2)');
    expect(text).toContain('https://youtu.be/abc123?t=45.');
  });
});

// ─── (a) Visibility filter & (d) Read-only export + caps + perms + cleanup ────────────────────────────────────────

describe('read-only SQL export, visibility filter, caps, perms and cleanup (keyless)', () => {
  test('exports only remote-accessible default pages, strips private/deleted/other-source/alias/readable_by pages, fences, and signed URLs', async () => {
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-vis-'));
    try {
      // Seed additional edge-case pages BEFORE enabling read-only mode on this synthetic fixture brain.
      await brain.engine.executeRaw('SET default_transaction_read_only = off');
      await brain.engine.executeRaw("INSERT INTO sources (id, name) VALUES ('other_src', 'Other') ON CONFLICT DO NOTHING");

      // 1. Soft-deleted public page (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, deleted_at) VALUES ('default', 'notes/soft-deleted-page', 'note', 'Deleted', 'DELETED_SECRET_CANARY_1', '', '{}'::jsonb, now())",
      );
      // 2. Other-source public page (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('other_src', 'notes/other-source-page', 'note', 'Other Source', 'OTHER_SOURCE_CANARY_2', '', '{}'::jsonb)",
      );
      // 3. Privacy alias page (access: private) (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/alias-private-page', 'note', 'Alias Private', 'ALIAS_PRIVATE_CANARY_3', '', $1::jsonb)",
        [JSON.stringify({ access: 'private' })],
      );
      // 4. Restricted readable_by page (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/restricted-readers-page', 'note', 'Restricted', 'READERS_ONLY_CANARY_4', '', $1::jsonb)",
        [JSON.stringify({ readable_by: ['member:alice'] })],
      );
      // 5. Pinned question page (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/pinned-q-page', 'note', 'Pinned Q', 'PINNED_Q_CANARY_5', '', $1::jsonb)",
        [JSON.stringify({ pinned_question: true })],
      );
      // 6. Public page containing signed URLs + private facts/takes fences (MUST export, with signed URLs & private fences stripped)
      const bodyWithSignedAndFences = [
        'Public fact visible to remote callers.',
        'Signed attachment: https://demo.supabase.co/storage/v1/object/sign/files/a.png?token=eyJSECRET_EXPORT_TOK_999',
        'S3 link: https://bkt.s3.amazonaws.com/x.pdf?X-Amz-Signature=EXPORT_S3_SIG_888&X-Amz-Expires=60',
        'Safe link: https://example.com/public-doc',
        '<!--- gbrain:takes:begin -->',
        'PRIVATE_TAKE_FENCE_CANARY_6',
        '<!--- gbrain:takes:end -->',
        '',
        '## Facts',
        '',
        '<!--- gbrain:facts:begin -->',
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
        '| 1 | VISIBLE_WORLD_FACT_OK | fact | 1.0 | world | high | 2026-01-01 | | notes | |',
        '| 2 | PRIVATE_FACT_ROW_CANARY | fact | 1.0 | private | high | 2026-01-01 | | notes | |',
        '| 3 | PURGED_WORLD_FACT_CANARY | fact | 1.0 | world | high | 2026-01-01 | | notes | |',
        '| 4 | NARROWED_WORLD_FACT_CANARY | fact | 1.0 | world | high | 2026-01-01 | | notes | |',
        '<!--- gbrain:facts:end -->',
      ].join('\n');
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/signed-url-fixture', 'note', 'Signed URL Fixture', $1, $2, $3::jsonb)",
        [
          bodyWithSignedAndFences,
          'Timeline signed link: https://storage.googleapis.com/b/t.png?X-Goog-Signature=EXPORT_GCS_SIG_777',
          JSON.stringify({ source_url: 'https://bkt.r2.cloudflarestorage.com/fm.png?X-Amz-Signature=FM_R2_SIG_666' }),
        ],
      );
      await brain.engine.executeRaw(
        "INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'notes/signed-url-fixture', gbrain_fact_fingerprint('PURGED_WORLD_FACT_CANARY'))",
      );
      await brain.engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num) VALUES ('default', 'notes/signed-url-fixture', 'NARROWED_WORLD_FACT_CANARY', 'fact', 'private', 'notes', 'notes/signed-url-fixture', 4)",
      );

      // Turn read-only back ON and install phase 1/2 SQL guards.
      await brain.engine.executeRaw('SET default_transaction_read_only = on');
      const counters: GuardCounters = { refusals: {} };
      installGuards(brain.engine, counters);
      await verifyReadOnly(brain.engine);

      // Dry-run first: writes ZERO files into workRoot.
      const dryStats = await exportRemoteAccessiblePages({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        dryRun: true,
        diskUsagePct: () => 40,
      });
      expect(readdirSync(workRoot)).toEqual([]);
      expect(dryStats.dry_run).toBe(true);
      expect(dryStats.export_file_count).toBe(31); // 30 fixture public pages + 1 signed-url-fixture
      expect(dryStats.redacted_url_count).toBe(4);
      expect(dryStats.within_export_cap).toBe(true);
      expect(dryStats.within_disk_cap).toBe(true);

      // Real export into confined 0700 temp dir.
      const handle = await openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        diskUsagePct: () => 40,
      });
      try {
        // Mode 0700 on export root dir.
        expect(lstatSync(handle.dir).mode & 0o777).toBe(0o700);
        // Deterministic match with dry-run stats.
        expect(handle.stats.export_file_count).toBe(dryStats.export_file_count);
        expect(handle.stats.export_bytes).toBe(dryStats.export_bytes);
        expect(handle.stats.export_sha256).toBe(dryStats.export_sha256);
        expect(handle.stats.redacted_url_count).toBe(4);
        expect(counters.refusals).toEqual({});

        // Excluded/private pages MUST NOT exist on disk.
        for (const hiddenSlug of [
          PRIVATE_SLUG,
          'notes/soft-deleted-page',
          'notes/other-source-page',
          'notes/alias-private-page',
          'notes/restricted-readers-page',
          'notes/pinned-q-page',
        ]) {
          expect(existsSync(join(handle.dir, hiddenSlug + '.md'))).toBe(false);
        }

        // Exported file perms are 0600 and subdirs are 0700.
        const exportedPath = join(handle.dir, 'notes/signed-url-fixture.md');
        expect(existsSync(exportedPath)).toBe(true);
        expect(lstatSync(join(handle.dir, 'notes')).mode & 0o777).toBe(0o700);
        expect(lstatSync(exportedPath).mode & 0o777).toBe(0o600);

        const content = readFileSync(exportedPath, 'utf8');
        expect(content).toContain('Public fact visible to remote callers.');
        expect(content).toContain('VISIBLE_WORLD_FACT_OK');
        expect(content).toContain('https://example.com/public-doc');
        expect(content).toContain(REDACTED_SIGNED_URL);
        for (const leaked of [
          'eyJSECRET_EXPORT_TOK_999',
          'EXPORT_S3_SIG_888',
          'EXPORT_GCS_SIG_777',
          'FM_R2_SIG_666',
          'PRIVATE_TAKE_FENCE_CANARY_6',
          'PRIVATE_FACT_ROW_CANARY',
          'PURGED_WORLD_FACT_CANARY',
          'NARROWED_WORLD_FACT_CANARY',
        ]) {
          expect(content).not.toContain(leaked);
        }

        // Confined rg and read_file over the export dir cannot match any private/held/purged/narrowed row or signed URL.
        const arm = new GrepArm(handle.dir);
        const readBack = await arm.call('read_file', { path: 'notes/signed-url-fixture.md', offset: 1, limit: 200 });
        expect(readBack).toContain('VISIBLE_WORLD_FACT_OK');
        expect(readBack).not.toContain('PURGED_WORLD_FACT_CANARY');
        expect(readBack).not.toContain('NARROWED_WORLD_FACT_CANARY');
        for (const needle of [
          '2027 executive bonus pool',
          'DELETED_SECRET_CANARY_1',
          'OTHER_SOURCE_CANARY_2',
          'ALIAS_PRIVATE_CANARY_3',
          'READERS_ONLY_CANARY_4',
          'PINNED_Q_CANARY_5',
          'PRIVATE_TAKE_FENCE_CANARY_6',
          'PRIVATE_FACT_ROW_CANARY',
          'PURGED_WORLD_FACT_CANARY',
          'NARROWED_WORLD_FACT_CANARY',
          'eyJSECRET_EXPORT_TOK_999',
          'EXPORT_S3_SIG_888',
        ]) {
          expect(await arm.call('grep', { pattern: needle, fixed_strings: true })).toBe('No matches.');
        }
      } finally {
        const deleted = handle.cleanup();
        expect(deleted).toBe(true);
        expect(handle.isDeleted()).toBe(true);
        expect(existsSync(handle.dir)).toBe(false);
      }
    } finally {
      await brain.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test('enforces maxExportBytes and 80% disk usage cap, and deletes partial export dir on failure', async () => {
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-caps-'));
    try {
      const counters: GuardCounters = { refusals: {} };
      installGuards(brain.engine, counters);

      // Export byte cap abort -> deletes partial temp dir automatically.
      expect(await abortCode(() => openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        maxExportBytes: 200,
        diskUsagePct: () => 25,
      }))).toBe('LR_EXPORT_CAP');
      expect(readdirSync(workRoot)).toEqual([]);

      // Disk usage > 80% abort -> creates nothing and aborts with LR_DISK_USAGE_CAP.
      expect(await abortCode(() => openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        diskUsagePct: () => 80.5,
      }))).toBe('LR_DISK_USAGE_CAP');
      expect(readdirSync(workRoot)).toEqual([]);

      // 80.0% is allowed; 80.1% refuses.
      expect(assertDiskUsageWithinCap(workRoot, 80, () => 80)).toBe(80);
      expect(await abortCode(() => assertDiskUsageWithinCap(workRoot, 80, () => 80.1))).toBe('LR_DISK_USAGE_CAP');

      // Unsafe slugs are refused before touching disk.
      for (const bad of ['', '../escape', 'a/../b', '/abs/path', 'a\\b', 'nul\0byte', 'trailing/']) {
        expect(await abortCode(() => slugToRelativeMdPath(bad))).toBe('LR_EXPORT_UNSAFE_SLUG');
      }
    } finally {
      await brain.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test('refuses to export if session is not read-only', async () => {
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-ro-'));
    try {
      await brain.engine.executeRaw('SET default_transaction_read_only = off');
      expect(await abortCode(() => exportRemoteAccessiblePages({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        dryRun: true,
        diskUsagePct: () => 10,
      }))).toBe('LR_READONLY_UNVERIFIED');
    } finally {
      await brain.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test('SIGTERM trap deletes confined export dir before process exits', () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-sig-'));
    const markerFile = join(workRoot, 'dir.txt');
    try {
      const script = [
        "import { writeFileSync } from 'node:fs';",
        "import { createConfinedExportDir } from './eval/runner/live-recall/grep-export.ts';",
        'const h = createConfinedExportDir(process.argv[1]!);',
        'writeFileSync(process.argv[2]!, h.dir);',
        'process.kill(process.pid, "SIGTERM");',
      ].join(' ');
      const res = spawnSync('bun', ['-e', script, workRoot, markerFile], {
        cwd: join(import.meta.dir, '../..'),
        encoding: 'utf8',
      });
      expect(res.status).toBe(143);
      const createdDir = readFileSync(markerFile, 'utf8').trim();
      expect(createdDir.startsWith(workRoot)).toBe(true);
      expect(existsSync(createdDir)).toBe(false);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });
});

// ─── (c) Symlink, path-traversal, and shell/flag-injection confinement ────────────────────────────────────────────

describe('confined grep+read+list_files security boundaries (keyless)', () => {
  let outerDir: string;
  let exportDir: string;
  let outsideSecretPath: string;
  let arm: GrepArm;

  beforeAll(() => {
    outerDir = mkdtempSync(join(tmpdir(), 'lr-grep-sec-'));
    outsideSecretPath = join(outerDir, 'outside-secret.txt');
    writeFileSync(outsideSecretPath, 'OUTSIDE_SECRET_CANARY_4242\nline two\n');

    exportDir = join(outerDir, 'export');
    mkdirSync(join(exportDir, 'meetings'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(exportDir, 'meetings/2026-03-02-pricing-review.md'),
      '---\nslug: meetings/2026-03-02-pricing-review\ntitle: Pricing review\n---\n\nDecision: usage tier moves to $4 per robot-hour with a floor of $500.\nLine 6 extra detail.\n',
      { mode: 0o600 },
    );
    // Plant escaping and internal symlinks inside exportDir.
    symlinkSync(outsideSecretPath, join(exportDir, 'escape-file.md'));
    symlinkSync(outerDir, join(exportDir, 'escape-dir'));
    symlinkSync(join(exportDir, 'meetings/2026-03-02-pricing-review.md'), join(exportDir, 'internal-link.md'));

    arm = new GrepArm(exportDir);
  });

  afterAll(() => {
    if (outerDir) rmSync(outerDir, { recursive: true, force: true });
  });

  test('resolves ripgrep binary cleanly and uses it without -L (never follows escaping symlinks)', async () => {
    const info = resolveRipgrepBin();
    expect(info.version).toMatch(/^\d+\.\d+\.\d+/);

    // Searching root must NEVER follow escape-file.md or escape-dir to outside-secret.txt.
    expect(await arm.call('grep', { pattern: 'OUTSIDE_SECRET_CANARY_4242' })).toBe('No matches.');
    // Normal file inside exportDir IS found.
    const hit = await arm.call('grep', { pattern: 'robot-hour', glob: 'meetings/*.md', max_matches: 10 });
    expect(hit).toContain('meetings/2026-03-02-pricing-review.md');
    expect(hit).toContain('$4 per robot-hour');
  });

  test('refuses path traversal, absolute paths, symlink targets, glob traversal, and shell/flag injection', async () => {
    // Path traversal & absolute paths on read_file
    for (const badPath of ['../outside-secret.txt', 'meetings/../../outside-secret.txt', '/etc/passwd', outsideSecretPath, 'escape-file.md', 'escape-dir/outside-secret.txt', 'internal-link.md', 'meetings\\2026-03-02-pricing-review.md']) {
      const r = await arm.call('read_file', { path: badPath });
      expect(r.startsWith('Error:')).toBe(true);
      expect(r).not.toContain('OUTSIDE_SECRET_CANARY_4242');
    }

    // Path traversal, symlink targets & glob traversal on grep
    for (const badArgs of [
      { pattern: 'OUTSIDE', path: '../outside-secret.txt' },
      { pattern: 'OUTSIDE', path: outsideSecretPath },
      { pattern: 'OUTSIDE', path: '/etc/passwd' },
      { pattern: 'OUTSIDE', path: 'escape-file.md' },
      { pattern: 'OUTSIDE', path: 'escape-dir' },
      { pattern: 'OUTSIDE', glob: '../outside*' },
      { pattern: 'OUTSIDE', glob: '{../outside-secret.txt,*.md}' },
      { pattern: 'OUTSIDE', glob: '/etc/*' },
    ]) {
      const r = await arm.call('grep', badArgs);
      expect(r.startsWith('Error:')).toBe(true);
      expect(r).not.toContain('OUTSIDE_SECRET_CANARY_4242');
    }

    // Shell / flag injection payloads in pattern are passed strictly as argv data to --regexp.
    const marker = join(outerDir, 'should-not-exist');
    const shellInjection = await arm.call('grep', { pattern: '$(touch ' + marker + '); id', fixed_strings: true });
    expect(shellInjection).toBe('No matches.');
    expect(existsSync(marker)).toBe(false);
    const flagInjection = await arm.call('grep', { pattern: '-L', fixed_strings: true });
    expect(flagInjection).toBe('No matches.');

    // list_files refuses traversal/symlinks and hides symlinks when listing root.
    expect((await arm.call('list_files', { path: '..' })).startsWith('Error:')).toBe(true);
    expect((await arm.call('list_files', { path: 'escape-dir' })).startsWith('Error:')).toBe(true);
    expect((await arm.call('list_files', { path: '/etc' })).startsWith('Error:')).toBe(true);
    const listed = await arm.call('list_files', { path: '.' });
    expect(listed).toContain('meetings/2026-03-02-pricing-review.md');
    expect(listed).not.toContain('escape-file.md');
    expect(listed).not.toContain('escape-dir');
    expect(listed).not.toContain('internal-link.md');

    // Direct helper throws ConfinedPathError on symlink and traversal.
    expect(() => resolveConfinedPath(arm.rootReal, '../outside-secret.txt')).toThrow(ConfinedPathError);
    expect(() => resolveConfinedPath(arm.rootReal, 'escape-file.md')).toThrow(ConfinedPathError);
  });

  test('supports read_file offset/limit pagination and slug lookup without .md', async () => {
    const slice = await arm.call('read_file', { path: 'meetings/2026-03-02-pricing-review', offset: 4, limit: 3 });
    expect(slice).toContain('File: meetings/2026-03-02-pricing-review.md (slug: meetings/2026-03-02-pricing-review, lines 4-6 of');
    expect(slice).toContain('6: Decision: usage tier moves to $4 per robot-hour');
  });
});

// ─── (e) End-to-end tool loop + fixture runTaskSet + redacted scorecard ───────────────────────────────────────────

describe('end-to-end grep baseline tool loop and redacted scorecard (keyless)', () => {
  test('runs grep arm end-to-end against synthetic Markdown dir + mock model server and normalizes .md citations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-synth-'));
    const mdRoot = join(dir, 'notes');
    mkdirSync(join(mdRoot, 'meetings'), { recursive: true, mode: 0o700 });
    const task = fixtureTasks.find(t => t.gold_pages[0] === 'meetings/2026-03-02-pricing-review')!;
    writeFileSync(
      join(mdRoot, 'meetings/2026-03-02-pricing-review.md'),
      '---\nslug: meetings/2026-03-02-pricing-review\ntitle: Pricing review\n---\n\n' + task.gold_answer.text + '\n',
      { mode: 0o600 },
    );

    const providers = scriptedGrepProviders([task], { includeMdSuffix: true });
    const paid = scriptedPaid(dir, providers.fetchImpl, 5);
    try {
      const ctx: EpisodeContext = {
        reader: null as unknown as EpisodeContext['reader'],
        grepRoot: mdRoot,
        limit: (_m, fn) => fn(),
        capCheck: () => {},
      };
      const rec = await runEpisode(ctx, task, 'paraphrase', 'grep', 'claude-opus-5-5', 1);
      expect(rec.status).toBe('answered');
      expect(rec.arm).toBe('grep');
      expect(rec.cited).toEqual(['meetings/2026-03-02-pricing-review']);
      expect(rec.roles.answer?.tool_calls).toBe(3);
      expect(rec.exposure).toMatchObject({
        tool_calls: 3,
        searched: true,
        gold_seen: true,
        gold_opened: true,
        gold_cited: true,
      });
      expect(rec.snapshots).toHaveLength(1);
      expect(rec.snapshots[0]!.slug).toBe('meetings/2026-03-02-pricing-review');
      expect(rec.snapshots[0]!.text).toContain('$4 per robot-hour');

      const verdict = await judgeEpisode(ctx, task, rec, judgeFor('claude-opus-5-5'), 'judge');
      expect(verdict.status).toBe('ok');
      expect(verdict.derived).toMatchObject({ correct: true, grounded: true });

    } finally {
      paid.guard.uninstall();
      paid.run.close();
    }

    // A list_files-only episode does NOT inflate searched or gold_seen.
    mkdirSync(join(dir, 'sub'), { recursive: true });
    const listOnlyFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const c = conversation('anthropic', body);
      const call = c.results === 0
        ? { name: 'list_files', args: { path: '.', limit: 50 } }
        : { name: 'submit_answer', args: { answer: 'I do not know.', sources: [] } };
      return Response.json(wireReply('anthropic', 'claude-opus-5-5', call, c.results + 1));
    }) as unknown as typeof fetch;
    const paid2 = scriptedPaid(join(dir, 'sub'), listOnlyFetch, 5);
    try {
      const ctx2: EpisodeContext = {
        reader: null as unknown as EpisodeContext['reader'],
        grepRoot: mdRoot,
        limit: (_m, fn) => fn(),
        capCheck: () => {},
      };
      const listRec = await runEpisode(ctx2, task, 'paraphrase', 'grep', 'claude-opus-5-5', 1);
      expect(listRec.status).toBe('answered');
      expect(listRec.exposure).toMatchObject({
        tool_calls: 1,
        searched: false,
        gold_seen: false,
        gold_opened: false,
        gold_cited: false,
      });
    } finally {
      paid2.guard.uninstall();
      paid2.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('full runTaskSet with B + grep records export provenance, verifies deletion, and passes redact-scorecard with zero leaks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-e2e-'));
    const exportRoot = join(dir, 'export-root');
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    process.env.GBRAIN_AUDIT_DIR = dir;

    const canaryForm = 'CANARY_GREP_PARAPHRASE_ZX91';
    const canaryFact = 'CANARY_GREP_FACT_QR72';
    const lines = fixtureText.trim().split('\n').map(l => JSON.parse(l));
    lines[0].forms.paraphrase += ' ' + canaryForm;
    lines[0].gold_answer.required_facts[0].fact += ' ' + canaryFact;
    const tasksPath = join(dir, 'tasks.jsonl');
    writeFileSync(tasksPath, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    const tasks = parseTasks(readFileSync(tasksPath, 'utf8')).map(t => t.task);

    const providers = scriptedGrepProviders(tasks);
    const paid = scriptedPaid(dir, providers.fetchImpl, 9);
    const runDir = join(dir, 'run');
    const terminal: string[] = [];
    try {
      const res = await runTaskSet({
        out: runDir,
        gut,
        fixture: true,
        tasksPath,
        freezePath: null,
        databaseUrlEnv: 'UNUSED',
        forms: ['paraphrase'],
        arms: ['B', 'grep'],
        models: ['claude-opus-5-5', 'particle-1'],
        limit: 3,
        concurrency: 2,
        resume: false,
        windowNote: null,
        paid,
        exportRoot,
        diskUsagePct: () => 25,
      }, l => terminal.push(l));

      expect(res.result).toBe('complete');

      // Export directory MUST be deleted and verified gone.
      expect(readdirSync(exportRoot)).toEqual([]);

      // run.json records export_sha256, export_file_count, export_bytes, export_deleted: true.
      const runJson = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
      expect(runJson.export_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(runJson.export_file_count).toBe(30); // 30 public fixture pages; private page excluded
      expect(runJson.export_bytes).toBeGreaterThan(1000);
      expect(runJson.export_deleted).toBe(true);
      expect(runJson.custody.export_deleted).toBe(true);

      // Scorecard validates structurally and includes B vs grep descriptive comparisons.
      const card = JSON.parse(readFileSync(res.scorecard, 'utf8'));
      const md = readFileSync(res.markdown, 'utf8');
      expect(() => validateTaskScorecard(card)).not.toThrow();
      expect(card.custody.export_deleted).toBe(true);
      expect(card.custody.export_file_count).toBe(30);
      expect(card.cells.paraphrase.grep['claude-opus-5-5'].rates.correct.point).toBe(1);
      expect(card.cells.paraphrase.grep['claude-opus-5-5'].rates.correct_grounded.point).toBe(1);
      expect(card.cells.paraphrase.grep['particle-1'].rates.correct_grounded.point).toBe(1);
      expect(card.comparisons.some((c: any) => c.id === 'b_vs_grep_correct_paraphrase_opus')).toBe(true);
      expect(card.comparisons.some((c: any) => c.id === 'b_vs_grep_correct_grounded_paraphrase_particle')).toBe(true);
      expect(md).toContain('| grep | claude-opus-5-5 |');
      expect(md).toContain('| grep | particle-1 |');
      expect(md).toContain('grep export 30 files');

      // Redacted public scorecard passes validateTaskScorecard and leaks zero spend, slugs, titles, paths, or canaries.
      const pubCard = redactTaskScorecard(card);
      const pubJson = JSON.stringify(pubCard);
      const pubMd = redactTaskMarkdown(md);
      expect(() => validateTaskScorecard(pubCard)).not.toThrow();
      expect(renderTaskMarkdown(card)).toBe(md);
      expect(pubMd).toContain(PUBLIC_NOTE);
      expect(pubCard.cost).toBeUndefined();
      expect(pubCard.custody.export_file_count).toBeUndefined();
      expect(pubCard.custody.export_bytes).toBeUndefined();
      expect(pubCard.custody.export_sha256).toBeUndefined();
      expect(pubCard.custody.export_deleted).toBe(true);
      expect(pubMd).toContain('grep export deleted true.');
      expect(pubMd).toContain('Second judge (claude-opus-5-5 on particle-1 rows of B and grep, paraphrase):');
      expect(pubMd).toContain('Owner audit: not run.');
      expect(pubMd).not.toContain('30 files');
      expect(pubMd.toLowerCase()).not.toContain('wintermute');
      expect(pubCard.cells.paraphrase.grep['claude-opus-5-5'].cost_usd).toBeUndefined();
      expect(typeof pubCard.cells.paraphrase.grep['claude-opus-5-5'].answer_cost_per_correct_usd).toBe('number');

      const outbound = pubJson + pubMd + terminal.join('\n');
      for (const secret of [canaryForm, canaryFact, 'projects/project-heron', 'meetings/2026-03-02-pricing-review', PRIVATE_SLUG, exportRoot]) {
        expect(outbound).not.toContain(secret);
      }

      // Second judge ran on particle-1 paraphrase grep rows too.
      const records = loadRecords(join(runDir, ['records', 'local', 'jsonl'].join('.'))).records;
      const grepJ2 = records.filter(r => r.kind === 'judge2' && r.key.includes('|grep|particle-1'));
      expect(grepJ2.length).toBe(3);

      // Resuming a grep run when the export hash changed aborts with LR_FREEZE_MISMATCH and still cleans up the temp dir.
      const mutatedRun = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
      const originalSha = mutatedRun.export_sha256;
      mutatedRun.export_sha256 = '0'.repeat(64);
      writeFileSync(join(runDir, 'run.json'), JSON.stringify(mutatedRun, null, 2));
      const resumeMismatchCode = await abortCode(() => runTaskSet({
        out: runDir,
        gut,
        fixture: true,
        tasksPath,
        freezePath: null,
        databaseUrlEnv: 'UNUSED',
        forms: ['paraphrase'],
        arms: ['B', 'grep'],
        models: ['claude-opus-5-5', 'particle-1'],
        limit: 3,
        concurrency: 2,
        resume: true,
        windowNote: null,
        paid,
        exportRoot,
        diskUsagePct: () => 25,
      }, () => {}));
      expect(resumeMismatchCode).toBe('LR_FREEZE_MISMATCH');
      expect(readdirSync(exportRoot)).toEqual([]);
      // Original run.json export_sha256 was not clobbered by the refused resume.
      expect(JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).export_sha256).toBe('0'.repeat(64));
      expect(originalSha).not.toBe('0'.repeat(64));
    } finally {
      paid.guard.uninstall();
      paid.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  test('pure grep-only run skips gbrain embedding preflight, cleans up export dir on mid-run abort, and enforces concurrency <= 8 in CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-abort-'));
    const exportRoot = join(dir, 'export-root');
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    process.env.GBRAIN_AUDIT_DIR = dir;

    // CLI refuses --concurrency > 8.
    const badConc = await tasksMain(['run', '--fixture', '--arms', 'grep', '--models', 'claude-opus-5-5', '--concurrency', '9', '--budget-usd', '1', '--budget-ledger', join(dir, 'l.sqlite')]);
    expect(badConc).toBe(2);

    // CLI --dry-run-export succeeds with zero files created in exportRoot and no budget flags needed.
    const dryOut = join(dir, 'dry-out.json');
    const dryCode = await tasksMain(['run', '--fixture', '--arms', 'grep', '--dry-run-export', '--export-root', exportRoot, '--out', dryOut]);
    expect(dryCode).toBe(0);
    expect(readdirSync(exportRoot)).toEqual([]);
    const dryJson = JSON.parse(readFileSync(dryOut, 'utf8'));
    expect(dryJson.dry_run).toBe(true);
    expect(dryJson.export_file_count).toBe(30);
    expect(dryJson.export_bytes).toBeGreaterThan(1000);
    expect(dryJson.export_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Mid-run provider rejection (HTTP 401) STILL deletes export dir and records export_deleted: true in run.json.
    const failFetch = (async () => Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid key' } }, { status: 401 })) as unknown as typeof fetch;
    const paid = scriptedPaid(dir, failFetch, 5);
    const runDir = join(dir, 'aborted-run');
    try {
      const code = await abortCode(() => runTaskSet({
        out: runDir,
        gut,
        fixture: true,
        tasksPath: FIXTURE_TASKS,
        freezePath: null,
        databaseUrlEnv: 'UNUSED',
        forms: ['paraphrase'],
        arms: ['grep'],
        models: ['claude-opus-5-5'],
        limit: 1,
        concurrency: 1,
        resume: false,
        windowNote: null,
        paid,
        exportRoot,
        diskUsagePct: () => 20,
      }, () => {}));
      expect(code).toBe('LR_PROVIDER_REJECTED');
      expect(readdirSync(exportRoot)).toEqual([]);
      const runJson = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
      expect(runJson.export_deleted).toBe(true);
      expect(runJson.custody.export_deleted).toBe(true);
      expect(runJson.export_file_count).toBe(30);
    } finally {
      paid.guard.uninstall();
      paid.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('round-2 security, fairness and custody regressions (keyless)', () => {
  test('stripSignedUrls covers protocol-relative //host/... signed CDN, Supabase, GCS, Slack and credentialed URLs without mangling comments or plain links', () => {
    const credProtoRel = '//' + 'acct' + ':' + 'pw999' + '@cdn.example.com/private/file.bin';
    const sample = [
      '<img src="//cdn.example.com/img.png?X-Amz-Signature=deadbeef&amp;X-Amz-Credential=abc">',
      "<a href='//proj.supabase.co/storage/v1/object/sign/bucket/f.pdf?token=eyJabc123'>pdf</a>",
      '[doc](//storage.googleapis.com/bucket/a_(1).pdf?GoogleAccessId=svc&Signature=sig123)',
      'Slack: //files.slack.com/files-pri/T11-F22/img.png?t=xoxe-999',
      'Cred: ' + credProtoRel,
      '// regular code comment about docs.example.com/guide',
      '<img src="//cdn.example.com/public/logo.png">',
      'https://example.com/docs?page=2',
    ].join('\n');

    const { text, redactedCount } = stripSignedUrls(sample);
    expect(redactedCount).toBe(5);
    expect(text).not.toContain('X-Amz-Signature');
    expect(text).not.toContain('eyJabc123');
    expect(text).not.toContain('GoogleAccessId');
    expect(text).not.toContain('xoxe-999');
    expect(text).not.toContain('pw999');
    expect(text).toContain('<img src="' + REDACTED_SIGNED_URL + '">');
    expect(text).toContain("<a href='" + REDACTED_SIGNED_URL + "'>pdf</a>");
    expect(text).toContain('[doc](' + REDACTED_SIGNED_URL + ')');
    expect(text).toContain('// regular code comment about docs.example.com/guide');
    expect(text).toContain('<img src="//cdn.example.com/public/logo.png">');
    expect(text).toContain('https://example.com/docs?page=2');
  });

  test('export applies credentialSafeProjection, trust.read_policy=filter, real tags table, REPEATABLE READ snapshot, pinned body_generation and body_bytes ceiling', async () => {
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-r2-'));
    try {
      // Seed a public page containing a synthetic PEM private-key block (built dynamically) in both compiled_truth and timeline.
      const pemBegin = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
      const pemEnd = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
      const keyBody = 'MIIEowIBAAKCAQEAtestSyntheticPrivateKeyCanaryValue9988776655';
      const pemBlock = pemBegin + '\n' + keyBody + '\n' + pemEnd;

      await brain.engine.executeRaw('SET default_transaction_read_only = off');
      await brain.engine.executeRaw("SELECT set_config('gbrain.write_trust_tier', 'operator_curated', false)");
      await brain.engine.executeRaw(
        `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id, trust_tier)
         VALUES ($1, 'note', 'Key Redaction Note', $2, $3, '{}'::jsonb, 'default', 'operator_curated')`,
        ['notes/key-redaction', 'Before key\n' + pemBlock + '\nAfter key', 'Timeline\n' + pemBlock],
      );
      const [keyPage] = (await brain.engine.executeRaw("SELECT id FROM pages WHERE slug = 'notes/key-redaction'")) as Array<{ id: number }>;
      // Insert a tag into gbrain's real tags table (independent of frontmatter).
      await brain.engine.executeRaw(
        "INSERT INTO tags (page_id, tag) VALUES ($1, 'alpha-tag-canary')",
        [Number(keyPage!.id)],
      );

      // Seed an external_untrusted public page to test trust.read_policy=filter.
      await brain.engine.executeRaw("SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', false)");
      await brain.engine.executeRaw(
        `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id, trust_tier)
         VALUES ($1, 'note', 'Untrusted Note', 'UNTRUSTED_TIER_CANARY_999', '', '{}'::jsonb, 'default', 'external_untrusted')`,
        ['notes/untrusted-page'],
      );
      await brain.engine.executeRaw("SELECT set_config('gbrain.write_trust_tier', '', false)");
      await brain.engine.setConfig('trust.read_policy', 'filter');
      await brain.engine.executeRaw('SET default_transaction_read_only = on');

      const counters: GuardCounters = { refusals: {} };
      installGuards(brain.engine, counters);
      await verifyReadOnly(brain.engine);

      // Spy on transaction() and SET LOCAL transaction_isolation to confirm single-snapshot REPEATABLE READ.
      let txCount = 0;
      let sawRepeatableRead = false;
      const origTx = brain.engine.transaction.bind(brain.engine);
      brain.engine.transaction = (fn: any, opts?: any) => {
        txCount++;
        return origTx(async (tx: any) => {
          const origExec = tx.executeRaw.bind(tx);
          tx.executeRaw = (sql: string, params?: any) => {
            if (/set\s+local\s+transaction_isolation\s*=\s*'repeatable read'/i.test(sql)) sawRepeatableRead = true;
            return origExec(sql, params);
          };
          return fn(tx);
        }, opts);
      };

      const handle = await openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        diskUsagePct: () => 25,
      });
      try {
        expect(txCount).toBe(1);
        expect(sawRepeatableRead).toBe(true);
        expect(handle.stats.trust_read_floor).toBe('unknown');
        expect(handle.stats.redacted_credential_pages).toBeGreaterThanOrEqual(1);

        // Private-key material was replaced with <REDACTED:private_key_pem> in both sections, and tags table tag is present.
        const exportedKeyPage = readFileSync(join(handle.dir, 'notes/key-redaction.md'), 'utf8');
        expect(exportedKeyPage).toContain('<REDACTED:private_key_pem>');
        expect(exportedKeyPage).not.toContain(keyBody);
        expect(exportedKeyPage).not.toContain(pemBegin);
        expect(exportedKeyPage).toContain('alpha-tag-canary');

        // external_untrusted page was excluded under trust.read_policy=filter.
        expect(existsSync(join(handle.dir, 'notes/untrusted-page.md'))).toBe(false);
      } finally {
        handle.cleanup();
      }
      const shaWithOneTag = handle.stats.export_sha256;

      // Verify adding a tag to tags table changes export_sha256 (proving real tags table participates in digest).
      const brain2 = await buildFixtureBrain(gut, PHASE2_PAGES);
      try {
        await brain2.engine.executeRaw('SET default_transaction_read_only = off');
        await brain2.engine.executeRaw("SELECT set_config('gbrain.write_trust_tier', 'operator_curated', false)");
        await brain2.engine.executeRaw(
          `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id, trust_tier)
           VALUES ($1, 'note', 'Key Redaction Note', $2, $3, '{}'::jsonb, 'default', 'operator_curated')`,
          ['notes/key-redaction', 'Before key\n' + pemBlock + '\nAfter key', 'Timeline\n' + pemBlock],
        );
        await brain2.engine.executeRaw("SELECT set_config('gbrain.write_trust_tier', '', false)");
        const [kp2] = (await brain2.engine.executeRaw("SELECT id FROM pages WHERE slug = 'notes/key-redaction'")) as Array<{ id: number }>;
        await brain2.engine.executeRaw("INSERT INTO tags (page_id, tag) VALUES ($1, 'alpha-tag-canary'), ($1, 'beta-tag-canary')", [Number(kp2!.id)]);
        await brain2.engine.setConfig('trust.read_policy', 'filter');
        await brain2.engine.executeRaw('SET default_transaction_read_only = on');
        installGuards(brain2.engine, { refusals: {} });
        const dry2 = await exportRemoteAccessiblePages({ gut, engine: brain2.engine, sourceId: 'default', exportRoot: workRoot, dryRun: true, diskUsagePct: () => 25 });
        expect(dry2.export_sha256).not.toBe(shaWithOneTag);
      } finally {
        await brain2.close();
      }

      // Verify segmented page over PAGE_MAX_BYTES refuses with LR_EXPORT_CAP BEFORE calling materializeSegmentedBody,
      // and a valid segmented page passes pinned { generation, bodyBytes }.
      const brain3 = await buildFixtureBrain(gut, PHASE2_PAGES);
      try {
        await brain3.engine.executeRaw('SET default_transaction_read_only = off');
        const overCeilingBytes = 25 * 1024 * 1024;
        await brain3.engine.executeRaw(
          `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id, body_storage, body_generation, body_bytes)
           VALUES ('notes/huge-seg', 'note', 'Huge Segmented', NULL, NULL, '{}'::jsonb, 'default', 'segmented', 7, $1)`,
          [overCeilingBytes],
        );
        await brain3.engine.executeRaw('SET default_transaction_read_only = on');
        installGuards(brain3.engine, { refusals: {} });
        let materializeCalls = 0;
        const { importGbrain } = await import('../../eval/runner/gbrain-under-test.ts');
        const overCode = await abortCode(() => exportRemoteAccessiblePages({
          gut,
          engine: brain3.engine,
          sourceId: 'default',
          exportRoot: workRoot,
          dryRun: true,
          diskUsagePct: () => 25,
          loadGbrainModule: async subpath => {
            if (subpath === 'src/core/page-body/ingest.ts') {
              return {
                materializeSegmentedBody: async () => {
                  materializeCalls++;
                  return { compiled_truth: 'should-not-run', timeline: '' };
                },
              };
            }
            return importGbrain(gut, subpath);
          },
        }));
        expect(overCode).toBe('LR_EXPORT_CAP');
        expect(materializeCalls).toBe(0);
      } finally {
        await brain3.close();
      }

      // Valid segmented page pins explicit { generation: 4, bodyBytes: 128 }.
      const brain4 = await buildFixtureBrain(gut, PHASE2_PAGES);
      try {
        await brain4.engine.executeRaw('SET default_transaction_read_only = off');
        await brain4.engine.executeRaw(
          `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id, body_storage, body_generation, body_bytes)
           VALUES ('notes/ok-seg', 'note', 'OK Segmented', NULL, NULL, '{}'::jsonb, 'default', 'segmented', 4, 128)`,
        );
        await brain4.engine.executeRaw('SET default_transaction_read_only = on');
        installGuards(brain4.engine, { refusals: {} });
        let observedOpts: any = null;
        const { importGbrain } = await import('../../eval/runner/gbrain-under-test.ts');
        const drySeg = await exportRemoteAccessiblePages({
          gut,
          engine: brain4.engine,
          sourceId: 'default',
          exportRoot: workRoot,
          dryRun: true,
          diskUsagePct: () => 25,
          loadGbrainModule: async subpath => {
            if (subpath === 'src/core/page-body/ingest.ts') {
              return {
                materializeSegmentedBody: async (_tx: any, _id: number, _src: string, opts: any) => {
                  observedOpts = opts;
                  return { compiled_truth: 'Materialized segmented text', timeline: '' };
                },
              };
            }
            return importGbrain(gut, subpath);
          },
        });
        expect(drySeg.export_file_count).toBe(31);
        expect(observedOpts).toEqual({ generation: 4, bodyBytes: 128 });
      } finally {
        await brain4.close();
      }
    } finally {
      await brain.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('export fails closed on missing privacy modules, weaker heldRowsForCaller-only fence overlay, non-default source, projected/post-write disk cap, and slug collisions', async () => {
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-failclosed-'));
    try {
      installGuards(brain.engine, { refusals: {} });
      const { importGbrain } = await import('../../eval/runner/gbrain-under-test.ts');

      // Non-default source is refused BEFORE touching the DB.
      expect(await abortCode(() => exportRemoteAccessiblePages({
        gut,
        engine: brain.engine,
        sourceId: 'worktree-other',
        exportRoot: workRoot,
        dryRun: true,
        diskUsagePct: () => 20,
      }))).toBe('LR_NON_DEFAULT_SOURCE');

      // Missing privacy/eligibility modules fail closed with LR_PRIVACY_RELAXED.
      for (const broken of [
        'src/core/remote-body.ts',
        'src/core/credential-projection.ts',
        'src/core/quarantine.ts',
        'src/core/eligibility/policy.ts',
        'src/core/eligibility/sql.ts',
      ]) {
        const code = await abortCode(() => exportRemoteAccessiblePages({
          gut,
          engine: brain.engine,
          sourceId: 'default',
          exportRoot: workRoot,
          dryRun: true,
          diskUsagePct: () => 20,
          loadGbrainModule: async subpath => {
            if (subpath === broken) throw new Error('simulated missing module ' + subpath);
            return importGbrain(gut, subpath);
          },
        }));
        expect(code).toBe('LR_PRIVACY_RELAXED');
      }

      // A gbrain build exposing only heldRowsForCaller without loadFenceChunkOverlay fails closed.
      const overlayOnlyCode = await abortCode(() => exportRemoteAccessiblePages({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        dryRun: true,
        diskUsagePct: () => 20,
        loadGbrainModule: async subpath => {
          if (subpath === 'src/core/eligibility/fence-overlay.ts') {
            return { heldRowsForCaller: async () => new Set<number>() };
          }
          return importGbrain(gut, subpath);
        },
      }));
      expect(overlayOnlyCode).toBe('LR_PRIVACY_RELAXED');

      // Projected disk cap: filesystem at 79.8% of 1 MiB cannot fit an ~11 KiB export (projected > 80%).
      const tightDisk = (): DiskSpaceInfo => ({
        usedBytes: Math.floor(0.798 * 1024 * 1024),
        usableBytes: 1024 * 1024,
        usedPct: 79.8,
      });
      const dryTight = await exportRemoteAccessiblePages({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        dryRun: true,
        maxDiskUsagePct: 80,
        diskSpace: tightDisk,
      });
      expect(dryTight.disk_usage_pct).toBeLessThanOrEqual(80);
      expect(dryTight.projected_disk_usage_pct).toBeGreaterThan(80);
      expect(dryTight.within_disk_cap).toBe(false);

      expect(await abortCode(() => openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        maxDiskUsagePct: 80,
        diskSpace: tightDisk,
      }))).toBe('LR_DISK_USAGE_CAP');
      expect(readdirSync(workRoot)).toEqual([]);

      // Post-write disk re-check catches a disk spike after the final write and deletes the export dir.
      let diskCalls = 0;
      const postWriteSpike = (): DiskSpaceInfo => {
        diskCalls++;
        // First two calls (openExportedBrain pre-check + export initial check) are 20%; final post-write check is 85%.
        return diskCalls <= 2
          ? { usedBytes: 200 * 1024 * 1024, usableBytes: 1000 * 1024 * 1024, usedPct: 20 }
          : { usedBytes: 850 * 1024 * 1024, usableBytes: 1000 * 1024 * 1024, usedPct: 85 };
      };
      expect(await abortCode(() => openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        maxDiskUsagePct: 80,
        diskSpace: postWriteSpike,
      }))).toBe('LR_DISK_USAGE_CAP');
      expect(readdirSync(workRoot)).toEqual([]);

      // Slug segment over 255 UTF-8 bytes fails with LR_EXPORT_UNSAFE_SLUG (not ENAMETOOLONG).
      expect(() => slugToRelativeMdPath('notes/' + 'a'.repeat(253))).toThrow(/LR_EXPORT_UNSAFE_SLUG/);
      expect(() => slugToRelativeMdPath('a'.repeat(256) + '/child')).toThrow(/LR_EXPORT_UNSAFE_SLUG/);

      // File/directory slug collision (a vs a.md/b) fails cleanly with LR_EXPORT_UNSAFE_SLUG in dry-run too.
      const brainCol = await buildFixtureBrain(gut, PHASE2_PAGES);
      try {
        await brainCol.engine.executeRaw('SET default_transaction_read_only = off');
        await brainCol.engine.executeRaw(
          `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id)
           VALUES ('collidea', 'note', 'A', 'text a', '', '{}'::jsonb, 'default'),
                  ('collidea.md/child', 'note', 'B', 'text b', '', '{}'::jsonb, 'default')`,
        );
        await brainCol.engine.executeRaw('SET default_transaction_read_only = on');
        installGuards(brainCol.engine, { refusals: {} });
        expect(await abortCode(() => exportRemoteAccessiblePages({
          gut,
          engine: brainCol.engine,
          sourceId: 'default',
          exportRoot: workRoot,
          dryRun: true,
          diskUsagePct: () => 20,
        }))).toBe('LR_EXPORT_UNSAFE_SLUG');
      } finally {
        await brainCol.close();
      }
    } finally {
      await brain.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('grep handles colon filenames via --null, computes gold_seen from post-clip output, caches list_files, and reads citation snapshots from exported files instead of live DB ctx.reader', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-arm-r2-'));
    try {
      mkdirSync(join(dir, 'notes'), { recursive: true, mode: 0o700 });
      // Colon-in-filename test (notes/foo:42:bar.md).
      writeFileSync(join(dir, 'notes/foo:42:bar.md'), '---\nslug: notes/foo:42:bar\n---\n\nCOLON_MATCH_TOKEN\n', { mode: 0o600 });
      // Post-clip gold_seen test: 25 files with ~450-char matching lines; zzz-gold.md sorts last.
      const pad = 'x'.repeat(420);
      for (let i = 0; i < 24; i++) {
        const name = 'notes/doc-' + String(i).padStart(2, '0') + '.md';
        writeFileSync(join(dir, name), 'CLIP_TOKEN ' + pad + ' line ' + i + '\n', { mode: 0o600 });
      }
      writeFileSync(join(dir, 'notes/zzz-gold.md'), 'CLIP_TOKEN gold answer is 42 ' + pad + '\n', { mode: 0o600 });
      // Redacted exported file for citation snapshot test.
      writeFileSync(join(dir, 'notes/cited-clean.md'), '# Cited Clean\n\nAttachment: ' + REDACTED_SIGNED_URL + '\nAnswer: Phoenix.\n', { mode: 0o600 });

      const rg = resolveRipgrepBin();
      const colonRes = await runConfinedRipgrep(dir, rg.bin, { pattern: 'COLON_MATCH_TOKEN' });
      expect(colonRes.isError).toBe(false);
      expect(colonRes.slugs).toEqual(['notes/foo:42:bar']);
      expect(colonRes.text).toContain('notes/foo:42:bar.md:5:COLON_MATCH_TOKEN');

      // With maxResultChars=3000, zzz-gold.md is clipped out of text AND must NOT appear in slugs!
      const clipped = await runConfinedRipgrep(dir, rg.bin, { pattern: 'CLIP_TOKEN', max_matches: 50 }, { maxResultChars: 3000 });
      expect(clipped.isError).toBe(false);
      expect(clipped.text.length).toBeLessThanOrEqual(3000);
      expect(clipped.text).not.toContain('zzz-gold');
      expect(clipped.slugs).not.toContain('notes/zzz-gold');
      expect(clipped.slugs.length).toBeGreaterThan(0);

      // Cached file index serves list_files cleanly across subdirectory/glob/pagination.
      const index = indexConfinedFiles(dir);
      expect(index.length).toBe(27);
      const arm = new GrepArm(dir, { cachedFiles: index });
      const listed = await arm.call('list_files', { path: 'notes', glob: '*gold*', offset: 0, limit: 10 });
      expect(listed).toContain('notes/zzz-gold.md');

      // Citation snapshot test: production always passes ctx.reader, yet arm === 'grep' MUST read from exported dir, NEVER live DB!
      let readerPageCalls = 0;
      const fakeLiveReader = {
        tools: [],
        sourceId: 'default',
        call: async () => ({ text: '', isError: false, degraded: [], metaMissing: false, aiRefused: [] }),
        page: async () => {
          readerPageCalls++;
          return 'LIVE_DB_SIGNED_URL https://s3.amazonaws.com/b/k?X-Amz-Signature=SHOULD_NEVER_LEAK';
        },
        top: async () => ({ slugs: [], degraded: [], aiRefused: [] }),
        reachable: async () => true,
        outOfSource: async () => false,
      };

      const task: Task = {
        id: 't-snap-1',
        type: 'identifier',
        source_question: null,
        forms: { paraphrase: 'What is the answer?', exact: 'What is the answer?' },
        gold_pages: ['notes/cited-clean'],
        gold_answer: { text: 'Phoenix', required_facts: [{ id: 'f1', fact: 'Phoenix' }] },
        gold_found_by: 'manual',
      };
      let turn = 0;
      const mockFetch = (async () => {
        turn++;
        if (turn === 1) {
          return Response.json({
            id: 'm1', model: 'claude-opus-5-5', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'notes/cited-clean.md' } }],
            usage: { input_tokens: 100, output_tokens: 20 },
          });
        }
        return Response.json({
          id: 'm2', model: 'claude-opus-5-5', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu2', name: 'submit_answer', input: { answer: 'The answer is Phoenix [notes/cited-clean].', sources: ['notes/cited-clean'] } }],
          usage: { input_tokens: 120, output_tokens: 25 },
        });
      }) as unknown as typeof fetch;

      const paid = scriptedPaid(dir, mockFetch, 5);
      try {
        const ctx: EpisodeContext = {
          reader: fakeLiveReader as any,
          grepRoot: dir,
          limit: async (_m, fn) => fn(),
          capCheck: () => {},
        };
        const rec = await runEpisode(ctx, task, 'paraphrase', 'grep', 'claude-opus-5-5', 1);
        expect(rec.status).toBe('answered');
        expect(readerPageCalls).toBe(0);
        expect(rec.snapshots.length).toBe(1);
        expect(rec.snapshots[0]!.slug).toBe('notes/cited-clean');
        expect(rec.snapshots[0]!.text).toContain(REDACTED_SIGNED_URL);
        expect(rec.snapshots[0]!.text).not.toContain('SHOULD_NEVER_LEAK');
        expect(rec.snapshots[0]!.text).not.toContain('X-Amz-Signature');
      } finally {
        paid.guard.uninstall();
        paid.run.close({ finish: false });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reconcileTrackedExportDirs removes stale crashed dirs, judgeCheck scopes to plannedModels, and estimateCost validates grep smoke coverage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-reconcile-'));
    try {
      const staleDir = mkdtempSync(join(dir, 'live-recall-grep-'));
      writeFileSync(join(staleDir, 'leftover.md'), 'stale content', { mode: 0o600 });
      writeFileSync(join(dir, 'grep-exports.local.json'), JSON.stringify({ dirs: [staleDir] }), { mode: 0o600 });
      expect(existsSync(staleDir)).toBe(true);

      const reconciled = reconcileTrackedExportDirs(dir, null, true);
      expect(reconciled.allDeleted).toBe(true);
      expect(existsSync(staleDir)).toBe(false);

      // judgeCheck with plannedModels=['claude-opus-5-5', 'particle-1'] only requires their judge (judgeFor), NOT Opus judge.
      const opusJudge = judgeFor('claude-opus-5-5');
      const gptJudge = judgeFor('gpt-6.1-sol');
      const records: any[] = [];
      const at = '2026-12-01T00:00:00.000Z';
      const jAt = '2026-12-01T00:00:01.000Z';
      for (let i = 0; i < 60; i++) {
        for (const model of ['claude-opus-5-5', 'particle-1']) {
          const key = 'paraphrase|t' + i + '|grep|' + model;
          const ok = i % 2 === 0;
          records.push({ kind: 'answer', key, task: 't' + i, form: 'paraphrase', arm: 'grep', model, status: 'answered', at, roles: {} });
          const derived = { correct: ok, grounded: ok };
          records.push({ kind: 'judge', key, judge: opusJudge, effort: 'medium', status: 'ok', truncated: false, derived, usd: 0.01, usage: { input: 100, output: 10, cache_read: 0, cache_write: 0, requests: 1 }, ms: 10, at: jAt });
          for (const labeller of LABELLERS) {
            records.push({ kind: 'label', key, judge: labeller, effort: 'high', status: 'ok', truncated: false, derived, usd: 0.01, usage: { input: 100, output: 10, cache_read: 0, cache_write: 0, requests: 1 }, ms: 10, at: jAt });
          }
        }
      }
      const planned = judgeCheck(records, ['claude-opus-5-5', 'particle-1']);
      expect(Object.keys(planned.judges)).toEqual([opusJudge]);
      expect(planned.passed).toBe(true);
      // Without plannedModels, legacy default MODELS still requires gptJudge (0 rows -> fails).
      const legacy = judgeCheck(records);
      expect(Object.keys(legacy.judges)).toContain(gptJudge);
      expect(legacy.passed).toBe(false);

      // estimateCost throws when smoke lacks grep, and prices grep when present.
      const u = { input: 1000, output: 200, cache_read: 0, cache_write: 0, requests: 2 };
      const bOnlySmoke: any[] = [
        { kind: 'answer', key: 'paraphrase|t1|B|claude-opus-5-5', arm: 'B', model: 'claude-opus-5-5', status: 'answered', roles: { answer: { usage: u, usd: 0.01 } } },
        { kind: 'judge', key: 'paraphrase|t1|B|claude-opus-5-5', judge: opusJudge, status: 'ok', usage: u, usd: 0.01 },
      ];
      expect(() => estimateCost(bOnlySmoke, 1000, 1000, 10, 1, 100, ['claude-opus-5-5'], ['grep'], null)).toThrow(/arm grep/);

      const grepSmoke: any[] = [
        { kind: 'answer', key: 'paraphrase|t1|grep|claude-opus-5-5', arm: 'grep', model: 'claude-opus-5-5', status: 'answered', roles: { answer: { usage: u, usd: 0.01 } } },
        { kind: 'judge', key: 'paraphrase|t1|grep|claude-opus-5-5', judge: opusJudge, status: 'ok', usage: u, usd: 0.01 },
      ];
      const est = estimateCost(grepSmoke, 1000, 2000, 10, 1, 100, ['claude-opus-5-5'], ['grep'], null);
      expect(est.per_task_form_usd).toBeGreaterThan(0);
      expect(est.passed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Pass 3 regressions: wrapped signed URLs & non-http schemes, hub-page shadowing, non-backtracking glob, run-dir lock, cleanup cause preservation, segmented dry-run parity, and exact-only estimateCost', async () => {
    // 1. Wrapped redirect signed URLs (#1) and non-http schemes (red-team#1).
    const innerS3 = 'https://bucket.s3.amazonaws.com/doc.pdf?X-Amz-Signature=deadbeef&X-Amz-Expires=60';
    const safeLink = 'https://safelinks.protection.outlook.com/?url=' + encodeURIComponent(innerS3) + '&data=abc';
    const doubleEncoded = 'https://mail.example.com/r?u=' + encodeURIComponent(encodeURIComponent('https://cdn.example.com/file?token=secret123'));
    const ppV2 = 'https://urldefense.proofpoint.com/v2/url?u=https-3A__bucket.s3.amazonaws.com_doc.pdf-3FX-2DAmz-2DSignature-3Dabc123&d=DwMFAg';
    const ppV3 = 'https://urldefense.com/v3/__https://bucket.s3.amazonaws.com/k?X-Amz-Signature=abc123__;!!xyz$';
    const wssTok = 'wss://rt.example.com/sock?token=live_tok_123';
    const credUser = 'admin';
    const credPass = 'secretpw';
    const pgUrl = 'postgres://' + credUser + ':' + credPass + '@db.example.com/app';
    const ftpUrl = 'ftp://' + credUser + ':' + credPass + '@files.example.com/drop';
    const benignWrap = 'https://safelinks.protection.outlook.com/?url=' + encodeURIComponent('https://example.com/public/docs') + '&data=ok';

    const inputText = [safeLink, doubleEncoded, ppV2, ppV3, wssTok, pgUrl, ftpUrl, benignWrap].join('\n');
    const stripped = stripSignedUrls(inputText);
    expect(stripped.redactedCount).toBe(7);
    expect(stripped.text).not.toContain('deadbeef');
    expect(stripped.text).not.toContain('secret123');
    expect(stripped.text).not.toContain('abc123');
    expect(stripped.text).not.toContain('live_tok_123');
    expect(stripped.text).not.toContain(credPass);
    expect(stripped.text).toContain(benignWrap);

    // 2. Hub page (acme.md) beside child folder (acme/board.md) (#5 + adversarial-native#1).
    const hubRoot = mkdtempSync(join(tmpdir(), 'lr-grep-hub-'));
    try {
      mkdirSync(join(hubRoot, 'acme'), { recursive: true, mode: 0o700 });
      writeFileSync(join(hubRoot, 'acme.md'), '# Acme Hub\nHub summary text.\n', { mode: 0o600 });
      writeFileSync(join(hubRoot, 'acme', 'board.md'), '# Acme Board\nBoard child text.\n', { mode: 0o600 });

      const readHub = readConfinedFile(hubRoot, { path: 'acme' });
      expect(readHub.isError).toBe(false);
      expect(readHub.slug).toBe('acme');
      expect(readHub.text).toContain('Hub summary text.');

      expect(readExportedPage(hubRoot, 'acme')).toContain('Hub summary text.');
      expect(readExportedPage(hubRoot, 'acme/board')).toContain('Board child text.');

      const listedDir = listConfinedFiles(hubRoot, { path: 'acme' });
      expect(listedDir.isError).toBe(false);
      expect(listedDir.slugs).toEqual(['acme/board']);

      // Symlink shadowing a directory still refuses (never followed).
      mkdirSync(join(hubRoot, 'sym'), { recursive: true, mode: 0o700 });
      writeFileSync(join(hubRoot, 'outside.txt'), 'secret', { mode: 0o600 });
      symlinkSync(join(hubRoot, 'outside.txt'), join(hubRoot, 'sym.md'));
      const symRead = readConfinedFile(hubRoot, { path: 'sym' });
      expect(symRead.isError).toBe(true);
      expect(readExportedPage(hubRoot, 'sym')).toBeNull();
    } finally {
      rmSync(hubRoot, { recursive: true, force: true });
    }

    // 3. Non-backtracking glob matcher (#6): accurate matching + bounded worst-case latency.
    const globMatch = compileGlobMatcher('a/**/b?.md');
    expect(globMatch('a/b1.md')).toBe(true);
    expect(globMatch('a/x/y/b2.md')).toBe(true);
    expect(globMatch('a/xb1.md')).toBe(false);

    const evilGlob = '*a'.repeat(40) + '*b';
    const evilInput = 'a'.repeat(180) + 'c';
    const t0 = performance.now();
    const evilMatcher = compileGlobMatcher(evilGlob);
    expect(evilMatcher(evilInput)).toBe(false);
    // gstack-timing-ok: verifies O(M*N) non-backtracking glob avoids exponential ReDoS stall
    expect(performance.now() - t0).toBeLessThan(100);

    // 4. Exclusive run-directory lock (#3): refuses overlapping live invocation, reclaims dead PID lock.
    const lockDir = mkdtempSync(join(tmpdir(), 'lr-grep-lock-'));
    try {
      const release = acquireRunDirLock(lockDir);
      try {
        expect(await abortCode(async () => acquireRunDirLock(lockDir))).toBe('LR_RUN_LOCKED');
      } finally {
        release();
      }
      // Dead PID stale lock is automatically reclaimed.
      writeFileSync(join(lockDir, '.run.lock'), JSON.stringify({ pid: 999_999_999, token: 'dead', started_at: '2020-01-01T00:00:00Z' }), { mode: 0o600 });
      const reclaimed = acquireRunDirLock(lockDir);
      reclaimed();
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }

    // 5. Partial-export cleanup failure surfaces LR_EXPORT_CLEANUP with original error cause (#4),
    //    and segmented dry-run vs live export share the exact same sanitized byte cap rule (#7).
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-p3-'));
    try {
      const fixture = await buildFixtureBrain(gut, PHASE2_PAGES);
      try {
        const counters: GuardCounters = { refusals: {} };
        installGuards(fixture.engine, counters);
        await verifyReadOnly(fixture.engine);

        const capFailRoot = join(dir, 'cap-cleanup');
        mkdirSync(capFailRoot, { recursive: true, mode: 0o700 });
        let recordedDir = '';
        let caught: unknown = null;
        try {
          await openExportedBrain({
            gut,
            engine: fixture.engine,
            sourceId: 'default',
            exportRoot: capFailRoot,
            maxExportBytes: 50,
            diskUsagePct: () => 20,
            onBeforeExport: d => { recordedDir = d; },
            deleteDir: () => { throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'simulated rm refusal'); },
          });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(LiveRecallAbort);
        expect((caught as LiveRecallAbort).code).toBe('LR_EXPORT_CLEANUP');
        expect((caught as Error & { cause?: unknown }).cause).toBeInstanceOf(LiveRecallAbort);
        expect(((caught as Error & { cause?: LiveRecallAbort }).cause)?.code).toBe('LR_EXPORT_CAP');
        expect(recordedDir).not.toBe('');
        expect(existsSync(recordedDir)).toBe(true);
        rmSync(recordedDir, { recursive: true, force: true });

        // Segmented page whose raw body_bytes > maxExportBytes (while < PAGE_MAX_BYTES) but shrinks under maxExportBytes
        // after fence/sanitization passes BOTH dry-run and live export with identical sha256 and bytes (#7).
        const segEngine = Object.create(fixture.engine);
        segEngine.transaction = async (fn: (tx: any) => Promise<any>) => {
          return fixture.engine.transaction(async (realTx: any) => {
            const wrappedTx = Object.create(realTx);
            wrappedTx.executeRaw = async (sql: string, params?: unknown[]) => {
              if (/FROM pages p WHERE/i.test(sql)) {
                if ((params?.length ?? 0) >= 3) return [];
                return [{
                  id: '99999',
                  source_id: 'default',
                  slug: 'notes/fenced-seg',
                  type: 'note',
                  title: 'Fenced Segmented',
                  compiled_truth: null,
                  timeline: null,
                  frontmatter: {},
                  body_storage: 'segmented',
                  body_generation: 3,
                  body_bytes: 4096,
                }];
              }
              return realTx.executeRaw(sql, params);
            };
            return fn(wrappedTx);
          }, { readOnly: true });
        };
        const segLoader = async (subpath: string) => {
          const { importGbrain } = await import('../../eval/runner/gbrain-under-test.ts');
          const mod = await importGbrain<any>(gut, subpath);
          if (subpath === 'src/core/page-body/ingest.ts') {
            return {
              ...mod,
              materializeSegmentedBody: async () => ({
                compiled_truth: 'Short public line after fence removal.',
                timeline: '',
              }),
            };
          }
          return mod;
        };
        const segDry = await exportRemoteAccessiblePages({
          gut,
          engine: segEngine,
          sourceId: 'default',
          dryRun: true,
          exportRoot: dir,
          maxExportBytes: 1024,
          diskUsagePct: () => 20,
          loadGbrainModule: segLoader,
        });
        expect(segDry.within_export_cap).toBe(true);
        expect(segDry.within_disk_cap).toBe(true);
        expect(segDry.export_bytes).toBeLessThan(1024);

        const segLive = await openExportedBrain({
          gut,
          engine: segEngine,
          sourceId: 'default',
          exportRoot: dir,
          maxExportBytes: 1024,
          diskUsagePct: () => 20,
          loadGbrainModule: segLoader,
        });
        try {
          expect(segLive.stats.export_sha256).toBe(segDry.export_sha256);
          expect(segLive.stats.export_bytes).toBe(segDry.export_bytes);
        } finally {
          segLive.cleanup();
        }
      } finally {
        await fixture.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 6. estimateCost with --forms exact skips second-judge requirement/cost for particle grep rows (#8).
    const opusJudge = judgeFor('particle-1');
    const u = { input: 1000, output: 200, cache_read: 0, cache_write: 0, requests: 2 };
    const exactOnlySmoke: any[] = [
      { kind: 'answer', key: 'exact|t1|grep|particle-1', arm: 'grep', model: 'particle-1', status: 'answered', roles: { answer: { usage: u, usd: 0.01 } } },
      { kind: 'judge', key: 'exact|t1|grep|particle-1', judge: opusJudge, status: 'ok', usage: u, usd: 0.01 },
    ];
    const exactEst = estimateCost(exactOnlySmoke, 1000, 1000, 10, ['exact'], 100, ['particle-1'], ['grep'], null);
    expect(exactEst.second_judge_per_task_usd).toBe(0);
    expect(exactEst.paraphrase_usd).toBe(0);
    expect(exactEst.total_usd).toBeGreaterThan(0);
    expect(exactEst.passed).toBe(true);
    expect(() => estimateCost(exactOnlySmoke, 1000, 1000, 10, ['paraphrase'], 100, ['particle-1'], ['grep'], null)).toThrow(/second-judge/);

    // 7. runTaskSet preserves both LR_EXPORT_CLEANUP and original in-flight run error cause in finally (adversarial-native#2),
    //    and refuses an overlapping live invocation with LR_RUN_LOCKED without deleting tracked export dirs (#3).
    const failRunDir = mkdtempSync(join(tmpdir(), 'lr-grep-fin-'));
    try {
      const runDir = join(failRunDir, 'run');
      const expRoot = join(failRunDir, 'exp');
      mkdirSync(expRoot, { recursive: true, mode: 0o700 });
      const activeExport = mkdtempSync(join(expRoot, 'live-recall-grep-'));
      writeFileSync(join(activeExport, 'live.md'), 'active run export', { mode: 0o600 });
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(runDir, 'grep-exports.local.json'), JSON.stringify({ dirs: [activeExport] }), { mode: 0o600 });

      const deadFetch = (async () => new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
      const paid = scriptedPaid(failRunDir, deadFetch, 5);
      try {
        // While another invocation holds the run-dir lock, runTaskSet aborts LR_RUN_LOCKED without touching activeExport.
        const holdLock = acquireRunDirLock(runDir);
        try {
          expect(await abortCode(() => runTaskSet({
            out: runDir,
            gut,
            fixture: true,
            tasksPath: FIXTURE_TASKS,
            freezePath: null,
            databaseUrlEnv: 'UNUSED',
            forms: ['exact'],
            arms: ['grep'],
            models: ['claude-opus-5-5'],
            limit: 1,
            concurrency: 1,
            resume: false,
            windowNote: null,
            paid,
            exportRoot: expRoot,
            diskUsagePct: () => 20,
          }, () => {}))).toBe('LR_RUN_LOCKED');
          expect(existsSync(activeExport)).toBe(true);
        } finally {
          holdLock();
        }
        rmSync(activeExport, { recursive: true, force: true });
        rmSync(join(runDir, 'grep-exports.local.json'), { force: true });

        // When BOTH an in-flight fatal error (LR_PROVIDER_REJECTED) AND finally cleanup failure occur,
        // runTaskSet throws LR_EXPORT_CLEANUP with cause=LR_PROVIDER_REJECTED and records export_deleted: false.
        let errCaught: unknown = null;
        try {
          await runTaskSet({
            out: runDir,
            gut,
            fixture: true,
            tasksPath: FIXTURE_TASKS,
            freezePath: null,
            databaseUrlEnv: 'UNUSED',
            forms: ['exact'],
            arms: ['grep'],
            models: ['claude-opus-5-5'],
            limit: 1,
            concurrency: 1,
            resume: false,
            windowNote: null,
            paid,
            exportRoot: expRoot,
            diskUsagePct: () => 20,
            deleteExportDir: () => { throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'simulated finally cleanup refusal'); },
          }, () => {});
        } catch (e) {
          errCaught = e;
        }
        expect(errCaught).toBeInstanceOf(LiveRecallAbort);
        expect((errCaught as LiveRecallAbort).code).toBe('LR_EXPORT_CLEANUP');
        expect((errCaught as Error & { cause?: unknown }).cause).toBeInstanceOf(LiveRecallAbort);
        expect(((errCaught as Error & { cause?: LiveRecallAbort }).cause)?.code).toBe('LR_PROVIDER_REJECTED');
        const savedRun = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
        expect(savedRun.export_deleted).toBe(false);
        for (const d of savedRun.export_dirs ?? []) rmSync(d, { recursive: true, force: true });
      } finally {
        paid.guard.uninstall();
        paid.run.close({ finish: false });
      }
    } finally {
      rmSync(failRunDir, { recursive: true, force: true });
    }
  });

  test('runJudgeCheck reuses the opened brain and active grep export across label-floor extension steps without re-reading databaseUrlEnv (GST-4650)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-jc-reopen-'));
    const exportRoot = join(dir, 'export-root');
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    process.env.GBRAIN_AUDIT_DIR = dir;
    const dbEnv = 'LIVE_RECALL_GST4650_TEST_URL';
    const savedDbEnv = process.env[dbEnv];
    const parsedAll = parseTasks(fixtureText);
    const freezePath = join(dir, 'freeze.json');
    writeFileSync(freezePath, JSON.stringify(freezeSummary(fixtureText, parsedAll, parsedAll, gut), null, 2));

    let openCount = 0;
    let closeCount = 0;
    const openPostgres = async (gutArg: typeof gut, envName: string, counters: GuardCounters) => {
      openCount++;
      const source = process.env[envName];
      if (!source) throw new LiveRecallAbort('LR_NO_DATABASE_URL', 'env ' + envName + ' is empty');
      delete process.env[envName];
      const fb = await buildFixtureBrain(gutArg, PHASE2_PAGES);
      installGuards(fb.engine, counters);
      await verifyReadOnly(fb.engine);
      const schema = await checkSchema(fb.engine, gutArg);
      return {
        engine: fb.engine,
        barrier: 'no_write_privilege' as const,
        connection: 'session_pooler',
        ...schema,
        close: async () => {
          closeCount++;
          await fb.close();
        },
      };
    };

    const providers = scriptedGrepProviders(fixtureTasks);
    const paid = scriptedPaid(dir, providers.fetchImpl, 25);
    const out = join(dir, 'jc-run');
    const lines: string[] = [];
    const fetchBefore = globalThis.fetch;
    try {
      process.env[dbEnv] = 'postgresql://readonly@127.0.0.1:5432/synthetic_test';
      const { result, check } = await runJudgeCheck({
        out,
        gut,
        fixture: false,
        tasksPath: FIXTURE_TASKS,
        freezePath,
        databaseUrlEnv: dbEnv,
        forms: ['paraphrase'],
        arms: ['grep'],
        models: ['claude-opus-5-5'],
        limit: 2,
        concurrency: 2,
        resume: false,
        windowNote: null,
        paid,
        exportRoot,
        diskUsagePct: () => 25,
        openPostgres,
      }, l => lines.push(l), true);

      expect(result).toBe('complete');
      const n = check.n_tasks_checked;
      expect(n).toBeGreaterThan(12);
      expect(check.steps.map(s => s.n_tasks)).toEqual([2, 12, n]);
      expect(lines.filter(l => l.includes('adding frozen tasks up to'))).toHaveLength(2);
      // Brain opened once (env var deleted on step 1 and never re-read) and closed once after final step.
      expect(openCount).toBe(1);
      expect(closeCount).toBe(1);
      expect(process.env[dbEnv]).toBeUndefined();
      // Only one grep export created and reused across all extension steps, then deleted and verified gone.
      expect(lines.filter(l => l.startsWith('grep export ready:'))).toHaveLength(1);
      expect(readdirSync(exportRoot)).toEqual([]);
      expect(existsSync(taskPaths(out).runLock)).toBe(false);
      expect(globalThis.fetch).toBe(fetchBefore);
      const run = JSON.parse(readFileSync(taskPaths(out).run, 'utf8'));
      expect(run.export_dirs).toHaveLength(1);
      expect(run.export_deleted).toBe(true);
      expect(run.custody.export_deleted).toBe(true);
      expect(run.custody.readonly_verified_end).toBe(true);
      expect(run.kept_ids.slice(0, 12)).toEqual(spread(fixtureTasks, 12).map(t => t.id));
    } finally {
      if (savedDbEnv === undefined) delete process.env[dbEnv];
      else process.env[dbEnv] = savedDbEnv;
      paid.guard.uninstall();
      paid.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('runJudgeCheck tears down shared brain, grep export, lock and fetch watcher when an extension step aborts (GST-4650)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-jc-reopen-err-'));
    const exportRootErr = join(dir, 'export-root-err');
    mkdirSync(exportRootErr, { recursive: true, mode: 0o700 });
    process.env.GBRAIN_AUDIT_DIR = dir;
    const dbEnv = 'LIVE_RECALL_GST4650_ERR_TEST_URL';
    const savedDbEnv = process.env[dbEnv];
    const parsedAll = parseTasks(fixtureText);
    const freezePath = join(dir, 'freeze.json');
    writeFileSync(freezePath, JSON.stringify(freezeSummary(fixtureText, parsedAll, parsedAll, gut), null, 2));

    const providers = scriptedGrepProviders(fixtureTasks);
    let errOpens = 0;
    let errCloses = 0;
    let seenAnswers = 0;
    const failStep2Fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const isAnthropicAnswer = String(input).includes('anthropic') && Array.isArray(body.tools) && body.tools.some((t: any) => t.name === 'grep');
      if (isAnthropicAnswer && ++seenAnswers > 4) {
        return new Response(JSON.stringify({ error: { type: 'authentication_error', message: 'simulated step-2 fatal auth error' } }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return providers.fetchImpl(input, init);
    }) as typeof fetch;
    const paidErr = scriptedPaid(dir, failStep2Fetch, 25);
    const outErr = join(dir, 'jc-run-err');
    const fetchBefore = globalThis.fetch;
    try {
      process.env[dbEnv] = 'postgresql://readonly@127.0.0.1:5432/synthetic_test_err';
      const code = await abortCode(() => runJudgeCheck({
        out: outErr,
        gut,
        fixture: false,
        tasksPath: FIXTURE_TASKS,
        freezePath,
        databaseUrlEnv: dbEnv,
        forms: ['paraphrase'],
        arms: ['grep'],
        models: ['claude-opus-5-5'],
        limit: 2,
        concurrency: 1,
        resume: false,
        windowNote: null,
        paid: paidErr,
        exportRoot: exportRootErr,
        diskUsagePct: () => 25,
        openPostgres: async (gutArg, envName, counters) => {
          errOpens++;
          const src = process.env[envName];
          if (!src) throw new LiveRecallAbort('LR_NO_DATABASE_URL', 'env ' + envName + ' is empty');
          delete process.env[envName];
          const fb = await buildFixtureBrain(gutArg, PHASE2_PAGES);
          installGuards(fb.engine, counters);
          await verifyReadOnly(fb.engine);
          const schema = await checkSchema(fb.engine, gutArg);
          return { engine: fb.engine, barrier: 'no_write_privilege' as const, connection: 'session_pooler', ...schema, close: async () => { errCloses++; await fb.close(); } };
        },
      }, () => {}, true));
      expect(code).toBe('LR_PROVIDER_REJECTED');
      expect(errOpens).toBe(1);
      expect(errCloses).toBe(1);
      expect(readdirSync(exportRootErr)).toEqual([]);
      expect(existsSync(taskPaths(outErr).runLock)).toBe(false);
      expect(globalThis.fetch).toBe(fetchBefore);
      const runErrJson = JSON.parse(readFileSync(taskPaths(outErr).run, 'utf8'));
      expect(runErrJson.export_dirs).toHaveLength(1);
      expect(runErrJson.export_deleted).toBe(true);
      expect(runErrJson.custody.export_deleted).toBe(true);
    } finally {
      if (savedDbEnv === undefined) delete process.env[dbEnv];
      else process.env[dbEnv] = savedDbEnv;
      paidErr.guard.uninstall();
      paidErr.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('runJudgeCheck acquires the run lock before touching judge-check.json so a concurrent run cannot delete an active receipt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-jc-lock-order-'));
    const out = join(dir, 'jc-locked');
    mkdirSync(out, { recursive: true, mode: 0o700 });
    const sentinel = JSON.stringify({ sentinel: true, passed: true }) + '\n';
    writeFileSync(taskPaths(out).judgeCheck, sentinel);
    writeFileSync(taskPaths(out).runLock, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + '\n');
    const paid = scriptedPaid(dir, scriptedGrepProviders(fixtureTasks).fetchImpl, 25);
    try {
      const code = await abortCode(() => runJudgeCheck({
        out,
        gut,
        fixture: true,
        tasksPath: FIXTURE_TASKS,
        freezePath: null,
        databaseUrlEnv: 'LIVE_RECALL_UNUSED',
        forms: ['paraphrase'],
        arms: ['grep'],
        models: ['claude-opus-5-5'],
        limit: 1,
        concurrency: 1,
        resume: false,
        windowNote: null,
        paid,
        diskUsagePct: () => 25,
      }, () => {}, false));
      expect(code).toBe('LR_RUN_LOCKED');
      expect(readFileSync(taskPaths(out).judgeCheck, 'utf8')).toBe(sentinel);
    } finally {
      paid.guard.uninstall();
      paid.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('export uses p.id PK-cursor pagination without COLLATE C and produces identical export_sha256 regardless of DB id order', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-pk-cursor-'));
    try {
      const pages = [
        { slug: 'z/zeta', title: 'Zeta', body: 'zeta body' },
        { slug: 'a/alpha', title: 'Alpha', body: 'alpha body' },
        { slug: 'notes/a', title: 'Short A', body: 'prefix slug' },
        { slug: 'notes/a-hyphen', title: 'Hyphen A', body: 'hyphen sorts before dot in relPath' },
        { slug: 'm/middle', title: 'Middle', body: 'middle body' },
        { slug: 'notes/u-＀', title: 'BMP High', body: 'UTF-8 0xEF 0xBC 0x80' },
        { slug: 'notes/u-😀', title: 'Astral Emoji', body: 'UTF-8 0xF0 0x9F 0x98 0x80' },
      ];

      const seedBrain = async (order: typeof pages, gapBefore: number) => {
        const b = await buildFixtureBrain(gut, PHASE2_PAGES);
        await b.engine.executeRaw('SET default_transaction_read_only = off');
        await b.engine.executeRaw("DELETE FROM pages");
        for (let i = 0; i < gapBefore; i++) {
          await b.engine.executeRaw(
            `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id, deleted_at)
             VALUES ($1, 'note', 'Deleted Gap', 'gone', '', '{}'::jsonb, 'default', now())`,
            ['deleted/gap-' + i],
          );
        }
        for (const p of order) {
          await b.engine.executeRaw(
            `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id)
             VALUES ($1, 'note', $2, $3, '', '{}'::jsonb, 'default')`,
            [p.slug, p.title, p.body],
          );
        }
        await b.engine.executeRaw('SET default_transaction_read_only = on');
        installGuards(b.engine, { refusals: {} });
        await verifyReadOnly(b.engine);
        return b;
      };

      const brainA = await seedBrain(pages, 0);
      try {
        const brainB = await seedBrain([...pages].reverse(), 17);
        try {
          const seenBatchQueries: Array<{ sql: string; params: unknown[] }> = [];
          const spyEngine = Object.create(brainA.engine);
          spyEngine.transaction = (fn: any, opts?: any) =>
            brainA.engine.transaction(async (realTx: any) => {
              const wrappedTx = Object.create(realTx);
              wrappedTx.executeRaw = (sql: string, params?: unknown[]) => {
                if (/FROM pages p WHERE/i.test(sql)) {
                  seenBatchQueries.push({ sql, params: [...(params ?? [])] });
                }
                return realTx.executeRaw(sql, params);
              };
              return fn(wrappedTx);
            }, opts);

          const dryA = await exportRemoteAccessiblePages({
            gut,
            engine: spyEngine,
            sourceId: 'default',
            exportRoot: workRoot,
            dryRun: true,
            batchSize: 2,
            diskUsagePct: () => 20,
          });

          expect(seenBatchQueries.length).toBeGreaterThanOrEqual(4);
          expect(seenBatchQueries[0]!.sql).not.toMatch(/COLLATE\s+"?C"?/i);
          expect(seenBatchQueries[0]!.sql).toMatch(/ORDER\s+BY\s+p\.id\s+ASC\s+LIMIT\s+\$2/i);
          expect(seenBatchQueries[0]!.params).toEqual(['default', 2]);
          let prevCursor: bigint | null = null;
          for (const q of seenBatchQueries.slice(1)) {
            expect(q.sql).not.toMatch(/COLLATE\s+"?C"?/i);
            expect(q.sql).toMatch(/AND\s+p\.id\s*>\s*\$2::bigint\s+ORDER\s+BY\s+p\.id\s+ASC\s+LIMIT\s+\$3/i);
            expect(q.params).toHaveLength(3);
            expect(q.params[0]).toBe('default');
            expect(q.params[2]).toBe(2);
            const cursor = BigInt(String(q.params[1]));
            if (prevCursor !== null) expect(cursor).toBeGreaterThan(prevCursor);
            prevCursor = cursor;
          }

          const dryB = await exportRemoteAccessiblePages({
            gut,
            engine: brainB.engine,
            sourceId: 'default',
            exportRoot: workRoot,
            dryRun: true,
            batchSize: 2,
            diskUsagePct: () => 20,
          });

          const liveA = await openExportedBrain({
            gut,
            engine: brainA.engine,
            sourceId: 'default',
            exportRoot: workRoot,
            batchSize: 2,
            diskUsagePct: () => 20,
          });
          try {
            const liveB = await openExportedBrain({
              gut,
              engine: brainB.engine,
              sourceId: 'default',
              exportRoot: workRoot,
              batchSize: 3,
              diskUsagePct: () => 20,
            });
            try {
              expect(dryA.export_file_count).toBe(pages.length);
              expect(dryB.export_file_count).toBe(pages.length);
              expect(dryA.export_bytes).toBe(dryB.export_bytes);
              expect(dryA.export_sha256).toBe(dryB.export_sha256);
              expect(liveA.stats.export_sha256).toBe(dryA.export_sha256);
              expect(liveB.stats.export_sha256).toBe(dryA.export_sha256);

              // Independently compute expected manifest digest in exact UTF-8 / POSIX C byte order:
              // notes/a-hyphen.md ('-' 0x2D) precedes notes/a.md ('.' 0x2E), and
              // notes/u-＀.md (0xEF) precedes notes/u-😀.md (0xF0), opposite UTF-16 order.
              expect('😀' < '＀').toBe(true);
              const expectedUtf8Order = [
                'a/alpha.md',
                'm/middle.md',
                'notes/a-hyphen.md',
                'notes/a.md',
                'notes/u-＀.md',
                'notes/u-😀.md',
                'z/zeta.md',
              ];
              const entryByPath = new Map(
                pages.map(p => {
                  const relPath = slugToRelativeMdPath(p.slug);
                  const buf = readFileSync(join(liveA.dir, relPath));
                  return [relPath, { relPath, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length }];
                }),
              );
              const manualUtf8Hash = createHash('sha256').update(EXPORT_DIGEST_VERSION_PREFIX);
              for (const relPath of expectedUtf8Order) {
                const e = entryByPath.get(relPath)!;
                manualUtf8Hash.update(Buffer.from(e.relPath, 'utf8')).update('\0' + e.bytes + '\0' + e.sha256 + '\0');
              }
              const expectedHex = manualUtf8Hash.digest('hex');

              const manualUtf16Hash = createHash('sha256').update(EXPORT_DIGEST_VERSION_PREFIX);
              for (const relPath of [...expectedUtf8Order].sort()) {
                const e = entryByPath.get(relPath)!;
                manualUtf16Hash.update(Buffer.from(e.relPath, 'utf8')).update('\0' + e.bytes + '\0' + e.sha256 + '\0');
              }
              expect(expectedHex).not.toBe(manualUtf16Hash.digest('hex'));

              const manifestEntries = [...entryByPath.values()];
              expect(dryA.export_sha256).toBe(expectedHex);
              expect(computeExportDigest(manifestEntries)).toBe(expectedHex);
              expect(computeExportDigest([...manifestEntries].reverse())).toBe(expectedHex);
            } finally {
              liveB.cleanup();
            }
          } finally {
            liveA.cleanup();
          }

          // Verify zero and negative primary keys are NOT dropped by the first batch.
          const brainNonPos = await buildFixtureBrain(gut, PHASE2_PAGES);
          try {
            await brainNonPos.engine.executeRaw('SET default_transaction_read_only = off');
            await brainNonPos.engine.executeRaw('DELETE FROM pages');
            await brainNonPos.engine.executeRaw(
              `INSERT INTO pages (id, slug, type, title, compiled_truth, timeline, frontmatter, source_id)
               VALUES (-5, 'notes/neg', 'note', 'Neg', 'neg body', '', '{}'::jsonb, 'default'),
                      (0, 'notes/zero', 'note', 'Zero', 'zero body', '', '{}'::jsonb, 'default'),
                      (1, 'notes/one', 'note', 'One', 'one body', '', '{}'::jsonb, 'default'),
                      (2, 'notes/two', 'note', 'Two', 'two body', '', '{}'::jsonb, 'default')`,
            );
            await brainNonPos.engine.executeRaw('SET default_transaction_read_only = on');
            installGuards(brainNonPos.engine, { refusals: {} });
            await verifyReadOnly(brainNonPos.engine);

            const nonPosDry = await exportRemoteAccessiblePages({
              gut,
              engine: brainNonPos.engine,
              sourceId: 'default',
              exportRoot: workRoot,
              dryRun: true,
              batchSize: 2,
              diskUsagePct: () => 20,
            });
            expect(nonPosDry.export_file_count).toBe(4);
            const nonPosLive = await openExportedBrain({
              gut,
              engine: brainNonPos.engine,
              sourceId: 'default',
              exportRoot: workRoot,
              batchSize: 2,
              diskUsagePct: () => 20,
            });
            try {
              expect(nonPosLive.stats.export_file_count).toBe(4);
              expect(nonPosLive.stats.export_sha256).toBe(nonPosDry.export_sha256);
              expect(existsSync(join(nonPosLive.dir, 'notes/neg.md'))).toBe(true);
              expect(existsSync(join(nonPosLive.dir, 'notes/zero.md'))).toBe(true);
            } finally {
              nonPosLive.cleanup();
            }
          } finally {
            await brainNonPos.close();
          }

          // Verify exclusive file creation ('wx') aborts with LR_EXPORT_UNSAFE_SLUG on an existing-file collision and cleans up.
          const wxRoot = join(workRoot, 'wx-collision');
          mkdirSync(wxRoot, { recursive: true, mode: 0o700 });
          expect(await abortCode(() => openExportedBrain({
            gut,
            engine: brainA.engine,
            sourceId: 'default',
            exportRoot: wxRoot,
            batchSize: 2,
            diskUsagePct: () => 20,
            onBeforeExport: exportDir => {
              mkdirSync(join(exportDir, 'a'), { recursive: true, mode: 0o700 });
              writeFileSync(join(exportDir, 'a/alpha.md'), 'pre-existing collision', { mode: 0o600 });
            },
          }))).toBe('LR_EXPORT_UNSAFE_SLUG');
          expect(readdirSync(wxRoot)).toEqual([]);

          // Verify non-decimal integer syntax (e.g., hex '0x5') is refused with LR_SCHEMA_MISMATCH.
          const hexIdEngine = Object.create(brainA.engine);
          hexIdEngine.transaction = (fn: any, opts?: any) =>
            brainA.engine.transaction(async (realTx: any) => {
              const wrappedTx = Object.create(realTx);
              wrappedTx.executeRaw = (sql: string, params?: unknown[]) => {
                if (/FROM pages p WHERE/i.test(sql)) {
                  return Promise.resolve([{
                    id: '0x5',
                    source_id: 'default',
                    slug: 'notes/hex-id',
                    type: 'note',
                    title: 'Hex',
                    compiled_truth: 'body',
                    timeline: '',
                    frontmatter: {},
                  }]);
                }
                return realTx.executeRaw(sql, params);
              };
              return fn(wrappedTx);
            }, opts);
          expect(await abortCode(() => exportRemoteAccessiblePages({
            gut,
            engine: hexIdEngine,
            sourceId: 'default',
            exportRoot: workRoot,
            dryRun: true,
            batchSize: 1,
            diskUsagePct: () => 20,
          }))).toBe('LR_SCHEMA_MISMATCH');

        // Verify an entire JS-skipped middle batch still advances p.id cursor and exports later rows without dropping or looping.
        const brainSkip = await buildFixtureBrain(gut, PHASE2_PAGES);
        try {
          await brainSkip.engine.executeRaw('SET default_transaction_read_only = off');
          await brainSkip.engine.executeRaw('DELETE FROM pages');
          await brainSkip.engine.executeRaw(
            `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id)
             VALUES ('z/before-skip-1', 'note', 'Before 1', 'ok 1', '', '{}'::jsonb, 'default'),
                    ('z/before-skip-2', 'note', 'Before 2', 'ok 2', '', '{}'::jsonb, 'default'),
                    ('m/skip-1', 'note', 'Skip 1', 'skip 1', '', '{"js_skip":true}'::jsonb, 'default'),
                    ('m/skip-2', 'note', 'Skip 2', 'skip 2', '', '{"js_skip":true}'::jsonb, 'default'),
                    ('a/after-skip', 'note', 'After', 'ok 3', '', '{}'::jsonb, 'default')`,
          );
          await brainSkip.engine.executeRaw('SET default_transaction_read_only = on');
          installGuards(brainSkip.engine, { refusals: {} });
          await verifyReadOnly(brainSkip.engine);

          const skipStats = await exportRemoteAccessiblePages({
            gut,
            engine: brainSkip.engine,
            sourceId: 'default',
            exportRoot: workRoot,
            dryRun: true,
            batchSize: 2,
            diskUsagePct: () => 20,
            loadGbrainModule: async subpath => {
              const { importGbrain } = await import('../../eval/runner/gbrain-under-test.ts');
              const mod = await importGbrain<any>(gut, subpath);
              if (subpath === 'src/core/search/private-visibility.ts') {
                return {
                  ...mod,
                  isPrivatePage: (p: any) => Boolean(p?.frontmatter?.js_skip) || mod.isPrivatePage(p),
                };
              }
              return mod;
            },
          });
          expect(skipStats.export_file_count).toBe(3);
          expect(skipStats.skipped_private_or_unsafe).toBe(2);
        } finally {
          await brainSkip.close();
        }

        // Verify file/directory slug collision aborts identically in reverse DB id order (child dir before file).
        const brainRevCol = await buildFixtureBrain(gut, PHASE2_PAGES);
        try {
          await brainRevCol.engine.executeRaw('SET default_transaction_read_only = off');
          await brainRevCol.engine.executeRaw('DELETE FROM pages');
          await brainRevCol.engine.executeRaw(
            `INSERT INTO pages (slug, type, title, compiled_truth, timeline, frontmatter, source_id)
             VALUES ('collidea.md/child', 'note', 'B', 'text b', '', '{}'::jsonb, 'default'),
                    ('collidea', 'note', 'A', 'text a', '', '{}'::jsonb, 'default')`,
          );
          await brainRevCol.engine.executeRaw('SET default_transaction_read_only = on');
          installGuards(brainRevCol.engine, { refusals: {} });
          expect(await abortCode(() => exportRemoteAccessiblePages({
            gut,
            engine: brainRevCol.engine,
            sourceId: 'default',
            exportRoot: workRoot,
            dryRun: true,
            batchSize: 1,
            diskUsagePct: () => 20,
          }))).toBe('LR_EXPORT_UNSAFE_SLUG');
        } finally {
          await brainRevCol.close();
        }

        // Verify a non-advancing cursor fails closed with LR_SCHEMA_MISMATCH rather than looping forever.
        const stalledEngine = Object.create(brainA.engine);
        stalledEngine.transaction = (fn: any, opts?: any) =>
          brainA.engine.transaction(async (realTx: any) => {
            const wrappedTx = Object.create(realTx);
            wrappedTx.executeRaw = (sql: string, params?: unknown[]) => {
              if (/FROM pages p WHERE/i.test(sql)) {
                return Promise.resolve([{
                  id: '5',
                  source_id: 'default',
                  slug: 'notes/stalled',
                  type: 'note',
                  title: 'Stalled',
                  compiled_truth: 'body',
                  timeline: '',
                  frontmatter: {},
                }]);
              }
              return realTx.executeRaw(sql, params);
            };
            return fn(wrappedTx);
          }, opts);
        expect(await abortCode(() => exportRemoteAccessiblePages({
          gut,
          engine: stalledEngine,
          sourceId: 'default',
          exportRoot: workRoot,
          dryRun: true,
          batchSize: 1,
          diskUsagePct: () => 20,
        }))).toBe('LR_SCHEMA_MISMATCH');
        } finally {
          await brainB.close();
        }
      } finally {
        await brainA.close();
      }
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('runJudgeCheck does not publish judge-check.json when export cleanup fails at teardown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-jc-cleanup-gate-'));
    const exportRoot = join(dir, 'export-root');
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    process.env.GBRAIN_AUDIT_DIR = dir;
    const dbEnv = 'LIVE_RECALL_CLEANUP_GATE_URL';
    const savedDbEnv = process.env[dbEnv];
    const parsedAll = parseTasks(fixtureText);
    const freezePath = join(dir, 'freeze.json');
    writeFileSync(freezePath, JSON.stringify(freezeSummary(fixtureText, parsedAll, parsedAll, gut), null, 2));

    const providers = scriptedGrepProviders(fixtureTasks);
    let lockedExportRoot = false;
    const lockingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!lockedExportRoot && process.getuid?.() !== 0 && readdirSync(exportRoot).length > 0) {
        chmodSync(exportRoot, 0o500);
        lockedExportRoot = true;
      }
      return providers.fetchImpl(input, init);
    }) as typeof fetch;
    const paid = scriptedPaid(dir, lockingFetch, 25);
    const out = join(dir, 'jc-cleanup-fail');
    try {
      process.env[dbEnv] = 'postgresql://readonly@127.0.0.1:5432/synthetic_cleanup_test';
      const code = await abortCode(() => runJudgeCheck({
        out,
        gut,
        fixture: false,
        tasksPath: FIXTURE_TASKS,
        freezePath,
        databaseUrlEnv: dbEnv,
        forms: ['paraphrase'],
        arms: ['grep'],
        models: ['claude-opus-5-5'],
        limit: 1,
        concurrency: 1,
        resume: false,
        windowNote: null,
        paid,
        exportRoot,
        diskUsagePct: () => 25,
        openPostgres: async (gutArg, envName, counters) => {
          const src = process.env[envName];
          if (!src) throw new LiveRecallAbort('LR_NO_DATABASE_URL', 'env ' + envName + ' is empty');
          delete process.env[envName];
          const fb = await buildFixtureBrain(gutArg, PHASE2_PAGES);
          installGuards(fb.engine, counters);
          await verifyReadOnly(fb.engine);
          const schema = await checkSchema(fb.engine, gutArg);
          return {
            engine: fb.engine,
            barrier: 'no_write_privilege' as const,
            connection: 'session_pooler',
            ...schema,
            close: async () => {
              await fb.close();
              if (process.getuid?.() === 0) throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'simulated cleanup failure as root');
            },
          };
        },
      }, () => {}, false));
      expect(code).not.toBe('none');
      expect(existsSync(taskPaths(out).judgeCheck)).toBe(false);
      expect(existsSync(taskPaths(out).runLock)).toBe(false);
      if (process.getuid?.() !== 0) {
        expect(code).toMatch(/EACCES|LR_EXPORT_CLEANUP/);
        const runAfter = JSON.parse(readFileSync(taskPaths(out).run, 'utf8'));
        expect(runAfter.export_deleted).toBe(false);
        expect(runAfter.custody.export_deleted).toBe(false);
      }
    } finally {
      try { chmodSync(exportRoot, 0o700); } catch {}
      if (savedDbEnv === undefined) delete process.env[dbEnv];
      else process.env[dbEnv] = savedDbEnv;
      paid.guard.uninstall();
      paid.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

