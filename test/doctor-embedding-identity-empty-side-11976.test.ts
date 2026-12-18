/**
 * #11976: doctor `embedding_identity_unqualified` called any `embedding_model` row with a `:` or `/` anywhere
 * qualified, so a row with an empty provider (`:text-embedding-3-small`) or an empty model (`openai:`) was reported
 * ok while the managed facts resolver refuses it (embedding_configuration) and the check's own preview needs a name
 * on both sides. A row is qualified only with a provider and a model around the first separator, as
 * splitProviderModelId reads it; `provider:model` and the slash spelling still pass.
 * Real PGLite (DB plane), throwaway GBRAIN_HOME (file plane), as in doctor-embedding-identity-unqualified.test.ts.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { DOCTOR_CHECK_REGISTRY } from '../src/commands/doctor/registry.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await engine.executeRaw(`DELETE FROM config WHERE key = 'embedding_model'`); });

function home(file: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-doctor-embedding-identity-'));
  mkdirSync(join(dir, '.gbrain'), { recursive: true });
  writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(dir, 'brain.pglite'), ...file }));
  return dir;
}

async function run(row: string, file: Record<string, unknown> = {}): Promise<Check> {
  await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('embedding_model', $1)`, [row]);
  const entry = DOCTOR_CHECK_REGISTRY.find(e => e.emits.includes('embedding_identity_unqualified'))!;
  const ctx = { engine, progress: { heartbeat() {} } } as unknown as DoctorContext;
  return withEnv({ GBRAIN_HOME: home(file), GBRAIN_EMBEDDING_MODEL: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const checks = await entry.run(ctx) as Check[];
    await engine.executeRaw(`DELETE FROM config WHERE key = 'embedding_model'`);
    return checks.find(c => c.name === 'embedding_identity_unqualified')!;
  });
}

test('a row with an empty provider warns, and the preview names the configured model without calling it a switch', async () => {
  // On master: ok, "The brain records its embedding model with its provider (:text-embedding-3-small)."
  const check = await run(':text-embedding-3-small', { embedding_model: 'openai:text-embedding-3-small' });
  expect(check.status).toBe('warn');
  expect(check.details).toMatchObject({ stored_model: ':text-embedding-3-small', target_model: 'openai:text-embedding-3-small', target_differs: false });
  expect(check.fix?.argv).toEqual(['gbrain', 'migrate', 'embeddings', '--to', 'openai:text-embedding-3-small', '--dry-run']);
  expect(check.message).not.toContain('switches models');
});

test('a row with an empty provider or model warns; provider:model and the slash spelling stay ok', async () => {
  for (const row of ['/text-embedding-3-small', 'openai:', 'openai/']) expect([row, (await run(row)).status]).toEqual([row, 'warn']);
  for (const row of ['openai:text-embedding-3-small', 'openai/text-embedding-3-small', 'openrouter:openai/text-embedding-3-small'])
    expect([row, (await run(row)).status]).toEqual([row, 'ok']);
});
