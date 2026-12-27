/**
 * #13053: a read shows a placeholder where a page holds a secret. No save puts that placeholder in the secret's place:
 * where it comes back it stays the stored secret, and where it could stand for another one nothing is saved.
 *
 * Runs on PGLite and, when DATABASE_URL is set, live PostgreSQL. Every key is made up while the test runs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { materializeSegmentedBody } from '../src/core/page-body/ingest.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { writerView } from '../src/core/persistence/hidden-text.ts';
import { prepareStreamedUpload } from '../src/core/persistence/upload-streamed.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const fence = (side: string) => `-----${side} RSA ${'PRIVATE'} KEY-----`;
const pem = (seed: string) => [fence('BEGIN'), ...Array.from({ length: 6 }, (_, i) => createHash('sha512').update(`${seed}-${i}`).digest('base64').slice(0, 64)), fence('END')].join('\n');
const PROD = pem('prod');
const STAGING = pem('staging');
const TOKEN = '<REDACTED:private_key_pem>';
const API = `ghp_${sha('api').slice(0, 36)}`;
const API_TOKEN = '<REDACTED:github_token>';
const PIECES = [PROD, STAGING].flatMap(key => key.split('\n').slice(1, -1)).concat(API);
const sectionText = (json: Record<string, unknown>) => { const { text } = json.section as { text?: unknown }; if (typeof text !== 'string') throw new Error(JSON.stringify(json).slice(0, 400)); return text; };
const doc = (body: string) => `---\ntitle: Example Page\ntype: note\n---\n\n${body}\n`;
const block = (key: string) => `\`\`\`\n${key}\n\`\`\``;
const KEYS = `## Keys\n\nProduction host:\n\n${block(PROD)}\n\nStaging host:\n\n${block(STAGING)}\n\nDeploy with ${API} today.\n\nRotate in March.`;
const auth = { token: 'synthetic-token', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' },
  scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'], takesHoldersAllowList: ['world'] };
const FILLER = Array.from({ length: 300 }, (_, i) => `Paragraph ${i}: planning notes for Acme Example, milestone ${i}. `.repeat(64)).join('\n\n');
const SHAPES = { small: false, 'over 1 MiB, stored inline': false, 'over 1 MiB, stored in segments': true } as const;
type Shape = keyof typeof SHAPES;

describe.each(testBackends())('%s: secrets a read shows as placeholders', backend => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let root: string;
  let home: string;
  let localReg: LocalRegistration;

  const call = async (op: string, params: Record<string, unknown>, remote = true, as: object = auth) => {
    const run = () => dispatchToolCall(engine, op, ['get_page', 'upload_page_part', 'commit_page_upload'].includes(op) ? params : { request_id: randomUUID(), ...params }, { remote, ...(remote ? { auth: as as never } : {}), sourceId: 'default' });
    const out = await withEnv({ GBRAIN_HOME: home }, () => remote ? run() : withVerifiedLocalRegistration(engine, localReg, run));
    const text = out.content.map(c => c.text).join('');
    const json = JSON.parse(text) as Record<string, unknown>;
    if (op !== 'get_page') for (const piece of PIECES) expect({ op, leaked: text.includes(piece) }).toEqual({ op, leaked: false });
    return { ok: out.isError !== true, text, json, code: (json.code ?? json.error) as string | undefined };
  };
  const succeed = async (op: string, params: Record<string, unknown>, remote = true) => {
    const out = await call(op, params, remote);
    expect({ op, ok: out.ok, text: out.ok ? '' : out.text.slice(0, 600) }).toEqual({ op, ok: true, text: '' });
    return out;
  };
  const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
  const stored = async (slug: string) => {
    const [page] = await engine.executeRaw<{ id: number; compiled_truth: string | null; body_storage: string }>(
      `SELECT id, compiled_truth, body_storage FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
    return page!.body_storage === 'segmented' ? (await materializeSegmentedBody(engine, Number(page!.id), 'default')).compiled_truth : page!.compiled_truth ?? '';
  };
  const parts = (text: string) => Array.from({ length: Math.ceil(text.length / 131_072) }, (_, i) => text.slice(i * 131_072, (i + 1) * 131_072));
  const stage = async (slug: string, text: string, mode: 'replace' | 'append' | 'create', remote: boolean) => {
    const { json } = await succeed('begin_page_upload', { slug, mode, total_bytes: Buffer.byteLength(text), sha256: sha(text), ...(mode === 'replace' ? { expected_revision: await revision(slug) } : {}) }, remote);
    for (const [part, piece] of parts(text).entries()) await succeed('upload_page_part', { upload_id: json.upload_id, part, text: piece, part_sha256: sha(piece) }, remote);
    return { id: String(json.upload_id), ref: { kind: 'staging' as const, staging_id: String(json.upload_id), sha256: sha(text), bytes: Buffer.byteLength(text) } };
  };
  const upload = async (slug: string, text: string, mode: 'replace' | 'append' | 'create' = 'replace', remote = true) =>
    call('commit_page_upload', { upload_id: (await stage(slug, text, mode, remote)).id, wait_ms: 25_000 }, remote);
  let seeded = 0;
  const seed = async (shape: Shape, body = KEYS) => {
    const slug = `notes/secrets-${++seeded}-example`;
    await engine.setConfig('pages.segmented_storage', String(SHAPES[shape]));
    await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
    if (shape === 'small') await succeed('put_page', { slug, content: doc(`Intro.\n\n${body}\n\n## Log\n\nFirst.`), wait_ms: 25_000 }, false);
    else expect((await upload(slug, doc(`Intro.\n\n${body}\n\n## Log\n\n${FILLER}`), 'create', false)).ok).toBe(true);
    const [{ body_storage }] = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug = $1', [slug]) as [{ body_storage: string }];
    expect(body_storage === 'segmented').toBe(SHAPES[shape]);
    return slug;
  };
  /** What a masked read of the section gives an agent. */
  const readSection = async (slug: string, remote = true) => {
    const { text, json } = await call('get_page', { slug, section: 'Keys' }, remote);
    for (const piece of PIECES.slice(0, -1)) expect(text.includes(piece)).toBe(false);
    const window = sectionText(json);
    expect(window.split(TOKEN).length).toBe(3);
    return window;
  };
  const unchanged = async (slug: string, write: () => Promise<{ ok: boolean; text: string }>) => {
    const before = { body: await stored(slug), revision: await revision(slug) };
    const out = await write();
    expect({ ok: out.ok, said: /placeholder <REDACTED:[a-z_]+>.*can't tell which secret it stands for, so nothing was saved/.test(out.text) }).toEqual({ ok: false, said: true });
    expect({ body: await stored(slug), revision: await revision(slug) }).toEqual(before);
  };
  const withoutHeading = (section: string) => section.replace(/^## Keys\n+/, '');
  const managed = async (body: (repo: string) => Promise<void>) => {
    const repo = join(root, 'writes-repo');
    if (!existsSync(repo)) {
      mkdirSync(join(repo, 'people'), { recursive: true });
      writeFileSync(join(repo, 'people/seed-example.md'), doc('Seed.'));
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
    root = mkdtempSync(join(tmpdir(), `gb-13053-secrets-${backend}-`));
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

  for (const shape of Object.keys(SHAPES) as Shape[]) {
    test(`a section read and saved back keeps its secrets (${shape})`, async () => {
      for (const remote of [true, false]) {
        const slug = await seed(shape);
        const before = await stored(slug);
        const section = withoutHeading(await readSection(slug, remote));
        const same = await succeed('edit_page', { slug, section: { heading: 'Keys', mode: 'replace', content: section }, expected_revision: await revision(slug), wait_ms: 25_000 }, remote);
        expect((await stored(slug)).trim()).toBe(before.trim());
        expect(((same.json.outcome ?? same.json) as Record<string, unknown>).secrets_kept).toEqual({ count: 2, patterns: ['private_key_pem'] });
        const edited = section.replace('Rotate in March.', 'Rotate in April.').replace('Staging host:', 'Test host:').replace(/(<REDACTED:private_key_pem>)\n+/g, '$1\n');
        await succeed('edit_page', { slug, section: { heading: 'Keys', mode: 'replace', content: edited }, expected_revision: await revision(slug), wait_ms: 25_000 }, remote);
        expect((await stored(slug)).trim()).toBe(before.replace('Rotate in March.', 'Rotate in April.').replace('Staging host:', 'Test host:').trim());
      }
    }, 120_000);

    test(`a masked search value saved back stays the stored one (${shape})`, async () => {
      const slug = await seed(shape);
      const before = await stored(slug);
      await succeed('edit_page', { slug, edits: [{ old_text: `with ${API} today`, new_text: 'with it today' }], expected_revision: await revision(slug), wait_ms: 25_000 });
      await succeed('edit_page', { slug, edits: [{ old_text: 'with it today', new_text: `with ${API} today` }], expected_revision: await revision(slug), wait_ms: 25_000 });
      const section = withoutHeading(await readSection(slug)).replace(API, API_TOKEN);
      await succeed('edit_page', { slug, section: { heading: 'Keys', mode: 'replace', content: section }, expected_revision: await revision(slug), wait_ms: 25_000 });
      expect((await stored(slug)).trim()).toBe(before.trim());
    }, 120_000);

    test(`added text with a placeholder is refused while the page holds such a secret (${shape})`, async () => {
      const slug = await seed(shape);
      for (const mode of ['append', 'prepend'] as const) {
        await unchanged(slug, async () => call('edit_page', { slug, section: { heading: 'Log', mode, content: `Key again:\n${TOKEN}` }, expected_revision: await revision(slug), wait_ms: 25_000 }));
      }
      for (const remote of [true, false]) await unchanged(slug, () => call('append_page', { slug, text: `\nKey again: ${TOKEN}\n`, wait_ms: 25_000 }, remote));
      await unchanged(slug, () => upload(slug, `\nKey again: ${TOKEN}\n`, 'append'));
      await unchanged(slug, async () => call('edit_page', { slug, edits: [{ old_text: 'Intro.', new_text: `Intro ${TOKEN}.` }], expected_revision: await revision(slug), wait_ms: 25_000 }));
    }, 120_000);

    test(`a secret is still deleted or replaced on purpose (${shape})`, async () => {
      const slug = await seed(shape);
      const section = withoutHeading(await readSection(slug));
      const deleted = section.replace(/Production host:[^]*?(?=Staging host:)/, '');
      await succeed('edit_page', { slug, section: { heading: 'Keys', mode: 'replace', content: deleted }, expected_revision: await revision(slug), wait_ms: 25_000 });
      let now = await stored(slug);
      expect([now.includes(PROD), now.includes(STAGING), now.includes(TOKEN)]).toEqual([false, true, false]);
      await succeed('edit_page', { slug, edits: [{ old_text: STAGING, new_text: 'gone' }], expected_revision: await revision(slug), wait_ms: 25_000 });
      now = await stored(slug);
      expect([now.includes(STAGING), now.includes(`\`\`\`\ngone\n\`\`\``)]).toEqual([false, true]);
      await succeed('edit_page', { slug, edits: [{ old_text: API, new_text: API_TOKEN }], expected_revision: await revision(slug), wait_ms: 25_000 });
      now = await stored(slug);
      expect([now.includes(API), now.includes(`Deploy with ${API_TOKEN} today.`)]).toEqual([false, true]);
      await succeed('append_page', { slug, text: `\nNote ${API_TOKEN}.\n`, wait_ms: 25_000 });
    }, 120_000);

    test(`a secret nothing tells apart is never guessed (${shape})`, async () => {
      const slug = await seed(shape, `## Keys\n\n${PROD}\n\n${STAGING}\n\n${pem('third')}`);
      const { json } = await succeed('get_page', { slug, section: 'Keys' });
      const section = withoutHeading(sectionText(json));
      const before = await stored(slug);
      await succeed('edit_page', { slug, section: { heading: 'Keys', mode: 'replace', content: section }, expected_revision: await revision(slug), wait_ms: 25_000 });
      expect((await stored(slug)).trim()).toBe(before.trim());
      await unchanged(slug, async () => call('edit_page', { slug, section: { heading: 'Keys', mode: 'replace', content: section.replace(/<REDACTED:private_key_pem>\n+/, '') }, expected_revision: await revision(slug), wait_ms: 25_000 }));
    }, 120_000);
  }

  test('whole pages sent back by every route keep their secrets', async () => {
    const routes: Record<string, (slug: string, content: string, remote: boolean) => Promise<{ ok: boolean; text: string }>> = {
      put_page: async (slug, content, remote) => call('put_page', { slug, content, expected_revision: await revision(slug), wait_ms: 25_000 }, remote),
      capture: async (slug, content, remote) => call('capture', { slug, content, expected_revision: await revision(slug), wait_ms: 25_000 }, remote),
      put_pages: async (slug, content, remote) => call('put_pages', { pages: [{ slug, content, expected_revision: await revision(slug) }], wait_ms: 25_000 }, remote),
      commit_page_upload: async (slug, content, remote) => upload(slug, content, 'replace', remote),
    };
    for (const [name, write] of Object.entries(routes)) {
      for (const remote of [true, false]) {
        const slug = await seed('small');
        const masked = `${await stored(slug)}`.replace(PROD, TOKEN).replace(STAGING, TOKEN).replace(API, API_TOKEN);
        const before = await stored(slug);
        const out = await write(slug, doc(masked.replace('First.', 'Second.')), remote);
        expect({ name, remote, ok: out.ok, body: (await stored(slug)).trim() }).toEqual({ name, remote, ok: true, body: before.replace('First.', 'Second.').trim() });
        const doubled = `${doc(masked)}\nCopy: ${TOKEN}\n`;
        const held = { body: await stored(slug), revision: await revision(slug) };
        await write(slug, doubled, remote);
        expect({ name, remote, body: await stored(slug), revision: await revision(slug) }).toEqual({ name, remote, ...held });
      }
    }
  }, 180_000);

  test('with managed writing the file keeps the secrets too, and the write journal holds none of them', async () => {
    for (const shape of ['small', 'over 1 MiB, stored in segments'] as const) {
      await managed(async repo => {
        const slug = await seed(shape);
        const section = withoutHeading(await readSection(slug));
        const saved = await succeed('edit_page', { slug, section: { heading: 'Keys', mode: 'replace', content: section.replace('March', 'April') }, expected_revision: await revision(slug), wait_ms: 25_000 });
        const file = readFileSync(join(repo, `${slug}.md`), 'utf8');
        expect([file.includes(PROD), file.includes(STAGING), file.includes('Rotate in April.'), file.includes(TOKEN)]).toEqual([true, true, true, false]);
        const [row] = await engine.executeRaw<{ whole: string }>(`SELECT row_to_json(r)::text AS whole FROM persistence_requests r WHERE operation = 'edit_page' AND slug = $1 ORDER BY created_at DESC LIMIT 1`, [slug]);
        expect(PIECES.slice(0, -1).filter(piece => row!.whole.includes(piece) || saved.text.includes(piece))).toEqual([]);
        await unchanged(slug, () => call('append_page', { slug, text: `\n${TOKEN}\n`, wait_ms: 25_000 }));
      });
    }
  }, 180_000);

  test('a replacement too large for one string is refused when it would lose a secret', async () => {
    for (const shape of ['small', 'over 1 MiB, stored in segments'] as const) {
      const slug = await seed(shape);
      await engine.setConfig('pages.segmented_storage', 'true');
      const streamed = async (text: string) => {
        const { id, ref } = await stage(slug, text, 'replace', true);
        await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed' WHERE id = $1::uuid`, [id]);
        const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        try {
          await prepareStreamedUpload(engine, { id: randomUUID(), operation: 'put_page', source_id: 'default', slug, page_id: snapshot.page.id, principal_kind: 'oauth_client', principal_id: 'agent-example',
            authority: { ...auth, remote: true }, intent: { slug, expected_revision: snapshot.revision, body_ref: ref } } as never, ref);
          return { ok: true, text: '' };
        } catch (error) { return { ok: false, text: (error as Error).message }; } finally { await engine.executeRaw(`UPDATE page_body_stagings SET state = 'aborted' WHERE id = $1::uuid`, [id]); }
      };
      const body = await stored(slug);
      await unchanged(slug, () => streamed(doc(body.replace(PROD, TOKEN))));
      expect(await streamed(doc(body.replace('Rotate in March.', 'Rotate in May.')))).toEqual({ ok: true, text: '' });
      expect(await streamed(doc(body.replace(PROD, 'gone')))).toEqual({ ok: true, text: '' });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || $1::text::jsonb WHERE slug = $2`, [JSON.stringify({ hook: `ghp_${sha('hook').slice(0, 36)}`, sample: '<REDACTED:private_key_pem>' }), slug]);
      const front = (hook: string) => doc(body).replace('type: note', `type: note\nhook: '${hook}'\nsample: '${TOKEN}'`);
      await unchanged(slug, () => streamed(front(API_TOKEN)));
      expect(await streamed(front(`ghp_${sha('hook').slice(0, 36)}`))).toEqual({ ok: true, text: '' });
    }
  }, 180_000);

  test('a secret in the timeline or the frontmatter is kept when the page comes back masked', async () => {
    const slug = await seed('small', `Body.\n\n<!-- timeline -->\n\n- **2026-01-10** | note \u2014 Rotated ${API}.`);
    await succeed('put_page', { slug, content: `---\ntitle: Example Page\ntype: note\nhook: ${API}\n---\n\nBody.\n\n<!-- timeline -->\n\n- **2026-01-10** | note \u2014 Rotated ${API}.\n`, expected_revision: await revision(slug), wait_ms: 25_000 }, false);
    const { json } = await succeed('get_page', { slug, include_content: true });
    const content = String(json.content);
    expect(content.split(API).length).toBe(3);
    await succeed('put_page', { slug, content: content.replaceAll(API, API_TOKEN).replace('Body.', 'New body.'), expected_revision: String(json.revision), wait_ms: 25_000 });
    expect(String((await succeed('get_page', { slug, include_content: true })).json.content)).toBe(content.replace('Body.', 'New body.'));
  }, 60_000);

  test('a secret this writer cannot read is never put into the page, and an answer does not tell it is there', async () => {
    const hidden = `ghp_${sha('hidden').slice(0, 36)}`;
    const other = `sk-ant-api03-${sha('other')}${sha('other-2').slice(0, 29)}AA`;
    const facts = (secret: string) => `${FACTS_FENCE_BEGIN}\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Key ${secret} | fact | 1.0 | private | medium | 2026-01-01 |  | test |  |\n${FACTS_FENCE_END}`;
    const takes = (secret: string) => `${TAKES_FENCE_BEGIN}\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | Key ${secret} | take | people/bob-example | 0.8 | 2026-01-01 | test |\n${TAKES_FENCE_END}`;
    const said = (out: { ok: boolean; text: string }) => ({ ok: out.ok, message: out.ok ? '' : String((JSON.parse(out.text) as { message: string }).message).replace(/notes\/\S+-example/g, 'the page') });
    for (const shape of ['small', 'over 1 MiB, stored inline', 'over 1 MiB, stored in segments'] as const) {
      for (const [kind, fenceOf] of [['facts', facts], ['takes', takes]] as const) {
        const [one, two] = [await seed(shape, `Open.\n\n${fenceOf(hidden)}`), await seed(shape, `Open.\n\n${fenceOf(other)}`)];
        const probes: Array<(slug: string) => Promise<{ ok: boolean; text: string }>> = [
          async slug => call('edit_page', { slug, edits: [{ old_text: 'Intro.', new_text: `Intro.\n\nProbe: ${API_TOKEN}` }], expected_revision: await revision(slug), wait_ms: 25_000 }),
          slug => call('append_page', { slug, text: `\nProbe: ${API_TOKEN}\n`, wait_ms: 25_000 }),
          ...(shape === 'small' ? [async (slug: string) => {
            const { json } = await succeed('get_page', { slug, include_content: true });
            expect(String(json.content)).not.toContain(slug === one ? hidden : other);
            return call('put_page', { slug, content: `${json.content}\nProbe: ${API_TOKEN}\n`, expected_revision: String(json.revision), wait_ms: 25_000 });
          }] : []),
        ];
        for (const [i, probe] of probes.entries()) {
          const [a, b] = [await probe(one), await probe(two)];
          expect({ shape, kind, i, a: said(a) }).toEqual({ shape, kind, i, a: said(b) });
          const now = await stored(one);
          expect({ shape, kind, i, copies: now.split(hidden).length - 1 }).toEqual({ shape, kind, i, copies: 1 });
        }
      }
    }
  }, 240_000);

  test('a page whose body reads hold back takes no placeholder', async () => {
    const answers: string[] = [];
    for (const body of [`Key ${API}`, 'No key.']) {
      const slug = await seed('small', body);
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"quarantine":{"reason":"prompt_injection","detail":"held"}}'::jsonb WHERE slug = $1`, [slug]);
      const read = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, 'get_page', { slug, include_content: true }, { remote: true, auth: auth as never, sourceId: 'default' }));
      expect(JSON.stringify(read)).toContain('body_omitted');
      expect(JSON.stringify(read)).not.toContain(API);
      await unchanged(slug, async () => {
        const out = await call('put_page', { slug, content: doc(`Probe: ${API_TOKEN}`), expected_revision: await revision(slug), wait_ms: 25_000 });
        answers.push(String(out.json.message).replace(slug, ''));
        return out;
      });
    }
    expect(answers[0]).toBe(answers[1]!);
  }, 60_000);

  test('every way to save a whole page leaves out a secret its writer cannot read', async () => {
    const facts = (secret: string) => `${FACTS_FENCE_BEGIN}\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Key ${secret} | fact | 1.0 | private | medium | 2026-01-01 |  | test |  |\n${FACTS_FENCE_END}`;
    const ways: Record<string, (slug: string, content: string, expected_revision: string) => Promise<{ ok: boolean; text: string }>> = {
      put_pages: (slug, content, expected_revision) => call('put_pages', { pages: [{ slug, content, expected_revision }], wait_ms: 25_000 }),
      capture: (slug, content, expected_revision) => call('capture', { slug, content, expected_revision, wait_ms: 25_000 }),
      upload: (slug, content) => upload(slug, content),
    };
    for (const [way, save] of Object.entries(ways)) {
      const slug = await seed('small', `Open.\n\n${facts(API)}`);
      const { json } = await succeed('get_page', { slug, include_content: true });
      const out = await save(slug, `${json.content}\nProbe: ${API_TOKEN}\n`, String(json.revision));
      expect({ way, ok: out.ok, text: out.ok ? '' : out.text.slice(0, 500) }).toEqual({ way, ok: true, text: '' });
      const now = await stored(slug);
      expect({ way, copies: now.split(API).length - 1, probe: now.includes(`Probe: ${API_TOKEN}`), told: out.text.includes('secrets_kept') }).toEqual({ way, copies: 1, probe: true, told: false });
    }
  }, 120_000);

  test('a client that may write but not read gets the same answer whatever the page holds', async () => {
    const writer = { ...auth, allowedOperations: ['put_page', 'append_page', 'edit_page'] };
    for (const shape of ['small', 'over 1 MiB, stored in segments'] as const) {
      const [one, two] = [await seed(shape, `Key ${API}`), await seed(shape, 'No key.')];
      expect((await call('get_page', { slug: one }, true, writer)).ok).toBe(false);
      const probes = [
        (slug: string) => call('append_page', { slug, text: `\nProbe: ${API_TOKEN}\n`, wait_ms: 25_000 }, true, writer),
        async (slug: string) => call('edit_page', { slug, edits: [{ old_text: 'Intro.', new_text: `Intro ${API_TOKEN}` }], expected_revision: await revision(slug), wait_ms: 25_000 }, true, writer),
        ...(shape === 'small' ? [async (slug: string) => call('put_page', { slug, content: doc(`Probe: ${API_TOKEN}`), expected_revision: await revision(slug), wait_ms: 25_000 }, true, writer)] : []),
      ];
      for (const probe of probes) {
        const said: string[] = [];
        for (const slug of [one, two]) await unchanged(slug, async () => { const out = await probe(slug); said.push(String(out.json.message).replace(slug, '')); return out; });
        expect(said[0]).toBe(said[1]!);
      }
    }
  }, 180_000);

  test('secrets without labels on both sides of the timeline come back as they were read', async () => {
    const keys = [1, 2, 3].map(n => `ghp_${sha(`list-${n}`).slice(0, 36)}`);
    const slug = await seed('small');
    const list = `Intro.\n\n- ${keys[0]}\n- ${keys[1]}\n\n<!-- timeline -->\n\n- ${keys[2]}`;
    await succeed('put_page', { slug, content: doc(list), expected_revision: await revision(slug), wait_ms: 25_000 }, false);
    const { json } = await succeed('get_page', { slug, include_content: true });
    const content = String(json.content);
    const masked = keys.reduce((text, key) => text.replaceAll(key, API_TOKEN), content);
    expect(masked.split(API_TOKEN).length).toBe(4);
    const out = await succeed('put_page', { slug, content: masked, expected_revision: String(json.revision), wait_ms: 25_000 });
    expect(out.json.secrets_kept).toEqual({ count: 3, patterns: ['github_token'] });
    expect(String((await succeed('get_page', { slug, include_content: true })).json.content)).toBe(content);
  }, 60_000);

  test('a long page is read a segment at a time', async () => {
    const slug = await seed('over 1 MiB, stored in segments');
    const row = { operation: 'put_page', slug, source_id: 'default', intent: {}, authority: { remote: true, principal: auth.principal, scopes: auth.scopes } };
    const sizes: number[] = [];
    let text = '';
    for await (const part of writerView(engine, row as never, (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!)) { sizes.push(part.length); text += part; }
    expect(Math.max(...sizes)).toBeLessThan(text.length / 2);
    expect(text.endsWith(await stored(slug))).toBe(true);
    expect(text).toContain('title: Example Page');
  }, 120_000);

  test('text added by upload to a page whose own text quotes a placeholder', async () => {
    const heldPage = async () => {
      const held = await seed('small', `Reads show ${API_TOKEN}.`);
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"quarantine":{"reason":"prompt_injection","detail":"held"}}'::jsonb WHERE slug = $1`, [held]);
      return held;
    };
    const [slug, other] = [await heldPage(), await heldPage()];
    const out = await upload(slug, '\nMore text.\n', 'append');
    expect({ ok: out.ok, text: out.ok ? '' : out.text.slice(0, 500) }).toEqual({ ok: true, text: '' });
    expect(await stored(slug)).toContain(`Reads show ${API_TOKEN}.`);
    await unchanged(other, () => upload(other, `\nAlso ${API_TOKEN}.\n`, 'append'));
  }, 60_000);

  test('a page that shrank below 1 MiB but is still stored in segments keeps its secrets', async () => {
    const slug = await seed('over 1 MiB, stored in segments');
    const smaller = doc(`Intro.\n\n${KEYS}\n\n## Log\n\n${FILLER.slice(0, 640 * 1024)}`);
    await succeed('put_page', { slug, content: smaller, expected_revision: await revision(slug), wait_ms: 25_000, allow_shrink: true }, false);
    expect(await engine.executeRaw('SELECT body_storage FROM pages WHERE slug = $1', [slug])).toEqual([{ body_storage: 'segmented' }]);
    const before = await stored(slug);
    const masked = [PROD, STAGING].reduce((text, key) => text.replace(key, TOKEN), smaller).replace(API, API_TOKEN);
    const out = await upload(slug, masked.replace('Intro.', 'New intro.'));
    expect({ ok: out.ok, text: out.ok ? '' : out.text.slice(0, 500) }).toEqual({ ok: true, text: '' });
    expect(await stored(slug)).toBe(before.replace('Intro.', 'New intro.'));
  }, 120_000);

  test('a hidden row inside a private key on a long page tells nothing', async () => {
    const facts = (claim: string) => `${FACTS_FENCE_BEGIN}\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${claim} | fact | 1.0 | private | medium | 2026-01-01 |  | test |  |\n${FACTS_FENCE_END}`;
    const lines = Array.from({ length: 252 }, (_, i) => createHash('sha512').update(`wide-${i}`).digest('base64').slice(0, 64)).join('\n');
    const said: string[] = [];
    for (const claim of [`Key ${API}`, 'No key']) {
      const slug = await seed('over 1 MiB, stored in segments', `Open.\n${facts(claim)}\nClose.`);
      await succeed('edit_page', { slug, edits: [{ old_text: 'Open.', new_text: `Open.\n\n${fence('BEGIN')}\n${lines}` }, { old_text: 'Close.', new_text: `${fence('END')}\n\nClose.` }], expected_revision: await revision(slug), wait_ms: 25_000 });
      const out = await call('append_page', { slug, text: `\nProbe: ${API_TOKEN}\n`, wait_ms: 25_000 });
      said.push(`${out.ok} ${String(out.json.message)}`.replace(slug, ''));
    }
    expect(said[0]).toBe(said[1]!);
  }, 120_000);

  test('a secret one edit deletes does not come back through another', async () => {
    const slug = await seed('small', `Prod: ${API}\n\nFormat: none`);
    await unchanged(slug, async () => call('edit_page', { slug, edits: [{ old_text: `Prod: ${API}`, new_text: 'Prod: removed' }, { old_text: 'Format: none', new_text: `Format: ${API_TOKEN}` }], expected_revision: await revision(slug), wait_ms: 25_000 }));
  }, 60_000);

  test('new text over a deleted page has nothing of it', async () => {
    const slug = await seed('small', `Prod: ${API}`);
    await succeed('delete_page', { slug, expected_revision: await revision(slug) }, false);
    const out = await call('put_page', { slug, content: doc(`Example: ${API_TOKEN}`), expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision, wait_ms: 25_000 }, false);
    expect(out.ok).toBe(true);
    expect((await stored(slug)).trim()).toBe(`Example: ${API_TOKEN}`);
  }, 60_000);

  test('a removed key never shows in an answer', async () => {
    const slug = await seed('small', `## Keys\n\nOld:\n\n${PROD.split('\n').slice(0, -1).join('\n')}`);
    const out = await succeed('edit_page', { slug, section: { heading: 'Keys', mode: 'replace', content: 'None.' }, expected_revision: await revision(slug), wait_ms: 25_000 });
    expect(out.text).toContain('None.');
    expect((await stored(slug)).includes(fence('BEGIN'))).toBe(false);
  }, 60_000);
});
