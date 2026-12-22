#!/usr/bin/env bun
/**
 * Autonomous GBrain Work agent process used by work-graph-rules.test.ts.
 *
 * Receives ONLY a role, a presented token, and a DSN. It is never given an
 * objective_id, revision, or prompt: everything it acts on is discovered through
 * work_list_actionable over its own MCP server process.
 */
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [role, bucket] = process.argv.slice(2);
const projectId = process.env.AGENT_PROJECT_ID!;
const threadId = process.env.AGENT_THREAD_ID ?? `thr-${role}`;
const deadlineMs = Date.now() + Number(process.env.AGENT_TIMEOUT_MS ?? '25000');

const env = Object.fromEntries(
  Object.entries(process.env).filter((kv): kv is [string, string] => typeof kv[1] === 'string'),
);
const client = new Client({ name: `work-${role}`, version: '1.0.0' }, { capabilities: {} });
await client.connect(new StdioClientTransport({ command: 'bun', args: ['run', 'src/mcp/work-server.ts'], env }));

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await client.callTool({ name, arguments: args });
  const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;
  if (res.isError) throw new Error(`${name}: ${JSON.stringify(body)}`);
  return body;
}

async function discover(buckets: string[]): Promise<Record<string, any>> {
  while (Date.now() < deadlineMs) {
    for (const b of buckets) {
      const listed = await call('work_list_actionable', { project_id: projectId, bucket: b });
      if (listed.items[0]) return listed.items[0] as Record<string, any>;
    }
    await Bun.sleep(100);
  }
  throw new Error(`no actionable work discovered in ${buckets.join(',')}`);
}

const nowIso = () => new Date().toISOString();

if (role === 'worker') {
  const found = await discover(['overdue_pickup']);
  const op = `op_${crypto.randomUUID()}`;
  const claimed = await call('work_claim', {
    project_id: projectId,
    objective_id: found.objective_id,
    expected_revision: found.revision,
    event_id: `evt_${op}_claim`,
    isolation_domain: found.isolation_domain,
    state_update: 'claimed',
    thread_id: threadId,
    worker_operation_id: op,
    next_action_owner: process.env.AGENT_PRINCIPAL_ID!,
    next_deadline_utc: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const bound = {
    project_id: projectId,
    objective_id: found.objective_id,
    revision: claimed.revision,
    worker_operation_id: op,
  };
  await call('work_report', { ...bound, event_id: `evt_${op}_start`, report_kind: 'worker_started', observed_at_utc: nowIso(), summary: 'started' });
  const sha256 = createHash('sha256').update(`${found.objective_id}:${op}:behavior-ok`).digest('hex');
  await call('work_attach_evidence', { ...bound, event_id: `evt_${op}_ev`, artifact_ref: 'drive://proof/behavior.json', sha256, provenance: 'behavioral-check', evidence_kind: 'verification_result', verification_result: 'passed', observed_at_utc: nowIso() });
  await call('work_report', { ...bound, event_id: `evt_${op}_ready`, report_kind: 'verification_ready', observed_at_utc: nowIso(), summary: 'ready' });
  // Completion notification is dropped: nothing is printed, and the process is SIGKILLed by the harness.
  await new Promise(() => {});
} else if (role === 'verifier') {
  const found = await discover([bucket ?? 'ready_to_verify']);
  const status = await call('work_get_status', { project_id: projectId, objective_id: found.objective_id });
  const evidence = (status.evidence as Array<Record<string, any>>).filter((e) => e.worker_operation_id === status.worker_operation_id);
  const closed = await call('work_verify_close', {
    project_id: projectId,
    objective_id: found.objective_id,
    revision: status.revision,
    event_id: `evt_verify_${crypto.randomUUID()}`,
    verified_evidence_sha256: evidence.at(-1)!.sha256,
    verification_summary: 'independently discovered and verified from Postgres',
  });
  process.stdout.write(`${JSON.stringify({ objective_id: found.objective_id, closed })}\n`);
  await client.close();
  process.exit(0);
} else {
  throw new Error(`unknown role ${role}`);
}
