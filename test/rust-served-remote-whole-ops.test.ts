/**
 * Remote writes and run_doctor over the served wire (multi-user lane L3, design item approved 2026-11-26, approach (a);
 * run_doctor ruled 2026-11-28): an agent-facing (remote) caller of a served client sends a write as one whole operation
 * (`runOperation`), never as single engine members, and only the operations of one closed list cross.
 *
 * 1. Protects: the closed list lives in one constant; every listed operation is a registered write operation that is
 *    not local-only, and names the served parity file that proves it, which must be a `served` row of the served set.
 *    One named exception: request_tools, a read-scope operation marked `mutating` that crosses only in its persist form
 *    (`{surface}` without `tools`, for a caller grant with an OAuth client id); its other forms run on the client. One
 *    named read: run_doctor, an admin-scope read that writes nothing; it alone may run again on a retry with no request
 *    record (replayableWholeRead), and only while its definition says it writes nothing and takes only `tier`/`only`.
 *    S5 adds the admin-scope job reads: get_job, get_job_progress, list_jobs, get_job_stats, each
 *    read-only and idempotent, with its own parameter set for a replay; wait_job and get_agent_job are not on the list.
 * 2. Fails on: a page lifecycle write (put_page, delete_page, restore_page) left off the list, an operation added to
 *    the list with no served parity proof, a read or local-only operation on the list other than the named exception, a
 *    proof file missing from the served set, a parameter form on an operation that is not listed, or a request_tools
 *    form other than the persist form crossing, a replay rule that lets a write, a changed run_doctor definition or an
 *    extra parameter run again.
 * 3. Seam: none; the constant, the operation registry and the manifest as they are.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REMOTE_WHOLE_OPERATIONS, REMOTE_WHOLE_PARAM_FORMS, remoteWholeOperationForm, replayableWholeCall, replayableWholeRead } from '../src/core/rust-engine/served/remote-whole-ops.ts';
import { operationsByName } from '../src/core/operations.ts';

const ROOT = join(import.meta.dir, '..');
const served = new Set(readFileSync(join(ROOT, 'test/engine-parity/rust-served-set.tsv'), 'utf8').split('\n')
  .filter(line => line.split('\t')[1] === 'served').map(line => line.split('\t')[0]));

describe('the closed list of remote whole operations', () => {
  test('the page lifecycle writes are on it: put_page, delete_page and restore_page', () => {
    expect(['put_page', 'delete_page', 'restore_page'].filter(name => !Object.hasOwn(REMOTE_WHOLE_OPERATIONS, name))).toEqual([]);
  });

  // The named exception: a read-scope operation that writes in one parameter form only (Operation.mutating).
  const READ_SCOPE_WRITERS = ['request_tools'];
  // The named read: an admin-scope operation that writes nothing, run whole on the brain server.
  const ADMIN_READS = ['run_doctor', 'get_job', 'get_job_progress', 'list_jobs', 'get_job_stats'];
  // The job reads among them: each carries no local-only mark and is read-only and idempotent (replayable).
  const JOB_READS = ADMIN_READS.filter(name => name !== 'run_doctor');

  test('every listed operation is a registered write operation that is not CLI-only; only takes_remove is local-only', () => {
    const bad = Object.keys(REMOTE_WHOLE_OPERATIONS).filter(name => {
      const op = operationsByName[name];
      if (!op || op.cliOnly !== undefined) return true;
      if (ADMIN_READS.includes(name)) return op.scope !== 'admin' || op.mutating !== false;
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

  test('the named exception is listed, and only it crosses in one parameter form', () => {
    expect(READ_SCOPE_WRITERS.filter(name => !Object.hasOwn(REMOTE_WHOLE_OPERATIONS, name))).toEqual([]);
    expect(Object.keys(REMOTE_WHOLE_PARAM_FORMS)).toEqual(READ_SCOPE_WRITERS);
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
  test('only run_doctor replays with no request record, and only while it writes nothing and takes only tier/only', async () => {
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
