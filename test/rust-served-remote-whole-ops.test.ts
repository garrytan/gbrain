/**
 * Remote writes and run_doctor over the served wire (multi-user lane L3, design item approved 2026-11-26, approach (a);
 * run_doctor ruled 2026-11-28): an agent-facing (remote) caller of a served client sends a write as one whole operation
 * (`runOperation`), never as single engine members, and only the operations of one closed list cross.
 *
 * 1. Protects: the closed list lives in one constant; every listed operation is a registered operation that is not
 *    CLI-only and names the served parity file that proves it, which must be a `served` row of the served set. The list
 *    holds write operations, one read-scope exception and named reads:
 *    - request_tools, a read-scope operation marked `mutating`, crosses only in its persist form (`{surface}` without
 *      `tools`, for a caller grant with an OAuth client id); its other forms run on the client.
 *    - the reads that write nothing: run_doctor and the job reads get_job, get_job_progress, list_jobs and get_job_stats
 *      (admin scope), and the shared-skill catalog reads list_skills, get_skill and get_skill_asset (read scope;
 *      list_skills and get_skill cross only with `schema_version: 2`). Each may run again on a retry with no request
 *      record (replayableWholeRead), only while its definition says it writes nothing and only with the parameters
 *      named for it. wait_job and get_agent_job are not on the list.
 *    - three more reads that write nothing (ruled 2026-12-03, lane L3 S5 merge), whose in-process path looks up the caller's member
 *      (readCredentialMemberId, readLiveMember, listSourceRoutingRows: local-only members, never served reads, so the brain server
 *      runs the whole operation): get_skill_policy (admin scope, publisher) and the write-receipt reads get_write_request and
 *      list_write_requests (write scope). They cross in every form and replay on their own parameters only.
 *    A guest note's attribution (the X-Gbrain-Guest header and request-level _meta.guest) crosses with the operation,
 *    so the brain server's guest admission reads what the caller sent; any other attribution shape is refused.
 * 2. Fails on: a page lifecycle write (put_page, delete_page, restore_page) left off the list, an operation added to
 *    the list with no served parity proof, a read or local-only operation on the list other than the named exception, a
 *    proof file missing from the served set, a parameter form on an operation that is not listed, or a request_tools
 *    form other than the persist form crossing, a replay rule that lets a write, a changed run_doctor definition or an
 *    extra parameter run again, a remote put_page to a guest source that loses its attribution on the way (refused
 *    guest_attribution_missing on a served client), or an attribution carrying any other key.
 * 3. Seam: none; the constant, the operation registry and the manifest as they are.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REMOTE_WHOLE_OPERATIONS, REMOTE_WHOLE_PARAM_FORMS, claimedGuestChannels, remoteOperationContext, remoteWholeOperationForm, replayableWholeCall, replayableWholeRead } from '../src/core/rust-engine/served/remote-whole-ops.ts';
import { operationsByName } from '../src/core/operations.ts';

const ROOT = join(import.meta.dir, '..');
const served = new Set(readFileSync(join(ROOT, 'test/engine-parity/rust-served-set.tsv'), 'utf8').split('\n')
  .filter(line => line.split('\t')[1] === 'served').map(line => line.split('\t')[0]));

describe('the closed list of remote whole operations', () => {
  test('the page lifecycle writes are on it: put_page, delete_page and restore_page', () => {
    expect(['put_page', 'delete_page', 'restore_page', 'extract_entities'].filter(name => !Object.hasOwn(REMOTE_WHOLE_OPERATIONS, name))).toEqual([]);
  });

  // The named exception: a read-scope operation that writes in one parameter form only (Operation.mutating).
  const READ_SCOPE_WRITERS = ['request_tools'];
  // The named read: an admin-scope operation that writes nothing, run whole on the brain server.
  const ADMIN_READS = ['run_doctor', 'get_job', 'get_job_progress', 'list_jobs', 'get_job_stats', 'get_skill_policy'];
  // The job reads among them: each carries no local-only mark and is read-only and idempotent (replayable).
  const JOB_READS = ADMIN_READS.filter(name => name !== 'run_doctor' && name !== 'get_skill_policy');
  // The named reads that look up the caller's member (ruled 2026-12-03): write-scope reads that write nothing, run whole on the brain server.
  const WRITE_SCOPE_READS = ['get_write_request', 'list_write_requests'];
  // The named reads of the shared-skill catalog (ruled 2026-11-28, lane L3 S5): read-scope reads that write nothing. list_skills and
  // get_skill cross only with schema_version 2; get_skill_asset crosses in every form.
  const READ_SCOPE_READS = ['list_skills', 'get_skill', 'get_skill_asset'];

  test('every listed operation is a registered operation of its expected scope that is not CLI-only; only takes_remove is local-only', () => {
    const bad = Object.keys(REMOTE_WHOLE_OPERATIONS).filter(name => {
      const op = operationsByName[name];
      if (!op || op.cliOnly !== undefined) return true;
      if (ADMIN_READS.includes(name)) return op.scope !== 'admin' || op.mutating !== false;
      if (READ_SCOPE_READS.includes(name)) return op.scope !== 'read' || op.mutating !== false;
      if (WRITE_SCOPE_READS.includes(name)) return op.scope !== 'write' || op.mutating !== false;
      return READ_SCOPE_WRITERS.includes(name) ? op.scope !== 'read' || op.mutating !== true : op.scope !== 'write';
    });
    expect(bad).toEqual([]);
    // A local-only operation is refused for every remote MCP caller by the dispatch; it is listed only for the in-process path.
    expect(Object.keys(REMOTE_WHOLE_OPERATIONS).filter(name => operationsByName[name]?.localOnly === true)).toEqual(['takes_remove']);
  });

  test('every listed operation names a served parity file that is a served row of the served set', () => {
    const missing = Object.entries(REMOTE_WHOLE_OPERATIONS).filter(([, file]) => !served.has(file)).map(([name, file]) => `${name} -> ${file}`);
    expect(missing).toEqual([]);
  });

  test('the named exception is listed, and only it and the schema 2 catalog reads cross in one parameter form', () => {
    expect(READ_SCOPE_WRITERS.filter(name => !Object.hasOwn(REMOTE_WHOLE_OPERATIONS, name))).toEqual([]);
    // The one-form operations: request_tools (a surface persist) and the two catalog reads that have a schema_version 2 form.
    expect(Object.keys(REMOTE_WHOLE_PARAM_FORMS)).toEqual([...READ_SCOPE_WRITERS, 'list_skills', 'get_skill']);
    expect(READ_SCOPE_READS.filter(name => !Object.hasOwn(REMOTE_WHOLE_OPERATIONS, name))).toEqual([]);
  });

  test('list_skills and get_skill cross only with schema_version 2, get_skill_asset in every form, and no other skill operation crosses', () => {
    expect({
      listV2: remoteWholeOperationForm('list_skills', { schema_version: 2, limit: 1 }, null),
      listV2Bare: remoteWholeOperationForm('list_skills', { schema_version: 2 }, { scopes: ['read'] }),
      listV1: remoteWholeOperationForm('list_skills', { limit: 1 }, null),
      listNone: remoteWholeOperationForm('list_skills', {}, null),
      listOne: remoteWholeOperationForm('list_skills', { schema_version: 1 }, null),
      listString: remoteWholeOperationForm('list_skills', { schema_version: '2' }, null),
      listNotAnObject: remoteWholeOperationForm('list_skills', [2], null),
      getV2: remoteWholeOperationForm('get_skill', { schema_version: 2, qualified_id: 'q' }, null),
      getV1: remoteWholeOperationForm('get_skill', { name: 'notes' }, null),
      getNotAnObject: remoteWholeOperationForm('get_skill', 'notes', null),
      asset: remoteWholeOperationForm('get_skill_asset', { qualified_id: 'q', revision: 'r', path: 'p' }, null),
      assetNoParams: remoteWholeOperationForm('get_skill_asset', {}, null),
      policy: remoteWholeOperationForm('get_skill_policy', {}, null),
      join: remoteWholeOperationForm('join_brain', { adapter: 'generic' }, null),
      leave: remoteWholeOperationForm('leave_brain', {}, null),
      sync: remoteWholeOperationForm('sync_brain_skills', {}, null),
    }).toEqual({ listV2: true, listV2Bare: true, listV1: false, listNone: false, listOne: false, listString: false, listNotAnObject: false,
      getV2: true, getV1: false, getNotAnObject: false, asset: true, assetNoParams: true, policy: true, join: false, leave: false, sync: false });
  });

  // Value: protects=the three catalog reads replay with no request record only with the parameters their definition has; fails_when=a definition grows a parameter the row does not name, or a write replays; why_new=the first read-scope reads the server replays
  test('the catalog reads replay with no request record, and only while they write nothing and take only the parameters named for them', () => {
    const catalog = { list_skills: { schema_version: 2, limit: 1 }, get_skill: { schema_version: 2, qualified_id: 'q' }, get_skill_asset: { qualified_id: 'q', revision: 'r', path: 'p' } } as const;
    const seen: Record<string, unknown> = {};
    for (const [name, params] of Object.entries(catalog)) {
      const op = operationsByName[name]!;
      seen[name] = {
        read: replayableWholeRead(name, params, op),
        mutating: replayableWholeRead(name, params, { ...op, mutating: true }),
        notIdempotent: replayableWholeRead(name, params, { ...op, idempotent: false }),
        newDefinitionParam: replayableWholeRead(name, params, { ...op, params: { ...op.params, extra: { type: 'string' } } }),
        frameParam: replayableWholeRead(name, { ...params, extra: 'x' }, op),
        notAnObject: replayableWholeRead(name, [params], op),
      };
    }
    const replays = { read: true, mutating: false, notIdempotent: false, newDefinitionParam: false, frameParam: false, notAnObject: false };
    expect(seen).toEqual({ list_skills: replays, get_skill: replays, get_skill_asset: replays });
    // Every parameter of each definition is on its row: a caller may send any of them and the retry still replays.
    for (const name of Object.keys(catalog)) {
      const op = operationsByName[name]!;
      const all = Object.fromEntries(Object.keys(op.params ?? {}).map(key => [key, 'x']));
      expect(replayableWholeRead(name, all, op)).toBe(true);
    }
    // Only a read on the closed list replays: a membership operation, and a read that is not on it, do not.
    expect(['join_brain', 'get_page'].map(name => replayableWholeRead(name, {}, operationsByName[name]))).toEqual([false, false]);
  });

  test('a replayable runOperation frame is a catalog read, not a membership operation', async () => {
    const frame = (name: string, params: unknown) => replayableWholeCall('fn', 'runOperation', [name, params, {}, { auth: null }]);
    expect({
      list: await frame('list_skills', { schema_version: 2 }),
      get: await frame('get_skill', { schema_version: 2, qualified_id: 'q' }),
      asset: await frame('get_skill_asset', { qualified_id: 'q', revision: 'r', path: 'p' }),
      join: await frame('join_brain', { adapter: 'generic', follow_policy: { approved: true } }),
      sync: await frame('sync_brain_skills', {}),
    }).toEqual({ list: true, get: true, asset: true, join: false, sync: false });
  });

  test('the job reads are listed with their own served parity file, cross in every form, and take the parameters their definitions carry', () => {
    const wrong = JOB_READS.filter(name => REMOTE_WHOLE_OPERATIONS[name] !== 'test/engine-parity/served-remote-jobs.test.ts');
    expect(wrong).toEqual([]);
    // No parameter form: each crosses whole for any grant (the server checks the scope again), so a form is not what keeps wait_job or get_agent_job off.
    expect(JOB_READS.filter(name => Object.hasOwn(REMOTE_WHOLE_PARAM_FORMS, name))).toEqual([]);
    expect(['wait_job', 'get_agent_job', 'get_status_snapshot', 'submit_job', 'sources_status'].filter(name => Object.hasOwn(REMOTE_WHOLE_OPERATIONS, name))).toEqual([]);
    const params = Object.fromEntries(JOB_READS.map(name => [name, Object.keys(operationsByName[name]!.params ?? {}).sort()]));
    expect(params).toEqual({
      get_job: ['id'], get_job_progress: ['id'], get_job_stats: ['queue', 'since_hours'],
      list_jobs: ['cursor', 'fields', 'finished_since', 'limit', 'name', 'queue', 'status'],
    });
  });

  // Value: protects=the three member-lookup reads cross whole in every form, each with its own served parity file; fails_when=one is dropped from the list, gains a parameter form, or changes scope or mutating; why_new=ruled 2026-12-03, lane L3 S5 merge: trunk's member lookups in these reads are local-only members
  test('get_skill_policy, get_write_request and list_write_requests are listed with their own served parity file and cross in every form; list_write_conflicts and get_write_attribution stay off', () => {
    const files = { get_skill_policy: 'test/engine-parity/served-remote-oauth-principal.test.ts', get_write_request: 'test/engine-parity/served-remote-write-requests.test.ts',
      list_write_requests: 'test/engine-parity/served-remote-write-requests.test.ts' };
    expect(Object.fromEntries(Object.keys(files).map(name => [name, REMOTE_WHOLE_OPERATIONS[name]]))).toEqual(files);
    // No parameter form: each crosses whole for any grant (the server checks the scope again).
    expect(Object.keys(files).filter(name => Object.hasOwn(REMOTE_WHOLE_PARAM_FORMS, name))).toEqual([]);
    expect({
      policy: remoteWholeOperationForm('get_skill_policy', { source_id: 'default' }, { scopes: ['admin'] }),
      policyBare: remoteWholeOperationForm('get_skill_policy', {}, null),
      receipt: remoteWholeOperationForm('get_write_request', { request_id: 'r' }, { scopes: ['write'] }),
      receiptApplied: remoteWholeOperationForm('get_write_request', { request_id: 'r', applied: true }, null),
      receipts: remoteWholeOperationForm('list_write_requests', { limit: 2 }, null),
      receiptsBare: remoteWholeOperationForm('list_write_requests', {}, { scopes: ['write'] }),
    }).toEqual({ policy: true, policyBare: true, receipt: true, receiptApplied: true, receipts: true, receiptsBare: true });
    // The sibling reads keep their own typed members (they pass on the served wire without a member lookup) and are not on the list.
    expect(['list_write_conflicts', 'get_write_attribution'].filter(name => Object.hasOwn(REMOTE_WHOLE_OPERATIONS, name))).toEqual([]);
    const ops = Object.fromEntries(Object.keys(files).map(name => [name, { scope: operationsByName[name]!.scope, mutating: operationsByName[name]!.mutating, idempotent: operationsByName[name]!.idempotent }]));
    expect(ops).toEqual({ get_skill_policy: { scope: 'admin', mutating: false, idempotent: true }, get_write_request: { scope: 'write', mutating: false, idempotent: true },
      list_write_requests: { scope: 'write', mutating: false, idempotent: true } });
  });

  test('the three member-lookup reads replay with no request record on their own parameters only, and only while they write nothing', () => {
    const calls = { get_skill_policy: { source_id: 'default' }, get_write_request: { request_id: 'r', applied: true }, list_write_requests: { source_id: 'default', limit: 2, before: 'b' } } as const;
    const seen: Record<string, unknown> = {};
    for (const [name, params] of Object.entries(calls)) {
      const op = operationsByName[name]!;
      seen[name] = { read: replayableWholeRead(name, params, op), mutating: replayableWholeRead(name, params, { ...op, mutating: true }),
        notIdempotent: replayableWholeRead(name, params, { ...op, idempotent: false }),
        newDefinitionParam: replayableWholeRead(name, params, { ...op, params: { ...op.params, extra: { type: 'string' } } }),
        frameParam: replayableWholeRead(name, { ...params, extra: 'x' }, op) };
      const all = Object.fromEntries(Object.keys(op.params ?? {}).map(key => [key, 'x']));
      expect(replayableWholeRead(name, all, op)).toBe(true);
    }
    const replays = { read: true, mutating: false, notIdempotent: false, newDefinitionParam: false, frameParam: false };
    expect(seen).toEqual({ get_skill_policy: replays, get_write_request: replays, list_write_requests: replays });
  });

  test('request_tools crosses only as a persist for an OAuth client; the listing, descriptor, combined and stdio forms stay on the client', () => {
    const grant = { clientId: 'c', scopes: ['read'] };
    expect({
      persist: remoteWholeOperationForm('request_tools', { surface: 'starter' }, grant),
      noClient: remoteWholeOperationForm('request_tools', { surface: 'starter' }, { scopes: ['read'] }),
      noGrant: remoteWholeOperationForm('request_tools', { surface: 'starter' }, null),
      listing: remoteWholeOperationForm('request_tools', {}, grant),
      descriptor: remoteWholeOperationForm('request_tools', { tools: ['get_page'] }, grant),
      combined: remoteWholeOperationForm('request_tools', { surface: 'starter', tools: ['get_page'] }, grant),
      notAnObject: remoteWholeOperationForm('request_tools', ['starter'], grant),
      putPage: remoteWholeOperationForm('put_page', { slug: 'a' }, null),
      offList: remoteWholeOperationForm('set_config', { key: 'k' }, grant),
    }).toEqual({ persist: true, noClient: false, noGrant: false, listing: false, descriptor: false, combined: false, notAnObject: false, putPage: true, offList: false });
  });

  test('the job reads replay with no request record on their own parameters only, and only while their definitions write nothing', () => {
    const replay = (name: string, params: Record<string, unknown>, op = operationsByName[name]) => replayableWholeRead(name, params, op);
    expect({
      getJob: replay('get_job', { id: 1 }),
      progress: replay('get_job_progress', { id: 1 }),
      list: replay('list_jobs', { status: 'waiting', queue: 'q', name: 'n', limit: 2, cursor: 'c', fields: ['id'] }),
      stats: replay('get_job_stats', { queue: 'q', since_hours: 2 }),
    }).toEqual({ getJob: true, progress: true, list: true, stats: true });
    expect({
      extraParam: replay('get_job', { id: 1, wait: true }),
      mutating: replay('list_jobs', {}, { ...operationsByName.list_jobs!, mutating: true }),
      notIdempotent: replay('get_job', { id: 1 }, { ...operationsByName.get_job!, idempotent: false }),
      newParam: replay('get_job_stats', {}, { ...operationsByName.get_job_stats!, params: { ...operationsByName.get_job_stats!.params, fix: { type: 'boolean' } } }),
      waitJob: replay('wait_job', { id: 1 }),
      agentJob: replay('get_agent_job', { id: 1 }),
      submit: replay('submit_job', { name: 'lint' }),
    }).toEqual({ extraParam: false, mutating: false, notIdempotent: false, newParam: false, waitJob: false, agentJob: false, submit: false });
  });

  // Value: protects=only run_doctor, unchanged, may run again on a retry with no request record; fails_when=a write, a changed run_doctor definition or an extra parameter replays; why_new=the first whole operation the server replays with no record
  test('run_doctor replays with no request record only while it writes nothing and takes only tier/only', async () => {
    const doctor = operationsByName.run_doctor!;
    expect({
      doctor: replayableWholeRead('run_doctor', {}, doctor),
      ops: replayableWholeRead('run_doctor', { tier: 'ops' }, doctor),
      only: replayableWholeRead('run_doctor', { only: ['persistence_capacity'] }, doctor),
      mutating: replayableWholeRead('run_doctor', {}, { ...doctor, mutating: true }),
      unmarked: replayableWholeRead('run_doctor', {}, { ...doctor, mutating: undefined }),
      notIdempotent: replayableWholeRead('run_doctor', {}, { ...doctor, idempotent: false }),
      newParam: replayableWholeRead('run_doctor', {}, { ...doctor, params: { ...doctor.params, fix: { type: 'boolean' } } }),
      frameParam: replayableWholeRead('run_doctor', { fix: true }, doctor),
      notAnObject: replayableWholeRead('run_doctor', ['ops'], doctor),
      noDefinition: replayableWholeRead('run_doctor', {}, undefined),
      write: replayableWholeRead('add_tag', { slug: 'a', tag: 't' }, operationsByName.add_tag),
      offListRead: replayableWholeRead('get_page', { slug: 'a' }, operationsByName.get_page),
    }).toEqual({ doctor: true, ops: true, only: true, mutating: false, unmarked: false, notIdempotent: false, newParam: false,
      frameParam: false, notAnObject: false, noDefinition: false, write: false, offListRead: false });
    expect({
      frame: await replayableWholeCall('fn', 'runOperation', ['run_doctor', {}, {}, { auth: null }]),
      writeFrame: await replayableWholeCall('fn', 'runOperation', ['add_tag', { slug: 'a', tag: 't' }, {}, { auth: null }]),
      member: await replayableWholeCall('call', 'runOperation', ['run_doctor', {}, {}, { auth: null }]),
      otherFn: await replayableWholeCall('fn', 'withTransaction', ['run_doctor', {}]),
    }).toEqual({ frame: true, writeFrame: false, member: false, otherFn: false });
  });
});

describe('a guest note\'s attribution on a remote whole operation', () => {
  const putPage = operationsByName.put_page!;
  const grant = { auth: { scopes: ['read', 'write'] } };
  const header = 'sender_label=Bob%20Example&group=team-a';
  const meta = { guest: { sender_label: 'Bob Example', group: 'team-a' } };

  test('the brain server runs the operation with the X-Gbrain-Guest header and _meta.guest the caller sent', () => {
    const channels = { header, requestMeta: meta };
    expect(remoteOperationContext('put_page', putPage, { sourceId: 'guests', guestChannels: channels }, grant).guestChannels).toEqual(channels);
    expect(remoteOperationContext('put_page', putPage, { guestChannels: { requestMeta: meta } }, null).guestChannels).toEqual({ requestMeta: meta });
    expect(remoteOperationContext('put_page', putPage, { sourceId: 'guests' }, grant).guestChannels).toBeUndefined();
  });

  test('the client sends the header and _meta.guest alone: no other _meta key, and nothing when the call carries neither', () => {
    const sent = (guestChannels: unknown) => claimedGuestChannels({ guestChannels } as never);
    expect({
      both: sent({ header, requestMeta: { ...meta, progressToken: 1 } }),
      metaOnly: sent({ requestMeta: meta }),
      otherMetaOnly: sent({ requestMeta: { progressToken: 1 } }),
      undefinedGuest: sent({ requestMeta: { guest: undefined } }),
      none: sent(undefined),
    }).toEqual({ both: { header, requestMeta: meta }, metaOnly: { requestMeta: meta }, otherMetaOnly: undefined,
      undefinedGuest: { requestMeta: { guest: null } }, none: undefined });
  });

  test('any other shape is refused before the operation runs: another key, another _meta key, a header that is not text', () => {
    const refused = (guestChannels: unknown) => {
      try { remoteOperationContext('put_page', putPage, { guestChannels }, grant); return null; } catch (e) { return (e as { code?: string }).code; }
    };
    expect({
      notAnObject: refused('sender_label=Bob'),
      otherKey: refused({ header, principal: 'member:owner' }),
      otherMetaKey: refused({ requestMeta: { ...meta, progressToken: 1 } }),
      metaNotAnObject: refused({ requestMeta: [meta] }),
      headerNotText: refused({ header: 7 }),
    }).toEqual({ notAnObject: 'engine_capability_missing', otherKey: 'engine_capability_missing', otherMetaKey: 'engine_capability_missing', metaNotAnObject: 'engine_capability_missing', headerNotText: 'engine_capability_missing' });
  });
});

describe('the receipt reads need a credential on the brain server', () => {
  const claim = { auth: { scopes: ['read', 'write'], principal: { kind: 'legacy_token', id: 'token-dana-member' } } };
  const outcome = (name: string, claimed: unknown) => {
    try { remoteOperationContext(name, operationsByName[name]!, { sourceId: 'default', transport: 'stdio' }, claimed); return 'runs'; }
    catch (e) { const err = e as { code?: string; reason?: string }; return `${err.code}/${err.reason}`; }
  };

  // Value: protects=a raw whole frame with no claim never runs get_write_request or list_write_requests under the server's own stdio writer or configured member; fails_when=remoteOperationContext lets a claim-less frame of those two through; why_new=a no-claim stdio client of a served brain was answered as the brain's own stdio caller
  test('get_write_request and list_write_requests with no claim are refused permission_denied / credential_required; with a claim, and every other operation with none, they run', () => {
    const none = [null, undefined, {}, { auth: null }, { auth: undefined }];
    expect(Object.fromEntries(['get_write_request', 'list_write_requests'].map(name => [name, none.map(c => outcome(name, c))])))
      .toEqual({ get_write_request: none.map(() => 'permission_denied/credential_required'), list_write_requests: none.map(() => 'permission_denied/credential_required') });
    expect(['get_write_request', 'list_write_requests'].map(name => outcome(name, claim))).toEqual(['runs', 'runs']);
    // The closed claim-required set is these two: the others keep running with no claim, as in process (a stdio caller's own grant).
    expect(['get_skill_policy', 'list_skills', 'get_job', 'run_doctor', 'put_page'].map(name => outcome(name, null))).toEqual(['runs', 'runs', 'runs', 'runs', 'runs']);
  });

  // Value: protects=a grant that carries scopes but no well-formed legacy_token or oauth_client principal is never run as get_write_request or list_write_requests (the server would resolve it as its own stdio writer); fails_when=remoteOperationContext accepts an auth object whose principal is omitted, null or malformed for those two operations; why_new=the round 1 gate refused only a missing grant, and a scope-bearing grant with no principal passed it and verifyRemoteClaim returned early for it
  test('get_write_request and list_write_requests refuse a grant whose principal is omitted, null or malformed, and still run for a legacy_token or oauth_client principal', () => {
    const scopes = ['read', 'write'];
    const shapes: Array<[string, unknown]> = [
      ['omitted', { auth: { scopes } }],
      ['null', { auth: { scopes, principal: null } }],
      ['undefined', { auth: { scopes, principal: undefined } }],
      ['empty object', { auth: { scopes, principal: {} } }],
      ['no id', { auth: { scopes, principal: { kind: 'legacy_token' } } }],
      ['empty id', { auth: { scopes, principal: { kind: 'oauth_client', id: '' } } }],
      ['numeric id', { auth: { scopes, principal: { kind: 'legacy_token', id: 7 } } }],
      ['stdio kind', { auth: { scopes, principal: { kind: 'local_stdio', id: 'writer-1' } } }],
      ['string', { auth: { scopes, principal: 'legacy_token:token-dana-member' } }],
    ];
    const refused = Object.fromEntries(shapes.map(([label]) => [label, 'permission_denied/credential_required']));
    for (const name of ['get_write_request', 'list_write_requests']) {
      expect({ name, ...Object.fromEntries(shapes.map(([label, c]) => [label, outcome(name, c)])) }).toEqual({ name, ...refused });
    }
    const named = (kind: string) => ({ auth: { scopes, principal: { kind, id: 'credential-1' } } });
    expect(['get_write_request', 'list_write_requests'].flatMap(name => ['legacy_token', 'oauth_client'].map(kind => outcome(name, named(kind)))))
      .toEqual(['runs', 'runs', 'runs', 'runs']);
  });
});
