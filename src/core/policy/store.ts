/**
 * The stored agent policy (decision F1): one private agent_policy page per scope at a fixed slug,
 * and an approval record per scope in config (`policy.approved.<scope>`) holding the approved
 * canonical rules, their digest, the page revision and the owner's proof. The served policy is
 * the approved one: a page revision whose digest no approval matches is foreign, and serving
 * continues from the approval. Reads here are trusted internal reads that callers only ever see
 * through derived fields (decision, rule id, revision, state).
 *
 * Tamper-evident against agents writing through gbrain, not against someone with database access.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { opError } from '../ops/contract.ts';
import { loadConfig } from '../config.ts';
import { submitPageMutation } from '../persistence/page-mutations.ts';
import { dumpFrontmatterYaml } from '../data-frontmatter.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { parsePolicyFence, policyDigest, renderPolicyFence, type PolicyParseError, type PolicyRule } from './fence.ts';
import { AGENT_POLICY_TYPE, POLICY_SLUGS, POLICY_SOURCE, type PolicyScope } from './slugs.ts';
import { confirmOnTerminal, confirmRequiredError, POLICY_APPROVAL_PREFIX, terminalAuthorityProblem, withOwnerProof, type OwnerProof, type TerminalProbe } from './authority.ts';
import { userInfo } from 'node:os';
import { ownerWriteAgentMarker } from '../interaction.ts';
import { enforcementMode } from './enforcement.ts';
import { isNarrowing } from './narrowing.ts';
import { describeRule } from './restate.ts';
import { unprintable, visibleText } from './visible-text.ts';

export { AGENT_POLICY_TYPE, isPolicySlug, POLICY_SCOPES, POLICY_SLUGS, POLICY_SOURCE, type PolicyScope } from './slugs.ts';
/** How long a confirmed change is announced in the session-start pack. */
export const CHANGE_NOTICE_MS = 7 * 24 * 3600 * 1000;


export interface PolicyApproval {
  scope: PolicyScope;
  digest: string;
  /** The page revision (knowledge_revision) the owner approved. */
  revision: string;
  rules: PolicyRule[];
  /** One line naming what changed, read by the change notice. */
  change: string;
  proof: OwnerProof;
  /**
   * The preset the rules were layered on (decision J): its name, version (digest prefix of its rules) and the ids of the
   * rules that came from it; every other rule is a user rule. Absent on approvals written before presets were layered:
   * those read as user rules with preset none, and their digest (over `rules`, as always) is unchanged (R2-K).
   */
  preset?: { name: string; version: string; rule_ids: string[] };
}

export type PolicyState = 'none' | 'ok' | 'malformed' | 'changed_outside_gbrain' | 'unapproved';

export interface ServedPolicy {
  scope: PolicyScope;
  state: PolicyState;
  /** True when `rules` come from a verified approval and are evaluated; otherwise every outside verb asks. */
  authoritative: boolean;
  rules: PolicyRule[];
  served_revision: string | null;
  page_revision: string | null;
  approval: PolicyApproval | null;
  parse_error?: PolicyParseError;
  foreign?: { revision: string; author: string };
  /** An approval record exists but no longer verifies (an upgrade or rollback changed its form): policy_upgrade_reapproval. */
  reapproval?: true;
  /**
   * An approval taken before unprintable characters were refused holds one: `rules` leaves out its allow rules until the
   * owner approves the policy again. Their day, week and month limits still count (check.ts).
   */
  allows_withheld?: true;
}

interface PolicyPage { body: string; revision: string; author: string }

async function readPolicyPage(engine: BrainEngine, scope: PolicyScope): Promise<PolicyPage | null> {
  const page = await engine.getPage(POLICY_SLUGS[scope], { sourceId: POLICY_SOURCE });
  if (!page) return null;
  const [row] = await engine.executeRaw<{ kind: string | null; pid: string | null }>(
    'SELECT revision_principal_kind AS kind, revision_principal_id AS pid FROM pages WHERE id = $1', [page.id]);
  return { body: isSegmentedPage(page) ? '' : page.compiled_truth ?? '', revision: String(page.knowledge_revision ?? ''), author: row?.kind ? `${row.kind}:${row.pid ?? ''}` : 'unrecorded' };
}

function verifiedApproval(raw: string, scope: PolicyScope): PolicyApproval | null {
  try {
    const a = JSON.parse(raw) as PolicyApproval;
    if (!Array.isArray(a.rules) || typeof a.digest !== 'string' || typeof a.revision !== 'string' || !a.proof) return null;
    if (policyDigest(a.rules) !== a.digest || a.proof.digest !== a.digest) return null;
    if (a.proof.method !== 'terminal' && a.proof.method !== 'owner_session' && a.proof.method !== 'narrowing_only') return null;
    return { ...a, scope };
  } catch {
    return null; // silent-read-ok: an approval that does not parse is reported as policy_upgrade_reapproval by resolvePolicy
  }
}

/** The approval record, or null when absent or when its digest does not cover its own rules and proof. */
export async function readApproval(engine: BrainEngine, scope: PolicyScope): Promise<PolicyApproval | null> {
  const raw = await engine.getConfig(`${POLICY_APPROVAL_PREFIX}${scope}`);
  return raw ? verifiedApproval(raw, scope) : null;
}

export async function resolvePolicy(engine: BrainEngine, scope: PolicyScope): Promise<ServedPolicy> {
  const [page, raw] = await Promise.all([readPolicyPage(engine, scope), Promise.resolve().then(() => engine.getConfig(`${POLICY_APPROVAL_PREFIX}${scope}`))]);
  const approval = raw ? verifiedApproval(raw, scope) : null;
  const withheld = approval !== null && unprintable(renderPolicyFence(approval.rules)) !== null;
  const rules = (approval?.rules ?? []).filter(r => !withheld || r.decision !== 'allow');
  const base = { scope, approval, page_revision: page?.revision ?? null, ...(withheld ? { allows_withheld: true as const } : {}), ...(raw && !approval ? { reapproval: true as const } : {}) };
  if (!page && !approval) return { ...base, state: 'none', authoritative: false, rules: [], served_revision: null };
  if (!page) return { ...base, state: 'changed_outside_gbrain', authoritative: true, rules, served_revision: approval!.revision, foreign: { revision: 'deleted', author: 'unrecorded' } };
  const parsed = parsePolicyFence(page.body);
  if (!parsed.ok) return approval
    ? { ...base, state: 'malformed', authoritative: true, rules, served_revision: approval.revision, parse_error: parsed.error }
    : { ...base, state: 'malformed', authoritative: false, rules: [], served_revision: null, parse_error: parsed.error };
  if (!approval) return { ...base, state: 'unapproved', authoritative: false, rules: [], served_revision: null };
  if (policyDigest(parsed.rules) === approval.digest) return { ...base, state: 'ok', authoritative: true, rules, served_revision: page.revision };
  return { ...base, state: 'changed_outside_gbrain', authoritative: true, rules, served_revision: approval.revision, foreign: { revision: page.revision, author: page.author } };
}

/** The page body the policy commands write: a short header and the canonical fence. */
export function renderPolicyPage(scope: PolicyScope, rules: readonly PolicyRule[]): string {
  const frontmatter = dumpFrontmatterYaml({ type: AGENT_POLICY_TYPE, title: scope === 'owner' ? 'Agent policy' : 'Company agent policy', visibility: 'private' });
  return `---\n${frontmatter.trimEnd()}\n---\n\n# ${scope === 'owner' ? 'Agent policy' : 'Company agent policy'}\n\n`
    + 'When an agent may send, spend, delete, sign up, call or publish on the user\'s behalf outside this brain. '
    + 'Advisory: harnesses check it with policy_check and keep their own approvals. Change it with gbrain policy; a change made any other way is not served until the owner accepts it.\n\n'
    + `${renderPolicyFence(rules)}\n`;
}

function localCtx(engine: BrainEngine): OperationContext {
  return { engine, config: loadConfig() ?? { engine: engine.kind }, remote: false, dryRun: false, sourceId: POLICY_SOURCE,
    logger: { info: () => {}, warn: (m: string) => console.error(m), error: (m: string) => console.error(m) } } as unknown as OperationContext;
}

async function writePage(engine: BrainEngine, scope: PolicyScope, rules: readonly PolicyRule[], expected: string | null): Promise<string> {
  await submitPageMutation(localCtx(engine), { operation: 'put_page', params: {
    slug: POLICY_SLUGS[scope], source_id: POLICY_SOURCE, content: renderPolicyPage(scope, rules), ...(expected ? { expected_revision: expected } : {}) } });
  const after = await readPolicyPage(engine, scope);
  if (!after) throw opError('policy_malformed', 'The policy page was not found after writing it.', 'Run gbrain policy show --check.');
  return after.revision;
}

async function saveApproval(engine: BrainEngine, approval: PolicyApproval): Promise<void> {
  await withOwnerProof(approval.proof, () => engine.setConfig(`${POLICY_APPROVAL_PREFIX}${approval.scope}`, JSON.stringify(approval)));
}

export interface PolicyChange {
  scope: PolicyScope;
  rules: PolicyRule[];
  /** One line naming the change, shown at the prompt and in the change notice. */
  change: string;
  /** More lines for the prompt: rules that stay and still answer beside the change. */
  details?: string[];
  probe?: TerminalProbe;
  preset?: PolicyApproval['preset'];
  /**
   * A preset apply (decision J): when the comparator finds the new rules same or stricter than the served ones for every
   * query, it is approved without the typed code, recorded with proof kind narrowing_only. A widening one still needs it.
   */
  narrowingOnly?: boolean;
}

/** The rules as the owner reads them at the prompt: the table without its markers. */
const ruleRows = (rules: readonly PolicyRule[]): string[] => renderPolicyFence(rules).split('\n').slice(1, -1);

export type PolicyWriteResult = { status: 'unchanged'; revision: string | null } | { status: 'approved'; revision: string; digest: string; proof: OwnerProof };

/**
 * Write and approve a policy change. With owner authority (a terminal, no agent marker) the owner
 * confirms first, then the page and its approval are written. Without it the page is saved as a
 * pending revision that changes nothing served, and policy_confirm_required names the exact
 * `gbrain policy accept <revision>` the owner runs.
 */
export async function applyPolicyChange(engine: BrainEngine, c: PolicyChange): Promise<PolicyWriteResult> {
  const current = await resolvePolicy(engine, c.scope);
  const digest = policyDigest(c.rules);
  if (current.state === 'ok' && current.approval?.digest === digest) return { status: 'unchanged', revision: current.served_revision };
  // Rules that do not read back, such as two with one id, would be approved and then served from the record as malformed.
  const readBack = parsePolicyFence(renderPolicyFence(c.rules));
  if (!readBack.ok) throw opError('invalid_params', `The policy cannot be saved with this change: ${readBack.error.message}. Nothing was changed.`, 'The owner removes or changes that rule with gbrain policy edit in their own terminal; then try again.',
    current.allows_withheld ? { fix: { argv: ['gbrain', 'policy', 'edit', ...(c.scope === 'company' ? ['--scope', 'company'] : [])], consent: [], actor: 'user', requires_exclusive: false,
      why: 'Opens the rules in the owner\'s editor, where the character can be removed.' } } : {});
  if (c.narrowingOnly && (current.state === 'ok' || current.state === 'none')
    && isNarrowing(current.state === 'ok' ? current.rules : null, c.rules, await enforcementMode(engine))) {
    const marker = ownerWriteAgentMarker(c.probe?.env);
    let by = 'owner';
    try { by = userInfo().username || by; } catch { /* no passwd entry */ }
    const proof: OwnerProof = { method: 'narrowing_only', at: new Date().toISOString(), digest, by: marker ? `${by} (agent session, ${marker})` : by };
    const revision = await writePage(engine, c.scope, c.rules, current.page_revision);
    await saveApproval(engine, { scope: c.scope, digest, revision, rules: c.rules, change: `${c.change} (narrowing only)`, proof, ...(c.preset ? { preset: c.preset } : {}) });
    return { status: 'approved', revision, digest, proof };
  }
  const problem = terminalAuthorityProblem(c.probe);
  if (problem) {
    const revision = await writePage(engine, c.scope, c.rules, current.page_revision);
    throw confirmRequiredError(['gbrain', 'policy', 'accept', revision, ...(c.scope === 'company' ? ['--scope', 'company'] : [])], problem,
      visibleText([`The change (${c.change}) was saved as pending revision ${revision}; agents keep getting the last approved policy until the owner accepts it.`, ...(c.details ?? [])].join(' ')));
  }
  const proof = await confirmOnTerminal({ argv: ['gbrain', 'policy', 'accept'], summary: [`Scope: ${c.scope}`, `Change: ${c.change}`, ...(c.details ?? []), `Rules after the change: ${c.rules.length}`,
    ...(current.allows_withheld ? ['Approving puts all of these rules in force again:', ...ruleRows(c.rules)] : [])], digest, probe: c.probe });
  const revision = await writePage(engine, c.scope, c.rules, current.page_revision);
  await saveApproval(engine, { scope: c.scope, digest, revision, rules: c.rules, change: c.change, proof, ...(c.preset ? { preset: c.preset } : {}) });
  return { status: 'approved', revision, digest, proof };
}

/** Approve the page's current revision, bound to its digest. `proof` comes from the owner session; otherwise the owner confirms at the terminal. */
export async function acceptRevision(engine: BrainEngine, scope: PolicyScope, revision: string, opts: { proof?: (digest: string) => OwnerProof; probe?: TerminalProbe } = {}): Promise<PolicyWriteResult> {
  const page = await readPolicyPage(engine, scope);
  if (!page || page.revision !== revision) {
    throw opError('policy_revision_stale', `Revision ${revision} is not the current ${scope} policy page, so nothing was approved.`,
      'Run gbrain policy show to see the current revision, then accept that one.');
  }
  const parsed = parsePolicyFence(page.body);
  if (!parsed.ok) {
    throw opError('policy_malformed', `The ${scope} policy page is malformed at line ${parsed.error.line}, column ${parsed.error.column}: ${parsed.error.message}. Nothing was approved.`,
      'Fix the fence (gbrain policy show --check names the problem), or set rules with gbrain policy allow|ask|deny.');
  }
  const digest = policyDigest(parsed.rules);
  const current = await readApproval(engine, scope);
  const change = `accepted revision ${revision} (${parsed.rules.length} rules${current ? `, was ${current.rules.length}` : ''})`;
  const removed = (current?.rules ?? []).filter(old => !parsed.rules.some(r => describeRule(r) === describeRule(old)));
  const proof = opts.proof ? opts.proof(digest)
    : await confirmOnTerminal({ argv: ['gbrain', 'policy', 'accept', revision, ...(scope === 'company' ? ['--scope', 'company'] : [])],
      summary: [`Scope: ${scope}`, `Revision: ${revision}`, `Written by: ${page.author}`, ...ruleRows(parsed.rules), ...removed.map(r => `No longer in the policy: ${describeRule(r)}`)], digest, probe: opts.probe });
  if (proof.digest !== digest) throw confirmRequiredError(['gbrain', 'policy', 'accept', revision], { reason: 'declined' });
  const preset = current?.preset ? { ...current.preset, rule_ids: current.preset.rule_ids.filter(id => parsed.rules.some(r => r.id === id)) } : undefined;
  await saveApproval(engine, { scope, digest, revision, rules: parsed.rules, change, proof, ...(preset ? { preset } : {}) });
  return { status: 'approved', revision, digest, proof };
}
