/**
 * `sync_brain` is a host-only operation: it dispatches on the local stdio pipe (the operator's own MCP client, admin
 * scope) and is refused as an unknown tool to every other MCP transport and to a local `--as <member>` preview. The
 * handler's own refusal for a member's view keyed on "any caller that applies the remote read policy", and the stdio
 * server runs with `remote: true`, so the supported stdio admin caller was told `unknown_tool` before its source id was
 * even validated. Over stdio a `__all__` source id must reach the handler's own refusal: invalid_params with a
 * sources_list fix. Controls: an HTTP caller and a `--as` preview still get unknown_tool.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asText } from './helpers/as-cli.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const home = mkdtempSync(join(tmpdir(), 'gbrain-sync-stdio-'));

for (const kind of testBackends()) {
  describe(`sync_brain over local stdio (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
    }), 120_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });

    const params = () => ({ source_id: '__all__', dry_run: true, no_pull: true, no_embed: true });
    const stdio = () => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, 'sync_brain', params(), { remote: true, transport: 'stdio', takesHoldersAllowList: ['world'], sourceId: 'default' }));
    });

    test('a local stdio admin caller reaches the source validation: invalid_params with the sources_list fix, not unknown_tool', async () => {
      const text = await stdio();
      expect(text).toContain('invalid_params');
      expect(text).toContain('sources_list');
      expect(text).not.toContain('unknown_tool');
    });

    test('an HTTP caller and a --as preview are still told there is no such tool', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      const http = asText(await dispatchToolCall(engine, 'sync_brain', params(), { remote: true, transport: 'http', sourceId: 'default' }));
      const preview = asText(await asCliCallDetail(engine, MEMBER, 'sync_brain', params()));
      for (const text of [http, preview]) {
        expect(text).toContain('unknown_tool');
        expect(text).not.toContain('invalid_params');
      }
    }));
  });
}
