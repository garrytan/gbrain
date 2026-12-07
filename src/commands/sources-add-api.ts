/**
 * `gbrain sources add <id> --kind meetings|slack|imessage|apple-contacts` on an unmanaged brain (the default keyless install). These kinds use
 * the managed-lifecycle parser, so both paths accept exactly the same flags; a slack source is checked against Slack
 * before it is registered, and --dry-run registers nothing.
 */
import type { BrainEngine } from '../core/engine.ts';
import { addSource, type AddSourceOpts } from '../core/sources-ops.ts';
import { isSourceFederated } from '../core/sources-load.ts';
import { parseSourceLifecycleArgs } from './sources-lifecycle-args.ts';

export async function runApiSourceAdd(engine: BrainEngine, args: string[]): Promise<void> {
  const parsed = parseSourceLifecycleArgs(['add', ...args]);
  const { params } = parsed;
  const opts = params.options as AddSourceOpts;
  const kind = opts.publishedWorks ? 'published-works' : opts.appleContacts ? 'apple-contacts' : opts.slack ? 'slack' : opts.imessage ? 'imessage' : 'meetings';
  if (params.dry_run === true) {
    if (opts.publishedWorks) {
      const { preflightPublishedWorksAdd } = await import('../core/published-works/source-add.ts');
      const pre = await preflightPublishedWorksAdd(engine, opts.id, opts.publishedWorks, { dryRun: true });
      if (parsed.json) {
        console.log(JSON.stringify({ dry_run: true, source_id: opts.id, kind, feeds: pre.dryRunItems }, null, 2));
      } else {
        console.log(`Dry run: would create published-works source "${opts.id}" (${pre.feeds.length} feed(s)); nothing was registered.`);
      }
      return;
    }
    console.log(`Dry run: would create ${kind} source "${opts.id}"; nothing was registered.`);
    return;
  }
  if (opts.slack) await (await import('../core/slack/source-add.ts')).preflightSlackAdd(opts.id, opts.slack);
  const created = await addSource(engine, opts);
  const config = created.config as Record<string, unknown>;
  const record = opts.publishedWorks ? config.pw_record : opts.appleContacts ? config.ac_record : opts.slack ? config.s_record : opts.imessage ? 'database' : config.m_record;
  if (parsed.json) {
    console.log(JSON.stringify({ id: created.id, kind, record, local_path: created.local_path, federated: isSourceFederated(created.config) }, null, 2));
    return;
  }
  console.log(`Created ${kind} source "${created.id}" (record: ${String(record)})${created.local_path ? ` → ${created.local_path}` : ''}`);
  console.log(`  federated: ${isSourceFederated(created.config)}`);
  if (opts.publishedWorks) {
    console.log(`  next:`);
    console.log(`    gbrain sync --source ${created.id}`);
    console.log(`    gbrain works list --source ${created.id}`);
    console.log(`    gbrain query "<topic>"`);
  } else {
    console.log(`  sync: run \`gbrain sync --source ${created.id}\` once; after its first sync, autopilot keeps it synced on its own interval.`);
  }
}
