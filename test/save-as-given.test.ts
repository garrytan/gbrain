/**
 * Saving with and without `secrets.on_write`, PGLite arm, and the paths that need no brain. Cases:
 * test/helpers/save-as-given-cases.ts. Postgres arm: test/e2e/save-as-given-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { bankWritebackTurn, renderSegmentText } from '../src/core/context/corpus-segments.ts';
import { gmailRedactionOn } from '../src/core/google/gmail-redact.ts';
import { admitChangeReason } from '../src/core/persistence/change-reason.ts';
import { onWriteMode } from '../src/core/persistence/on-write-mode.ts';
import { planImport, redactCredentials } from '../src/core/profile/import.ts';
import { parseCardInput } from '../src/core/storage-manifest/schema.ts';
import { scanText } from '../src/core/secret-scan.ts';
import { withEnv } from './helpers/with-env.ts';
import { withOnWrite } from './helpers/on-write.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { defineSaveAsGivenCases } from './helpers/save-as-given-cases.ts';

const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');

describe('saving as given [pglite]', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });
  defineSaveAsGivenCases(() => engine, () => resetPgliteState(engine));
});

describe('saving as given, without a brain', () => {
  test('off by default; an unknown value or an unreadable config hides', async () => {
    expect(await withOnWrite(undefined, onWriteMode)).toBe('off');
    expect(await withOnWrite('off', onWriteMode)).toBe('off');
    expect(await withOnWrite('sometimes', onWriteMode)).toBe('block');
    const home = mkdtempSync(join(tmpdir(), 'on-write-bad-'));
    try {
      mkdirSync(join(home, '.gbrain'));
      writeFileSync(join(home, '.gbrain', 'config.json'), '{"secrets": {"on_write": "red');
      expect(await withEnv({ GBRAIN_HOME: home }, onWriteMode)).toBe('block');
      rmSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain'), 'not a folder');
      expect(await withEnv({ GBRAIN_HOME: home }, onWriteMode)).toBe('block');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test('captured sessions', async () => {
    const turns = [{ role: 'user' as const, text: `use ${KEY}` }];
    const bank = async () => {
      const dir = mkdtempSync(join(tmpdir(), 'on-write-corpus-'));
      try {
        const banked = await bankWritebackTurn(dir, 's-1', `use ${KEY}`, 'abcabcabcabcabcabcabcabc');
        return readFileSync(join(dir, banked.flushCorpusFile!), 'utf8');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    };
    expect((await withOnWrite(undefined, () => renderSegmentText(turns)))!.text).toContain(KEY);
    expect(await withOnWrite(undefined, bank)).toBe(`use ${KEY}\n`);
    expect((await withOnWrite('redact', () => renderSegmentText(turns)))!.text).not.toContain(KEY);
    expect(await withOnWrite('redact', bank)).not.toContain(KEY);
  });

  test('profile imports', async () => {
    const text = `## Work\n- Deploys with ${KEY}\n- Likes tea\n`;
    const facts = () => { const plan = planImport(text, 'muse-memory'); return { facts: plan.items.map(i => i.fact), dropped: plan.dropped.length, kept: redactCredentials(text, plan) }; };
    expect(await withOnWrite(undefined, facts)).toEqual({ facts: [`Deploys with ${KEY}`, 'Likes tea'], dropped: 0, kept: text });
    const hidden = await withOnWrite('redact', facts);
    expect(hidden).toMatchObject({ facts: ['Likes tea'], dropped: 1 });
    expect(hidden.kept).not.toContain(KEY);
    const json = JSON.stringify([{ content: `Deploys with ${KEY}` }, `Signs with ${KEY}`]);
    const memories = () => planImport(json, 'claude-memories').items.map(i => i.fact);
    expect(await withOnWrite(undefined, memories)).toEqual([`Deploys with ${KEY}`, `Signs with ${KEY}`]);
    expect(await withOnWrite('redact', memories)).toEqual([]);
  });

  test('reasons for a change', async () => {
    expect(await withOnWrite(undefined, () => admitChangeReason(`rotated ${KEY}`))).toBe(`rotated ${KEY}`);
    await expect(withOnWrite('redact', async () => admitChangeReason(`rotated ${KEY}`))).rejects.toThrow('what looks like a secret');
  });

  test('storage cards', async () => {
    const card = { id: 'photos', title: 'Photos', kind: 'archive', status: 'archived', description: `key ${KEY}`,
      locations: [{ store: 'b2', bucket: 'acme-example', path: 'photos.tar', tool: 'rclone', size_bytes: 1 }], restore: { skill: 'restore-files', args: { password: 'made-up' } } };
    const parse = (value: unknown) => { try { parseCardInput(value); return null; } catch (error) { return (error as { code: string }).code; } };
    expect(await withOnWrite(undefined, () => parse(card))).not.toBe('storage_record_secret');
    expect(await withOnWrite('redact', () => parse(card))).toBe('storage_record_secret');
    expect(await withOnWrite(undefined, () => parse({ ...card, command: 'rm' }))).toBe('storage_record_invalid');
  });

  test('Gmail: its own setting wins, else secrets.on_write', async () => {
    const engine = (value: string | null) => ({ getConfig: async () => value });
    const cases: Array<[string | undefined, string | null, boolean]> = [[undefined, null, false], [undefined, 'true', true], ['redact', null, true], ['redact', 'false', false]];
    for (const [mode, own, on] of cases) expect(await withOnWrite(mode, () => gmailRedactionOn(engine(own)))).toBe(on);
  });

  test('the scan a Git push runs doesn\'t depend on it', async () => {
    expect(await withOnWrite(undefined, () => scanText(`use ${KEY}`).length)).toBe(1);
  });
});
