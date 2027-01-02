/**
 * `GET /admin/api/sources`: what each source is, when its last good sync was and what is wrong, as the owner's page shows
 * it. Each state from the records that the syncs really leave, on PGLite and PostgreSQL.
 *
 * Protects: "working" is only said of a source whose last sync ended well a short time ago, and the text of a recorded
 * error, which can name a path, an address or a token, never goes out.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialError } from '../src/core/creds/errors.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { emptyConnectorState, writeManagedConnectorState } from '../src/core/persistence/connector-state.ts';
import { recordManagedSyncFailure } from '../src/core/persistence/sync-failures.ts';
import { listSourceStates, sourceState, type ListedSource } from '../src/core/source-state.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const MINUTE = 60_000;
const SECRET = 'xoxb-made-up-token at /home/alice-example/brain on db.example.com';
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString();

describe('what is said of a source', () => {
  const at = Date.parse('2027-01-01T12:00:00Z'), minutesBefore = (minutes: number) => new Date(at - minutes * MINUTE).toISOString();
  const state = (facts: Partial<Parameters<typeof sourceState>[0]>) => sourceState({ kind: 'google', expectedEverySeconds: 600, ...facts }, at);

  test('late is more than three times the usual wait', () => {
    expect(state({ lastGood: minutesBefore(30) }).state).toBe('working');
    expect(state({ lastGood: minutesBefore(31) }).state).toBe('late');
    expect(state({}).state).toBe('never_synced');
    expect(state({ expectedEverySeconds: null, kind: 'database' }).state).toBe('unknown');
    expect(state({ off: true, lastGood: minutesBefore(1), errors: [{ at: minutesBefore(0) }] }).state).toBe('off');
  });

  test('an error counts only if it came after the last good sync, and is said in plain words', () => {
    expect(state({ lastGood: minutesBefore(5), errors: [{ at: minutesBefore(6), code: 'rate_limited' }] })).toMatchObject({ state: 'working', last_error: null });
    expect(state({ lastGood: minutesBefore(5), errors: [{ at: minutesBefore(6) }, { at: minutesBefore(1), code: 'rate_limited' }] })).toMatchObject({ state: 'failing', last_error: { at: minutesBefore(1), code: 'rate_limited' } });
    expect(state({ errors: [{ at: minutesBefore(1), text: `mail: ${new CredentialError('invalid_grant_revoked').message}` }] }).last_error)
      .toEqual({ at: minutesBefore(1), code: 'invalid_grant_revoked', message: 'The sign-in no longer works.', what_helps: 'Connect the account again.' });
    for (const error of [{ text: SECRET }, { code: SECRET }]) {
      const said = state({ errors: [{ at: minutesBefore(1), ...error }] });
      expect(said).toMatchObject({ state: 'failing', last_error: { code: 'sync_failed' } });
      expect(JSON.stringify(said)).not.toMatch(/xoxb|alice-example|example\.com/);
    }
  });
});

for (const kind of testBackends()) {
  describe(`the list of sources (${kind})`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;
    const home = mkdtempSync(join(tmpdir(), 'source-states-'));

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close: closeEngine } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        closeEngine = () => pglite.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await closeEngine?.(); rmSync(home, { recursive: true, force: true }); });

    const source = async (id: string, config: object, fields: { path?: string; commit?: string; synced?: string; archived?: boolean; newest?: string } = {}): Promise<string> => (await engine.executeRaw<{ incarnation: string }>(
      `INSERT INTO sources (id, name, local_path, config, last_commit, last_sync_at, newest_content_at, archived) VALUES ($1, $1, $2, $3::text::jsonb, $4, $5::timestamptz, $6::timestamptz, $7) RETURNING incarnation::text AS incarnation`,
      [id, fields.path ?? null, JSON.stringify(config), fields.commit ?? null, fields.synced ?? null, fields.newest ?? null, fields.archived ?? false]))[0]!.incarnation;
    const job = (sourceId: string, status: string, minutes: number, more: { error?: string; result?: object } = {}) => engine.executeRaw(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, error_text, result, created_at, started_at, finished_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'sync', 'default', $1, $2::text::jsonb, $3, $4::text::jsonb, $5::timestamptz, $5::timestamptz, $5::timestamptz)`,
      [status, JSON.stringify({ sourceId }), more.error ?? null, more.result ? JSON.stringify(more.result) : null, ago(minutes)]);
    const list = async () => new Map((await withEnv({ GBRAIN_HOME: home }, () => listSourceStates(engine))).map(s => [s.id, s] as [string, ListedSource]));

    test('each source with what it is, how it does and what helps', async () => {
      const synced = ago(4), google = { kind: 'google', g_account: 'alice@example.com', federated: true };
      await source('mail', { ...google, g_services: 'gmail,calendar' }, { synced });
      await job('mail', 'failed', 9, { error: SECRET });
      await source('mail-off', { ...google, syncEnabled: false }, { synced });
      await source('mail-new', google);
      await source('mail-part', google, { synced: ago(20) });
      await job('mail-part', 'completed', 3, { result: { status: 'partial', partial_causes: [`calendar sweep failed: ${new CredentialError('api_not_enabled', undefined, undefined, 'https://example.com/enable').message}`] } });
      await source('mail-limit', google, { synced: ago(20) });
      await job('mail-limit', 'completed', 3, { result: { status: 'partial', stopped_on: 'usage_limit', partial_causes: ['usage limit reached'] } });
      await source('no-pull', { remote_url: 'https://example.com/more.git' }, { path: '/home/alice-example/more', commit: 'a'.repeat(40), synced: ago(20) });
      await job('no-pull', 'completed', 3, { result: { status: 'partial', reason: 'pull_failed', pullFailed: true } });
      await source('lost-channel', { kind: 'slack' }, { synced: ago(4) });
      await job('lost-channel', 'completed', 3, { result: { status: 'up_to_date', partial_causes: ['channel_unreadable: C0EXAMPLE1'] } });
      const slack = await source('chat', { kind: 'slack' }, { synced: ago(50) });
      await writeManagedConnectorState(engine, 'chat', slack, { ...emptyConnectorState(), last_failure: { code: 'connector_auth_required', message: SECRET, slug: null, request_id: null, at: ago(2), consecutive: 1 } });
      await source('notes', { remote_url: 'https://example.com/notes.git' }, { path: '/home/alice-example/notes', commit: 'a'.repeat(40), synced: ago(31), newest: synced });
      const folder = await source('folder', {}, { path: '/home/alice-example/folder', synced: ago(20) });
      await recordManagedSyncFailure(engine, { source_id: 'folder', source_incarnation: folder, path: 'x.md', code: 'storage_error', message: SECRET, request_id: null, run_id: 'run', target: null, cursor_key: 'key', phase: 'discovery', state: 'failed', observation_id: 'one' } as never);
      await source('meetings', { kind: 'meetings' }, { synced });
      await source('saved-here', {});
      await source('gone', google, { synced, archived: true });
      mkdirSync(join(home, '.gbrain', 'connectors'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'connectors', 'slack.json'), JSON.stringify({ provider: 'slack', strategy: 'api-token', accessToken: SECRET, accountLabel: 'Widget Co', savedAt: synced }));

      const sources = await list();
      const good = { last_good_sync_at: synced, last_error: null };
      expect(sources.get('mail')).toEqual({ id: 'mail', name: 'mail', federated: true, kind: 'google', services: ['mail', 'calendar'], account: 'alice@example.com', state: 'working', ...good, expected_every_seconds: 600, newest_content_at: null, older_items: null });
      expect(sources.get('mail-off')).toMatchObject({ state: 'off', ...good });
      expect(sources.get('mail-new')).toMatchObject({ services: ['mail', 'calendar', 'contacts'], state: 'never_synced', last_good_sync_at: null, last_error: null });
      expect(sources.get('mail-part')).toMatchObject({ state: 'failing', last_error: { code: 'api_not_enabled', what_helps: 'Switch it on in the Google Cloud console.' } });
      expect(sources.get('mail-limit')).toMatchObject({ state: 'working', last_error: null });
      expect(sources.get('chat')).toMatchObject({ federated: false, kind: 'slack', services: [], account: 'Widget Co', state: 'failing', expected_every_seconds: 1800, last_error: { code: 'connector_auth_required', message: 'The sign-in no longer works.' } });
      expect(sources.get('no-pull')).toMatchObject({ kind: 'git', state: 'failing', last_error: { code: 'pull_failed', message: 'New changes couldn\'t be fetched from where this repository comes from.' } });
      expect(sources.get('lost-channel')).toMatchObject({ kind: 'slack', state: 'failing', last_error: { code: 'channel_unreadable', message: 'At least one of its channels can\'t be read any more.' } });
      expect(sources.get('notes')).toMatchObject({ kind: 'git', account: null, state: 'late', newest_content_at: synced });
      expect(sources.get('folder')).toMatchObject({ kind: 'folder', state: 'failing', last_error: { code: 'storage_error' } });
      expect(sources.get('meetings')).toMatchObject({ kind: 'other', state: 'working', expected_every_seconds: 3600 });
      expect(sources.get('saved-here')).toMatchObject({ kind: 'database', state: 'unknown', expected_every_seconds: null });
      expect(sources.has('gone')).toBe(false);
      expect(JSON.stringify([...sources.values()])).not.toMatch(/xoxb|home\/alice-example|example\.com\/|db\.example/);

      const asked = spyOn(engine, 'executeRaw');
      try {
        await list();
        expect(asked).toHaveBeenCalledTimes(4);
        expect(asked.mock.calls.map(([sql]) => sql).join()).not.toMatch(/\bpages\b/);
      } finally { asked.mockRestore(); }

      await job('mail-part', 'completed', 1, { result: { status: 'up_to_date' } });
      expect((await list()).get('mail-part')).toMatchObject({ state: 'working', last_error: null });
    }, 60_000);
  });
}
