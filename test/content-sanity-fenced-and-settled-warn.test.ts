/**
 * Regression test: GBrain-managed facts/takes fences do not trip oversize_warn
 * when unmanaged prose fits within bytes_warn, and doctor's
 * content_sanity_audit_recent settles historical PAGE_OVERSIZE_WARN rows whose
 * live pages no longer trip oversize_warn (preserving audit JSONL and all
 * active/bypass/soft/hard warnings).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Check } from '../src/commands/doctor.ts';
import { contentSanityEntry } from '../src/commands/doctor/checks/content-quality.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { logContentSanityAssessment, readRecentContentSanityEvents } from '../src/core/audit/content-sanity-audit.ts';
import { assessContentSanity } from '../src/core/content-sanity.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { lintContent } from '../src/commands/lint.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const FENCE_60K = renderFactsTable(Array.from({ length: 260 }, (_, i) => ({
  rowNum: i + 1,
  claim: `Member recorded private operational milestone ${i + 1} with detailed provenance and context notes for project alpha`,
  kind: 'fact' as const,
  confidence: 0.95,
  visibility: 'private' as const,
  notability: 'medium' as const,
  source: `chat/session-${i + 1}`,
  context: 'verified member note with timestamped reference',
  active: i % 4 !== 0,
})));
const MEMBER_BODY = `# Memory of alice\n\n## Facts\n\n${FENCE_60K}\n`;
const noopProgress = new Proxy({}, { get: () => () => undefined });

describe('managed fence bytes vs oversize_warn', () => {
  test('managed facts fence over 50 KB with tiny prose does not fire oversize_warn or huge-page lint', () => {
    expect(Buffer.byteLength(MEMBER_BODY, 'utf-8')).toBeGreaterThan(50_000);
    const r = assessContentSanity({ compiled_truth: MEMBER_BODY, timeline: '', title: 'Memory of alice' });
    expect(r.bytes).toBe(Buffer.byteLength(MEMBER_BODY, 'utf-8'));
    expect(r.oversize).toBe(false);
    expect(r.reasons).not.toContain('oversize_warn');
    expect(r.flag_reason).toBeNull();
    const md = `---\ntitle: Memory of alice\ntype: note\nreadable_by:\n  - member:alice\n---\n\n${MEMBER_BODY}`;
    expect(lintContent(md, 'memory/members/alice.md').find((i) => i.rule === 'huge-page')).toBeUndefined();
  });

  test('unmanaged prose over 50 KB alongside a fence still fires oversize_warn, and bytes_block still applies to total bytes', () => {
    const bigProse = '# Big Note\n\n' + 'Substantive unmanaged prose paragraph here. '.repeat(1300) + `\n\n## Facts\n\n${FENCE_60K}\n`;
    const warnRes = assessContentSanity({ compiled_truth: bigProse, timeline: '', title: 'Big Note' });
    expect(warnRes.reasons).toContain('oversize_warn');

    const blockRes = assessContentSanity({ compiled_truth: MEMBER_BODY, timeline: '', title: 'Memory of alice', bytes_block: 50_000 });
    expect(blockRes.oversize).toBe(true);
    expect(blockRes.reasons).toContain('oversize_block');
    expect(blockRes.shouldSkipEmbed).toBe(true);
  });
});

describe('content_sanity_audit_recent settled PAGE_OVERSIZE_WARN check', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetPgliteState(engine); });

  const seedOversizeWarn = (slug: string, count: number, bypass = false) => {
    const synt = assessContentSanity({ compiled_truth: 'a'.repeat(60_000), timeline: '', title: 'Legacy' });
    for (let i = 0; i < count; i++) logContentSanityAssessment(slug, 'default', synt, bypass ? { bypass: true } : { disposition: 'warn' });
  };

  test('downgrades >=10 historical PAGE_OVERSIZE_WARN rows to ok once live pages fit under warn, preserving audit JSONL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-settled-ok-'));
    try {
      await withEnv({ GBRAIN_HOME: dir, GBRAIN_AUDIT_DIR: dir }, async () => {
        seedOversizeWarn('notes/shrunk-protocol', 5);
        seedOversizeWarn('memory/members/alice', 7);
        seedOversizeWarn('notes/deleted-legacy', 2);
        await importFromContent(engine, 'notes/shrunk-protocol', '---\ntitle: Protocol\ntype: note\n---\n\nShort body.', { noEmbed: true });
        await importFromContent(engine, 'memory/members/alice', `---\ntitle: Memory of alice\ntype: note\n---\n\n${MEMBER_BODY}`, { noEmbed: true });
        // Neither clean import should append new warn events beyond the 14 seeded rows.
        expect(readRecentContentSanityEvents(7).length).toBe(14);

        const checks = await contentSanityEntry.run({ engine, args: [], progress: noopProgress } as unknown as DoctorContext) as Check[];
        const auditCheck = checks.find((c) => c.name === 'content_sanity_audit_recent')!;
        expect(auditCheck.status).toBe('ok');
        expect(auditCheck.message).toContain('14 events');
        expect(auditCheck.message).toContain('14 settled on live pages, 0 active');
        const files = readdirSync(dir).filter((f) => f.startsWith('content-sanity-') && f.endsWith('.jsonl'));
        expect(files.length).toBe(1);
        expect(readFileSync(join(dir, files[0]!), 'utf-8').trim().split('\n').length).toBe(14);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps warn when >=10 events remain active on still-oversized prose or carry bypass_active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-settled-warn-'));
    try {
      await withEnv({ GBRAIN_HOME: dir, GBRAIN_AUDIT_DIR: dir }, async () => {
        await importFromContent(engine, 'notes/still-huge', `---\ntitle: Huge\ntype: note\n---\n\n${'prose word '.repeat(6000)}`, { noEmbed: true });
        seedOversizeWarn('notes/still-huge', 10);
        const checks = await contentSanityEntry.run({ engine, args: [], progress: noopProgress } as unknown as DoctorContext) as Check[];
        expect(checks.find((c) => c.name === 'content_sanity_audit_recent')!.status).toBe('warn');

        await resetPgliteState(engine);
        const dirBypass = mkdtempSync(join(tmpdir(), 'cs-bypass-warn-'));
        try {
          await withEnv({ GBRAIN_HOME: dirBypass, GBRAIN_AUDIT_DIR: dirBypass }, async () => {
            seedOversizeWarn('notes/shrunk', 10, true);
            await importFromContent(engine, 'notes/shrunk', '---\ntitle: Shrunk\ntype: note\n---\n\nTiny.', { noEmbed: true });
            const bypassChecks = await contentSanityEntry.run({ engine, args: [], progress: noopProgress } as unknown as DoctorContext) as Check[];
            expect(bypassChecks.find((c) => c.name === 'content_sanity_audit_recent')!.status).toBe('warn');
          });
        } finally {
          rmSync(dirBypass, { recursive: true, force: true });
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
