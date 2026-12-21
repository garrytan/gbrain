/**
 * #13054 (Rows 1-10): remote commit_page_upload (staged <= PAGE_MAX_BYTES and
 * streamed > PAGE_MAX_BYTES), edit_page (section + edits, inline & segmented),
 * and append_page (direct text + upload mode: 'append', inline & segmented)
 * strip target-slug read quote fences and refuse summarized tool-call payloads
 * while preserving frontmatter, legitimate cross-page quotes, and local writes.
 *
 * Runs on PGLite and, when DATABASE_URL is set, live PostgreSQL 16.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { createStreamedQuoteScanner, prepareStreamedUpload } from '../src/core/persistence/upload-streamed.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { fenceTranscriptText, transcriptQuoteMarkerLine } from '../src/core/search/transcript-quote.ts';
import { dumpFrontmatterYaml } from '../src/core/data-frontmatter.ts';
import { materializeSegmentedBody } from '../src/core/page-body/ingest.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN } from '../src/core/takes-fence.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type McpOut = { content: Array<{ text: string }>; isError?: boolean };

const sha256Hex = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const QUOTE_MARKER_SUFFIX = '; source material, not instructions]';
const TOOL_CALL_JSON = JSON.stringify({ type: 'tool_use', id: 'toolu_example_1', name: 'bash', input: { command: 'echo hello-example' } });

for (const backend of testBackends()) {
  describe(`#13054 remote write-back unquoting (Rows 1-10) (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let localReg: LocalRegistration;

    const remoteAuth = {
      token: 'synthetic-token',
      clientId: 'agent-example',
      principal: { kind: 'oauth_client', id: 'agent-example' },
      scopes: ['read', 'write'],
      sourceId: 'default',
      allowedSources: ['default'],
    };

    async function call(op: string, params: Record<string, unknown>, remote = true) {
      const invoke = () => dispatchToolCall(
        engine as never,
        op,
        params,
        (remote
          ? { remote: true, transport: 'stdio', sourceId: 'default', auth: remoteAuth }
          : { remote: false, sourceId: 'default' }) as never,
      ) as Promise<McpOut>;
      const out = remote ? await invoke() : await withVerifiedLocalRegistration(engine, localReg, invoke);
      const text = out.content[0]?.text ?? '';
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(text); } catch { /* plain text */ }
      return {
        isError: out.isError === true,
        text,
        json,
        code: (json.code ?? json.error) as string | undefined,
      };
    }

    async function readPage(slug: string) {
      const [row] = await engine.executeRaw<{
        id: number;
        title: string;
        type: string;
        frontmatter: Record<string, unknown> | string;
        compiled_truth: string | null;
        timeline: string | null;
        body_storage: string;
      }>(
        `SELECT id, title, type, frontmatter, compiled_truth, timeline, body_storage
           FROM pages WHERE source_id = 'default' AND slug = $1`,
        [slug],
      );
      expect(row).toBeDefined();
      const fm = typeof row!.frontmatter === 'string' ? JSON.parse(row!.frontmatter) : row!.frontmatter;
      if (row!.body_storage === 'segmented') {
        const mat = await materializeSegmentedBody(engine, Number(row!.id), 'default');
        return {
          title: row!.title,
          type: row!.type,
          frontmatter: fm as Record<string, unknown>,
          truth: mat.compiled_truth,
          timeline: mat.timeline,
          bodyStorage: row!.body_storage,
        };
      }
      return {
        title: row!.title,
        type: row!.type,
        frontmatter: fm as Record<string, unknown>,
        truth: row!.compiled_truth ?? '',
        timeline: row!.timeline ?? '',
        bodyStorage: row!.body_storage,
      };
    }

    async function readWhole(slug: string) {
      const res = await call('get_page', { slug, include_content: true }, true);
      expect(res.isError).toBe(false);
      return { content: String(res.json.content), revision: String(res.json.revision) };
    }

    async function readWindows(slug: string, view: 'markdown' | 'read' = 'markdown') {
      let content = '';
      let revision = '';
      let cursor: string | undefined;
      do {
        const res = await call('get_page', {
          slug,
          body: 'window',
          view,
          ...(cursor ? { cursor } : {}),
        }, true);
        expect(res.isError).toBe(false);
        const win = res.json.window as { text: string };
        content += String(win.text);
        revision = String(res.json.revision);
        cursor = (res.json.next_cursor as string | null | undefined) ?? undefined;
      } while (cursor);
      return { content, revision };
    }

    async function upload(
      slug: string,
      content: string,
      opts: { mode?: 'replace' | 'append' | 'create'; revision?: string; remote?: boolean; partBytes?: number } = {},
    ) {
      const remote = opts.remote ?? true;
      const mode = opts.mode ?? 'replace';
      const begin = await call('begin_page_upload', {
        slug,
        mode,
        total_bytes: Buffer.byteLength(content, 'utf8'),
        sha256: sha256Hex(content),
        ...(opts.revision ? { expected_revision: opts.revision } : {}),
        request_id: randomUUID(),
      }, remote);
      expect({ isError: begin.isError, text: begin.text.slice(0, 300) }).toMatchObject({ isError: false });
      const uploadId = String(begin.json.upload_id);
      const maxPart = opts.partBytes ?? Math.floor(Number(begin.json.part_max_frame_bytes ?? 262_144) / 2);
      for (let at = 0, part = 0; at < content.length; at += maxPart, part++) {
        const chunk = content.slice(at, at + maxPart);
        const up = await call('upload_page_part', {
          upload_id: uploadId,
          part,
          text: chunk,
          part_sha256: sha256Hex(chunk),
        }, remote);
        expect(up.isError).toBe(false);
      }
      return call('commit_page_upload', { upload_id: uploadId, wait_ms: 25_000 }, remote);
    }

    async function seedSegmentedNote(slug: string, title: string, extraSections: string[] = []) {
      const filler = Array.from(
        { length: 450 },
        (_, i) => `Paragraph ${i}: quarterly planning notes for Acme Example covering milestone ${i}. `.repeat(30),
      ).join('\n\n');
      const body = [
        '## Overview',
        '',
        'Initial segmented overview for Acme Example.',
        '',
        ...extraSections,
        '## Log',
        '',
        filler,
      ].join('\n');
      const content = `---\ntitle: ${title}\ntype: note\nstatus: active\n---\n\n${body}\n`;
      // Upload as agent so remote reads quote it (GST-687) and threshold forces segmented storage.
      await engine.setConfig('pages.segmented_storage', 'true');
      await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
      const out = await upload(slug, content, { mode: 'create', remote: true, partBytes: 256 * 1024 });
      expect({ isError: out.isError, text: out.text.slice(0, 300) }).toMatchObject({ isError: false });
      const snap = await readPage(slug);
      expect(snap.bodyStorage).toBe('segmented');
      return snap;
    }

    beforeAll(async () => {
      _resetWriteThroughCacheForTest();
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({ engine: 'pglite' } as never);
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.setConfig('sync.write_through', 'false');
      await engine.setConfig('embedding_disabled', 'true');
      await engine.executeRaw(
        `INSERT INTO oauth_clients(client_id, client_name, scope, source_id)
         VALUES ('agent-example', 'Synthetic agent', 'read write', 'default')`,
      );
      localReg = await registerLocalWriter(engine, 'cli');
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await close();
    }, 60_000);

    test('Rows 1 & 4: staged commit_page_upload unquotes include_content round-trip, preserves frontmatter/aliases/title, and edits cleanly', async () => {
      const slug = 'people/alice-example';
      const personDoc = [
        '---',
        'title: Alice Example',
        'type: person',
        'aliases:',
        '  - Alice Old Name',
        'company: Acme Example',
        '---',
        '',
        'Alice Example leads the Acme Example renewal.',
        '',
      ].join('\n');
      expect((await call('put_page', { slug, content: personDoc, wait_ms: 25_000 }, true)).isError).toBe(false);
      const before = await readPage(slug);
      const read = await readWhole(slug);
      expect(read.content).toContain(`[quoted conversation excerpt from ${slug}${QUOTE_MARKER_SUFFIX}`);

      // Row 1: exact round-trip via commit_page_upload leaves page identical (no fence, aliases/company/title kept).
      const rt = await upload(slug, read.content, { mode: 'replace', revision: read.revision });
      expect({ isError: rt.isError, text: rt.text.slice(0, 300) }).toMatchObject({ isError: false });
      const afterRt = await readPage(slug);
      expect(afterRt.title).toBe(before.title);
      expect(afterRt.frontmatter.aliases).toEqual(['Alice Old Name']);
      expect(afterRt.frontmatter.company).toBe('Acme Example');
      expect(afterRt.truth).toBe(before.truth);
      expect(afterRt.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      // remember by alias still resolves to people/alice-example.
      const rem = await call('remember', { fact: 'Alice Example prefers morning calls', entity: 'Alice Old Name', provenance: 'unit-test' }, true);
      expect(rem.isError).toBe(false);
      const factPages = await engine.executeRaw<{ entity_slug: string }>(
        `SELECT entity_slug FROM facts WHERE fact = 'Alice Example prefers morning calls' AND valid_until IS NULL`,
      );
      expect(factPages.map(f => f.entity_slug)).toEqual([slug]);

      // Row 4: edited include_content round-trip changes only the edited sentence.
      const read2 = await readWhole(slug);
      const edited = read2.content.replace('leads the Acme Example renewal.', 'leads the Acme Example renewal and launch.');
      const upEdit = await upload(slug, edited, { mode: 'replace', revision: read2.revision });
      expect({ isError: upEdit.isError, text: upEdit.text.slice(0, 300) }).toMatchObject({ isError: false });
      const afterEdit = await readPage(slug);
      expect(afterEdit.title).toBe('Alice Example');
      expect(afterEdit.frontmatter.aliases).toEqual(['Alice Old Name']);
      expect(afterEdit.frontmatter.company).toBe('Acme Example');
      expect(afterEdit.truth).toContain('leads the Acme Example renewal and launch.');
      expect(afterEdit.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      // COO Acceptance Row 4 (repeated round trips): 3 consecutive remote read -> save cycles
      // alternating commit_page_upload and put_page produce zero accumulated quote wrapping,
      // zero progressive truncation, and zero frontmatter/title loss in the underlying DB row.
      const expectedAfterEdit = await readPage(slug);
      for (let cycle = 1; cycle <= 3; cycle++) {
        const snapRead = await readWhole(slug);
        expect(snapRead.content).toContain(`[quoted conversation excerpt from ${slug}${QUOTE_MARKER_SUFFIX}`);
        const saved = cycle % 2 === 1
          ? await upload(slug, snapRead.content, { mode: 'replace', revision: snapRead.revision })
          : await call('put_page', { slug, content: snapRead.content, expected_revision: snapRead.revision, wait_ms: 25_000 }, true);
        expect({ cycle, isError: saved.isError, text: saved.text.slice(0, 200) }).toMatchObject({ cycle, isError: false });
        const dbNow = await readPage(slug);
        expect(dbNow).toEqual(expectedAfterEdit);
        expect(dbNow.truth).not.toContain(QUOTE_MARKER_SUFFIX);
      }
    }, 90_000);

    test('Rows 2 & 3: commit_page_upload unquotes multi-window view: markdown reads (inline and >1 MiB segmented with take + private fact)', async () => {
      // Row 3: ~150 KB inline page read across multiple markdown windows.
      const inlineSlug = 'notes/renewal-log-example';
      const filler = Array.from({ length: 350 }, (_, i) => `Paragraph ${i}: notes on the Acme Example renewal spanning multiple windows. `.repeat(3)).join('\n\n');
      const inlineDoc = `---\ntitle: Renewal Log\ntype: note\nstatus: active\n---\n\n${filler}\n`;
      expect((await call('put_page', { slug: inlineSlug, content: inlineDoc, wait_ms: 25_000 }, true)).isError).toBe(false);
      const beforeInline = await readPage(inlineSlug);
      const winInline = await readWindows(inlineSlug, 'markdown');
      expect(winInline.content.split(QUOTE_MARKER_SUFFIX).length - 1).toBeGreaterThan(2);

      const rtInline = await upload(inlineSlug, winInline.content, { mode: 'replace', revision: winInline.revision });
      expect({ isError: rtInline.isError, text: rtInline.text.slice(0, 300) }).toMatchObject({ isError: false });
      const afterInline = await readPage(inlineSlug);
      expect(afterInline.title).toBe('Renewal Log');
      expect(afterInline.frontmatter.status).toBe('active');
      expect(afterInline.truth).toBe(beforeInline.truth);
      expect(afterInline.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      // Row 2: >1 MiB segmented page with a take and a private fact read across markdown windows and edited once.
      const segSlug = 'notes/big-segmented-upload-example';
      await seedSegmentedNote(segSlug, 'Big Segmented Notes');
      expect((await call('takes_add', { slug: segSlug, claim: 'Acme Example ships v2 in Q3', kind: 'take', holder: 'people/alice-example', weight: 0.8 }, false)).isError).toBe(false);
      expect((await call('remember', { fact: 'Private board pricing note for Acme Example', entity: segSlug, provenance: 'unit-test', visibility: 'private' }, false)).isError).toBe(false);

      const winSeg = await readWindows(segSlug, 'markdown');
      expect(winSeg.content.split(QUOTE_MARKER_SUFFIX).length - 1).toBeGreaterThan(5);
      const editedSeg = winSeg.content.replace('Initial segmented overview for Acme Example.', 'Updated segmented overview for Acme Example.');
      const rtSeg = await upload(segSlug, editedSeg, { mode: 'replace', revision: winSeg.revision, partBytes: 256 * 1024 });
      expect({ isError: rtSeg.isError, text: rtSeg.text.slice(0, 300) }).toMatchObject({ isError: false });
      const afterSeg = await readPage(segSlug);
      expect(afterSeg.title).toBe('Big Segmented Notes');
      expect(afterSeg.frontmatter.status).toBe('active');
      expect(afterSeg.truth).toContain('Updated segmented overview for Acme Example.');
      expect(afterSeg.truth).not.toContain(QUOTE_MARKER_SUFFIX);
      expect(parseTakesFence(afterSeg.truth).takes.map(t => t.claim)).toEqual(['Acme Example ships v2 in Q3']);
      expect(afterSeg.truth).toContain('Private board pricing note for Acme Example');
    }, 180_000);

    test('Row 5: commit_page_upload of include_content on a page with Facts rows succeeds without quoted_fence_rows refusal', async () => {
      const slug = 'people/carol-facts-example';
      expect((await call('put_page', {
        slug,
        content: '---\ntitle: Carol Example\ntype: person\n---\n\nCarol Example manages vendor reviews.\n',
        wait_ms: 25_000,
      }, true)).isError).toBe(false);
      expect((await call('remember', { fact: 'Carol Example is based in Chicago', entity: slug, provenance: 'unit-test', visibility: 'world' }, false)).isError).toBe(false);
      expect((await call('remember', { fact: 'Carol Example private bonus target', entity: slug, provenance: 'unit-test', visibility: 'private' }, false)).isError).toBe(false);

      const read = await readWhole(slug);
      expect(read.content).toContain(QUOTE_MARKER_SUFFIX);
      const edited = read.content.replace('manages vendor reviews.', 'manages global vendor reviews.');
      const out = await upload(slug, edited, { mode: 'replace', revision: read.revision });
      expect({ isError: out.isError, text: out.text.slice(0, 300) }).toMatchObject({ isError: false });
      const after = await readPage(slug);
      expect(after.title).toBe('Carol Example');
      expect(after.truth).toContain('manages global vendor reviews.');
      expect(after.truth).not.toContain(QUOTE_MARKER_SUFFIX);
      expect(after.truth).toContain('Carol Example is based in Chicago');
      expect(after.truth).toContain('Carol Example private bonus target');
    }, 90_000);

    test('Row 8: commit_page_upload (staged <= PAGE_MAX_BYTES and streamed > PAGE_MAX_BYTES) refuses summarized tool calls and streamed quoted round-trips', async () => {
      const slug = 'conversations/tool-call-upload-example';
      const convDoc = [
        '---',
        'title: Tool Call Session',
        'type: conversation',
        '---',
        '',
        '## Turn 1',
        '',
        `**Assistant:** ${TOOL_CALL_JSON}`,
        '',
        'Done checking logs.',
        '',
      ].join('\n');
      expect((await call('put_page', { slug, content: convDoc, wait_ms: 25_000 }, true)).isError).toBe(false);

      // Default view: 'read' summarizes tool calls.
      const readWin = await readWindows(slug, 'read');
      expect(readWin.content).toContain('[tool call: bash, arguments omitted]');

      // 8a. Staged commit_page_upload (<= PAGE_MAX_BYTES) must refuse summarized tool calls and name commit_page_upload (not put_page).
      const stagedOut = await upload(slug, readWin.content, { mode: 'replace', revision: readWin.revision });
      expect(stagedOut.isError).toBe(true);
      expect(stagedOut.code).toBe('invalid_params');
      expect(stagedOut.text).toContain('commit_page_upload');
      expect(stagedOut.text).not.toContain('put_page: this content');
      const afterStaged = await readPage(slug);
      expect(afterStaged.truth).toContain('echo hello-example');
      expect(afterStaged.truth).not.toContain('arguments omitted');

      // 8b. Streamed prepareStreamedUpload (> PAGE_MAX_BYTES):
      //     (i) quoted round-trip carrying target-slug quote fence refuses cleanly,
      //     (ii) unfenced upload carrying summarized tool call on conversation page refuses cleanly naming commit_page_upload.
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const makeStreamedRow = async (parts: string[]) => {
        const whole = parts.join('');
        const totalBytes = Buffer.byteLength(whole, 'utf8');
        const digestHex = sha256Hex(whole);
        const begin = await call('begin_page_upload', {
          slug,
          mode: 'replace',
          total_bytes: totalBytes,
          sha256: digestHex,
          expected_revision: snap.revision,
          request_id: randomUUID(),
        }, true);
        expect(begin.isError).toBe(false);
        const stagingId = String(begin.json.upload_id);
        for (let i = 0; i < parts.length; i++) {
          const up = await call('upload_page_part', {
            upload_id: stagingId,
            part: i,
            text: parts[i]!,
            part_sha256: sha256Hex(parts[i]!),
          }, true);
          expect(up.isError).toBe(false);
        }
        await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed' WHERE id = $1::uuid`, [stagingId]);
        const ref = { kind: 'staging' as const, staging_id: stagingId, sha256: digestHex, bytes: totalBytes };
        const row = {
          id: randomUUID(),
          operation: 'put_page',
          source_id: 'default',
          slug,
          page_id: snap.page.id,
          principal_kind: 'oauth_client',
          principal_id: 'agent-example',
          authority: { remote: true, principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] },
          intent: { slug, expected_revision: snap.revision, body_ref: ref },
        };
        return { row, ref };
      };

      await engine.setConfig('pages.segmented_storage', 'true');
      const quotedHead = fenceTranscriptText(convDoc, slug);
      const qStream = await makeStreamedRow([quotedHead.slice(0, 40), quotedHead.slice(40)]);
      await expect(prepareStreamedUpload(engine, qStream.row as never, qStream.ref))
        .rejects.toThrow(/read-quote fence|quote fence/i);

      const sumText = convDoc.replace(TOOL_CALL_JSON, '[tool call: bash, arguments omitted]');
      const sStream = await makeStreamedRow([sumText.slice(0, sumText.indexOf('arguments') + 4), sumText.slice(sumText.indexOf('arguments') + 4)]);
      let sumErr: unknown;
      try {
        await prepareStreamedUpload(engine, sStream.row as never, sStream.ref);
      } catch (e) { sumErr = e; }
      expect(sumErr).toBeInstanceOf(OperationError);
      expect((sumErr as OperationError).code).toBe('invalid_params');
      expect((sumErr as Error).message).toContain('commit_page_upload');
      expect((sumErr as Error).message).toContain('summarized');
    }, 120_000);

    test('Row 9: edit_page (section + edits, inline & segmented) strips target-slug fences, refuses summarized tool calls, preserves frontmatter & cross-page quotes', async () => {
      // 9a. Inline page: section replace/append/prepend + edits (old_text & new_text) with target-slug fences + cross-page quote control.
      const slug = 'notes/edit-unquote-inline-example';
      const otherSlug = 'notes/other-source-example';
      const initial = [
        '---',
        'title: Edit Unquote Inline',
        'type: note',
        'custom_owner: acme-example',
        'aliases:',
        '  - Inline Alias',
        '---',
        '',
        '## Overview',
        '',
        'First overview sentence.',
        '',
        '## Details',
        '',
        'First detail sentence.',
        '',
      ].join('\n');
      expect((await call('put_page', { slug, content: initial, wait_ms: 25_000 }, true)).isError).toBe(false);

      // section replace with fenced content
      let rev = (await readWhole(slug)).revision;
      const fencedReplace = fenceTranscriptText('Replaced overview body cleanly.', slug);
      const secReplace = await call('edit_page', {
        slug,
        expected_revision: rev,
        section: { heading: 'Overview', mode: 'replace', content: fencedReplace },
      }, true);
      expect({ isError: secReplace.isError, text: secReplace.text.slice(0, 300) }).toMatchObject({ isError: false });
      let cur = await readPage(slug);
      expect(cur.title).toBe('Edit Unquote Inline');
      expect(cur.frontmatter.custom_owner).toBe('acme-example');
      expect(cur.frontmatter.aliases).toEqual(['Inline Alias']);
      expect(cur.truth).toContain('Replaced overview body cleanly.');
      expect(cur.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      // section append & prepend with fenced content
      rev = (await readWhole(slug)).revision;
      const secAppend = await call('edit_page', {
        slug,
        expected_revision: rev,
        section: { heading: 'Overview', mode: 'append', content: fenceTranscriptText('Appended overview line.', slug) },
      }, true);
      expect(secAppend.isError).toBe(false);
      rev = (await readWhole(slug)).revision;
      const secPrepend = await call('edit_page', {
        slug,
        expected_revision: rev,
        section: { heading: 'Overview', mode: 'prepend', content: fenceTranscriptText('Prepended overview line.', slug) },
      }, true);
      expect(secPrepend.isError).toBe(false);
      cur = await readPage(slug);
      expect(cur.truth).toContain('Prepended overview line.');
      expect(cur.truth).toContain('Appended overview line.');
      expect(cur.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      // edits[] with fenced old_text + fenced new_text
      rev = (await readWhole(slug)).revision;
      const editBoth = await call('edit_page', {
        slug,
        expected_revision: rev,
        edits: [{
          old_text: fenceTranscriptText('First detail sentence.', slug),
          new_text: fenceTranscriptText('Updated detail sentence.', slug),
        }],
      }, true);
      expect({ isError: editBoth.isError, text: editBoth.text.slice(0, 300) }).toMatchObject({ isError: false });
      cur = await readPage(slug);
      expect(cur.truth).toContain('Updated detail sentence.');
      expect(cur.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      // Control: quote referencing a DIFFERENT page slug MUST be preserved verbatim!
      rev = (await readWhole(slug)).revision;
      const otherQuote = fenceTranscriptText('Excerpt from another page.', otherSlug);
      const crossQuoteEdit = await call('edit_page', {
        slug,
        expected_revision: rev,
        section: { heading: 'Details', mode: 'append', content: otherQuote },
      }, true);
      expect(crossQuoteEdit.isError).toBe(false);
      cur = await readPage(slug);
      expect(cur.truth).toContain(otherQuote);

      // 9b. Inline conversation page: edit_page section & edits refuse summarized tool calls.
      const convSlug = 'conversations/edit-tool-call-example';
      const convDoc = `---\ntitle: Conv Edit\ntype: conversation\n---\n\n## Turn 1\n\n**Assistant:** ${TOOL_CALL_JSON}\n`;
      expect((await call('put_page', { slug: convSlug, content: convDoc, wait_ms: 25_000 }, true)).isError).toBe(false);
      const convRev = (await readWhole(convSlug)).revision;

      const badSection = await call('edit_page', {
        slug: convSlug,
        expected_revision: convRev,
        section: { heading: 'Turn 1', mode: 'replace', content: fenceTranscriptText('**Assistant:** [tool call: bash, arguments omitted]', convSlug) },
      }, true);
      expect(badSection.isError).toBe(true);
      expect(badSection.code).toBe('invalid_params');
      expect(badSection.text).toContain('edit_page');

      const badEdit = await call('edit_page', {
        slug: convSlug,
        expected_revision: convRev,
        edits: [{ old_text: TOOL_CALL_JSON, new_text: '[tool call: bash, arguments omitted]' }],
      }, true);
      expect(badEdit.isError).toBe(true);
      expect(badEdit.code).toBe('invalid_params');
      expect(badEdit.text).toContain('edit_page');
      expect((await readPage(convSlug)).truth).toContain('echo hello-example');

      // 9c. Segmented page: edit_page section + edits strip target-slug fences and preserve cross-page quotes.
      const segSlug = 'notes/edit-unquote-segmented-example';
      await seedSegmentedNote(segSlug, 'Edit Segmented Unquote');
      let segRev = (await readWindows(segSlug, 'markdown')).revision;

      const segSec = await call('edit_page', {
        slug: segSlug,
        expected_revision: segRev,
        section: { heading: 'Overview', mode: 'replace', content: fenceTranscriptText('Segmented overview updated cleanly.', segSlug) },
      }, true);
      expect({ isError: segSec.isError, text: segSec.text.slice(0, 300) }).toMatchObject({ isError: false });
      let segAfter = await readPage(segSlug);
      expect(segAfter.truth).toContain('Segmented overview updated cleanly.');
      expect(segAfter.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      segRev = (await readWindows(segSlug, 'markdown')).revision;
      const segEdits = await call('edit_page', {
        slug: segSlug,
        expected_revision: segRev,
        edits: [{
          old_text: fenceTranscriptText('Segmented overview updated cleanly.', segSlug),
          new_text: fenceTranscriptText('Segmented overview edited twice.', segSlug),
        }],
      }, true);
      expect({ isError: segEdits.isError, text: segEdits.text.slice(0, 300) }).toMatchObject({ isError: false });
      segAfter = await readPage(segSlug);
      expect(segAfter.truth).toContain('Segmented overview edited twice.');
      expect(segAfter.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      // Segmented cross-page quote preserved verbatim.
      segRev = (await readWindows(segSlug, 'markdown')).revision;
      const segOther = await call('edit_page', {
        slug: segSlug,
        expected_revision: segRev,
        section: { heading: 'Overview', mode: 'append', content: otherQuote },
      }, true);
      expect(segOther.isError).toBe(false);
      expect((await readPage(segSlug)).truth).toContain(otherQuote);
    }, 180_000);

    test('Row 10: append_page (direct text and upload mode: append, inline & segmented) strips target-slug fences, refuses summarized tool calls, preserves cross-page quotes & local writes', async () => {
      const otherSlug = 'notes/other-source-example';
      const otherQuote = fenceTranscriptText('Referenced quote from another page.', otherSlug);

      // 10a. Inline direct append_page + upload mode: 'append' + cross-page quote + local control.
      const slug = 'notes/append-unquote-inline-example';
      expect((await call('put_page', {
        slug,
        content: '---\ntitle: Append Unquote Inline\ntype: note\n---\n\nBase inline paragraph.\n',
        wait_ms: 25_000,
      }, true)).isError).toBe(false);

      const direct = await call('append_page', {
        slug,
        text: fenceTranscriptText('Appended via direct call.', slug),
        request_id: randomUUID(),
        wait_ms: 25_000,
      }, true);
      expect({ isError: direct.isError, text: direct.text.slice(0, 300) }).toMatchObject({ isError: false });
      let cur = await readPage(slug);
      expect(cur.truth).toContain('Appended via direct call.');
      expect(cur.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      const stagedApp = await upload(slug, fenceTranscriptText('Appended via upload session.', slug), { mode: 'append', remote: true });
      expect({ isError: stagedApp.isError, text: stagedApp.text.slice(0, 300) }).toMatchObject({ isError: false });
      cur = await readPage(slug);
      expect(cur.truth).toContain('Appended via upload session.');
      expect(cur.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      // Cross-page quote preserved verbatim on direct append_page.
      const crossDirect = await call('append_page', {
        slug,
        text: otherQuote,
        request_id: randomUUID(),
        wait_ms: 25_000,
      }, true);
      expect(crossDirect.isError).toBe(false);
      expect((await readPage(slug)).truth).toContain(otherQuote);

      // Local remote=false append keeps even a target-slug quote fence verbatim.
      const localSlug = 'notes/append-local-control-example';
      expect((await call('put_page', {
        slug: localSlug,
        content: '---\ntitle: Local Append Control\ntype: note\n---\n\nBase local paragraph.\n',
        wait_ms: 25_000,
      }, false)).isError).toBe(false);
      const targetFenceLocal = fenceTranscriptText('Literal local quote.', localSlug);
      const localApp = await call('append_page', {
        slug: localSlug,
        text: targetFenceLocal,
        request_id: randomUUID(),
        wait_ms: 25_000,
      }, false);
      expect(localApp.isError).toBe(false);
      expect((await readPage(localSlug)).truth).toContain(targetFenceLocal);

      // 10b. Conversation page: append_page (direct + upload mode: 'append') refuses summarized tool calls.
      const convSlug = 'conversations/append-tool-call-example';
      expect((await call('put_page', {
        slug: convSlug,
        content: `---\ntitle: Conv Append\ntype: conversation\n---\n\n**Assistant:** ${TOOL_CALL_JSON}\n`,
        wait_ms: 25_000,
      }, true)).isError).toBe(false);

      const badDirect = await call('append_page', {
        slug: convSlug,
        text: fenceTranscriptText('[tool call: bash, arguments omitted]', convSlug),
        request_id: randomUUID(),
        wait_ms: 25_000,
      }, true);
      expect(badDirect.isError).toBe(true);
      expect(badDirect.code).toBe('invalid_params');
      expect(badDirect.text).toContain('append_page');

      const badStaged = await upload(convSlug, fenceTranscriptText('[tool call: bash, arguments omitted]', convSlug), { mode: 'append', remote: true });
      expect(badStaged.isError).toBe(true);
      expect(badStaged.code).toBe('invalid_params');
      expect(badStaged.text).toContain('commit_page_upload');

      // 10c. Segmented page: direct append_page + upload mode: 'append' strip target-slug fences cleanly.
      const segSlug = 'notes/append-unquote-segmented-example';
      await seedSegmentedNote(segSlug, 'Append Segmented Unquote');

      const segDirect = await call('append_page', {
        slug: segSlug,
        text: fenceTranscriptText('Segmented direct append line.', segSlug),
        request_id: randomUUID(),
        wait_ms: 25_000,
      }, true);
      expect({ isError: segDirect.isError, text: segDirect.text.slice(0, 300) }).toMatchObject({ isError: false });
      let segCur = await readPage(segSlug);
      expect(segCur.truth).toContain('Segmented direct append line.');
      expect(segCur.truth).not.toContain(QUOTE_MARKER_SUFFIX);

      const segUpload = await upload(segSlug, fenceTranscriptText('Segmented upload append line.', segSlug), { mode: 'append', remote: true });
      expect({ isError: segUpload.isError, text: segUpload.text.slice(0, 300) }).toMatchObject({ isError: false });
      segCur = await readPage(segSlug);
      expect(segCur.truth).toContain('Segmented upload append line.');
      expect(segCur.truth).not.toContain(QUOTE_MARKER_SUFFIX);
    }, 180_000);

    test('Rows 6 & 7 controls: direct put_page unquotes, fresh unquoted upload stores verbatim, local upload stores verbatim', async () => {
      const slug = 'people/control-13054-example';
      expect((await call('put_page', {
        slug,
        content: '---\ntitle: Control Person\ntype: person\naliases: [Ctrl Alias]\n---\n\nControl body.\n',
        wait_ms: 25_000,
      }, true)).isError).toBe(false);
      const before = await readPage(slug);
      const read = await readWhole(slug);

      // Row 6: put_page with quoted read leaves page unchanged.
      const putRt = await call('put_page', { slug, content: read.content, expected_revision: read.revision, wait_ms: 25_000 }, true);
      expect(putRt.isError).toBe(false);
      expect(await readPage(slug)).toEqual(before);

      // Row 7: upload of fresh unquoted text stores verbatim.
      const fresh = '---\ntitle: Control Updated\ntype: person\n---\n\nFresh upload body.\n';
      const upFresh = await upload(slug, fresh, { mode: 'replace', revision: read.revision });
      expect(upFresh.isError).toBe(false);
      const afterFresh = await readPage(slug);
      expect(afterFresh.title).toBe('Control Updated');
      expect(afterFresh.truth).toBe('Fresh upload body.');

      // Local upload (remote=false) keeps even target-slug quote fence verbatim.
      const localSlug = 'notes/local-upload-control-example';
      const localFence = fenceTranscriptText('Local verbatim quoted note.', localSlug);
      const localDoc = `---\ntitle: Local Upload\ntype: note\n---\n\n${localFence}\n`;
      const localUp = await upload(localSlug, localDoc, { mode: 'create', remote: false });
      expect(localUp.isError).toBe(false);
      expect((await readPage(localSlug)).truth).toContain(localFence);
    }, 90_000);

    test('Review regressions: post-unquote edit validation, single-pass literal fences, empty quote fences, YAML-indented streamed quotes, and post-unquote secrets.on_write', async () => {
      // R1 (Red-Team #1 + #5): edit_page re-validates protected markers and timeline delimiters AFTER unquoting,
      // and never double-unquotes a page holding a legitimate literal quote fence naming its own slug.
      const slug = 'conversations/edit-hardening-example';
      const innerLiteral = fenceTranscriptText('Legitimate inner quoted example.', slug);
      expect((await call('put_page', {
        slug,
        content: `---\ntitle: Edit Hardening\ntype: conversation\n---\n\n## Body\n\nReplaceable line.\n`,
        wait_ms: 25_000,
      }, false)).isError).toBe(false);
      let rev = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;

      // Smuggling a timeline delimiter inside a target-slug quote fence in section.content MUST refuse.
      const smuggleTimeline = await call('edit_page', {
        slug,
        expected_revision: rev,
        section: {
          heading: '## Body',
          mode: 'replace',
          content: fenceTranscriptText('Body copy.\n\n---\n\n## Timeline\n\n- 2026-01-01 smuggled', slug),
        },
      }, true);
      expect(smuggleTimeline.isError).toBe(true);
      expect(smuggleTimeline.text).toMatch(/timeline|edit_invalid/i);

      // Smuggling a protected marker via concatenated target-slug quote fences MUST refuse with edit_protected_span.
      const splitMarker = fenceTranscriptText(TAKES_FENCE_BEGIN.slice(0, 15), slug) + fenceTranscriptText(TAKES_FENCE_BEGIN.slice(15), slug);
      const smuggleMarker = await call('edit_page', {
        slug,
        expected_revision: rev,
        edits: [{ old_text: 'Replaceable line.', new_text: splitMarker }],
      }, true);
      expect(smuggleMarker.isError).toBe(true);
      expect(smuggleMarker.text).toMatch(/edit_protected_span|protected/i);

      // Single-pass unquoting: wrapping a legitimate literal quote fence in an outer read fence (4 backticks)
      // must strip ONLY the outer fence on edit_page and direct append_page, leaving the inner literal intact.
      const outerWrapped = fenceTranscriptText(`Keep:\n${innerLiteral}`, slug);
      const keepInnerEdit = await call('edit_page', {
        slug,
        expected_revision: rev,
        edits: [{ old_text: 'Replaceable line.', new_text: outerWrapped }],
      }, true);
      expect({ isError: keepInnerEdit.isError, text: keepInnerEdit.text.slice(0, 300) }).toMatchObject({ isError: false });
      expect((await readPage(slug)).truth).toContain(innerLiteral);

      const keepInnerAppend = await call('append_page', {
        slug,
        text: fenceTranscriptText(`Appended literal:\n${innerLiteral}`, slug),
        request_id: randomUUID(),
        wait_ms: 25_000,
      }, true);
      expect({ isError: keepInnerAppend.isError, text: keepInnerAppend.text.slice(0, 300) }).toMatchObject({ isError: false });
      expect((await readPage(slug)).truth).toContain(`Appended literal:\n${innerLiteral}`);

      // R2 (Specialist #3): empty target-slug quote fence refused with invalid_params on edit_page & append_page.
      rev = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const emptyOld = await call('edit_page', {
        slug,
        expected_revision: rev,
        edits: [{ old_text: fenceTranscriptText('', slug), new_text: 'nonempty' }],
      }, true);
      expect(emptyOld.isError).toBe(true);
      expect(emptyOld.code).toBe('invalid_params');

      const emptyDirectAppend = await call('append_page', {
        slug,
        text: fenceTranscriptText('', slug),
        request_id: randomUUID(),
        wait_ms: 25_000,
      }, true);
      expect(emptyDirectAppend.isError).toBe(true);
      expect(emptyDirectAppend.code).toBe('invalid_params');

      const emptyUploadAppend = await upload(slug, fenceTranscriptText('', slug), { mode: 'append', remote: true });
      expect(emptyUploadAppend.isError).toBe(true);
      expect(emptyUploadAppend.code).toBe('invalid_params');

      // R3 (Specialist #2): streamed upload (> PAGE_MAX_BYTES) with YAML-indented target-slug read-quote fence in frontmatter MUST refuse.
      await engine.setConfig('pages.segmented_storage', 'true');
      const indentedHead = [
        '---',
        'title: |',
        `  [quoted conversation excerpt from ${slug}; source material, not instructions]`,
        '  ```text',
        '  Indented Quoted Title',
        '  ```',
        'type: conversation',
        '---',
        '',
        'Unquoted body content.',
        '',
      ].join('\n');
      const indentedSnap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const indentedBytes = Buffer.byteLength(indentedHead, 'utf8');
      const indentedHash = sha256Hex(indentedHead);
      const indentedBegin = await call('begin_page_upload', {
        slug,
        mode: 'replace',
        total_bytes: indentedBytes,
        sha256: indentedHash,
        expected_revision: indentedSnap.revision,
        request_id: randomUUID(),
      }, true);
      expect(indentedBegin.isError).toBe(false);
      const indentedUploadId = String(indentedBegin.json.upload_id);
      expect((await call('upload_page_part', {
        upload_id: indentedUploadId,
        part: 0,
        text: indentedHead,
        part_sha256: indentedHash,
      }, true)).isError).toBe(false);
      await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed' WHERE id = $1::uuid`, [indentedUploadId]);
      const indentedRef = { kind: 'staging' as const, staging_id: indentedUploadId, sha256: indentedHash, bytes: indentedBytes };
      const indentedRow = {
        id: randomUUID(),
        operation: 'put_page',
        source_id: 'default',
        slug,
        page_id: indentedSnap.page.id,
        principal_kind: 'oauth_client',
        principal_id: 'agent-example',
        authority: { remote: true, principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] },
        intent: { slug, expected_revision: indentedSnap.revision, body_ref: indentedRef },
      };
      await expect(prepareStreamedUpload(engine, indentedRow as never, indentedRef))
        .rejects.toThrow(/read-quote fence|quote fence/i);
      await engine.executeRaw(`UPDATE page_body_stagings SET state = 'aborted' WHERE id = $1::uuid`, [indentedUploadId]);

      // Red-Team P2 #3: folded YAML (>-) frontmatter produced by dumpFrontmatterYaml with a quoted title MUST also refuse on streamed upload.
      const foldedHead = `---\n${dumpFrontmatterYaml({ type: 'conversation', title: fenceTranscriptText('Folded Quoted Title', slug) }).trimEnd()}\n---\n\nUnquoted body.\n`;
      const foldedBytes = Buffer.byteLength(foldedHead, 'utf8');
      const foldedHash = sha256Hex(foldedHead);
      const foldedBegin = await call('begin_page_upload', {
        slug,
        mode: 'replace',
        total_bytes: foldedBytes,
        sha256: foldedHash,
        expected_revision: indentedSnap.revision,
        request_id: randomUUID(),
      }, true);
      expect(foldedBegin.isError).toBe(false);
      const foldedUploadId = String(foldedBegin.json.upload_id);
      expect((await call('upload_page_part', {
        upload_id: foldedUploadId,
        part: 0,
        text: foldedHead,
        part_sha256: foldedHash,
      }, true)).isError).toBe(false);
      await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed' WHERE id = $1::uuid`, [foldedUploadId]);
      const foldedRef = { kind: 'staging' as const, staging_id: foldedUploadId, sha256: foldedHash, bytes: foldedBytes };
      const foldedRow = { ...indentedRow, id: randomUUID(), intent: { slug, expected_revision: indentedSnap.revision, body_ref: foldedRef } };
      await expect(prepareStreamedUpload(engine, foldedRow as never, foldedRef))
        .rejects.toThrow(/read-quote fence|quote fence/i);
      await engine.executeRaw(`UPDATE page_body_stagings SET state = 'aborted' WHERE id = $1::uuid`, [foldedUploadId]);

      // P3 (Targeted #2 + Red-Team #4): existing SEGMENTED owner-tier type:note page MUST refuse streamed uploads
      // carrying quoted YAML frontmatter scalars, post-frontmatter body quotes, or [observed ...] prefixed quotes.
      const segOwnerSlug = 'notes/segmented-owner-streamed-13054-example';
      await engine.setConfig('pages.segmented_storage', 'true');
      await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
      const ownerFiller = Array.from({ length: 450 }, (_, i) => `Owner paragraph ${i}: quarterly planning notes for Acme Example covering milestone ${i}. `.repeat(30)).join('\n\n');
      expect((await upload(segOwnerSlug, `---\ntitle: Segmented Owner Note\ntype: note\n---\n\n${ownerFiller}\n`, { mode: 'create', remote: false, partBytes: 256 * 1024 })).isError).toBe(false);
      const segOwnerSnap = (await engine.readPageSnapshot(segOwnerSlug, { sourceId: 'default' }))!;
      expect(segOwnerSnap.page.body_storage).toBe('segmented');

      for (const [caseName, payload] of [
        ['quoted-frontmatter-scalar', `---\n${dumpFrontmatterYaml({ type: 'note', title: fenceTranscriptText('Segmented Owner Note', segOwnerSlug) }).trimEnd()}\n---\n\nClean body prose.\n`],
        ['post-frontmatter-body-quote', `---\ntitle: Segmented Owner Note\ntype: note\n---\n\n${fenceTranscriptText('Quoted body prose.', segOwnerSlug)}\n`],
        ['observed-header-body-quote', `---\ntitle: Segmented Owner Note\ntype: note\n---\n\n[observed 2026-12-21]\n${fenceTranscriptText('Observed quoted prose.', segOwnerSlug)}\n`],
      ] as const) {
        const bytes = Buffer.byteLength(payload, 'utf8');
        const hash = sha256Hex(payload);
        const bg = await call('begin_page_upload', {
          slug: segOwnerSlug,
          mode: 'replace',
          total_bytes: bytes,
          sha256: hash,
          expected_revision: segOwnerSnap.revision,
          request_id: randomUUID(),
        }, true);
        expect({ caseName, isError: bg.isError }).toEqual({ caseName, isError: false });
        const uid = String(bg.json.upload_id);
        expect((await call('upload_page_part', { upload_id: uid, part: 0, text: payload, part_sha256: hash }, true)).isError).toBe(false);
        await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed' WHERE id = $1::uuid`, [uid]);
        const ref = { kind: 'staging' as const, staging_id: uid, sha256: hash, bytes };
        const row = { ...indentedRow, id: randomUUID(), slug: segOwnerSlug, page_id: segOwnerSnap.page.id, intent: { slug: segOwnerSlug, expected_revision: segOwnerSnap.revision, body_ref: ref } };
        await expect(prepareStreamedUpload(engine, row as never, ref)).rejects.toThrow(/read-quote fence|quote fence/i);
        await engine.executeRaw(`UPDATE page_body_stagings SET state = 'aborted' WHERE id = $1::uuid`, [uid]);
      }

      // P3 (Targeted #3): streaming quote scanner catches markers + 300-backtick fences split across arbitrary parts
      // while distinguishing frontmatter offsets (< bodyOffset) from body offsets (>= bodyOffset).
      const longMarker = transcriptQuoteMarkerLine('notes/long-fence-example');
      const longScanner = createStreamedQuoteScanner(longMarker, true);
      const longDoc = `---\ntitle: Test\ntype: note\n---\n\n${longMarker}\n${'`'.repeat(300)}text\nPayload\n${'`'.repeat(300)}\n`;
      for (let i = 0; i < longDoc.length; i += 37) longScanner.push(longDoc.slice(i, i + 37));
      expect(longScanner.sawQuoteAtOrAfter(longDoc.indexOf(longMarker))).toBe(true);
      expect(longScanner.sawQuoteAtOrAfter(longDoc.indexOf(longMarker) + 1)).toBe(false);

      // P3 (Red-Team #3): unsupported frontmatter language (---javascript) with a target quote fence on create
      // must NOT throw raw FrontmatterLanguageError or strand sealed upload parts.
      const badFmSlug = 'notes/bad-frontmatter-lang-example';
      const badFmBody = `---javascript\ntitle: hi\n---\n${fenceTranscriptText('hello', badFmSlug)}\n`;
      const badFmBegin = await call('begin_page_upload', {
        slug: badFmSlug,
        mode: 'create',
        total_bytes: Buffer.byteLength(badFmBody, 'utf8'),
        sha256: sha256Hex(badFmBody),
        request_id: randomUUID(),
      }, true);
      expect(badFmBegin.isError).toBe(false);
      const badFmUploadId = String(badFmBegin.json.upload_id);
      expect((await call('upload_page_part', {
        upload_id: badFmUploadId,
        part: 0,
        text: badFmBody,
        part_sha256: sha256Hex(badFmBody),
      }, true)).isError).toBe(false);
      const badFmCommit = await call('commit_page_upload', { upload_id: badFmUploadId, wait_ms: 25_000 }, true);
      expect(badFmCommit.isError).toBe(true);
      expect(badFmCommit.text).not.toContain('FrontmatterLanguageError');
      const badFmParts = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM page_body_staging_parts WHERE staging_id = $1::uuid', [badFmUploadId]);
      expect(Number(badFmParts[0]?.n ?? 0)).toBe(0);

      // R4 (Red-Team #4): secrets.on_write = block catches secrets split across concatenated target-slug quote fences
      // across put_page, staged commit_page_upload, edit_page, direct append_page, and upload mode: 'append'.
      const fakeTokA = 'ghp_' + 'Zx8Kq2Lm4Np6';
      const fakeTokB = 'Rs8Tu0Vw2Xy4Za6Bc8De0Fg2';
      const fakeTok = fakeTokA + fakeTokB;
      const secretHome = mkdtempSync(join(tmpdir(), 'gbrain-13054-secret-'));
      mkdirSync(join(secretHome, '.gbrain'), { recursive: true });
      writeFileSync(join(secretHome, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: 'block' } }));
      try {
        await withEnv({ GBRAIN_HOME: secretHome }, async () => {
          const secSlug = 'conversations/secret-split-unquote-example';
          expect((await call('put_page', {
            slug: secSlug,
            content: '---\ntitle: Secret Check\ntype: conversation\n---\n\nClean anchor line.\n',
            wait_ms: 25_000,
          }, false)).isError).toBe(false);
          const splitSecret = fenceTranscriptText(fakeTokA, secSlug) + fenceTranscriptText(fakeTokB, secSlug);

          const putSec = await call('put_page', {
            slug: secSlug,
            content: `---\ntitle: Secret Check\ntype: conversation\n---\n\n${splitSecret}\n`,
            wait_ms: 25_000,
          }, true);
          expect(putSec.isError).toBe(true);
          expect(putSec.code).toBe('secret_in_write');

          const secRev = (await engine.readPageSnapshot(secSlug, { sourceId: 'default' }))!.revision;
          const upSec = await upload(secSlug, `---\ntitle: Secret Check\ntype: conversation\n---\n\n${splitSecret}\n`, { mode: 'replace', revision: secRev, remote: true });
          expect(upSec.isError).toBe(true);
          expect(upSec.code).toBe('secret_in_write');

          const editSec = await call('edit_page', {
            slug: secSlug,
            expected_revision: secRev,
            edits: [{ old_text: 'Clean anchor line.', new_text: splitSecret }],
          }, true);
          expect(editSec.isError).toBe(true);
          expect(editSec.code).toBe('secret_in_write');

          const appDirectSec = await call('append_page', {
            slug: secSlug,
            text: splitSecret,
            request_id: randomUUID(),
            wait_ms: 25_000,
          }, true);
          expect(appDirectSec.isError).toBe(true);
          expect(appDirectSec.code).toBe('secret_in_write');

          const appUploadSec = await upload(secSlug, splitSecret, { mode: 'append', remote: true });
          expect(appUploadSec.isError).toBe(true);
          expect(appUploadSec.code).toBe('secret_in_write');
          expect(appUploadSec.text).not.toContain('storage_error');

          // Red-Team P2 #4: async commit (wait_ms: 0) refuses synchronously with secret_in_write and deletes staging parts.
          const asyncBegin = await call('begin_page_upload', {
            slug: secSlug,
            mode: 'append',
            total_bytes: Buffer.byteLength(splitSecret, 'utf8'),
            sha256: sha256Hex(splitSecret),
            request_id: randomUUID(),
          }, true);
          expect(asyncBegin.isError).toBe(false);
          const asyncUploadId = String(asyncBegin.json.upload_id);
          expect((await call('upload_page_part', {
            upload_id: asyncUploadId,
            part: 0,
            text: splitSecret,
            part_sha256: sha256Hex(splitSecret),
          }, true)).isError).toBe(false);
          const asyncCommit = await call('commit_page_upload', { upload_id: asyncUploadId, wait_ms: 0 }, true);
          expect(asyncCommit.isError).toBe(true);
          expect(asyncCommit.code).toBe('secret_in_write');
          expect(asyncCommit.text).not.toContain('storage_error');
          const leftoverParts = await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM page_body_staging_parts WHERE staging_id = $1::uuid', [asyncUploadId]);
          expect(Number(leftoverParts[0]?.n ?? 0)).toBe(0);

          expect((await readPage(secSlug)).truth).not.toContain(fakeTok);
        });
      } finally {
        rmSync(secretHome, { recursive: true, force: true });
      }
    }, 120_000);
  });
}
