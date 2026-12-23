import express, { type Express, type Request, type Response, type RequestHandler } from 'express';
import type { BrainEngine } from '../core/engine.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { addMember, bindCredential, disableMember, enableMember, listMembers, setMember, type BindingPatch } from '../core/access/members.ts';
import { ATTEST_SYSTEMS, linkMember, linkMemberByEmail, listMemberLinks, parseAttestOps, unlinkMember } from '../core/access/actor.ts';
import { operationsByName } from '../core/operations.ts';
import { executeRawJsonb } from '../core/sql-query.ts';
import { rescopeArchiveBefore } from './archive-rescope.ts';

/**
 * GST-1094 gap 4: owner administration of the people a trusted system serves, over the running server: the attest
 * right on a client, members, and the canonical ids linked to them. Owner session only (requireAdmin); never an MCP
 * operation or an OAuth scope. Every refusal is the library's, as on the local CLI (gbrain auth rescope --attest-actor,
 * gbrain access member add|disable|enable|link|unlink).
 *
 * GST-1158: a member's declared email is set on add or with action set, and a link may name the member by that email
 * instead of its id. Only here and on the brain host: no MCP operation or OAuth scope reads or sets it.
 */
export function mountAdminAccess(app: Express, requireAdmin: RequestHandler, engine: BrainEngine): void {
  const rescopeOnShared = async () => (await import('../core/transcripts/archive.ts')).rescopeArchiveOnShared(engine);
  app.get('/admin/api/access/members', requireAdmin, async (req, res) => {
    await answer(res, false, async () => ({ members: await listMembers(engine, { includeRemoved: req.query.all === '1' || req.query.all === 'true' }) }));
  });

  app.post('/admin/api/access/members', requireAdmin, express.json(), async (req, res) => {
    const { action, id } = req.body ?? {};
    if (action !== 'add' && action !== 'set' && action !== 'disable' && action !== 'enable') return refuse(res, 'action must be add, set, disable or enable.');
    if (action === 'add' && req.body.email !== undefined && typeof req.body.email !== 'string') return refuse(res, 'email must be a string.');
    if (action === 'add' && req.body.about !== undefined && typeof req.body.about !== 'string') return refuse(res, 'about must be a string.');
    const settable = ['email', 'about'].filter(k => req.body?.[k] !== undefined);
    if (action === 'set' && (!settable.length || settable.some(k => typeof req.body[k] !== 'string' && req.body[k] !== null))) return refuse(res, 'set needs email (an address), about (who the member is), or both; null clears one.');
    if (action === 'add' && req.body.name !== undefined && typeof req.body.name !== 'string') return refuse(res, 'name must be a string.');
    if (action === 'add' && req.body.groups !== undefined && !(Array.isArray(req.body.groups) && req.body.groups.every((g: unknown) => typeof g === 'string'))) return refuse(res, 'groups must be an array of group ids.');
    await answer(res, true, async () => {
      if (action === 'add') {
        const result = await addMember(engine, id, { name: req.body.name, email: req.body.email, about: req.body.about, groups: req.body.groups, beforeWrite: () => rescopeArchiveBefore(engine, id, 'add') });
        await audit(engine, 'member_add', { member: result.member.id, groups_created: result.groups_created });
        return { applied: true, ...result, archive_rescope: await rescopeOnShared() };
      }
      if (action === 'set') {
        const result = await setMember(engine, id, { email: req.body.email, about: req.body.about });
        if (result.changed) await audit(engine, 'member_set', { member: result.member.id, ...Object.fromEntries(settable.map(k => [k, req.body[k] === null ? 'cleared' : k === 'email' ? 'declared' : 'written'])) });
        return { applied: result.changed, ...result };
      }
      if (action === 'enable') await rescopeArchiveBefore(engine, id, 'enable');
      const member = await (action === 'disable' ? disableMember : enableMember)(engine, id);
      await audit(engine, `member_${action}`, { member: member.id });
      return { applied: true, member, ...(action === 'enable' ? { archive_rescope: await rescopeOnShared() } : {}) };
    });
  });

  app.get('/admin/api/access/member-links', requireAdmin, async (req, res) => {
    const member = typeof req.query.member === 'string' && req.query.member ? req.query.member : undefined;
    await answer(res, false, async () => ({ links: await listMemberLinks(engine, { member }) }));
  });

  app.post('/admin/api/access/member-links', requireAdmin, express.json(), async (req, res) => {
    const { action, member, email, externalId, dryRun } = req.body ?? {};
    const system = req.body?.system ?? 'qm';
    if (action !== 'link' && action !== 'unlink') return refuse(res, 'action must be link or unlink.');
    if (email !== undefined && (action !== 'link' || member !== undefined || typeof email !== 'string')) return refuse(res, 'email names the member of a link, instead of member; it is a string and only link takes it.');
    if (!ATTEST_SYSTEMS.includes(system)) return refuse(res, `system must be ${ATTEST_SYSTEMS.join(' or ')}.`);
    if (dryRun !== undefined && typeof dryRun !== 'boolean') return refuse(res, 'dryRun must be a boolean.');
    await answer(res, dryRun !== true, async () => {
      const result = action === 'unlink' ? await unlinkMember(engine, system, externalId, { dryRun })
        : email !== undefined ? await linkMemberByEmail(engine, email, system, externalId, { dryRun }) : await linkMember(engine, member, system, externalId, { dryRun });
      if (result.applied) await audit(engine, `member_${action}`, { system, external_id: result.link.external_id, member: result.link.member_id });
      return result;
    });
  });

  app.post('/admin/api/access/attest', requireAdmin, express.json(), async (req, res) => {
    const { clientId, attestActor, attestOps, attestRead, dryRun } = req.body ?? {};
    if (typeof clientId !== 'string' || !clientId) return refuse(res, 'clientId required.');
    if (attestActor === undefined && attestOps === undefined && attestRead === undefined) return refuse(res, 'Pass attestActor (qm or null), attestOps and/or attestRead.');
    if (attestRead !== undefined && attestRead !== null && attestRead !== 'person' && attestRead !== 'scope') return refuse(res, 'attestRead must be person or scope, or null for the default (scope).');
    if (attestActor !== undefined && attestActor !== null && !ATTEST_SYSTEMS.includes(attestActor)) return refuse(res, `attestActor must be ${ATTEST_SYSTEMS.join(' or ')}, or null to clear the right.`);
    if (attestOps !== undefined && attestOps !== null && !(Array.isArray(attestOps) && attestOps.every((op: unknown) => typeof op === 'string'))) return refuse(res, 'attestOps must be an array of operation names, or null for the default.');
    if (dryRun !== undefined && typeof dryRun !== 'boolean') return refuse(res, 'dryRun must be a boolean.');
    await answer(res, dryRun !== true, async () => {
      const patch: BindingPatch = {
        ...(attestActor !== undefined ? { attestActor } : {}),
        ...(attestOps !== undefined ? { attestOps: attestOps === null ? null : parseAttestOps(attestOps.join(','), name => operationsByName[name]) } : {}),
        ...(attestRead !== undefined ? { attestRead } : {}),
      };
      const result = await bindCredential(engine, { kind: 'client', id: clientId }, patch, { dryRun });
      if (result.changed && !dryRun) await audit(engine, 'client_attest', { client_id: clientId, attest_actor: result.attest_actor ?? null, attest_ops: result.attest_ops ?? null, attest_read: result.attest_read ?? null });
      return { applied: result.changed && dryRun !== true, client_id: clientId, attest_actor: result.attest_actor ?? null, attest_ops: result.attest_ops ?? null, attest_read: result.attest_read ?? null, changed: result.changed,
        tokenImplications: 'Takes effect on the next request; a client that newly holds the right takes a new token with grant_type=client_credentials.' };
    });
  });

  app.get('/admin/api/access/handover/:id', requireAdmin, async (req, res) => {
    await answer(res, false, async () => {
      const { handoverStatus } = await import('../core/access/handover.ts');
      return { ...(await handoverStatus(engine, String(req.params.id))) };
    });
  });

  app.post('/admin/api/access/handover', requireAdmin, express.json(), async (req, res) => {
    const body = req.body ?? {};
    const { member, set, expect, undo } = body;
    const unknown = Object.keys(body).find(key => !HANDOVER_FIELDS.includes(key));
    if (unknown !== undefined) return refuse(res, `Unknown field ${unknown}: a handover takes member, set, expect and undo.`);
    if (member !== undefined && (typeof member !== 'string' || !member)) return refuse(res, 'member must be a member id.');
    if (undo !== undefined && (typeof undo !== 'string' || !undo)) return refuse(res, 'undo must be a handover id.');
    if (member === undefined && undo === undefined) return refuse(res, 'A handover needs member (or undo with the handover id to reverse).');
    if (expect !== undefined && (typeof expect !== 'string' || !expect)) return refuse(res, 'expect must be the plan_hash a preview returned.');
    if (set !== undefined && !(Array.isArray(set) && set.every((s: unknown) => typeof s === 'string'))) return refuse(res, 'set must be an array of <group>=<choice> strings.');
    if (undo !== undefined && set !== undefined) return refuse(res, 'undo restores what the handover recorded; it takes no set.');
    await answer(res, expect !== undefined, async () => {
      const lib = await import('../core/access/handover.ts');
      const original = undo === undefined ? undefined : await lib.getHandover(engine, undo);
      if (original && member !== undefined && member !== original.member_id) throw opError('invalid_params', `Handover ${original.id} belongs to ${original.member_id}, not ${member}.`, 'Name the member the handover was for, or leave member out.');
      const who: string = original?.member_id ?? member;
      const previewCommand = 'POST /admin/api/access/handover ' + JSON.stringify({ member: who, ...(set ? { set } : {}), ...(undo ? { undo } : {}) });
      if (expect === undefined) {
        if (original) return { ...(await lib.previewUndo(engine, original.id)), applied: false };
        return { ...(await lib.previewHandover(engine, who, lib.parseChoices(set ?? []))), applied: false };
      }
      const { ownerContext } = await import('./memory-proposals.ts');
      const record = await lib.applyHandover(engine, who, { ctx: await ownerContext(engine, false), expect, previewCommand, ...(original ? { undo: original } : {}) });
      await audit(engine, original ? 'member_handover_undo' : 'member_handover', { member: record.member_id, handover_id: record.id, ...(original ? { undo_of: original.id } : {}), state: record.state, items: record.items.length });
      return { applied: true, ...record };
    }, 'Read the handover (GET /admin/api/access/handover/<id>)');
  });
}

const HANDOVER_FIELDS = ['member', 'set', 'expect', 'undo'];

const PROPOSAL_PAGE = 50;
const PROPOSAL_DECISION_FIELDS = ['action', 'reason', 'dryRun'];

/**
 * GST-2407: the owner's review of memory proposals (memory_propose) over the running server, the remote twin of
 * gbrain memory-proposals list|show|approve|deny. Approve and deny run the command's own library calls (one transaction,
 * the stored actor and page revision re-checked, publication through the writer door) with decided_by admin-api. The
 * proposed text is shown only inside the transcript fence, each decision names exactly one request id, and each
 * applied decision leaves one audit row that never carries the proposed text.
 */
export function mountAdminMemoryProposals(app: Express, requireAdmin: RequestHandler, engine: BrainEngine): void {
  app.get('/admin/api/memory-proposals', requireAdmin, async (req, res) => {
    const sourceId = typeof req.query.source === 'string' && req.query.source ? req.query.source : undefined;
    const after = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : undefined;
    await answer(res, false, async () => {
      const { listMemoryProposals, proposalCursor } = await import('../core/persistence/memory-proposals.ts');
      const { ownerView } = await import('./memory-proposals.ts');
      const rows = await listMemoryProposals(engine, { sourceId, after, limit: PROPOSAL_PAGE });
      return { proposals: await Promise.all(rows.map(ownerView)), next_cursor: rows.length === PROPOSAL_PAGE ? proposalCursor(rows.at(-1)!) : null };
    });
  });

  app.get('/admin/api/memory-proposals/:request_id', requireAdmin, async (req, res) => {
    await answer(res, false, async () => {
      const { ownerProposal } = await import('../core/persistence/memory-proposals.ts');
      const { ownerView } = await import('./memory-proposals.ts');
      return ownerView(await ownerProposal(engine, String(req.params.request_id)));
    });
  });

  app.post('/admin/api/memory-proposals/:request_id', requireAdmin, express.json(), async (req, res) => {
    const body = req.body ?? {};
    const { action, reason, dryRun } = body;
    if (action !== 'approve' && action !== 'deny') return refuse(res, 'action must be approve or deny.');
    const unknown = Object.keys(body).find(key => !PROPOSAL_DECISION_FIELDS.includes(key));
    if (unknown !== undefined) return refuse(res, `Unknown field ${unknown}: a decision takes action, reason and dryRun, for the one request id in the path.`);
    if (dryRun !== undefined && typeof dryRun !== 'boolean') return refuse(res, 'dryRun must be a boolean.');
    if (action === 'approve' && reason !== undefined) return refuse(res, 'reason goes with deny; approve takes none.');
    if (action === 'deny' && typeof reason !== 'string') return refuse(res, 'deny needs reason: 1 to 500 characters the proposer reads on its receipt.');
    await answer(res, dryRun !== true, async () => {
      const lib = await import('../core/persistence/memory-proposals.ts');
      const { ownerContext } = await import('./memory-proposals.ts');
      const row = await lib.ownerProposal(engine, String(req.params.request_id));
      const ctx = await ownerContext(engine, dryRun === true);
      const result = action === 'approve'
        ? await lib.approveMemoryProposal(ctx, row.request_id, { decidedBy: 'admin-api' })
        : await lib.denyMemoryProposal(ctx, row.request_id, reason, { decidedBy: 'admin-api' });
      const applied = dryRun !== true && result.decided === true;
      if (applied) await audit(engine, `proposal_${action}`, { request_id: row.request_id, kind: row.kind, slug: row.slug, member: row.member_id, state: result.status });
      return { applied, ...result, ...(action === 'approve' && lib.approveFailed(result) ? { outcome: 'failed' } : {}) };
    }, 'Show the proposal (GET /admin/api/memory-proposals/<request_id>)');
  });
}

/**
 * L1: the owner session's approval of a pending agent policy revision, the remote twin of gbrain policy accept. The
 * owner session is the owner, so the session itself is the confirmation; the approval binds the one revision named,
 * which must be the policy page's current revision, and leaves one audit row.
 */
export function mountAdminPolicy(app: Express, requireAdmin: RequestHandler, engine: BrainEngine): void {
  app.get('/admin/api/policy', requireAdmin, async (_req, res) => {
    await answer(res, false, async () => {
      const { POLICY_SCOPES, resolvePolicy } = await import('../core/policy/store.ts');
      const { enforcementMode } = await import('../core/policy/enforcement.ts');
      const served = await Promise.all(POLICY_SCOPES.map(s => resolvePolicy(engine, s)));
      return { enforcement: await enforcementMode(engine), scopes: served.map(p => ({ scope: p.scope, state: p.state, served_revision: p.served_revision, page_revision: p.page_revision, rules: p.rules })) };
    });
  });

  app.post('/admin/api/policy/accept', requireAdmin, express.json(), async (req, res) => {
    const body = req.body ?? {};
    const { scope = 'owner', revision } = body;
    if (scope !== 'owner' && scope !== 'company') return refuse(res, 'scope must be owner or company.');
    if (typeof revision !== 'string' || !revision) return refuse(res, 'revision is required: the pending revision gbrain policy status shows.');
    const unknown = Object.keys(body).find(key => key !== 'scope' && key !== 'revision');
    if (unknown !== undefined) return refuse(res, `Unknown field ${unknown}: an approval takes scope and revision.`);
    await answer(res, true, async () => {
      const { acceptRevision } = await import('../core/policy/store.ts');
      const { ownerSessionProof } = await import('../core/policy/authority.ts');
      const result = await acceptRevision(engine, scope, revision, { proof: digest => ownerSessionProof(digest, 'admin-api') });
      if (result.status === 'approved') await audit(engine, 'policy_accept', { scope, revision: result.revision, digest: result.digest });
      // The harness hooks read served.json: a change made in the owner session reaches them now, not at the next refresh.
      await (await import('../core/policy/served.ts')).tryPublishServedPolicy(engine);
      return { applied: result.status === 'approved', ...result };
    }, 'Read the policy state (GET /admin/api/policy)');
  });

  app.post('/admin/api/policy/enforce', requireAdmin, express.json(), async (req, res) => {
    const body = req.body ?? {};
    const unknown = Object.keys(body).find(key => key !== 'mode');
    if (unknown !== undefined) return refuse(res, `Unknown field ${unknown}: an enforcement change takes mode.`);
    const { parseEnforcementMode, setEnforcement } = await import('../core/policy/enforcement.ts');
    const mode = parseEnforcementMode(body.mode);
    if (!mode) return refuse(res, 'mode must be advisory, enforced or host.');
    await answer(res, true, async () => {
      const { ownerSessionProof } = await import('../core/policy/authority.ts');
      const result = await setEnforcement(engine, mode, { proof: digest => ownerSessionProof(digest, 'admin-api') });
      if (result.status === 'changed') await audit(engine, 'policy_enforce', { mode, was: result.was });
      await (await import('../core/policy/served.ts')).tryPublishServedPolicy(engine);
      return { applied: result.status === 'changed', ...result };
    }, 'Read the policy state (GET /admin/api/policy)');
  });

  app.post('/admin/api/policy/approve', requireAdmin, express.json(), async (req, res) => {
    const body = req.body ?? {};
    const unknown = Object.keys(body).find(key => key !== 'approval_id');
    if (unknown !== undefined) return refuse(res, `Unknown field ${unknown}: an approval takes approval_id.`);
    if (typeof body.approval_id !== 'string' || !body.approval_id) return refuse(res, 'approval_id is required: the id policy_approval_required named.');
    await answer(res, true, async () => {
      const { approveAction } = await import('../core/policy/approvals.ts');
      const { ownerSessionProof } = await import('../core/policy/authority.ts');
      const record = await approveAction(engine, body.approval_id, { proof: digest => ownerSessionProof(digest, 'admin-api') });
      await audit(engine, 'policy_approve', { approval_id: record.id, op: record.op });
      return { applied: true, approval_id: record.id, op: record.op, effect: record.effect, valid_until: record.valid_until };
    }, 'Read the policy state (GET /admin/api/policy)');
  });
}

function refuse(res: Response, message: string): void {
  res.status(400).json({ error: 'invalid_params', code: 'invalid_params', message, outcome: 'failed' });
}

async function answer(res: Response, mutation: boolean, run: () => Promise<Record<string, unknown>>, inspect = 'List the members, links or client'): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await run());
  } catch (error) {
    if (error instanceof OperationError) {
      res.status(400).json({ error: error.code, code: error.code, message: error.message, suggestion: error.suggestion, ...(error.reason ? { reason: error.reason } : {}), outcome: 'failed' });
      return;
    }
    res.status(503).json({ error: 'administration_unavailable', code: 'administration_unavailable', outcome: mutation ? 'unknown' : 'failed',
      message: mutation ? `The change outcome is unknown. ${inspect} before another change.` : 'Administration is temporarily unavailable. Retry the read.' });
  }
}

/** One audit row per applied change, in the request log like a surface change; fail-open, as there. */
async function audit(engine: BrainEngine, action: string, detail: Record<string, unknown>): Promise<void> {
  try {
    await executeRawJsonb(engine, `INSERT INTO mcp_request_log (token_name, agent_name, operation, latency_ms, status, params) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      ['admin-api', 'admin-api', 'access_admin', 0, 'success'], [{ actor: 'admin-api', action, ...detail }]);
  } catch (err) {
    process.stderr.write(`[access-admin] failed to write the ${action} audit row: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}
