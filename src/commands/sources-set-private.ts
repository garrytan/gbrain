/**
 * `gbrain sources set-private <id> --to <owner|member> | --off [--dry-run] [--json]` (#295631): records whose private
 * repository a source is (`config.private_to`, core/access/private-source.ts), so a page marked private is committed in it
 * also when the source is git-canonical. It changes no page, no grant and no file, and pushes nothing.
 */
import type { BrainEngine } from '../core/engine.ts';
import { existingMember } from '../core/access/members.ts';
import { PRIVATE_TO_KEY, PRIVATE_TO_OWNER, privateSourceOwner } from '../core/access/private-source.ts';
import { cliRenderContext, toAgentError } from '../core/agent-output.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { readOnlyCheckout } from '../core/persistence/mirror-read-only.ts';

const USAGE = 'gbrain sources set-private <id> --to <owner|member> | --off [--dry-run] [--json]';

export interface SetPrivateResult { source_id: string; dry_run: boolean; before: string | null; private_to: string | null; changed: boolean; canonical_git: boolean; local_path: string | null; next?: string[] }

function parseArgs(args: string[]): { sourceId: string; owner: string | null; dryRun: boolean } {
  const usage = (message: string) => opError('invalid_params', message, `Usage: ${USAGE}`);
  let sourceId: string | undefined, to: string | undefined, off = false, dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') continue;
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--off') off = true;
    else if (arg === '--to') to = args[++i]?.trim() ?? '';
    else if (arg.startsWith('-')) throw usage(`Unknown flag ${arg}.`);
    else if (sourceId) throw usage('Name one source.');
    else sourceId = arg;
  }
  if (!sourceId) throw usage('Name one source.');
  if (off === (to !== undefined)) throw usage('Pass either --to with whose source it is, or --off.');
  if (to === '' || to?.startsWith('-')) throw usage('--to takes owner or a member id.');
  return { sourceId, owner: off ? null : to!, dryRun };
}

/** Decides and writes with every source row locked, so no other command federates this source or names a second one for the same person meanwhile. */
function setPrivate(engine: BrainEngine, opts: ReturnType<typeof parseArgs>): Promise<SetPrivateResult> {
  return engine.transaction(async tx => {
    await tx.readScopeSourceConfigs((await tx.listAllSources({ includeArchived: true })).map(source => source.id), 'update');
    return setPrivateLocked(tx, opts);
  });
}

async function setPrivateLocked(engine: BrainEngine, opts: ReturnType<typeof parseArgs>): Promise<SetPrivateResult> {
  const { sourceId, owner } = opts;
  const sources = await engine.listAllSources({ includeArchived: true });
  const source = sources.find(row => row.id === sourceId);
  if (!source) {
    throw opError('invalid_params', `No source ${sourceId}.`, 'Name a registered source; gbrain sources list prints them.',
      { fix: { argv: ['gbrain', 'sources', 'list', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Lists the source ids, read-only.' } });
  }
  const before = privateSourceOwner(source.config);
  if (owner !== null) {
    if (sourceId === 'default') throw opError('invalid_params', 'The default source holds the pages everyone shares, so it can\'t be a private source.', 'Register a separate source for the private pages with gbrain sources add, then name that one here.');
    if (source.config.federated === true) {
      throw opError('invalid_params', `Source ${sourceId} is federated, so every connection without a source grant searches it.`, `Run gbrain sources unfederate ${sourceId} first, then this command again.`);
    }
    const readOnly = await readOnlyCheckout(engine, sourceId);
    if (readOnly) throw opError('invalid_params', `Source ${sourceId} is a read-only copy of its repository, so gbrain writes no page file there.`, readOnly === 'url_clone' ? 'Register a checkout of your own with gbrain sources add, then name that one here.' : `Run gbrain sources mirror-writable ${sourceId} first, then this command again.`);
    if (owner !== PRIVATE_TO_OWNER) await existingMember(engine, owner, 'given a private source');
    const other = sources.find(row => row.id !== sourceId && privateSourceOwner(row.config) === owner);
    if (other) throw opError('invalid_params', `${owner === PRIVATE_TO_OWNER ? 'The owner' : `Member ${owner}`} already has the private source ${other.id}.`, `One person has one private source. Turn that one off first with gbrain sources set-private ${other.id} --off.`);
  }
  const canonicalGit = source.config.canonical === 'git';
  const changed = before !== owner;
  if (changed && !opts.dryRun) await engine.updateSourceConfig(sourceId, { [PRIVATE_TO_KEY]: owner });
  return { source_id: sourceId, dry_run: opts.dryRun, before, private_to: owner, changed, canonical_git: canonicalGit, local_path: source.local_path,
    ...(canonicalGit && owner !== null ? { next: ['gbrain', 'sources', 'canonical', sourceId, '--to', 'git', '--dry-run'] } : {}) };
}

function describe(result: SetPrivateResult): string {
  const who = (owner: string) => owner === PRIVATE_TO_OWNER ? 'the owner\'s' : `${owner}'s`;
  const id = `Source "${result.source_id}"`;
  if (result.private_to === null) {
    if (!result.changed) return `${id} is not a private source; nothing changed.`;
    return `${id} ${result.dry_run ? 'would stop being' : 'is no longer'} ${who(result.before!)} private source. ${result.canonical_git
      ? 'Private pages already committed keep their files and commits; the next change to one takes its file out of the repository again.'
      : 'Its files and commits stay as they are.'}`;
  }
  const lines = [result.changed ? `${id} ${result.dry_run ? 'would become' : 'is now'} ${who(result.private_to)} private source.` : `${id} is already ${who(result.private_to)} private source; nothing changed.`,
    `Pages marked private can be committed in it${result.local_path ? ` (${result.local_path})` : ''}, and pushed when the source pushes. Everyone who can read that repository can read them.`,
    'Nobody gets access through GBrain by this: the private mark on a page still decides who reads it.'];
  if (result.next) lines.push(`Private pages saved so far have no file yet. To see and add them: ${result.next.join(' ')}`);
  return lines.join('\n');
}

export async function runSetPrivate(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  try {
    const result = await setPrivate(engine, parseArgs(args));
    console.log(json ? JSON.stringify(result) : describe(result));
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    const env = toAgentError(error, { transport: 'cli', command: 'sources set-private', render: cliRenderContext() });
    console.log(json ? JSON.stringify(env) : `Refused (${error.code}): ${error.message}\nFix: ${error.suggestion ?? USAGE}`);
    setCliExitVerdict(error.code === 'invalid_params' ? 2 : 1);
  }
}
