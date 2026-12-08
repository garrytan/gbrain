/**
 * GST-3216 PR 2b: end-to-end CLI tests through the real src/cli.ts for:
 *   - gbrain identity backfill (preview, --expect guard, --apply, idempotency, usage errors)
 *   - gbrain facts relink --owner (preview, --apply)
 *   - gbrain doctor --only owner_identity --json (read-only flip detection + fix.argv)
 *   - gbrain facts relink --owner --move-entity (preview, --expect guard, --apply, doctor clear)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { renderThreadPage } from '../src/core/google/google-render.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { appendContextNote } from '../src/core/facts/subject-infer.ts';
import { SPEAKER_UNKNOWN_NOTE } from '../src/core/facts/conversation-owner-guard.ts';
import { outcomeSession, regularPageVersionToken } from '../src/core/facts/conversation-window-extract.ts';
import { TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';

const ACCOUNT = 'alice@example.com';
const SOURCE_ID = 'mail-a';

let home: string;
let dbPath: string;
let seededSlug: string;

function runCli(args: string[], extraHome = home): { stdout: string; stderr: string; status: number } {
  const r = spawnSync('bun', ['run', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, GBRAIN_HOME: extraHome, DATABASE_URL: '', GBRAIN_DATABASE_URL: '', GBRAIN_SKIP_STARTUP_HOOKS: '1' },
    timeout: 60_000,
  });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status ?? -1 };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-gst3216-cli-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  dbPath = join(home, '.gbrain', 'brain.pglite');
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));

  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: dbPath } as never);
  try {
    await engine.initSchema();
    await engine.executeRaw(
      'INSERT INTO sources(id, name, config) VALUES($1, $1, $2::text::jsonb)',
      [SOURCE_ID, JSON.stringify({ kind: 'google', g_account: ACCOUNT })],
    );
    const rendered = renderThreadPage({
      threadId: 'thread-cli-1',
      account: ACCOUNT,
      messages: [
        {
          id: 'm0',
          threadId: 'thread-cli-1',
          from: 'Bob Example <bob@example.com>',
          fromAddress: 'bob@example.com',
          to: [`Alice Example <${ACCOUNT}>`],
          cc: [],
          subject: 'Plans',
          dateIso: '2026-01-10T09:50:00Z',
          internalDateMs: Date.parse('2026-01-10T09:50:00Z'),
          labelIds: ['INBOX'],
          listUnsubscribe: false,
          bodyText: 'Where are you headed next month?',
        },
        {
          id: 'm1',
          threadId: 'thread-cli-1',
          from: `Alice Example <${ACCOUNT}>`,
          fromAddress: ACCOUNT,
          to: ['Bob Example <bob@example.com>'],
          cc: [],
          subject: 'Plans',
          dateIso: '2026-01-10T10:00:00Z',
          internalDateMs: Date.parse('2026-01-10T10:00:00Z'),
          labelIds: ['SENT'],
          listUnsubscribe: false,
          bodyText: 'I am moving to Austin next month.',
        },
      ],
    })!;
    seededSlug = slugifyPath(rendered.relPath);
    await importFromContent(engine, seededSlug, rendered.markdown, {
      sourceId: SOURCE_ID,
      sourcePath: rendered.relPath,
      noEmbed: true,
      content_author: 'connector:google',
    });
    const seededPage = (await engine.getPage(seededSlug, { sourceId: SOURCE_ID }))!;
    await engine.executeRaw(
      `INSERT INTO facts(source_id, source_markdown_slug, entity_slug, fact, context, attributed_to, source, row_num)
       VALUES($1, $2, NULL, 'Moving to Austin next month', $3, 'user', 'cli:extract-conversation-facts', 1)`,
      [SOURCE_ID, seededSlug, appendContextNote(`from ${seededSlug} segment 2026-01-10T09:50:00Z..2026-01-10T10:00:00Z`, SPEAKER_UNKNOWN_NOTE)],
    );
    await engine.executeRaw(
      `INSERT INTO facts(source_id, source_markdown_slug, fact, source, source_session) VALUES($1, $2, 'EXTRACTION_COMPLETE', $3, $4)`,
      [SOURCE_ID, seededSlug, TERMINAL_AUDIT_SOURCE, outcomeSession(TERMINAL_AUDIT_SOURCE, seededSlug, regularPageVersionToken(seededPage))],
    );
  } finally {
    await engine.disconnect();
  }
}, 120_000);

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('GST-3216 PR 2b real CLI journey', () => {
  test('help and usage errors exit cleanly without mutating the brain', () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'gbrain-gst3216-help-'));
    try {
      const idHelp = runCli(['identity', 'backfill', '--help'], emptyHome);
      expect(idHelp.status).toBe(0);
      expect(idHelp.stdout).toContain('gbrain identity backfill --source <id>');

      const factsHelp = runCli(['facts', 'relink', '--help'], emptyHome);
      expect(factsHelp.status).toBe(0);
      expect(factsHelp.stdout).toContain('gbrain facts relink --owner');
      expect(factsHelp.stdout).toContain('--move-entity');
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }

    expect(runCli(['identity', 'backfill']).status).toBe(2);
    expect(runCli(['identity', 'backfill', '--source', SOURCE_ID, '--expect', 'abc']).status).toBe(2);
    expect(runCli(['facts', 'relink', '--owner', '--conversation', '--source', SOURCE_ID]).status).toBe(1);
    expect(runCli(['facts', 'relink', '--owner', '--move-entity', '--slugs', 'a', '--source', SOURCE_ID]).status).toBe(1);
    expect(runCli(['facts', 'relink', '--owner', '--dry-run', '--apply', '--source', SOURCE_ID]).status).toBe(1);
  }, 120_000);

  test('identity backfill -> facts relink --owner -> owner flip doctor warn -> facts relink --owner --move-entity', async () => {
    // 1. Preview identity backfill (human + JSON)
    const bfHuman = runCli(['identity', 'backfill', '--source', SOURCE_ID]);
    expect(bfHuman.status).toBe(0);
    expect(bfHuman.stdout).toContain('Preview: 1 page(s)');
    expect(bfHuman.stdout).toContain('$0.00');

    const bfPreviewRes = runCli(['identity', 'backfill', '--source', SOURCE_ID, '--json']);
    expect(bfPreviewRes.status).toBe(0);
    const bfPreview = JSON.parse(bfPreviewRes.stdout);
    expect(bfPreview).toMatchObject({
      source_id: SOURCE_ID,
      source_kind: 'google',
      dry_run: true,
      estimated_spend_usd: 0,
      eligible: 1,
      sample: [seededSlug],
    });
    expect(typeof bfPreview.preview_hash).toBe('string');

    // 2. Apply without --expect refuses with fix.argv
    const noExpect = runCli(['identity', 'backfill', '--source', SOURCE_ID, '--apply', '--json']);
    expect(noExpect.status).toBeGreaterThan(0);
    expect(JSON.parse(noExpect.stdout)).toMatchObject({
      code: 'invalid_params',
      fix: { argv: ['gbrain', 'identity', 'backfill', '--source', SOURCE_ID, '--json', '--brain', 'host'] },
    });

    // 3. Apply with wrong --expect refuses preview_changed with fix.argv
    const badExpect = runCli(['identity', 'backfill', '--source', SOURCE_ID, '--apply', '--expect', 'deadbeef', '--json']);
    expect(badExpect.status).toBeGreaterThan(0);
    expect(JSON.parse(badExpect.stdout)).toMatchObject({
      code: 'preview_changed',
      fix: { argv: ['gbrain', 'identity', 'backfill', '--source', SOURCE_ID, '--json', '--brain', 'host'] },
    });

    // 3b. Appending --dry-run to an approved apply command refuses and writes nothing.
    const dryConflict = runCli(['identity', 'backfill', '--source', SOURCE_ID, '--apply', '--expect', bfPreview.preview_hash, '--dry-run']);
    expect(dryConflict.status).toBe(2);
    const stillPending = JSON.parse(runCli(['identity', 'backfill', '--source', SOURCE_ID, '--json']).stdout);
    expect(stillPending.eligible).toBe(1);

    // 4. Apply with exact --expect stamps speaker_owner
    const bfApply = runCli(['identity', 'backfill', '--source', SOURCE_ID, '--apply', '--expect', bfPreview.preview_hash, '--json']);
    expect(bfApply.status).toBe(0);
    expect(JSON.parse(bfApply.stdout)).toMatchObject({ source_id: SOURCE_ID, applied: 1 });

    // Re-preview shows already_marked
    const bfSecond = JSON.parse(runCli(['identity', 'backfill', '--source', SOURCE_ID, '--json']).stdout);
    expect(bfSecond).toMatchObject({ eligible: 0, skipped: { already_marked: 1 } });

    // 5. Preview facts relink --owner (human + JSON)
    const relinkHuman = runCli(['facts', 'relink', '--owner', '--source', SOURCE_ID]);
    expect(relinkHuman.status).toBe(0);
    expect(relinkHuman.stdout).toContain('Preview: 1 owner fact(s)');

    const relinkPreview = JSON.parse(runCli(['facts', 'relink', '--owner', '--source', SOURCE_ID, '--json']).stdout);
    expect(relinkPreview).toMatchObject({
      source_id: SOURCE_ID,
      to_entity: 'memory/owner',
      dry_run: true,
      estimated_spend_usd: 0,
      eligible: 1,
    });

    // 6. Apply facts relink --owner links the fact and records memory/owner
    const relinkApply = runCli(['facts', 'relink', '--owner', '--source', SOURCE_ID, '--apply', '--json']);
    expect(relinkApply.status).toBe(0);
    expect(JSON.parse(relinkApply.stdout)).toMatchObject({
      source_id: SOURCE_ID,
      to_entity: 'memory/owner',
      dry_run: false,
      linked: 1,
    });

    // 7. Create a person page with the owner email via CLI so the owner entity flips to people/alice-example
    const putOwner = runCli([
      'put', 'people/alice-example',
      '--content', `---\ntype: person\ntitle: Alice Example\nemail: ${ACCOUNT}\n---\n\nOwner person page.\n`,
      '--source-id', SOURCE_ID,
    ]);
    expect(putOwner.status).toBe(0);

    // 8. Doctor warns about the flip with move-entity fix.argv (and leaks no email)
    const docWarnRes = runCli(['doctor', '--only', 'owner_identity', '--json']);
    expect(docWarnRes.status).toBe(0);
    const docWarn = JSON.parse(docWarnRes.stdout);
    const checkWarn = docWarn.checks.find((c: { name: string }) => c.name === 'owner_identity');
    expect(checkWarn.status).toBe('warn');
    expect(checkWarn.details.owner_entity_changed).toEqual([
      expect.objectContaining({ source_id: SOURCE_ID, from_entity: 'memory/owner', to_entity: 'people/alice-example' }),
    ]);
    expect(checkWarn.fix.argv).toEqual(['gbrain', 'facts', 'relink', '--owner', '--move-entity', '--source', SOURCE_ID, '--json', '--brain', 'host']);
    expect(docWarnRes.stdout).not.toContain(ACCOUNT);

    // 9. Preview facts relink --owner --move-entity
    const movePreviewRes = runCli(['facts', 'relink', '--owner', '--move-entity', '--source', SOURCE_ID, '--json']);
    expect(movePreviewRes.status).toBe(0);
    const movePreview = JSON.parse(movePreviewRes.stdout);
    expect(movePreview).toMatchObject({
      source_id: SOURCE_ID,
      from_entities: ['memory/owner'],
      to_entity: 'people/alice-example',
      dry_run: true,
      estimated_spend_usd: 0,
      eligible: 1,
    });

    // Wrong --expect refuses preview_changed with fix.argv
    const moveBad = runCli(['facts', 'relink', '--owner', '--move-entity', '--source', SOURCE_ID, '--apply', '--expect', 'wrong-hash', '--json']);
    expect(moveBad.status).toBeGreaterThan(0);
    expect(JSON.parse(moveBad.stdout)).toMatchObject({
      code: 'preview_changed',
      fix: { argv: ['gbrain', 'facts', 'relink', '--owner', '--move-entity', '--source', SOURCE_ID, '--brain', 'host'] },
    });

    // 10. Apply move with exact --expect
    const moveApplyRes = runCli(['facts', 'relink', '--owner', '--move-entity', '--source', SOURCE_ID, '--apply', '--expect', movePreview.preview_hash, '--json']);
    expect(moveApplyRes.status).toBe(0);
    expect(JSON.parse(moveApplyRes.stdout)).toMatchObject({
      source_id: SOURCE_ID,
      to_entity: 'people/alice-example',
      dry_run: false,
      moved: 1,
    });

    // 11. Doctor owner_identity returns ok with no flip
    const docOkRes = runCli(['doctor', '--only', 'owner_identity', '--json']);
    expect(docOkRes.status).toBe(0);
    const checkOk = JSON.parse(docOkRes.stdout).checks.find((c: { name: string }) => c.name === 'owner_identity');
    expect(checkOk.status).toBe('ok');
    expect(checkOk.details.owner_entity_changed).toBeUndefined();
  }, 180_000);
});
