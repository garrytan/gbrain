import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let root: string;
let home: string;
const git = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (m: string) => { git('add', '.'); git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', m); };
const base = () => ({ repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
const deleted = async () => (await engine.executeRaw<{ d: boolean }>(
  "SELECT deleted_at IS NOT NULL AS d FROM pages WHERE source_id='default' AND slug='docs/example'"))[0]?.d;

beforeAll(async () => {
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  home = mkdtempSync(join(tmpdir(), 'gbrain-override-home-'));
  root = mkdtempSync(join(tmpdir(), 'gbrain-override-repo-'));
  git('init', '-q'); mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs/example.md'), '---\ntitle: Example\n---\nFirst body.\n');
  commit('seed');
}, 60_000);
afterAll(async () => { await engine.disconnect(); rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });

test('a one-off narrower strategy override keeps a page the stored strategy still selects', async () => {
  await withEnv({ GBRAIN_HOME: home, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, async () => {
    await engine.executeRaw(`UPDATE sources SET config = '{"strategy":"auto"}'::jsonb WHERE id='default'`);
    await performSync(engine, { ...base(), full: true });
    expect(await deleted()).toBe(false);
    writeFileSync(join(root, 'docs/example.md'), '---\ntitle: Example\n---\nSecond body.\n');
    commit('edit');
    await performSync(engine, { ...base(), strategy: 'code' });
    expect(await deleted()).toBe(false);
  });
}, 60_000);
