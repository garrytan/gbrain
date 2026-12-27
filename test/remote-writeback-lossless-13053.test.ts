/**
 * #13053: a remote write of a whole page never drops text its writer's read left out: rows of a facts example quoted in
 * code, a facts table over one read window, everything after a facts or takes marker with no partner, and the takes fence.
 * Text sent back as it was read changes nothing.
 *
 * Runs on PGLite and, when DATABASE_URL is set, live PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence } from '../src/core/facts-fence.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { assertNoHiddenText, keepHiddenText } from '../src/core/persistence/hidden-text.ts';
import { prepareStreamedUpload } from '../src/core/persistence/upload-streamed.ts';
import { prepareManagedSyncMutation } from '../src/core/persistence/sync-prepare.ts';
import { prepareReconcileResult } from '../src/core/persistence/reconcile-prepare.ts';
import { reconcileCanonical } from '../src/core/persistence/reconcile-merge.ts';
import type { ReconcileState } from '../src/core/persistence/reconcile-state.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { materializeSegmentedBody } from '../src/core/page-body/ingest.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const BEGIN = `\`${FACTS_FENCE_BEGIN}\``;
const factRow = (n: number, claim: string, visibility: 'world' | 'private' = 'world') =>
  `| ${n} | ${claim} | fact | 1.0 | ${visibility} | high | 2026-01-15 |  | note |  |`;
const facts = (...rows: string[]) => [FACTS_FENCE_BEGIN,
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', ...rows, FACTS_FENCE_END].join('\n');
const withEntity = (table: string) => table.replace('| # |', '| # | Entity |').replace('|---|', '|---|---|').replace(/^\| (\d+) \|/m, '| $1 | people/alice-example |');
const takes = (claim: string) => [TAKES_FENCE_BEGIN, '| # | claim | kind | who | weight | since | source |',
  '|---|-------|------|-----|--------|-------|--------|', `| 1 | ${claim} | take | alice-example | 0.8 | 2026-01 | note |`, TAKES_FENCE_END].join('\n');
const code = (...lines: string[]) => ['```markdown', ...lines, '```'].join('\n');
const paragraphs = (...parts: string[]) => parts.join('\n\n');
const doc = (body: string, type = 'note', title = 'Example Page') => `---\ntitle: ${title}\ntype: ${type}\n---\n\n${body}\n`;
const auth = { token: 'synthetic-token', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' },
  scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'], takesHoldersAllowList: ['world'] };

/** Pages whose remote read hides text no other guard keeps. */
const HIDING_PAGES: Record<string, string> = {
  'inline mention above prose': paragraphs('Intro.', `Facts open with ${BEGIN}.`, 'Hidden renewal terms.'),
  'mention above a live facts table': paragraphs('Intro.', `Facts open with ${BEGIN}.`, 'Hidden prose.', '## Facts',
    facts(factRow(1, 'Speaks Japanese'), factRow(2, 'Advises Acme Example'), factRow(3, 'Hidden pay note', 'private'))),
  'quoted example with a private row': paragraphs('Format:', code(facts(factRow(1, 'Hidden example row', 'private'))), 'After.'),
  'quoted example that does not parse': paragraphs('Sketch:', code(FACTS_FENCE_BEGIN, '| 1 | HIDDEN-SKETCH |', FACTS_FENCE_END), 'After.'),
  'facts mention above a live take': paragraphs('Intro.', `Marker ${BEGIN}.`, 'Hidden middle.', takes('Fund A closes in Q4'), 'Hidden end.'),
  'facts markers quoted around a live take': paragraphs('Intro.', `Open ${BEGIN}.`, takes('Widget Co doubles'), `Close \`${FACTS_FENCE_END}\`.`, 'Hidden end.'),
  'mention in the timeline': paragraphs('Body.', '<!-- timeline -->', '- **2026-01-10** | note — First.',
    `- **2026-01-11** | note — Discussed ${BEGIN}.`, '- **2026-01-12** | note — Hidden entry.'),
  'takes mention above prose': paragraphs(`Takes open with \`${TAKES_FENCE_BEGIN}\`.`, 'Hidden takes prose.'),
};
const HIDDEN_EXAMPLE = code(facts(factRow(1, 'Hidden row', 'private')));
const EXAMPLE = code(facts(factRow(1, 'Example row')));
const EXAMPLE_TAKE = code(takes('Example take'));
const STRUCK = '| 2 | ~~Struck row~~ | fact | 1 | world | high | 2026-01-15 | 2026-02-01 | note | forgotten: example |';
/**
 * Pages that quote markers once or twice. `replace` is the answer to a write that sends the page back, `change` to one
 * that sends only a change (`edit`: edit_page's own). `held`: the fact behind the live row is private, so reads omit it.
 */
const QUOTING_PAGES: Record<string, { body: string; replace: string; change: string; edit?: string; segmented?: true; held?: true }> = {
  'one quoted facts marker': { replace: 'invalid_params', change: 'stores', body: paragraphs('First beta note.', `Facts open with ${BEGIN}.`, 'Hidden end.') },
  'two quoted facts markers without an end marker': { replace: 'invalid_params', change: 'stores', body: paragraphs('First beta note.', `Facts open with ${BEGIN}.`, 'Hidden middle.', `Again ${BEGIN}.`, 'Hidden end.') },
  'two quoted facts examples with a private row': { replace: 'invalid_params', change: 'stores', body: paragraphs('First beta note.', HIDDEN_EXAMPLE, 'Between.', HIDDEN_EXAMPLE, 'End.') },
  'two quoted facts examples with world rows': { replace: 'stores', change: 'stores', body: paragraphs('First beta note.', EXAMPLE, 'Between.', EXAMPLE, 'End.') },
  'quoted facts examples the read lays out anew': { replace: 'stores', change: 'stores', body: paragraphs('First beta note.', code(facts(factRow(1, 'Example row').replace('1.0', '1'), STRUCK)), 'Between.', code(facts()), 'End.') },
  'a quoted facts example with a line that is not a row': { replace: 'invalid_params', change: 'stores', body: paragraphs('First beta note.', code(facts(factRow(1, 'Example row'), 'Hidden line.')), 'End.') },
  'a quoted facts example with a held row': { held: true, replace: 'invalid_params', change: 'stores', body: paragraphs('First beta note.', facts(factRow(1, 'Hidden held row')).replace('\n|', '\n\n|'), code(facts(factRow(1, 'Hidden example row'))), 'End.') },
  'two quoted takes examples': { replace: 'invalid_params', change: 'invalid_params', body: paragraphs('First beta note.', code(takes('Hidden take')), 'Between.', code(takes('Hidden take')), 'End.') },
  'two quoted facts examples with world rows, stored in segments': { segmented: true, replace: 'stores', change: 'stores', edit: 'invalid_fence', body: paragraphs('First beta note.', EXAMPLE, 'Between.', EXAMPLE) },
  'a quoted facts example with a struck-out row, stored in segments': { segmented: true, replace: 'invalid_params', change: 'stores', body: paragraphs('First beta note.', code(facts(factRow(1, 'Example row'), STRUCK.replace('Struck', 'Hidden')))) },
  'two quoted facts examples, stored in segments': { segmented: true, replace: 'invalid_params', change: 'stores', edit: 'invalid_fence', body: paragraphs('First beta note.', HIDDEN_EXAMPLE, 'Between.', HIDDEN_EXAMPLE) },
  'two quoted facts markers, stored in segments': { segmented: true, replace: 'invalid_params', change: 'stores', edit: 'invalid_fence', body: paragraphs('First beta note.', `Facts open with ${BEGIN}.`, 'Hidden middle.', `Again ${BEGIN}.`) },
  'no marker': { replace: 'stores', change: 'stores', body: paragraphs('First beta note.', 'End.') },
};
/** Pages older versions could store: two facts fences, the first one cut short for a remote reader by a marker in a row. */
const twoFences = (claim: string, change = (table: string) => table) => paragraphs('# Legacy', change(facts(factRow(1, claim))), 'Hidden prose between fences.', change(facts(factRow(2, 'Second fence claim'))));
const LEGACY_PAGES: Record<string, { slug: string; body: string }> = {
  'all columns, a facts begin marker in a row': { slug: 'people/legacy-full-begin-example', body: twoFences(`See ${BEGIN}`) },
  'all columns, a takes end marker in a row': { slug: 'people/legacy-full-takes-end-example', body: twoFences(`Note ${TAKES_FENCE_END} here`) },
  'all columns, a holding page with an entity column': { slug: 'people/memory/unattributed', body: twoFences(`Quoted ${BEGIN} row`, withEntity) },
  ...Object.fromEntries([
  ['a facts begin marker quoted in a row', 'people/legacy-quoted-begin-example', '', `See ${BEGIN}`],
  ['a takes end marker in a row', 'people/legacy-takes-end-example', '', `Note ${TAKES_FENCE_END} here`],
  ['a holding page with an entity column', 'memory/unattributed', 'people/alice-example | ', `Quoted ${BEGIN} row`],
].map(([name, slug, entity, claim]) => [name!, { slug: slug!, body: paragraphs('# Legacy',
  [FACTS_FENCE_BEGIN, `| # | ${entity && 'Entity | '}Claim | Visibility | Recorded | Source |`, `|---|${entity && '---|'}---|---|---|---|`,
    `| 1 | ${entity}${claim} | world | 2026-01-01 | test |`, FACTS_FENCE_END].join('\n'),
  'Hidden prose between fences.', facts(factRow(2, 'Second fence claim'))) }])),
};

/**
 * Every remote operation that can change a stored page, on two pages with text remote reads hide: `split`, a facts table
 * over one read window, and `quoted`, everything after a facts marker quoted in code. The answer is 'stores' (the write
 * lands and the hidden text is still there) or the refusal code. Only a write that sends the page's text may be refused
 * for the text it would drop.
 */
type PageWrite = { op: string; split: string; quoted: string; params: (page: { slug: string; to: string; version: number; fact: number; take: number; content: string }) => Record<string, unknown> };
const PAGE_WRITES: PageWrite[] = [
  { op: 'put_page', split: 'invalid_params', quoted: 'invalid_params', params: ({ content }) => ({ content, wait_ms: 25_000 }) },
  { op: 'put_pages', split: 'invalid_params', quoted: 'invalid_params', params: ({ content }) => ({ content }) },
  { op: 'capture', split: 'invalid_params', quoted: 'invalid_params', params: ({ content }) => ({ content }) },
  { op: 'commit_page_upload', split: 'invalid_params', quoted: 'invalid_params', params: ({ content }) => ({ mode: 'replace', text: content }) },
  { op: 'commit_page_upload', split: 'stores', quoted: 'stores', params: () => ({ mode: 'append', text: 'Uploaded line.' }) },
  { op: 'edit_page', split: 'stores', quoted: 'stores', params: () => ({ edits: [{ old_text: 'Intro.', new_text: 'Edited.' }] }) },
  { op: 'edit_page', split: 'stores', quoted: 'stores', params: () => ({ edits: [{ old_text: 'Example Page', new_text: 'New Title' }] }) },
  { op: 'edit_page', split: 'stores', quoted: 'edit_invalid', params: () => ({ section: { heading: 'Log', mode: 'append', content: 'Section line.' } }) },
  { op: 'revert_version', split: 'page_body_segmented', quoted: 'invalid_params', params: ({ version }) => ({ version_id: version }) },
  { op: 'append_page', split: 'stores', quoted: 'stores', params: () => ({ text: 'Appended line.', region: 'truth', wait_ms: 25_000 }) },
  { op: 'append_page', split: 'stores', quoted: 'stores', params: () => ({ text: '- **2026-10-01** | note — Appended entry.', region: 'timeline', wait_ms: 25_000 }) },
  { op: 'add_timeline_entry', split: 'stores', quoted: 'stores', params: () => ({ date: '2026-10-02', summary: 'Added entry' }) },
  { op: 'add_tag', split: 'stores', quoted: 'stores', params: () => ({ tag: 'example-tag' }) },
  { op: 'remove_tag', split: 'stores', quoted: 'stores', params: () => ({ tag: 'example-tag' }) },
  { op: 'add_link', split: 'stores', quoted: 'stores', params: ({ slug, to }) => ({ from: slug, to, link_type: 'mentions', context: 'Example link' }) },
  { op: 'remove_link', split: 'stores', quoted: 'stores', params: ({ slug, to }) => ({ from: slug, to, link_type: 'mentions' }) },
  { op: 'remember', split: 'stores', quoted: 'stores', params: ({ slug }) => ({ fact: 'Prefers tea', entity: slug, provenance: 'chat', content_origin: 'user_said' }) },
  { op: 'correct', split: 'stores', quoted: 'stores', params: ({ slug, fact }) => ({ rule: `Coffee, not tea, for ${slug}`, fact_id: String(fact), corrected_fact: 'Prefers coffee', entity: slug, provenance: 'chat', content_origin: 'user_said' }) },
  { op: 'forget', split: 'stores', quoted: 'stores', params: ({ fact }) => ({ fact_id: String(fact) }) },
  { op: 'remember', split: 'stores', quoted: 'stores', params: ({ slug }) => ({ fact: 'Plays chess', entity: slug, provenance: 'chat', content_origin: 'user_said' }) },
  { op: 'forget_fact', split: 'stores', quoted: 'stores', params: ({ fact }) => ({ id: fact }) },
  { op: 'takes_add', split: 'stores', quoted: 'stores', params: () => ({ claim: 'Example take', kind: 'take', holder: 'world' }) },
  { op: 'takes_update', split: 'stores', quoted: 'stores', params: ({ take }) => ({ row_num: take, weight: 0.6 }) },
  { op: 'takes_supersede', split: 'stores', quoted: 'stores', params: ({ take }) => ({ row_num: take, claim: 'Newer take' }) },
  { op: 'takes_resolve', split: 'stores', quoted: 'stores', params: ({ take }) => ({ row_num: take, quality: 'correct' }) },
  { op: 'delete_page', split: 'stores', quoted: 'stores', params: () => ({}) },
  { op: 'restore_page', split: 'stores', quoted: 'stores', params: () => ({}) },
];
/** The other remote mutations. A new one is added here or, when it can change a stored page, to PAGE_WRITES. */
const OTHER_MUTATIONS = {
  'saves through an operation in PAGE_WRITES': ['memory_write', 'memory_propose', 'extract_facts', 'household_add', 'household_mark', 'promote_guest_note', 'think'],
  'runs from the trusted local CLI only': ['purge_fact', 'unpurge_page'],
  'changes no stored page text': ['begin_page_upload', 'upload_page_part', 'abort_page_upload', 'cancel_write_request', 'rate_answer', 'confirm_memory', 'put_skill', 'delete_skill',
    'set_skill_policy', 'join_brain', 'sync_brain_skills', 'leave_brain', 'put_raw_data', 'log_ingest', 'log_action', 'policy_reserve', 'submit_job', 'cancel_job', 'retry_job',
    'pause_job', 'resume_job', 'replay_job', 'send_job_message', 'submit_agent', 'watch_job', 'watch_write_request', 'watch_cron', 'accept_wakeshift_terms', 'unwatch', 'sources_add',
    'sources_remove', 'request_tools', 'ontology_propose', 'extract_entities', 'set_memory_writeback', 'memory_conversation_mode', 'schema_apply_mutations', 'run_onboard', 'run_skillopt',
    'loops_close', 'loops_mute', 'loops_unmute', 'questions_pin', 'questions_refresh', 'questions_unpin', 'mute_notice', 'learned_keep', 'learned_undo', 'onboarding_off',
    'propose_decide', 'action_propose', 'save_scoped_correction', 'request_purchase'],
};

for (const backend of testBackends()) {
  describe(`remote write-back is lossless (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let root: string;
    let home: string;
    let localReg: LocalRegistration;

    const call = async (op: string, params: Record<string, unknown>, remote = true, as: Record<string, unknown> = { transport: 'stdio', auth }) => {
      const keyed = ['get_page', 'upload_page_part', 'commit_page_upload'].includes(op) ? params : { request_id: randomUUID(), ...params };
      const invoke = () => dispatchToolCall(engine as never, op, keyed, { remote, sourceId: 'default', config: { engine: backend },
        logger: { info() {}, warn() {}, error() {} }, ...(remote ? as : {}) } as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
      const out = await withEnv({ GBRAIN_HOME: home }, () => remote ? invoke() : withVerifiedLocalRegistration(engine, localReg, invoke));
      const text = out.content[0]?.text ?? '{}';
      const json = JSON.parse(text) as Record<string, unknown>;
      return { ok: out.isError !== true, text, json, code: (json.code ?? json.error) as string | undefined };
    };
    const succeed = async (op: string, params: Record<string, unknown>, remote = true) => {
      const out = await call(op, params, remote);
      expect({ op, ok: out.ok, text: out.ok ? '' : out.text.slice(0, 500) }).toEqual({ op, ok: true, text: '' });
      return out;
    };
    const seed = async (slug: string, content: string, remote = false) => {
      const existing = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      return succeed('put_page', { slug, content, wait_ms: 25_000, ...(existing ? { expected_revision: existing.revision } : {}) }, remote);
    };

    /** What the database stores, never a sanitized read. */
    const stored = async (slug: string) => {
      const [page] = await engine.executeRaw<{ id: number; title: string; frontmatter: unknown; compiled_truth: string | null; timeline: string | null; body_storage: string }>(
        `SELECT id, title, frontmatter, compiled_truth, timeline, body_storage FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
      const body = page!.body_storage === 'segmented' ? await materializeSegmentedBody(engine, Number(page!.id), 'default')
        : { compiled_truth: page!.compiled_truth ?? '', timeline: page!.timeline ?? '' };
      const claims = async (sql: string) => (await engine.executeRaw<{ claim: string }>(sql, [slug])).map(row => row.claim);
      return { title: page!.title, storage: page!.body_storage, truth: body.compiled_truth, timeline: body.timeline ?? '',
        frontmatter: (typeof page!.frontmatter === 'string' ? JSON.parse(page!.frontmatter) : page!.frontmatter) as Record<string, unknown>,
        facts: await claims(`SELECT fact AS claim FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL ORDER BY row_num, id`),
        takes: await claims(`SELECT t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'default' AND p.slug = $1 AND t.active ORDER BY t.row_num, t.id`) };
    };
    const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
    /** The write is refused with `code` and nothing stored changes. */
    const refused = async (slug: string, write: () => Promise<{ ok: boolean; code?: string; text: string }>, expected: string | RegExp) => {
      const before = { ...await stored(slug), revision: await revision(slug) };
      const out = await write();
      expect({ slug, ok: out.ok }).toEqual({ slug, ok: false });
      if (typeof expected === 'string') expect(out.code).toBe(expected);
      else expect(out.text).toMatch(expected);
      expect({ ...await stored(slug), revision: await revision(slug) }).toEqual(before);
      return out;
    };

    const read = async (slug: string) => {
      const { json } = await succeed('get_page', { slug, include_content: true });
      return { content: String(json.content), revision: String(json.revision) };
    };
    const readWindows = async (slug: string, view: 'markdown' | 'read') => {
      let content = '';
      let cursor: unknown;
      let rev = '';
      do {
        const { json } = await succeed('get_page', { slug, body: 'window', view, ...(cursor ? { cursor } : {}) });
        content += (json.window as { text: string }).text;
        rev = String(json.revision);
        cursor = json.next_cursor;
      } while (cursor);
      return { content, revision: rev };
    };

    /** begin_page_upload and every part; the caller commits. */
    const stage = async (slug: string, parts: string[], mode: 'replace' | 'append' | 'create', remote = true) => {
      const whole = parts.join('');
      const { json } = await succeed('begin_page_upload', { slug, mode, total_bytes: Buffer.byteLength(whole), sha256: sha(whole),
        ...(mode === 'replace' ? { expected_revision: await revision(slug) } : {}) }, remote);
      for (const [part, text] of parts.entries()) await succeed('upload_page_part', { upload_id: json.upload_id, part, text, part_sha256: sha(text) }, remote);
      return { id: String(json.upload_id), ref: { kind: 'staging' as const, staging_id: String(json.upload_id), sha256: sha(whole), bytes: Buffer.byteLength(whole) } };
    };
    const split = (text: string, size = 128 * 1024) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
    const upload = async (slug: string, text: string, mode: 'replace' | 'append' | 'create' = 'replace', remote = true) =>
      call('commit_page_upload', { upload_id: (await stage(slug, split(text), mode, remote)).id, wait_ms: 25_000 }, remote);
    const putPages = async (page: Record<string, unknown>) => {
      const out = await call('put_pages', { pages: [page], wait_ms: 25_000 });
      const failed = (out.json.pages as Array<{ state?: string; error?: string | { code?: string } }>).find(entry => entry.error || entry.state === 'failed');
      return failed ? { ...out, ok: false, code: typeof failed.error === 'string' ? failed.error : failed.error?.code } : out;
    };
    /** The preparation an upload over PAGE_MAX_BYTES takes, on a body small enough for a test. */
    const streamed = async (slug: string, parts: string[], staged?: () => Promise<unknown>) => {
      await engine.setConfig('pages.segmented_storage', 'true');
      const { id, ref } = await stage(slug, parts, 'replace');
      await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed' WHERE id = $1::uuid`, [id]);
      await staged?.();
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      try {
        await prepareStreamedUpload(engine, { id: randomUUID(), operation: 'put_page', source_id: 'default', slug, page_id: snapshot.page.id,
          principal_kind: 'oauth_client', principal_id: 'agent-example', authority: { ...auth, remote: true },
          intent: { slug, expected_revision: snapshot.revision, body_ref: ref } } as never, ref);
        return { ok: true, text: '', code: undefined };
      } catch (error) {
        return { ok: false, text: (error as Error).message, code: (error as { code?: string }).code };
      } finally {
        await engine.executeRaw(`UPDATE page_body_stagings SET state = 'aborted' WHERE id = $1::uuid`, [id]);
      }
    };
    const filler = Array.from({ length: 300 }, (_, i) => `Paragraph ${i}: planning notes for Acme Example, milestone ${i}. `.repeat(64)).join('\n\n');
    const seedSegmented = async (slug: string, body: string, remote: boolean) => {
      await engine.setConfig('pages.segmented_storage', 'true');
      await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
      expect((await upload(slug, doc(`${body}\n\n## Log\n\n${filler}`), 'create', remote)).ok).toBe(true);
      expect((await stored(slug)).storage).toBe('segmented');
    };

    /** Makes the facts behind a page's live rows private, so a world-only reader sees neither them nor a row with their number (GST-2891). */
    const holdRows = async (slug: string) => {
      const rows = await engine.transaction(tx => withCoordinatedWrite(tx, ['default'],
        () => tx.executeRaw("UPDATE facts SET visibility = 'private' WHERE source_markdown_slug = $1 AND expired_at IS NULL RETURNING id", [slug]), TEST_WRITE_ATTRIBUTION));
      expect(rows).toHaveLength(1);
    };

    /** Runs `body` with the default source backed by a Git checkout this process owns, so every write also writes its file. */
    const managed = async (body: (repo: string) => Promise<void>) => {
      const repo = join(root, 'writes-repo');
      if (!existsSync(repo)) {
        mkdirSync(join(repo, 'people'), { recursive: true });
        writeFileSync(join(repo, 'people/seed-example.md'), doc('Seed.', 'person'));
        durableGitRepo(repo, ['people/seed-example.md']);
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [repo]);
        await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, 'default', repo));
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await engine.setConfig('sync.write_through', 'true');
      try { await body(repo); } finally {
        await engine.setConfig('sync.write_through', 'false');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      }
    };

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), `gb-13053-${backend}-`));
      home = join(root, 'home');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      _resetWriteThroughCacheForTest();
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({ engine: 'pglite' } as never);
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.setConfig('sync.write_through', 'false');
      await engine.setConfig('embedding_disabled', 'true');
      await engine.setConfig('write_gate.agent_mode', 'off');
      await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('agent-example', 'Synthetic agent', 'read write', 'default')`);
      localReg = await withEnv({ GBRAIN_HOME: home }, () => registerLocalWriter(engine, 'cli'));
    }, 180_000);
    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await close();
      rmSync(root, { recursive: true, force: true });
    }, 60_000);

    describe('text the read hid', () => {
      test('a page read and put back unchanged stays as it was, and an edited one is refused when it would drop hidden text', async () => {
        for (const [i, [name, body]] of Object.entries(HIDING_PAGES).entries()) {
          const slug = `notes/hiding-${i}-example`;
          await seed(slug, doc(body));
          const before = await stored(slug);
          const page = await read(slug);
          expect({ name, leaked: /hidden/i.test(page.content) }).toEqual({ name, leaked: false });
          for (const [view, content] of Object.entries({ whole: page.content, markdown: (await readWindows(slug, 'markdown')).content, read: (await readWindows(slug, 'read')).content })) {
            await succeed('put_page', { slug, content: /^(\[quoted .*\n+`{3,}text\n)?---\n/.test(content) ? content : doc(content), expected_revision: page.revision, wait_ms: 25_000 });
            expect({ name, ...await stored(slug), revision: await revision(slug) }).toEqual({ name, ...before, revision: page.revision });
          }
          const content = page.content.replace(/Intro|Format|Sketch|Body|Takes open/, 'Edited');
          if (before.timeline) {
            await succeed('put_page', { slug, content, expected_revision: page.revision, wait_ms: 25_000 });
            expect(await stored(slug)).toEqual({ ...before, truth: 'Edited.' });
          } else await refused(slug, () => call('put_page', { slug, content, expected_revision: page.revision, wait_ms: 25_000 }), 'invalid_params');
        }
      }, 120_000);

      test('a legacy page with two facts fences is refused when a marker in a row hides the second', async () => {
        await engine.setConfig('fences.normalize', 'false');
        try {
          for (const { slug, body } of Object.values(LEGACY_PAGES)) await importFromContent(engine, slug, doc(body), { sourceId: 'default', noEmbed: true });
        } finally { await engine.setConfig('fences.normalize', 'true'); }
        for (const { slug } of Object.values(LEGACY_PAGES)) {
          const page = await read(slug);
          expect(page.content).not.toContain('Hidden prose');
          await refused(slug, () => call('put_page', { slug, content: page.content.replace('# Legacy', '# Edited'), expected_revision: page.revision, wait_ms: 25_000 }), /Remote reads can leave out|"reason": "target_fence_malformed"/);
        }
      }, 90_000);

      test('put_pages, capture, uploads and revert_version refuse the same loss', async () => {
        const slug = 'notes/sibling-writers-example';
        await seed(slug, doc('## Overview\n\nFirst version.'));
        const [version] = await (async () => {
          await seed(slug, doc(HIDING_PAGES['mention above a live facts table']!));
          return engine.executeRaw<{ id: number }>(`SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = $1 AND v.compiled_truth LIKE '%First version.%'`, [slug]);
        })();
        const { content: shown, revision: rev } = await read(slug);
        const content = shown.replace('Intro.', 'Edited.');
        await refused(slug, async () => {
          const out = await call('put_pages', { pages: [{ slug, content, expected_revision: rev }], wait_ms: 25_000 });
          return { ...out, ok: out.ok && !(out.json.pages as Array<{ state?: string; error?: unknown }>).some(page => page.error || page.state === 'failed') };
        }, /Remote reads can leave out/);
        await refused(slug, () => call('capture', { slug, content, expected_revision: rev }), 'invalid_params');
        await refused(slug, () => upload(slug, content), 'invalid_params');
        await refused(slug, () => call('revert_version', { slug, version_id: Number(version!.id), expected_revision: rev }), 'invalid_params');
        await succeed('revert_version', { slug, version_id: Number(version!.id), expected_revision: rev }, false);
        expect((await stored(slug)).truth).toContain('First version.');
      }, 90_000);

      test('an upload over the single-string ceiling is refused, on inline and segmented pages', async () => {
        await engine.setConfig('pages.segmented_storage', 'false');
        for (const [name, tail] of [
          ['unpaired', `See ${BEGIN}.\n\nHidden tail.`],
          ['quoted-example', HIDDEN_EXAMPLE],
          ['live-then-quoted', `${facts(factRow(1, 'Live row'))}\n\n${HIDDEN_EXAMPLE}`],
          ['takes-mention', `See \`${TAKES_FENCE_BEGIN}\`.\n\nHidden tail.`],
        ] as const) {
          const expected = name === 'takes-mention' ? /takes/ : 'invalid_params';
          const inline = `notes/streamed-inline-${name}-example`;
          await seed(inline, doc(tail));
          await refused(inline, () => streamed(inline, [doc('Replacement.')]), expected);
          const segmented = `notes/streamed-segmented-${name}-example`;
          await seedSegmented(segmented, tail, false);
          await refused(segmented, () => streamed(segmented, [doc('Replacement.')]), expected);
        }
        const cut = 'notes/facts-over-one-window-example';
        await seedSegmented(cut, paragraphs('Intro.', facts(factRow(1, 'Unread claim').replace('| note |  |', `| note | ${'context words '.repeat(78_500)} |`))), false);
        const windows = (await readWindows(cut, 'markdown')).content;
        expect(windows).not.toContain('Unread claim');
        for (const text of ['Changed.', facts(factRow(1, 'New row'))]) await refused(cut, () => upload(cut, windows.replace('Intro.', text)), 'invalid_params');
        await refused(cut, () => streamed(cut, [doc('Replacement.')]), 'invalid_params');

        for (const [name, shown] of [['facts', facts(factRow(1, 'Public row'))], ['example', EXAMPLE], ['facts-then-example', `${facts(factRow(1, 'Public row'))}\n\n${EXAMPLE}`]] as const) {
          for (const storage of ['inline', 'segmented']) {
            const control = `notes/streamed-${storage}-world-${name}-example`;
            await (storage === 'inline' ? seed(control, doc(shown)) : seedSegmented(control, shown, false));
            expect({ control, ...await streamed(control, [doc('Replacement.')]) }).toMatchObject({ control, ok: true });
          }
        }
      }, 180_000);

      test('a table too large for one window hides only itself', async () => {
        const large = facts(factRow(1, 'Large claim').replace('| note |  |', `| note | ${'context words '.repeat(78_500)} |`));
        for (const [name, body] of [['same-section', paragraphs('Intro.', large, code(facts(factRow(1, 'Small row'), factRow(2, 'Large claim'))))],
          ['other-section', paragraphs('Intro.', large, '<!-- timeline -->', '- **2026-01-10** | note — First.', code(facts(factRow(1, 'Small row'))))],
          ['quoted-below', paragraphs('Intro.', code(facts(factRow(1, 'Small row'))), code(large))]] as const) {
          const slug = `notes/large-table-${name}-example`;
          await seedSegmented(slug, body, false);
          const before = await stored(slug);
          const table = before.truth.split(FACTS_FENCE_BEGIN).find(part => part.includes('context words'))!.split(FACTS_FENCE_END)[0]!;
          const whole = (text: string) => doc(before.timeline ? `${text}\n\n<!-- timeline -->\n\n${before.timeline}` : text);
          await refused(slug, () => upload(slug, whole(before.truth.replace(table, `\n${factRow(1, 'Large claim')}\n`))), 'invalid_params');
          await refused(slug, () => upload(slug, whole(before.truth.replace(table, '\n'))), 'invalid_params');
          expect((await upload(slug, whole(before.truth).replace('Small row', 'Changed row').replace('Intro.', 'Edited.'))).text).toContain('created_or_updated');
          expect(await stored(slug)).toMatchObject({ truth: before.truth.replace('Small row', 'Changed row').replace('Intro.', 'Edited.'), timeline: before.timeline.replace('Small row', 'Changed row') });
        }
      }, 180_000);

      test('a table too large for one window keeps its own rows, whatever else shares them', async () => {
        const large = facts(factRow(1, 'Shared row'), factRow(2, 'Large claim').replace('| note |  |', `| note | ${'context words '.repeat(78_500)} |`));
        const small = code(facts(factRow(1, 'Shared row')));
        const slug = 'notes/large-table-shared-example';
        await seedSegmented(slug, paragraphs('Intro.', small, 'Between.', code(large)), false);
        const { truth } = await stored(slug);
        const row = truth.split('\n').find(line => line.includes('Shared row'))!;
        for (const [from, to] of [[row, row.replace('Shared', 'Changed')], [small.replace(factRow(1, 'Shared row'), row.replace('Shared', 'Changed')), 'No example.']] as const) {
          const before = (await stored(slug)).truth;
          expect(before).toContain(from);
          expect((await upload(slug, doc(before.replace(from, to)))).text).toContain('created_or_updated');
          expect((await stored(slug)).truth).toBe(before.replace(from, to));
        }
        await refused(slug, async () => upload(slug, doc((await stored(slug)).truth.replace(row, ''))), 'invalid_params');
      }, 120_000);

      test('tables too large for one window that share rows can change places, and each keeps its own copy', async () => {
        const words = (claim: string) => factRow(9, claim).replace('| note |  |', `| note | ${'context words '.repeat(78_500)} |`);
        const small = facts(factRow(1, 'Shared row'), words('Large claim'));
        const large = facts(factRow(1, 'Shared row'), words('Large claim'), factRow(3, 'Extra row'));
        const example = code(facts(factRow(3, 'Extra row')));
        for (const [name, last] of [['drop-example', 'No example.'], ['change-example', example.replace('Extra', 'Changed')]] as const) {
          const slug = `notes/large-tables-${name}-example`;
          await seedSegmented(slug, paragraphs('Intro.', code(small), 'Between.', code(large), example), false);
          const sent = paragraphs('Intro.', code(large), 'Between.', code(small), last);
          expect((await upload(slug, doc(sent))).text).toContain('created_or_updated');
          expect((await stored(slug)).truth).toBe(sent);
        }

        const hidden = factRow(1, 'Hidden shared row', 'private');
        const [first, second] = ['First large claim', 'Second large claim'].map(claim => code(facts(hidden, words(claim)))) as [string, string];
        const one = code(facts(hidden));
        for (const [name, tables, to] of [['two-large', [first, second], [first, second.replace(`${hidden}\n`, '')]], ['large-and-small', [first, one], [first, 'No example.']]] as const) {
          const slug = `notes/large-tables-${name}-example`;
          await seedSegmented(slug, paragraphs('Intro.', ...tables), false);
          await refused(slug, () => upload(slug, doc(paragraphs('Intro.', ...to))), 'invalid_params');
          expect((await upload(slug, doc(paragraphs('Edited.', ...tables)))).text).toContain('created_or_updated');
          expect((await stored(slug)).truth).toBe(paragraphs('Edited.', ...tables));
        }
      }, 180_000);

      test('a table too large for one window is still found below a withdrawn fact', async () => {
        const large = facts(factRow(1, 'Large claim').replace('| note |  |', `| note | ${'context words '.repeat(78_500)} |`));
        const above = 'notes/large-table-withdrawn-example';
        await seedSegmented(above, paragraphs('Intro.', facts(factRow(1, 'Withdrawn claim')), 'Between.', code(large)), false);
        await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2))`, [above, 'Withdrawn claim']);
        const windows = await readWindows(above, 'markdown');
        expect(windows.content).not.toContain('Large claim');
        await refused(above, async () => call('put_page', { slug: above, content: windows.content.replace('Intro.', 'Edited.'), expected_revision: windows.revision, wait_ms: 25_000 }), 'invalid_params');
      }, 180_000);

      test('a hidden row is the same row in any number format, and is missed when it shares a line with a marker', async () => {
        const slug = 'notes/row-formats-example';
        const row = (confidence: string) => code(facts(factRow(1, 'Hidden row', 'private').replace('| 1.0 |', `| ${confidence} |`)));
        const put = async (body: string) => call('put_page', { slug, expected_revision: await revision(slug), content: doc(body), wait_ms: 25_000 });
        for (const [from, to] of [['.5', '0.5'], ['1e-1', '0.1'], ['+0.5', '0.50']] as const) {
          await seed(slug, doc(paragraphs('Intro.', row(from))));
          expect(await put(paragraphs('Edited.', row(to)))).toMatchObject({ ok: true });
          await refused(slug, () => put(paragraphs('Again.', row('0.7'))), 'invalid_params');
        }
        for (const shared of [row('1.0').replace(`|\n${FACTS_FENCE_END}`, `| ${FACTS_FENCE_END}`), row('1.0').replace(FACTS_FENCE_BEGIN, `${FACTS_FENCE_BEGIN} Hidden words.`)]) {
          await seed(slug, doc(paragraphs('Intro.', shared, 'After.')));
          await refused(slug, async () => put((await read(slug)).content.replace(/^---[^]*?---\s*/, '').replace('Intro.', 'Edited.')), 'invalid_params');
          expect(await put(paragraphs('Edited.', shared, 'After.'))).toMatchObject({ ok: true });
          expect((await stored(slug)).truth).toBe(paragraphs('Edited.', shared, 'After.'));
        }
      }, 90_000);

      test('a private row the import puts back below a quoted marker is not missing', async () => {
        const slug = 'people/restored-below-mention-example';
        const page = (intro: string, ...rows: string[]) => paragraphs(intro, `Facts open with ${BEGIN}.`, 'Tail prose.', '## Facts', facts(factRow(1, 'Prefers tea'), ...rows));
        const hidden = factRow(2, 'Hidden band', 'private');
        await seed(slug, doc(page('Intro.', hidden), 'person'));
        const before = await stored(slug);
        await succeed('put_page', { slug, expected_revision: await revision(slug), content: doc(page('Edited.'), 'person'), wait_ms: 25_000 });
        expect(await stored(slug)).toMatchObject({ facts: before.facts });
        expect((await stored(slug)).truth).toContain('Hidden band');
        await refused(slug, async () => call('put_page', { slug, expected_revision: await revision(slug), content: doc(page('Again.').replace('Tail prose.', ''), 'person'), wait_ms: 25_000 }), 'invalid_params');
      }, 60_000);

      test('a body that starts like frontmatter, and a type the writer leaves out, are kept', async () => {
        for (const [i, lead] of ['---js\nlet a = 1;\n---', '---\nkey: value\n---'].entries()) {
          for (const [kind, body] of Object.entries({ hidden: HIDDEN_EXAMPLE, visible: EXAMPLE })) {
            const slug = `notes/leading-rule-${i}-${kind}-example`;
            await seed(slug, doc(paragraphs(lead, 'Intro.', body)));
            const before = await stored(slug);
            expect(before.truth).toStartWith(lead);
            const page = await read(slug);
            await succeed('put_page', { slug, content: page.content, expected_revision: page.revision, wait_ms: 25_000 });
            expect({ ...await stored(slug), revision: await revision(slug) }).toEqual({ ...before, revision: page.revision });
            await succeed('put_page', { slug, content: doc(paragraphs('Intro.', body)), expected_revision: page.revision, wait_ms: 25_000 });
            expect((await stored(slug)).truth).toBe(paragraphs('Intro.', body));
          }
        }
        const slug = 'notes/untyped-write-example';
        await seed(slug, doc(paragraphs('Intro.', facts(factRow(1, 'Prefers tea'), factRow(2, 'Hidden band', 'private')), HIDDEN_EXAMPLE), 'person'));
        const before = await stored(slug);
        const page = await read(slug);
        await succeed('put_page', { slug, content: page.content.replace('type: person\n', '').replace('title: Example Page', 'title: New Title'), expected_revision: page.revision, wait_ms: 25_000 });
        expect(await stored(slug)).toEqual({ ...before, title: 'New Title', frontmatter: expect.anything() });
        expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.type).toBe('person');
      }, 90_000);

      test('an edit of a segmented page never turns an example live, or a live take into an example', async () => {
        const unclosed = paragraphs(`\`\`\`text\n${takes('Protected take')}\n\`\`\``, '```md\nsample');
        for (const [name, body, old_text, new_text] of [
          ['opener', HIDDEN_EXAMPLE, '```markdown\n', ''], ['above', paragraphs('Intro.', HIDDEN_EXAMPLE), 'Intro.', 'Intro.\n\n```md'],
          ['take', unclosed, 'sample', 'sample\n```'],
        ] as const) {
          const slug = `notes/segmented-quoting-${name}-example`;
          await seedSegmented(slug, body, false);
          const edit = async (edits: Array<Record<string, string>>) => call('edit_page', { slug, expected_revision: await revision(slug), edits });
          await refused(slug, () => edit([{ old_text, new_text }]), name === 'take' ? 'permission_denied' : 'invalid_params');
          const before = await stored(slug);
          expect(await edit([{ old_text: '## Log', new_text: '## Log\n\n```ts\nconst a = 1;\n```' }])).toMatchObject({ ok: true });
          expect(await stored(slug)).toMatchObject({ facts: before.facts, takes: before.takes, truth: before.truth.replace('## Log', '## Log\n\n```ts\nconst a = 1;\n```') });
        }
      }, 120_000);

      test('a page with a takes example in its timeline is saved back unchanged, and refused with a changed body', async () => {
        const { extractTakesFromDb } = await import('../src/core/cycle/extract-takes.ts');
        const example = ['---', '## Timeline', '- **2026-01-01** | note — First.', code(takes('Example take')), '- **2025-01-01** | note — Older.'];
        for (const [slug, content, change] of [
          ['notes/timeline-take-example', ['Intro.', '## Log', 'Entry.'], (text: string) => text.replace('Intro.', 'Intro.\n\n```')],
          ['notes/large-timeline-take-example', ['Intro.', '```', '## Log', filler], (text: string) => text.replace(/Paragraph 0:[^]*milestone 299\./, 'Entry.')],
        ] as const) {
          const large = slug.includes('large');
          if (large) {
            await engine.setConfig('pages.segmented_storage', 'true');
            await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
            expect((await upload(slug, doc(paragraphs(...content, ...example)), 'create', false)).ok).toBe(true);
          } else await seed(slug, doc(paragraphs(...content, ...example)));
          const before = await stored(slug);
          expect(before.storage).toBe(large ? 'segmented' : 'inline');
          const page = (await readWindows(slug, 'markdown')).content;
          const changed = change(page);
          expect(changed).not.toBe(page);
          const put = async (text: string) => call('put_page', { slug, content: text, expected_revision: await revision(slug), allow_shrink: true, wait_ms: 25_000 });
          expect(large ? await upload(slug, page) : await put(page)).toMatchObject({ ok: true });
          expect(await stored(slug)).toEqual(before);
          await refused(slug, () => put(changed), 'invalid_params');
          if (!large) await refused(slug, () => upload(slug, changed), 'invalid_params');
          await extractTakesFromDb(engine, { slugs: [slug], sourceId: 'default' });
          expect((await stored(slug)).takes).toEqual([]);
        }
      }, 120_000);

      test('a save over a facts table gbrain cannot read is refused without a word about the table, whatever it changes', async () => {
        const damaged = facts(factRow(1, 'Public row'), factRow(2, 'Hidden row', 'private'), factRow(3, 'Likes tea').replace('1.0', 'very'));
        const entries = paragraphs('<!-- timeline -->', '- **2026-01-10** | note — First.');
        const saves: Array<(text: string) => string> = [text => text, text => text.replace('Example Page', 'New Title'), text => text.replace('Intro.', 'Edited.'), text => text.replace('First.', 'Second.')];
        for (const [name, table] of [['one', damaged], ['second', paragraphs(facts(factRow(4, 'Other row')), damaged)]] as const) {
          for (const [section, body] of [['body', paragraphs('Intro.', '## Facts', table, entries)], ['timeline', paragraphs('Intro.', entries, '## Facts', table)]] as const) {
            const slug = `notes/unreadable-${name}-${section}-example`;
            await importFromContent(engine, slug, doc(body), { sourceId: 'default', noEmbed: true });
            const { content, revision } = await read(slug);
            for (const op of ['put_page', 'commit_page_upload']) for (const save of saves) {
              const sent = save(content);
              const out = await refused(slug, () => op === 'put_page' ? call(op, { slug, content: sent, expected_revision: revision, wait_ms: 25_000 }) : upload(slug, sent), name === 'one' ? 'invalid_params' : 'invalid_fence');
              expect(out.text).not.toMatch(/Hidden row|Likes tea|row 3|confidence|line \d/);
              if (name === 'one') expect(out.text).toContain('gbrain cannot read the Facts table');
            }
          }
        }
      }, 120_000);

      test('a refused save says that a facts table below a marker with no partner, or beside a quoted example, is damaged, and nothing else about it', async () => {
        const damaged = facts(factRow(1, 'Public row'), factRow(2, 'Hidden row', 'private'), factRow(3, 'Likes tea').replace('1.0', 'very'));
        const pages: Record<string, string> = {
          marker: paragraphs('Intro.', `Facts open with ${BEGIN}.`, 'Hidden prose.', '## Facts', damaged),
          example: paragraphs('Intro.', HIDDEN_EXAMPLE, '## Facts', damaged),
          healthy: paragraphs('Intro.', `Facts open with ${BEGIN}.`, 'Hidden prose.', '## Facts', facts(factRow(1, 'Public row'), factRow(2, 'Hidden row', 'private'))),
          deleted: paragraphs('Intro.', `Facts open with ${BEGIN}.`, 'Hidden prose.', '## Facts', damaged),
        };
        const words: Record<string, RegExp> = { marker: /gbrain cannot read the Facts table/, example: /gbrain cannot read the Facts table/, healthy: /Remote reads can leave out/, deleted: /Restore it with restore_page/ };
        for (const [name, body] of Object.entries(pages)) {
          const slug = `notes/damaged-${name}-example`;
          await importFromContent(engine, slug, doc(body), { sourceId: 'default', noEmbed: true });
          const { content, revision: shown } = await read(slug);
          if (name === 'deleted') await succeed('delete_page', { slug, expected_revision: shown });
          const expected_revision = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision;
          const text = content.replace('Intro.', 'Edited.');
          for (const op of name === 'deleted' ? ['put_page'] : ['put_page', 'commit_page_upload']) {
            const write = async () => (op === 'put_page' ? call(op, { slug, content: text, expected_revision, wait_ms: 25_000 }) : upload(slug, text));
            const out = name === 'deleted' ? await write() : await refused(slug, write, 'invalid_params');
            expect({ name, op, ok: out.ok, said: words[name]!.test(out.text) }).toEqual({ name, op, ok: false, said: true });
            expect(out.text).not.toMatch(/Hidden row|Hidden prose|Likes tea|row 3|confidence|line \d/);
          }
        }
      }, 120_000);

      test('a page whose facts table also holds typed text is saved when the table comes back as it was read, and keeps that text', async () => {
        const table = facts(factRow(1, 'Public row'), 'Typed line.', factRow(2, 'Hidden row', 'private'));
        const entries = paragraphs('<!-- timeline -->', '- **2026-01-10** | note — First.');
        for (const [section, body] of [['body', paragraphs('Intro.', '## Facts', table, entries)], ['timeline', paragraphs('Intro.', entries, '## Facts', table)]] as const) {
          for (const op of ['put_page', 'commit_page_upload']) for (const [from, to] of [['Intro.', 'Intro.'], ['Example Page', 'New Title'], ['Intro.', 'Edited.'], ['First.', 'Second.']] as const) {
            const slug = `notes/typed-${section}-${op.replaceAll('_', '-')}-${to.toLowerCase().replace(/[^a-z]+/g, '')}-example`;
            await importFromContent(engine, slug, doc(body), { sourceId: 'default', noEmbed: true });
            const before = await stored(slug);
            const { content, revision } = await read(slug);
            const sent = content.replace(from, to);
            const out = op === 'put_page' ? await call(op, { slug, content: sent, expected_revision: revision, wait_ms: 25_000 }) : await upload(slug, sent);
            expect({ slug, ok: out.ok, text: out.ok ? '' : out.text.slice(0, 500) }).toEqual({ slug, ok: true, text: '' });
            const after = await stored(slug);
            expect({ title: after.title, truth: after.truth.trim(), timeline: after.timeline.trim() }).toEqual({ title: before.title.replace(from, to), truth: before.truth.replace(from, to).trim(), timeline: before.timeline.replace(from, to).trim() });
          }
        }
      }, 120_000);

      const timelineOf = (...parts: string[]) => ['---', '## Timeline', '- **2026-01-01** | note — First.', ...parts, '- **2025-01-01** | note — Older.'];
      const seedSized = async (slug: string, large: boolean, body: string[], timeline: string[]) => {
        if (!large) { await seed(slug, doc(paragraphs(...body, '## Log', 'Entry.', ...timeline))); return; }
        await engine.setConfig('pages.segmented_storage', 'true');
        await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
        expect((await upload(slug, doc(paragraphs(...body, '## Log', filler, ...timeline)), 'create', false)).ok).toBe(true);
        expect((await stored(slug)).storage).toBe('segmented');
      };
      /** Each remote write that puts `text` on lines of its own into the page: the section it goes to, and the write. */
      const adding = (slug: string, text: string, large: boolean): Record<string, ['truth' | 'timeline', () => Promise<{ ok: boolean; code?: string; text: string }>]> => {
        const edit = (after: string) => async () => call('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: after, new_text: `${after}\n\n${text}` }] });
        const put = (after: string) => async () => {
          if (large) return upload(slug, (await readWindows(slug, 'markdown')).content.replace(after, `${after}\n\n${text}`));
          const page = await read(slug);
          return call('put_page', { slug, content: page.content.replace(after, `${after}\n\n${text}`), expected_revision: page.revision, wait_ms: 25_000 });
        };
        return {
          'append_page to the body': ['truth', async () => call('append_page', { slug, region: 'truth', text, wait_ms: 25_000 })],
          'append_page to the timeline': ['timeline', async () => call('append_page', { slug, region: 'timeline', text, wait_ms: 25_000 })],
          'an append upload': ['timeline', async () => upload(slug, text, 'append')],
          add_timeline_entry: ['timeline', async () => call('add_timeline_entry', { slug, date: '2026-10-02', summary: `Added ${randomUUID()}`, detail: text })],
          'edit_page in the body': ['truth', edit('Intro.')],
          'edit_page in the timeline': ['timeline', edit('note — First.')],
          'put_page in the body': ['truth', put('Intro.')],
          'put_page in the timeline': ['timeline', put('note — First.')],
        };
      };
      /** The claims readers find: facts in each section, takes in each section and in the two joined. */
      const liveClaims = ({ truth, timeline }: { truth: string; timeline: string }) => [truth, timeline, `${truth}\n${timeline}`]
        .map((text, i) => [...(i < 2 ? parseFactsFence(text).facts : []), ...parseTakesFence(text).takes].map(row => row.claim));

      test('a write with an unpaired code fence never turns a quoted take or private fact live', async () => {
        const { extractTakesFromDb } = await import('../src/core/cycle/extract-takes.ts');
        const answers: unknown[] = [];
        const listed: unknown[] = [];
        for (const [kind, table, code] of [['take', EXAMPLE_TAKE, 'permission_denied'], ['private fact', HIDDEN_EXAMPLE, 'invalid_params']] as const) {
          for (const where of ['truth', 'timeline'] as const) for (const large of [false, true]) {
            const seeded = async (name: string) => {
              const slug = `notes/quoted-${kind.replace(' ', '-')}-${where}-${large ? 'large' : 'small'}-${name.replace(/[_ ]/g, '-')}-example`;
              await seedSized(slug, large, ['Intro.', ...(where === 'truth' ? [table] : [])], timelineOf(...(where === 'timeline' ? [table] : [])));
              expect(liveClaims(await stored(slug))).toEqual([[], [], []]);
              return slug;
            };
            const slug = await seeded('closed');
            for (const [name, [section]] of Object.entries(adding('', '```', large))) {
              // Takes are also read from the two sections joined; a page whose takes are quoted is never put back with a change.
              const depends = kind === 'take' || section === where;
              const at = depends ? slug : await seeded(name);
              const before = await stored(at);
              const out = await adding(at, '```', large)[name]![1]();
              const after = await stored(at);
              const put = name.startsWith('put_page');
              answers.push({ slug: at, name, answer: out.ok ? 'stores' : put ? 'refused' : out.code, changed: !out.ok && JSON.stringify(after) !== JSON.stringify(before), claims: liveClaims(after), rows: [after.facts, after.takes] });
              listed.push({ slug: at, name, answer: depends ? (put ? 'refused' : code) : 'stores', changed: false, claims: [[], [], []], rows: [[], []] });
            }
            if (where === 'truth') await refused(slug, async () => call('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: '```markdown\n', new_text: '' }] }), code);
            for (const [name, [, write]] of Object.entries(adding(slug, '```ts\nconst a = 1;\n```', large))) {
              if (name.startsWith('put_page')) continue;
              const out = await write();
              expect({ slug, name, ok: out.ok, text: out.ok ? '' : out.text }).toEqual({ slug, name, ok: true, text: '' });
            }
            await extractTakesFromDb(engine, { slugs: [slug], sourceId: 'default' });
            expect(await stored(slug)).toMatchObject({ facts: [], takes: [] });
          }
        }
        expect(answers).toEqual(listed);
      }, 900_000);

      test('added text that closes an open code block never turns a live take or private fact into an example', async () => {
        for (const [kind, table] of [['take', takes('Real take')], ['private-fact', facts(factRow(1, 'Real row', 'private'))]] as const) for (const large of [false, true]) {
          const slug = `notes/live-${kind}-${large ? 'large' : 'small'}-example`;
          await seedSized(slug, large, ['Intro.', '```text\nsample', table], timelineOf());
          const claims = liveClaims(await stored(slug));
          expect(claims[0]).toHaveLength(1);
          for (const [name, [section, write]] of Object.entries(adding(slug, '```', large))) {
            if (section === 'timeline' || name.startsWith('put_page') || name.startsWith('edit_page')) continue;
            await refused(slug, write, kind === 'take' ? 'permission_denied' : 'invalid_params');
          }
          await refused(slug, async () => call('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: '## Log', new_text: '```\n\n## Log' }] }), kind === 'take' ? 'permission_denied' : 'invalid_params');
          expect(liveClaims(await stored(slug))).toEqual(claims);
        }
      }, 300_000);

      test('text joined to the last line of a page gets the same answer on a small and a large page', async () => {
        for (const [kind, table, code] of [['take', EXAMPLE_TAKE, 'permission_denied'], ['fact', HIDDEN_EXAMPLE, 'invalid_params']] as const) for (const large of [false, true]) {
          const slug = `notes/joined-${kind}-${large ? 'large' : 'small'}-example`;
          if (large) await seedSegmented(slug, paragraphs('Intro.', table), false);
          else await seed(slug, doc(paragraphs('Intro.', table)));
          const join = async (text: string) => call('append_page', { slug, separator: 'none', text, wait_ms: 25_000 });
          expect(await join('\n\n```ts\nconst a = 1;\n```')).toMatchObject({ ok: true });
          await refused(slug, () => join('x'), code);
          expect(await join('\nMore.')).toMatchObject({ ok: true });
          const before = await stored(slug);
          expect(await join(' And more.')).toMatchObject({ ok: true });
          expect(await stored(slug)).toEqual({ ...before, truth: `${before.truth} And more.` });
        }
      }, 240_000);

      test('text with an open code block is saved by every write when no table depends on it', async () => {
        // Refused for other reasons: a whole page over a marker with no partner, and an edit of a large page with one.
        const refusals: Record<string, string> = { 'mention-put-page-in-the-body-small': 'invalid_params', 'mention-put-page-in-the-body-large': 'invalid_params',
          'mention-edit-page-in-the-body-large': 'invalid_fence', 'mention-edit-page-in-the-timeline-large': 'invalid_fence' };
        const open = '**User:** Why does this fail?\n\n```ts\nconst a = 1;';
        for (const [name, extra] of [['plain', []], ['mention', [`Tables open with ${BEGIN}.`]], ['live', [takes('Real take'), '## Facts', facts(factRow(1, 'Prefers tea'))]]] as const) for (const large of [false, true]) {
          for (const op of Object.keys(adding('', '', large))) {
            const slug = `notes/open-${name}-${op.replace(/[_ ]/g, '-')}-${large ? 'large' : 'small'}`;
            await seedSized(slug, large, ['Intro.', ...extra], timelineOf());
            const before = await stored(slug);
            const original = large ? '' : (await read(slug)).content;
            const write = adding(slug, open, large)[op]![1];
            const refusal = refusals[slug.slice('notes/open-'.length)];
            if (refusal) { await refused(slug, write, refusal); continue; }
            const out = await write();
            expect({ slug, ok: out.ok, text: out.ok ? '' : out.text }).toEqual({ slug, ok: true, text: '' });
            const after = await stored(slug);
            expect(`${after.truth}\n${after.timeline}`).toContain('const a = 1;');
            if (slug.endsWith('open-live-put-page-in-the-body-small')) {
              // The caller's own text puts the public facts table into the code block: it is an example until a save ends the block above it.
              expect({ facts: after.facts, takes: after.takes, claims: liveClaims(after).flat() }).toEqual({ facts: [], takes: before.takes, claims: ['Real take', 'Real take'] });
              await succeed('put_page', { slug, content: original, expected_revision: await revision(slug), wait_ms: 25_000 });
              expect({ facts: (await stored(slug)).facts, takes: (await stored(slug)).takes }).toEqual({ facts: before.facts, takes: before.takes });
              continue;
            }
            expect({ claims: liveClaims(after), facts: after.facts }).toEqual({ claims: liveClaims(before), facts: before.facts });
          }
        }
      }, 900_000);

      test('a write that turns a quoted table of public facts live is saved, and closing the code block takes the example back', async () => {
        const answers: unknown[] = [];
        const listed: unknown[] = [];
        for (const where of ['truth', 'timeline'] as const) for (const large of [false, true]) {
          for (const [name, [section]] of Object.entries(adding('', '', large))) {
            if (section !== where) continue;
            const slug = `notes/public-${where}-${large ? 'large' : 'small'}-${name.replace(/[_ ]/g, '-')}-example`;
            await seedSized(slug, large, ['Intro.', ...(where === 'truth' ? [EXAMPLE] : [])], timelineOf(...(where === 'timeline' ? [EXAMPLE] : [])));
            const saved = await adding(slug, '```', large)[name]![1]();
            const live = await stored(slug);
            const closed = await adding(slug, '```', large)[name]![1]();
            const after = await stored(slug);
            answers.push({ slug, saved: saved.ok || saved.text, live: liveClaims(live).flat(), closed: closed.ok || closed.text, claims: liveClaims(after).flat(), facts: after.facts });
            listed.push({ slug, saved: true, live: ['Example row'], closed: true, claims: [], facts: [] });
          }
        }
        expect(answers).toEqual(listed);
      }, 900_000);

      test('an edit of a segmented page that quotes a public facts table is saved without storing its rows, and can be taken back', async () => {
        for (const [i, rows] of [[factRow(1, 'Example row')], [factRow(1, 'Example row'), STRUCK], [factRow(1, 'Example row'), 'Typed line.'], []].entries()) {
          for (const where of ['truth', 'timeline'] as const) {
            const slug = `notes/public-quoting-${where}-${i}-example`;
            const table = code(facts(...rows));
            await seedSegmented(slug, paragraphs('Intro.', ...(where === 'timeline' ? ['<!-- timeline -->', '- **2026-10-01** | note — First.'] : []), table), false);
            const before = await stored(slug);
            expect(before[where]).toContain(table);
            const [old_text, new_text] = where === 'truth' ? ['Intro.', 'Intro.\n\n```'] : ['note — First.', 'note — First.\n\n```'];
            const edit = async (from: string, to: string) => succeed('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: from, new_text: to }] });
            await edit(old_text, new_text);
            expect(await stored(slug)).toMatchObject({ facts: before.facts, [where]: before[where].replace(old_text, new_text) });
            await edit(new_text, old_text);
            expect(await stored(slug)).toEqual(before);
          }
        }
      }, 180_000);

      test('edit_page changes text above the quoted marker and nothing below it', async () => {
        const slug = 'people/edit-above-example';
        const tail = paragraphs(`Facts open with ${BEGIN}.`, 'Hidden terms.', takes('Acme Example launches in May'), '## Facts',
          facts(factRow(1, 'HQ is in Austin'), factRow(2, 'Hidden funding note', 'private')), '## Hidden Deal', 'Hidden close date.');
        await seed(slug, `---\ntitle: Edit Above\ntype: person\naliases:\n  - Old Alias\ncompany: Acme Example\n---\n\n${paragraphs('## Overview', 'Leads the beta launch.', '## Syntax', tail)}\n`);
        const before = await stored(slug);
        let word = 'beta';
        for (const next of ['gamma', 'delta', 'epsilon']) {
          const out = await succeed('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: `the ${word} launch`, new_text: `the ${next} launch` }] });
          expect(out.text).not.toMatch(/Hidden|launches in May/);
          word = next;
          expect(await stored(slug)).toEqual({ ...before, truth: before.truth.replace('beta', next) });
        }
        const edit = async (change: Record<string, unknown>, remote = true) => call('edit_page', { slug, expected_revision: await revision(slug), ...change }, remote);
        await refused(slug, () => edit({ edits: [{ old_text: 'Hidden terms.', new_text: 'Tampered' }] }), 'edit_no_match');
        for (const [heading, create_if_missing] of [['Overview', false], ['Syntax', false], ['Hidden Deal', false], ['Missing', false], ['Missing', true]] as const) {
          const out = await refused(slug, () => edit({ section: { heading, mode: 'append', content: 'Added.', ...(create_if_missing ? { create_if_missing } : {}) } }), 'edit_invalid');
          expect(out.text).not.toContain('Hidden Deal');
        }
      }, 90_000);

      test('a local edit_page never reaches a live fence past a quoted marker', async () => {
        const live = [facts(factRow(1, `Mentions \`${FACTS_FENCE_END}\` inline`, 'private'), factRow(2, 'Private row two', 'private')), takes('Protected take')];
        for (const [name, lead] of [['mid-line backticks', `Example: ${BEGIN} \`\`\``], ['an unclosed code block', `Example: ${BEGIN}\n\n\`\`\``],
          ['a mispaired code block', `\`\`\`markdown\n\`\`\`ts\n\`\`\`\n\nNote: ${BEGIN}`], ['quoted begin and end markers', `Open ${BEGIN}, close \`${FACTS_FENCE_END}\`.`], ['no quoted marker', 'Plain.']] as const) {
          const slug = `notes/local-edit-${sha(name).slice(0, 8)}-example`;
          await seed(slug, doc(paragraphs('## Docs', lead, '## Live', 'Editable prose.', ...live)));
          const rev = await revision(slug);
          for (const change of [{ edits: [{ old_text: 'Protected take', new_text: 'Tampered' }] }, { edits: [{ old_text: 'Private row two', new_text: 'Tampered' }] },
            { section: { heading: 'Live', mode: 'replace', content: 'Wiped.' } }]) {
            await refused(slug, () => call('edit_page', { slug, expected_revision: rev, ...change }, false), /protected|malformed/);
          }
        }
      }, 90_000);

      test('append_page keeps the hidden tail, and no write smuggles a take past a quoted marker', async () => {
        const slug = 'notes/append-tail-example';
        await seed(slug, doc(HIDING_PAGES['facts mention above a live take']!));
        const before = await stored(slug);
        await succeed('append_page', { slug, text: 'Appended line.', wait_ms: 25_000 });
        expect(await stored(slug)).toEqual({ ...before, truth: `${before.truth}\nAppended line.` });

        const clean = 'notes/smuggle-example';
        await seed(clean, doc('Clean.'));
        for (const begin of [TAKES_FENCE_BEGIN, TAKES_FENCE_BEGIN.replace('takes', 'ta\0kes')]) {
          const content = doc(paragraphs('Clean.', BEGIN, takes('Injected take').replace(TAKES_FENCE_BEGIN, begin)));
          await refused(clean, async () => call('put_page', { slug: clean, expected_revision: await revision(clean), content, wait_ms: 25_000 }), 'permission_denied');
        }
      }, 60_000);

      test('a caller who knows the hidden text can keep it, and the live take stays live', async () => {
        const quoted = [`${code(FACTS_FENCE_BEGIN)}\n\nTail prose.`, `Quote ${BEGIN} inline.\n\nTail prose.`];
        for (const [i, tail] of quoted.entries()) {
          const slug = `notes/kept-tail-${i}-example`;
          await seed(slug, doc(paragraphs('Intro.', takes('Active take'), tail)));
          await succeed('put_page', { slug, expected_revision: await revision(slug), content: doc(paragraphs('Updated.', tail)), wait_ms: 25_000 });
          const after = await stored(slug);
          expect(after.takes).toEqual(['Active take']);
          expect(after.truth).toStartWith(paragraphs('Updated.', tail));
          expect(parseTakesFence(after.truth).takes).toHaveLength(1);
        }
      }, 60_000);

      test('code fences never turn a live take into an example, or an example into a live take', async () => {
        const example = code(`Example: ${BEGIN}`);
        const live = 'notes/mispaired-example';
        await seed(live, doc(paragraphs('## Docs', takes('Protected take'), example)));
        for (const body of [paragraphs('## Docs', '```markdown\nouter\n```ts\ninner\n```', example), paragraphs('## Docs', `\`\`\`markdown\n${takes('Protected take')}\n\`\`\`ts\ninner\n\`\`\``, example)]) {
          await call('put_page', { slug: live, expected_revision: await revision(live), content: doc(body), wait_ms: 25_000 });
          expect((await stored(live)).takes).toEqual(['Protected take']);
          await call('edit_page', { slug: live, expected_revision: await revision(live), edits: [{ old_text: '```ts\n', new_text: '```\n' }] });
          expect((await stored(live)).takes).toEqual(['Protected take']);
          expect(parseTakesFence((await stored(live)).truth).takes).toHaveLength(1);
        }

        const shared = 'notes/quoted-take-example';
        await seed(shared, doc(paragraphs('## Docs', code(takes('Example take'), '', FACTS_FENCE_BEGIN))));
        const put = async (body: string) => call('put_page', { slug: shared, expected_revision: await revision(shared), content: doc(body), wait_ms: 25_000 });
        await refused(shared, () => put(paragraphs('## Docs', code(FACTS_FENCE_BEGIN))), /quotes a takes fence/);
        await succeed('edit_page', { slug: shared, expected_revision: await revision(shared), edits: [{ old_text: '## Docs', new_text: '## Docs edited' }] });
        await succeed('append_page', { slug: shared, text: 'Appended.', wait_ms: 25_000 });
        expect((await stored(shared)).takes).toEqual([]);

        const below = 'notes/example-below-mention-example';
        const hidden = paragraphs(`Facts open with ${BEGIN}.`, code(facts(factRow(1, 'Example only'))));
        await seed(below, doc(paragraphs('Intro.', hidden)));
        const change = async (op: string, params: Record<string, unknown>) => call(op, { slug: below, expected_revision: await revision(below), wait_ms: 25_000, ...params });
        await refused(below, () => change('edit_page', { wait_ms: undefined, edits: [{ old_text: 'Intro.', new_text: 'Intro.\n\n```md' }] }), 'invalid_params');
        expect((await stored(below)).facts).toEqual([]);

        const lone = 'notes/lone-quoted-take-example';
        await seed(lone, doc(paragraphs('## Docs', code(takes('Example take')))));
        await refused(lone, async () => call('edit_page', { slug: lone, expected_revision: await revision(lone), edits: [{ old_text: '```markdown\n', new_text: '' }] }), 'permission_denied');
      }, 90_000);

      test('each hidden block needs its own copy', async () => {
        const slug = 'notes/repeated-examples-example';
        const example = HIDDEN_EXAMPLE;
        await seed(slug, doc(paragraphs('One.', example, 'Two.', example)));
        const put = async (body: string) => call('put_page', { slug, expected_revision: await revision(slug), content: doc(body), wait_ms: 25_000 });
        await refused(slug, () => put(paragraphs('One.', example, 'Two.')), 'invalid_params');
        const sent = paragraphs('One edited.', example, 'New example.', code(facts(factRow(1, 'New row'))), 'Two.', example);
        expect(await put(sent)).toMatchObject({ ok: true });
        expect((await stored(slug)).truth).toBe(sent);
      }, 60_000);

      test('a remote sync still applies the file as its author left it; a local reconcile keeps the take', async () => {
        const repo = join(root, 'sync-repo');
        mkdirSync(join(repo, 'notes'), { recursive: true });
        const slug = 'notes/sync-quoted-example';
        writeFileSync(join(repo, `${slug}.md`), doc(HIDING_PAGES['inline mention above prose']!));
        durableGitRepo(repo, [`${slug}.md`]);
        const sourceId = `sync-${randomUUID().slice(0, 8)}`;
        await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES ($1, $1, $2)', [sourceId, repo]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, sourceId, repo));
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        try {
          await withEnv({ GBRAIN_HOME: home }, async () => {
            await performManagedSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true });
            const [request] = await engine.executeRaw<Record<string, unknown>>(
              `SELECT * FROM persistence_requests WHERE source_id = $1 AND slug = $2 AND intent->>'kind' = 'managed_sync_import' ORDER BY created_at DESC LIMIT 1`, [sourceId, slug]);
            const parsed = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value) as Record<string, unknown>;
            const snapshot = (await engine.readPageSnapshot(slug, { sourceId }))!;
            const content = doc('Intro.\n\nFacts open with `');
            writeFileSync(join(repo, `${slug}.md`), content);
            const applied = await prepareManagedSyncMutation(engine, { ...request, request_id: randomUUID(), page_id: snapshot.page.id, authority: { ...parsed(request!.authority), remote: true },
              intent: { ...parsed(request!.intent), content, rawHash: sha(content), expected_revision: snapshot.revision } } as never, { engine: backend }, undefined, { unsaved: true });
            expect({ from: snapshot.revision, noop: applied.noop ?? false }).toEqual({ from: applied.observedRevision!, noop: false });
          });
        } finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'); }

        const local = 'notes/reconcile-example';
        await importFromContent(engine, local, doc(paragraphs(`Ref ${BEGIN}.`, takes('Take survives'))), { sourceId, sourcePath: `${local}.md`, noEmbed: true });
        const snapshot = (await engine.readPageSnapshot(local, { sourceId }))!;
        const { ready } = await prepareReconcileResult(engine, { path: `${local}.md`, snapshot, originSourcePath: null,
          file: reconcileCanonical({ ...snapshot.page, compiled_truth: 'Cleaned prose.' }, snapshot.tags),
          pins: { source_id: sourceId, slug: local, assessment_at: new Date().toISOString() } } as unknown as ReconcileState, [{ path: '/compiled_truth', action: 'take_file' }]);
        expect(ready!.parsedPage.compiled_truth).toStartWith('Cleaned prose.');
        expect(parseTakesFence(ready!.parsedPage.compiled_truth).takes.map(take => take.claim)).toEqual(['Take survives']);
      }, 90_000);

      test('controls: a local replace, an ordinary round trip works, and a malformed live fence is refused', async () => {
        const local = 'notes/local-replace-example';
        await seed(local, doc(HIDING_PAGES['inline mention above prose']!));
        await seed(local, doc('Clean replacement.'));
        expect((await stored(local)).truth).toBe('Clean replacement.');

        const person = 'people/bob-example';
        await seed(person, doc(paragraphs('Bob works at Acme Example.', takes('Bob ships in May'), facts(factRow(1, 'Prefers tea'), factRow(2, 'Hidden band', 'private'))), 'person'));
        const before = await stored(person);
        const page = await read(person);
        await succeed('put_page', { slug: person, content: page.content.replace('works at', 'leads'), expected_revision: page.revision, wait_ms: 25_000 });
        expect(await stored(person)).toMatchObject({ facts: before.facts, takes: before.takes });
        expect((await stored(person)).truth).toContain('Bob leads Acme Example.');

        const malformed = 'people/malformed-example';
        await engine.setConfig('fences.normalize', 'false');
        try {
          await importFromContent(engine, malformed, doc(paragraphs('# Live', facts(factRow(1, 'Public')), `${FACTS_FENCE_BEGIN}\n| broken header`), 'person'), { sourceId: 'default', noEmbed: true });
          await refused(malformed, async () => call('put_page', { slug: malformed, expected_revision: await revision(malformed), content: doc(paragraphs('# Live', facts(factRow(1, 'Public'))), 'person'), wait_ms: 25_000 }), /"reason": "target_fence_malformed"/);
          await refused(malformed, async () => call('edit_page', { slug: malformed, expected_revision: await revision(malformed), edits: [{ old_text: '# Live', new_text: '# Edited' }] }), /malformed/);
        } finally { await engine.setConfig('fences.normalize', 'true'); }
      }, 90_000);
    });

    test('a write over a deleted page with hidden text says how to get it back, only to a caller who could read it', async () => {
      const large = paragraphs('Intro.', facts(factRow(1, 'Hidden claim').replace('| note |  |', `| note | ${'context words '.repeat(78_500)} |`)));
      await engine.setConfig('pages.segmented_storage', 'true');
      await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
      for (const [slug, body] of [['notes/deleted-quoted-example', HIDING_PAGES['inline mention above prose']!], ['notes/deleted-split-example', large]] as const) {
        expect((await upload(slug, doc(body), 'create', false)).ok).toBe(true);
        const before = await stored(slug);
        await succeed('delete_page', { slug, expected_revision: await revision(slug) });
        const deleted = async () => {
          const { page, revision: rev } = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!;
          return { id: page.id, revision: rev, deleted: page.deleted_at != null };
        };
        const tombstone = await deleted();
        expect(tombstone.deleted).toBe(true);
        for (const op of ['put_page', 'capture']) {
          const out = await call(op, { slug, content: doc('New page.'), expected_revision: tombstone.revision });
          expect({ op, ok: out.ok, code: out.code }).toEqual({ op, ok: false, code: 'invalid_params' });
          expect(String(out.json.message)).toMatch(/can still be restored.*restore_page.*another name.*purged.*ask the owner/);
          expect(out.text).not.toContain('edit_page with edits');
        }
        expect(await deleted()).toEqual(tombstone);
        await succeed('restore_page', { slug, expected_revision: tombstone.revision });
        expect((await stored(slug)).truth).toBe(before.truth);
      }

      const hidden = 'notes/deleted-private-example';
      await seed(hidden, doc(HIDING_PAGES['inline mention above prose']!).replace('type: note', 'type: note\nvisibility: private'));
      await succeed('delete_page', { slug: hidden, expected_revision: await revision(hidden) }, false);
      const tombstone = (await engine.readPageSnapshot(hidden, { sourceId: 'default', includeDeleted: true }))!;
      for (const op of ['put_page', 'capture']) for (const expected_revision of [undefined, tombstone.revision]) {
        const out = await call(op, { slug: hidden, content: doc('New page.'), ...(expected_revision ? { expected_revision } : {}) });
        expect({ op, ok: out.ok, code: out.code }).toEqual({ op, ok: false, code: 'page_not_found' });
        expect(out.text).not.toMatch(/deleted|restore/i);
      }
    }, 120_000);

    test('a page that quotes markers once or twice keeps every byte but the edit, in the database and in its file', async () => {
      await managed(async repo => {
        const results: Array<Record<string, unknown>> = [];
        const words = (text: string) => new Set(text.match(/\w+/g));
        for (const [i, [name, { body, segmented, held, replace, change: changed, edit }]] of Object.entries(QUOTING_PAGES).entries()) {
          const slug = `people/quoting-${i}-example`;
          if (segmented) await seedSegmented(slug, body, false);
          else await seed(slug, doc(body, 'person'));
          const state = async () => {
            const [, head, ...rest] = readFileSync(join(repo, `${slug}.md`), 'utf8').split('---\n');
            return { ...await stored(slug), head: head!.split('\n').sort(), file: rest.join('---\n') };
          };
          // capture stamps the page it saves, so only its text is compared.
          const same = (write: string, a: Awaited<ReturnType<typeof state>>, b: typeof a) => JSON.stringify(write === 'capture unchanged' ? [a.truth, a.timeline, a.file] : a) === JSON.stringify(write === 'capture unchanged' ? [b.truth, b.timeline, b.file] : b);
          const windows = async () => (await readWindows(slug, 'markdown')).content;
          const rev = async () => ({ slug, expected_revision: await revision(slug) });
          if (held) await holdRows(slug);
          expect({ name, leaked: /hidden/i.test(await windows()) }).toEqual({ name, leaked: false });
          const edited = async () => (await windows()).replace('beta', 'gamma');
          const wholePage: Record<string, () => Promise<{ ok: boolean; code?: string }>> = {
            'put_page unchanged': async () => call('put_page', { ...await rev(), content: await windows(), wait_ms: 25_000 }),
            'put_pages unchanged': async () => putPages({ ...await rev(), content: await windows() }),
            'capture unchanged': async () => call('capture', { ...await rev(), content: await windows() }),
            'upload unchanged': async () => upload(slug, await windows()),
            'put_page edited': async () => call('put_page', { ...await rev(), content: await edited(), wait_ms: 25_000 }),
            'put_pages edited': async () => putPages({ ...await rev(), content: await edited() }),
            'capture edited': async () => call('capture', { ...await rev(), content: await edited() }),
            'upload edited': async () => upload(slug, await edited()),
          };
          // capture writes the page anew, so the private fact holdRows puts behind the row takes its visibility from the row again.
          if (held) delete wholePage['capture unchanged'];
          for (const [write, run] of Object.entries(wholePage)) {
            if (held) await holdRows(slug);
            const before = await state();
            const out = await run();
            const after = await state();
            results.push({ name, write, answer: out.ok ? 'stores' : out.code, listed: write.endsWith('unchanged') ? 'stores' : replace, exact: out.ok && write.endsWith('edited') ? words(before.truth).isSubsetOf(words(`${after.truth} beta`)) : same(write, after, before) });
          }
          const changes: Array<[string, () => Promise<{ ok: boolean; code?: string }>, (text: string) => string]> = [
            ['edit_page', async () => call('edit_page', { ...await rev(), edits: [{ old_text: replace === 'stores' ? 'First gamma note' : 'First beta note', new_text: 'First delta note' }] }), text => text.replace(/First (beta|gamma) note/, 'First delta note')],
            ['append_page', async () => call('append_page', { slug, text: 'Appended line.', wait_ms: 25_000 }), text => `${text}\nAppended line.`],
          ];
          for (const [write, run, change] of changes) {
            if (held) await holdRows(slug);
            const before = await state();
            const out = await run();
            const file = write === 'append_page' ? `${before.file.trimEnd()}\nAppended line.\n` : change(before.file);
            const wanted = out.ok ? { ...before, truth: change(before.truth), file } : before;
            const after = await state();
            results.push({ name, write, answer: out.ok ? 'stores' : out.code, listed: write === 'edit_page' ? edit ?? changed : changed, exact: JSON.stringify(after) === JSON.stringify(wanted) });
          }
        }
        expect(results.filter(row => !row.exact || row.answer !== row.listed)).toEqual([]);
      });
    }, 240_000);

    test('every remote write operation gives its listed answer on a page with hidden text', async () => {
      expect([...new Set([...PAGE_WRITES.map(write => write.op), ...Object.values(OTHER_MUTATIONS).flat()])].sort())
        .toEqual(operations.filter(op => op.mutating && !op.localOnly).map(op => op.name).sort());
      await managed(async () => {
        const to = 'people/link-target-example';
        await seed(to, doc('Target.', 'person'));
        const quoted = 'people/writes-quoted-example';
        await seed(quoted, doc('Intro.\n\nFirst version.', 'person'));
        const hiddenTail = `\`.\n\nHidden terms.\n\n## Log\n\nHidden log.`;
        await seed(quoted, doc(`Intro.\n\nFacts open with ${BEGIN.slice(0, -1)}${hiddenTail}`, 'person'));
        const split = 'people/writes-split-example';
        await engine.setConfig('pages.segmented_storage', 'true');
        await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
        expect((await upload(split, doc(paragraphs('Intro.', facts(factRow(1, 'Unread claim').replace('| note |  |', `| note | ${'context words '.repeat(78_500)} |`)), '## Log', 'First entry.'), 'person'), 'create', false)).ok).toBe(true);
        const pages = [{ kind: 'split' as const, slug: split, hidden: 'Unread claim' }, { kind: 'quoted' as const, slug: quoted, hidden: hiddenTail }];
        const answers: Array<Record<string, unknown>> = [];
        for (const { op, params, ...listed } of PAGE_WRITES) for (const { kind, slug, hidden } of pages) {
          const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!;
          const rev = snapshot.revision;
          const [fact] = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_markdown_slug = $1 AND expired_at IS NULL ORDER BY id DESC LIMIT 1`, [slug]);
          const [version] = await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id LIMIT 1', [snapshot.page.id]);
          const [take] = await engine.executeRaw<{ row_num: number }>('SELECT row_num FROM takes WHERE page_id = $1 AND active ORDER BY row_num DESC LIMIT 1', [snapshot.page.id]);
          const input = params({ slug, to, version: Number(version?.id), take: Number(take?.row_num), fact: Number(fact?.id), content: snapshot.page.deleted_at ? '' : (await readWindows(slug, 'markdown')).content.replace('Intro.', 'Replaced.') });
          const write = async () => {
            if (op === 'commit_page_upload') return upload(slug, String(input.text), input.mode as 'replace' | 'append');
            if (op === 'put_pages') return putPages({ slug, expected_revision: rev, ...input });
            const target = 'from' in input || 'entity' in input || 'fact_id' in input || 'id' in input ? {} : { slug, ...(op === 'append_page' ? {} : { expected_revision: rev }) };
            return call(op, { ...target, ...input });
          };
          const before = await stored(slug);
          const out = await write();
          const after = await stored(slug);
          answers.push({ op, kind, answer: out.ok ? 'stores' : out.code, listed: listed[kind], kept: (after.truth + after.timeline).includes(hidden), changedByRefusal: !out.ok && JSON.stringify(after) !== JSON.stringify(before), message: out.ok ? '' : out.json.message });
        }
        expect(answers.filter(row => row.answer !== row.listed || !row.kept || row.changedByRefusal)).toEqual([]);
        const refusal = (kind: 'split' | 'quoted') => answers.find(row => row.op === 'put_page' && row.kind === kind)!.message;
        expect(String(refusal('split'))).toMatch(/Remote reads can leave out .* Use edit_page .*append_page/);
        expect(refusal('split')).toBe(String(refusal('quoted')).replace(quoted, split));
      });
    }, 240_000);

    test('a write that keeps every hidden row is stored, whatever else it changes', async () => {
      const slug = 'notes/kept-rows-example';
      const page = (intro: string, claim: string, ...rows: string[]) => paragraphs(intro, code(facts(factRow(1, claim), factRow(2, 'Hidden row', 'private'), ...rows)), 'End.');
      await seed(slug, doc(page('First.', 'Visible row')));
      const versionOf = async (text: string) => Number((await engine.executeRaw<{ id: number }>(
        `SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = $1 AND v.compiled_truth LIKE $2 ORDER BY v.id DESC LIMIT 1`, [slug, `%${text}%`]))[0]!.id);
      const save = async (body: string) => call('put_page', { slug, content: doc(body), expected_revision: await revision(slug), wait_ms: 25_000 });
      for (const body of [page('Second.', 'Changed row'), page('Second.', 'Changed row', factRow(3, 'New row')), page('Second.', 'Changed row').replace('Hidden row | fact | 1.0', 'Hidden row | fact | 1')]) {
        expect(await save(body)).toMatchObject({ ok: true });
        expect((await stored(slug)).truth).toBe(body);
      }
      await refused(slug, () => save(page('Third.', 'Changed row').replace('Hidden row', 'Another row')), 'invalid_params');
      await succeed('revert_version', { slug, version_id: await versionOf('Visible row'), expected_revision: await revision(slug) });
      expect((await stored(slug)).truth).toBe(page('First.', 'Visible row'));

      const entities = 'notes/entity-table-example';
      const entityPage = (claim: string) => paragraphs('Intro.', code(withEntity(facts(factRow(1, claim)))), 'End.');
      await seed(entities, doc(entityPage('Visible row')));
      expect((await read(entities)).content).toContain('Visible row');
      expect(await call('put_page', { slug: entities, content: doc(entityPage('Changed row')), expected_revision: await revision(entities), wait_ms: 25_000 })).toMatchObject({ ok: true });
      expect((await stored(entities)).truth).toBe(entityPage('Changed row'));

      const repeated = 'notes/repeated-line-example';
      await seed(repeated, doc(paragraphs('Shared line.', `See ${BEGIN}.`, 'Shared line.')));
      const write = async (body: string) => call('put_page', { slug: repeated, content: doc(body), expected_revision: await revision(repeated), wait_ms: 25_000 });
      await refused(repeated, () => write(paragraphs('Edited.', 'Shared line.', `See ${BEGIN}.`)), 'invalid_params');
      const kept = paragraphs(`See also ${BEGIN}.`, 'Shared line.');
      expect(await write(kept)).toMatchObject({ ok: true });
      expect((await stored(repeated)).truth).toBe(kept);

      const table = facts(factRow(1, 'Long claim').replace('| note |  |', `| note | ${'context words '.repeat(78_500)} |`));
      const split = 'notes/kept-split-table-example';
      await seedSegmented(split, paragraphs('Intro.', table), false);
      const before = await stored(split);
      for (const [word, run] of [['One.', (content: string) => upload(split, content)], ['Two.', (content: string) => upload(split, content)]] as const) {
        const truth = before.truth.replace('Intro.', word);
        expect(await run(doc(truth))).toMatchObject({ ok: true });
        expect(await stored(split)).toEqual({ ...before, truth });
      }
    }, 180_000);

    test('write checks run in the same order on a streamed upload', async () => {
      const bodies = ['Plain.', takes('Example take'), facts(factRow(1, 'Hidden band', 'private')), HIDDEN_EXAMPLE, `See ${BEGIN}.\n\nHidden tail.`];
      const answers: Array<{ code?: string; text: string }> = [];
      for (const [i, body] of bodies.entries()) {
        const slug = `notes/streamed-order-${i}-example`;
        await seed(slug, doc(body));
        const out = await streamed(slug, [doc('Replacement.')], () => seed(slug, doc(body).replace('---\n', '---\nvisibility: private\n')));
        answers.push({ code: out.code, text: out.text.replaceAll(slug, 'SLUG') });
      }
      expect(answers[0]!.code).toBe('page_not_found');
      expect(answers).toEqual(bodies.map(() => answers[0]!));
    }, 60_000);

    test('the refusal is the same whatever the page holds, and names nothing on it', async () => {
      const messages: string[] = [];
      for (const [i, hidden] of [code(facts(factRow(1, 'Visible'), factRow(2, 'Zebra plan', 'private'))), code(facts(factRow(1, 'Visible'), STRUCK)), code(facts(factRow(1, 'Visible'), 'Zebra line.')),
        code(facts(factRow(1, 'Zebra plan', 'private'), factRow(2, 'Zebra date', 'private'))), `See ${BEGIN}.\n\nZebra tail.`].entries()) {
        const slug = `notes/refusal-${i}-example`;
        await seed(slug, doc(paragraphs('Intro.', hidden)));
        const out = await refused(slug, async () => call('put_page', { slug, content: doc('Replacement.'), expected_revision: await revision(slug), wait_ms: 25_000 }), 'invalid_params');
        expect(out.text).not.toMatch(/zebra|struck|private|hidden/i);
        messages.push(String((JSON.parse(out.text) as { message: string }).message).replace(slug, 'PAGE'));
      }
      expect(new Set(messages).size).toBe(1);

      const slug = 'notes/refusal-unreadable-example';
      await seed(slug, doc(`See ${BEGIN}.\n\nZebra tail.`).replace('---\n', '---\nvisibility: private\n'));
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const row = { slug, source_id: 'default', authority: { ...auth, remote: true }, intent: { slug } };
      for (const check of [...['put_page', 'capture', 'revert_version'].map(operation => () => keepHiddenText(engine, { ...row, operation } as never, snapshot, { compiled_truth: 'Replacement.' }, false)),
        () => assertNoHiddenText(engine, { ...row, operation: 'put_page' } as never, snapshot)]) {
        expect(await check().then(() => 'stored', (error: { code?: string; message: string }) => `${error.code} ${error.message}`)).toBe('page_not_found Page not found.');
      }
    }, 90_000);

    test('a public page that shows how fences look is saved back unchanged on every route', async () => {
      const live = facts(factRow(1, 'Acme Example ships in March'));
      const shapes = [EXAMPLE, code(takes('Example take')), `Facts sit between ${BEGIN} and \`${FACTS_FENCE_END}\`.`, `Takes sit between \`${TAKES_FENCE_BEGIN}\` and \`${TAKES_FENCE_END}\`.`,
        paragraphs(EXAMPLE, '## Facts', live), paragraphs('## Facts', live, '## How', EXAMPLE), `A facts table opens with ${BEGIN}.`, `A takes table opens with \`${TAKES_FENCE_BEGIN}\`.`, code(FACTS_FENCE_BEGIN), `A facts table closes with \`${FACTS_FENCE_END}\`.`];
      const changed: unknown[] = [];
      for (const [i, shape] of shapes.entries()) {
        const slug = `notes/public-shape-${i}-example`;
        await seed(slug, doc(paragraphs('First line.', shape, 'Last line.')));
        const before = await stored(slug);
        for (const [route, save] of Object.entries({
          put_page: (content: string, expected_revision: string) => call('put_page', { slug, content, expected_revision, wait_ms: 25_000 }),
          put_pages: (content: string, expected_revision: string) => putPages({ slug, content, expected_revision }),
          capture: (content: string, expected_revision: string) => call('capture', { slug, content, expected_revision }),
          upload: (content: string) => upload(slug, content),
        })) {
          const page = await read(slug);
          const out = await save(page.content, page.revision);
          const { frontmatter: _stamped, ...after } = await stored(slug);
          const { frontmatter: _before, ...kept } = before;
          if (!out.ok || JSON.stringify(after) !== JSON.stringify(kept)) changed.push({ shape, route, answer: out.text.slice(0, 300) });
        }
      }
      expect(changed).toEqual([]);
    }, 180_000);

    // Last: the brain has an owner from here on.
    test('the owner keeps what a read view leaves out, whichever view it sends back', async () => {
      const owner = 'owner-example';
      await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [owner]);
      const { id, token } = await mintLegacyToken(engine, { name: 'owner-agent-example', scopes: ['read', 'write'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id }, { member: owner });
      await setOwner(engine, owner);
      const verified = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) }).verifyAccessToken(token);
      const bare = Object.fromEntries(Object.entries(verified).filter(([key]) => key !== 'takesHoldersAllowList'));
      const callers = { owner: { transport: 'http', auth: bare }, 'owner with a holders list': { transport: 'http', auth: { ...bare, takesHoldersAllowList: ['world'] }, takesHoldersAllowList: ['world'] }, other: undefined };
      const pages = { example: HIDDEN_EXAMPLE, marker: `See ${BEGIN}.\n\nHidden end.`, live: paragraphs(takes('Hidden take'), facts(factRow(1, 'Visible'), factRow(2, 'Hidden pay note', 'private'))) };
      const answers: Array<Record<string, unknown>> = [];
      for (const segmented of [false, true]) for (const [name, body] of Object.entries(pages)) for (const [i, [who, as]] of Object.entries(callers).entries()) {
        const slug = `notes/owner-${name}-${i}-${segmented ? 'large' : 'small'}-example`;
        await (segmented ? seedSegmented(slug, paragraphs('Intro.', body), false) : seed(slug, doc(paragraphs('Intro.', body))));
        const before = await stored(slug);
        for (const view of ['markdown', 'read']) {
          let shown = '';
          let cursor: unknown;
          do {
            const { json } = await call('get_page', { slug, body: 'window', view, ...(cursor ? { cursor } : {}) }, true, as);
            shown += (json.window as { text: string }).text;
            cursor = json.next_cursor;
          } while (cursor);
          const content = view === 'read' ? doc(shown) : shown;
          for (const [change, text] of [['unchanged', content], ['edited', content.replace('Intro.', 'Edited.')]] as const) {
            const expected_revision = await revision(slug);
            const out = await call('put_page', { slug, content: text, expected_revision, allow_shrink: true, wait_ms: 25_000 }, true, as);
            const after = await stored(slug);
            const same = JSON.stringify(after) === JSON.stringify(before);
            const kept = ['Hidden row', 'Hidden end.', 'Hidden take', 'Hidden pay note'].every(claim => before.truth.includes(claim) === after.truth.includes(claim));
            answers.push({ name, who, segmented, view, change, answer: out.ok ? 'stores' : out.code, kept, right: change === 'unchanged' ? out.ok && same : out.ok || same });
            if (out.ok && !same) await call('put_page', { slug, content: doc(before.truth), expected_revision: await revision(slug), wait_ms: 25_000 }, false);
          }
        }
      }
      expect(answers.filter(row => !row.kept || !row.right)).toEqual([]);
      expect(answers.filter(row => row.who === 'owner' && row.view === 'read' && row.change === 'edited' && row.name === 'example').map(row => row.answer)).toEqual(['invalid_params', 'invalid_params']);
    }, 240_000);
  });
}
