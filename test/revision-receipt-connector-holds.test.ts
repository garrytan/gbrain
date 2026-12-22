/** A connector item that failed keeps its page from passing: gbrain knows the page still shows the text from before the failure. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { buildRevisionReceipt } from '../src/core/receipts/sql-adapter.ts';
import { createConnectorFixture, githubConfig, issueFixture, json, options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, source, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 180_000);
afterAll(teardown);

const issue = (n: number) => `gh/acme-example/app/${n}`;
const build = (engine: BrainEngine, source_id: string, paths?: string[]) =>
  buildRevisionReceipt(engine, { source_id, paths, embedding_enabled: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
const receipt = async (engine: BrainEngine, source_id: string, paths?: string[]) => {
  const r = await build(engine, source_id, paths);
  return { verdict: r.verdict, paths: r.paths.map((p) => [p.path, p.status, p.reason_code]), holds: r.holds_and_skips.map((h) => [h.path, h.reason_code]) };
};

for (const backend of testBackends()) for (const bound of [false, true]) {
  test(`[${backend}] a page whose connector item failed or is held never passes, and the others do (${bound ? 'claimed' : 'unclaimed'} source)`, () =>
    withEnv(env, async () => {
      const engine = engines.find((e) => e.kind === backend)!;
      const config = { ...githubConfig, federated: false };
      const f = bound ? await boundSource(engine, config) : await source(engine, config);
      if (!bound) {
        mkdirSync(f.dir, { recursive: true });
        writeFileSync(join(f.dir, 'README.md'), 'A folder without Git.\n');
      }
      let changed = false;
      const item = (number: number) => ({ ...issueFixture, number, title: `Issue ${number}`, ...(changed && number === 1 ? { body: 'Changed upstream.', updated_at: '2026-02-02T00:00:00Z' } : {}) });
      const fetchImpl = async (url: string) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith('/issues')) return json([item(1), item(2)]);
        if (pathname.endsWith('/pulls') || pathname.endsWith('/comments')) return json([]);
        const number = Number(/\/issues\/(\d+)$/.exec(pathname)?.[1]);
        if (number) return changed && number === 1 ? json({ message: 'gone' }, 410) : json(item(number));
        return json({ full_name: 'acme-example/app', private: true, default_branch: 'main' });
      };
      const run = async () => {
        await runGitHubSync(engine, f.id, parseGitHubSourceConfig(config, f.dir), options, fetchImpl as never);
        if (bound) await settleConnectorWrites(engine, f.id);
        await drainProjections(engine, {});
      };
      await run();
      // An unclaimed source keeps its pages in the brain only, so there is no file to prove them with.
      const settled = (n: number): Awaited<ReturnType<typeof receipt>> => ({ verdict: bound ? 'pass' : 'incomplete', paths: [[issue(n), 'indexed', bound ? null : 'file_not_in_folder']], holds: [] });
      expect(await receipt(engine, f.id, [issue(1)])).toEqual(settled(1));
      changed = true;
      for (let failures = 1; failures <= 4; failures++) {
        await run();
        for (const path of [issue(1), `${issue(1)}.md`]) {
          expect(await receipt(engine, f.id, [path])).toEqual({ verdict: 'incomplete', paths: [[path, 'held', 'http_4xx']], holds: [[path, 'http_4xx']] });
        }
      }
      expect(await receipt(engine, f.id, [issue(2)])).toEqual(settled(2));
      expect((await receipt(engine, f.id)).holds).toEqual([[`${issue(1)}.md`, 'http_4xx']]);
    }), 180_000);
}

for (const backend of testBackends()) for (const bound of [false, true]) {
  test(`[${backend}] a connector whose record of failed items is gone never passes, although no sync of it ever finished (${bound ? 'claimed' : 'unclaimed'} source)`, () =>
    withEnv(env, async () => {
      const engine = engines.find((e) => e.kind === backend)!;
      const config = { ...githubConfig, federated: false };
      const f = bound ? await boundSource(engine, config) : await source(engine, config);
      let changed = false;
      const item = (number: number) => ({ ...issueFixture, number, title: `Issue ${number}`, ...(changed && number === 1 ? { body: 'Changed upstream.', updated_at: '2026-02-02T00:00:00Z' } : {}) });
      const fetchImpl = async (url: string) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith('/issues')) return json([item(1), item(2)]);
        if (pathname.endsWith('/pulls') || pathname.endsWith('/comments')) return json([]);
        const number = Number(/\/issues\/(\d+)$/.exec(pathname)?.[1]);
        if (number) return number === 2 || changed ? json({ message: 'gone' }, 410) : json(item(number));
        return json({ full_name: 'acme-example/app', private: true, default_branch: 'main' });
      };
      const run = async () => {
        await runGitHubSync(engine, f.id, parseGitHubSourceConfig(config, f.dir), options, fetchImpl as never);
        if (bound) await settleConnectorWrites(engine, f.id);
        await drainProjections(engine, {});
      };
      await run();
      changed = true;
      await run();
      expect(await engine.executeRaw(`SELECT last_sync_at FROM sources WHERE id = $1`, [f.id])).toEqual([{ last_sync_at: null }]);
      const path = `${issue(1)}.md`;
      expect(await receipt(engine, f.id, [path])).toEqual({ verdict: 'incomplete', paths: [[path, 'held', 'http_4xx']], holds: [[path, 'http_4xx']] });
      await engine.executeRaw(`UPDATE sources SET config = config || '{"gh_repos":"acme-example/app,acme-example/other"}'::jsonb WHERE id = $1`, [f.id]);
      const lost = await receipt(engine, f.id, [path]);
      expect([lost.verdict, lost.holds.map(([, reason]) => reason)]).toEqual(['incomplete', ['connector_state_not_found']]);
      for (const paths of [[path], undefined]) {
        const { git, worktree, index } = (await build(engine, f.id, paths)).effects;
        expect([git.state, worktree.state, index.state]).not.toContain('complete');
      }
    }), 180_000);
}
