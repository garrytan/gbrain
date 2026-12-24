/**
 * GBRA-218 (A2): `access_policy_pending`, the notice on a remote read while some
 * source this connection reads has folder prefixes that read as nobody (a
 * narrowing still being stamped, or a policy file that does not validate).
 * The empty or short answer is then not proof the brain holds nothing there.
 * Names only sources inside the caller's read scope; the first step is to wait
 * and check again, then the brain host finishes or fixes it.
 */
import type { Notice } from '../agent-output.ts';
import { readClosedSources } from '../belief/closed-sources.ts';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { federatedSearchScope } from '../ops/context.ts';
import { hostFix } from '../ops/op-fix.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';

const READ_OPS: ReadonlySet<string> = new Set(['search', 'query', 'recall', 'list_pages', 'get_page', 'fetch', 'get_links', 'get_backlinks', 'traverse_graph', 'resolve_slugs', 'get_timeline']);

/** `closed`: `source_closed` rides this call and speaks for the whole sources in its coverage. */
export function accessPolicyNotices(op: string, ctx: OperationContext, closed = false): Notice[] {
  if (ctx.remote === false || !READ_OPS.has(op)) return [];
  return [...readSharedNotices(ctx), ...folderPolicyNotices(ctx, closed)];
}

/**
 * GST-2898: the credential's read-shared switch is on but the shared set could not be read at verification, so this
 * call read the credential's stored sources only. Never a silent narrowing.
 */
function readSharedNotices(ctx: OperationContext): Notice[] {
  if (ctx.auth?.readSharedUnresolved !== true) return [];
  return [{
    code: 'read_shared_unresolved',
    kind: 'degraded',
    why: 'This connection reads every shared source, but the list of shared sources could not be read, so this answer comes from its own listed sources only. '
      + 'A missing page is not proof the brain has nothing on it. Tell the user; the brain host checks the database (command in fix).',
    fix: { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'host_admin', requires_exclusive: false,
      why: 'Read-only: reports why the sources table could not be read on the brain host.' },
  }];
}

function readableSources(ctx: OperationContext): string[] {
  const scope = federatedSearchScope(ctx);
  return scope.sourceIds ?? (scope.sourceId !== undefined ? [scope.sourceId] : []);
}

/**
 * `source_closed`, on every call of a connection that reads a source its owner has not opened again after a restore
 * (belief/closed-sources.ts), refusals included. It says that and nothing else: no name, no number, nothing of what is undecided.
 */
export async function closedSourceNotices(engine: BrainEngine, ctx: OperationContext): Promise<Notice[]> {
  if (ctx.remote === false || !currentCallerAccess().folderCoverage.some(c => c.prefix === '')) return [];
  try {
    const readable = readableSources(ctx), closed = (await readClosedSources(engine)).filter(id => readable.includes(id));
    if (!closed.length) return [];
    return [{
      code: 'source_closed',
      kind: 'degraded',
      why: `${readable.length === 1 ? 'The source this connection reads is' : 'A source this connection reads is'} closed after a restore, and only its owner can open it again, on the machine of this brain. `
        + 'An empty answer or a refusal does not mean that there are no notes. Tell the user; a retry does not help.',
      // Without --all-sources the fix would be pinned to the source this connection writes to, which need not be the closed one.
      fix: hostFix(ctx, ['gbrain', 'beliefs', 'open', '--all-sources'], 'Shows the owner at a terminal what is undecided, asks once and opens the source.'),
    }];
  } catch { // silent-read-ok: folderPolicyNotices then says that a source is not fully readable
    return [];
  }
}

function folderPolicyNotices(ctx: OperationContext, closed: boolean): Notice[] {
  const coverage = currentCallerAccess().folderCoverage.filter(c => !closed || c.prefix !== '');
  if (!coverage.length) return [];
  try {
    const readable = readableSources(ctx);
    const sources = [...new Set(coverage.map(c => c.source_id))].filter(s => readable.includes(s)).sort();
    if (!sources.length) return [];
    const source = sources[0]!;
    return [{
      code: 'access_policy_pending',
      kind: 'degraded',
      why: `Folder rules of source ${sources.join(', ')} are being applied (or its policy file does not validate), so pages under the affected folders read as nobody for now. `
        + 'A missing page there is not proof the brain has nothing on it. Retry in a minute; if it stays this way, the brain host finishes it (command in fix).',
      fix: {
        argv: ['gbrain', 'access', 'rule', 'status', '--source', source, '--json'], consent: [], actor: 'provider', requires_exclusive: false,
        why: 'The apply finishes on its own; check again shortly.',
        then: hostFix(ctx, ['gbrain', 'access', 'resume', '--source', source],
          `Finishes an interrupted narrowing (database store); on a git store run gbrain sync --source ${source} --no-pull, and for an invalid file fix .gbrain/access.yml.`),
      },
    }];
  } catch {
    return [];
  }
}
