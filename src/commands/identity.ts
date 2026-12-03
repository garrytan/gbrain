/**
 * `gbrain identity` (GST-3216): shows who gbrain takes the brain's owner to be and every signal behind it,
 * and backfills `speaker_owner` markers on stored Google and iMessage pages where the page itself proves the
 * owner speaker. Trusted local CLI only: it reads personal identifiers and writes connector pages through
 * the canonical writer door, so no MCP operation or thin client runs it.
 */
import type { BrainEngine } from '../core/engine.ts';
import { usageError } from '../cli/cli-error.ts';
import { listMembers } from '../core/access/members.ts';
import { ownerIdentity, type OwnerIdentity } from '../core/identity/owner.ts';
import { ownerCardPayload } from '../core/setup/owner-card.ts';
import { applyIdentityBackfill, previewIdentityBackfill, type IdentityBackfillPreview } from '../core/identity/speaker-backfill.ts';
import { shellQuote } from '../core/agent-output.ts';
import type { GBrainConfig } from '../core/config.ts';

const HELP = `Usage: gbrain identity [--member <id>] [--json]
       gbrain identity backfill --source <id> [--slugs <a,b>] [--limit <n>] [--apply --expect <hash>] [--json]

Shows who gbrain takes the brain's owner to be, worked out from what the brain
already stores: the owner member's email (gbrain access owner), the account of
each Google source the owner owns, and the owner's linked external ids. Nothing
here is a setting. A name never counts; two members never share an identifier.

  --member <id>   Show another member's own identity (each member is their own "me")
  --json          Machine-readable output
  --card          The owner card gbrain setup writes into user-scope instruction
                  files (name, aliases, emails, owner page) and whether the
                  brain serves several people, as JSON

gbrain identity backfill --source <id> [flags]
  Preview-first backfill of speaker_owner frontmatter on stored Google (sent
  arrow) and iMessage ("Me") pages imported before speaker_owner existed.
  Never moves an extraction watermark, so no paid re-extraction runs ($0).
  Writes through gbrain git commit-push and the canonical writer door.

  --source <id>   Active Google or iMessage source to inspect (required)
  --slugs <a,b>   Restrict to these comma-separated page slugs
  --limit <n>     Maximum eligible pages per preview (default 200, max 1000)
  --apply         Write the previewed markers (requires --expect <hash>)
  --expect <hash> Preview hash from the dry-run preview (required with --apply)
  --json          Machine-readable preview or apply report
`;

const BASIS: Record<OwnerIdentity['entity']['basis'], string> = {
  identifier_page: 'the one person page whose email is an owner identifier',
  member_page: "the owner member's own page",
  reserved_page: 'the reserved owner page (no person page carries an owner identifier)',
};

export function renderIdentity(id: OwnerIdentity): string {
  const lines = [`Owner: ${id.member ?? 'the local owner (no owner member is set)'}`, `Owner page: ${id.entity.slug}${id.entity.source_id ? ` (source ${id.entity.source_id})` : ''}, ${BASIS[id.entity.basis]}`];
  lines.push(id.identifiers.length ? 'Identifiers:' : 'Identifiers: none yet');
  for (const i of id.identifiers) {
    lines.push(`  ${i.kind === 'member_link' ? `${i.system} id` : 'email'} ${i.value}  (${i.kind === 'member_email' ? 'member email' : i.kind === 'google_account' ? `Google source ${i.source_id}` : 'linked id'})`);
  }
  for (const c of id.conflicts) lines.push(`Conflict: ${c.value} is claimed by ${c.members.join(' and ')}, so it counts for neither.`);
  if (id.pages.length > 1) lines.push(`Also the owner: ${id.pages.map(p => `${p.source_id}:${p.slug}`).join(', ')} carry an owner email. Each counts as the owner, facts about the owner are filed on ${id.entity.slug}, and none of these pages is changed.`);
  for (const s of id.skipped_sources) {
    lines.push(`Not counted: Google source ${s.source_id} (${s.reason === 'bound_to_other_member' ? 'it belongs to another member' : 'it is bound to no member on a brain with several people; bind it with gbrain access member source add <member> <source>'}).`);
  }
  return lines.join('\n');
}

function formatArgv(argv: readonly string[]): string {
  return shellQuote(argv);
}

export function renderIdentityBackfillPreview(p: IdentityBackfillPreview): string {
  const lines = [
    `Preview: ${p.eligible} page(s) in source ${p.source_id} (${p.source_kind}${p.member ? `, member ${p.member}` : ''}) can be marked with speaker_owner (estimated spend: $${p.estimated_spend_usd.toFixed(2)}; no extraction watermark moves).`,
  ];
  const skipped = Object.entries(p.skipped).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  if (skipped.length) {
    lines.push('Skipped:');
    for (const [reason, count] of skipped) lines.push(`  ${reason}: ${count}`);
  }
  if (p.sample.length) {
    lines.push(`Sample (${p.sample.length} of ${p.eligible}${p.has_more ? '+' : ''}): ${p.sample.join(', ')}`);
  }
  lines.push(`Preview hash: ${p.preview_hash}`);
  if (p.eligible > 0) {
    lines.push(`Apply with:\n  ${formatArgv(p.apply_argv)}`);
    if (p.has_more) lines.push('More eligible pages remain after this batch; preview again after applying.');
  }
  return lines.join('\n');
}

export function renderIdentityBackfillResult(r: Awaited<ReturnType<typeof applyIdentityBackfill>>): string {
  const parts = [
    `${r.applied} applied`,
    ...(r.already_applied ? [`${r.already_applied} already applied`] : []),
    ...(r.changed ? [`${r.changed} changed before write`] : []),
    ...(r.file_drift ? [`${r.file_drift} skipped for file drift`] : []),
  ];
  return `Backfilled speaker_owner in source ${r.source_id}: ${parts.join(', ')}.`;
}

async function runIdentityBackfill(engine: BrainEngine, args: string[], config?: GBrainConfig, brainFlag?: string): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) { console.log(HELP); return; }
  let sourceId: string | undefined;
  let slugs: string[] | undefined;
  let limit: number | undefined;
  let apply = false;
  let dryRun = false;
  let expect: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const v = args[i + 1];
    if (a === '--json') json = true;
    else if (a === '--apply') apply = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--source' || a === '--slugs' || a === '--limit' || a === '--expect') {
      if (v === undefined || v.startsWith('--')) {
        throw usageError(`gbrain identity backfill: ${a} requires a value.`, 'Run gbrain identity backfill --source <id> to preview eligible pages.');
      }
      if (a === '--source') sourceId = v;
      else if (a === '--slugs') slugs = v.split(',').map(s => s.trim()).filter(Boolean);
      else if (a === '--limit') {
        const parsed = Number(v);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw usageError(`gbrain identity backfill: --limit must be a positive whole number (got ${v}).`, 'Pass a whole number from 1 to 1000, as in gbrain identity backfill --source <id> --limit 100.');
        }
        limit = parsed;
      } else expect = v;
      i++;
    } else {
      throw usageError(`gbrain identity backfill: unknown flag ${a}.`, 'Allowed flags: --source <id>, --slugs <a,b>, --limit <n>, --apply, --expect <hash>, --json.');
    }
  }
  if (!sourceId) {
    throw usageError('gbrain identity backfill: pass --source <id>.', 'List active sources with gbrain sources list --json, then run gbrain identity backfill --source <id>.');
  }
  if (apply && dryRun) {
    throw usageError('gbrain identity backfill: pass either --dry-run or --apply, not both.', 'Omit --apply to preview, or omit --dry-run to apply the approved preview.');
  }
  if (!apply && expect) {
    throw usageError('gbrain identity backfill: --expect requires --apply.', 'Run with --apply --expect <hash>, or omit --expect to preview.');
  }
  if (apply) {
    const cfg = config ?? ({ engine: engine.kind } as GBrainConfig);
    const result = await applyIdentityBackfill(engine, cfg, { sourceId, slugs, limit, expect, brainFlag });
    console.log(json ? JSON.stringify(result, null, 2) : renderIdentityBackfillResult(result));
    return;
  }
  const preview = await previewIdentityBackfill(engine, { sourceId, slugs, limit, brainFlag });
  console.log(json ? JSON.stringify(preview, null, 2) : renderIdentityBackfillPreview(preview));
}

export async function runIdentity(engine: BrainEngine, args: string[], config?: GBrainConfig, brainFlag?: string): Promise<void> {
  if (args[0] === 'backfill') { await runIdentityBackfill(engine, args.slice(1), config, brainFlag); return; }
  if (args.includes('--help') || args.includes('-h')) { console.log(HELP); return; }
  const at = args.indexOf('--member');
  const member = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && (!member || member.startsWith('--'))) throw usageError('gbrain identity: --member needs a member id.', 'Pass a member id from gbrain access member list, as in gbrain identity --member <id>.');
  if (member && !(await listMembers(engine)).some(m => m.id === member)) throw usageError(`gbrain identity: no member has the id ${member}.`, 'Pass a member id from gbrain access member list, as in gbrain identity --member <id>.');
  if (args.includes('--card')) { console.log(JSON.stringify(await ownerCardPayload(engine, member))); return; }
  const id = await ownerIdentity(engine, member ? { member } : {});
  console.log(args.includes('--json') ? JSON.stringify(id, null, 2) : renderIdentity(id));
}

/**
 * `gbrain identity --card` while a running `gbrain serve` holds a PGLite brain (the harness session setup is re-run
 * from): the serve answers over its local administration socket instead of the command failing with pglite_busy.
 * False leaves the command to the normal engine path.
 */
export async function maybeDelegateOwnerCard(hostConfig: GBrainConfig | null, args: string[]): Promise<boolean> {
  if (args[0] === 'backfill' || !args.includes('--card') || args.includes('--member') || args.includes('--help') || args.includes('-h')) return false;
  const { resolveBrainId } = await import('../core/brain-resolver.ts');
  const { getCliOptions } = await import('../core/cli-options.ts');
  const { loadMounts } = await import('../core/brain-registry.ts');
  const { maybeDelegateLocalAdministration, persistenceConfigForBrain } = await import('../core/persistence/local-client.ts');
  const brainId = resolveBrainId(getCliOptions().brain, process.cwd());
  const config = persistenceConfigForBrain(hostConfig, brainId, brainId === 'host' ? [] : loadMounts());
  if (!config) return false;
  const delegated = await maybeDelegateLocalAdministration('owner_card', {}, config);
  if (!delegated.handled) return false;
  console.log(JSON.stringify(delegated.result));
  return true;
}
