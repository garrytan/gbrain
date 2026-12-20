/**
 * `gbrain facts`: pre-connect dispatch (opens its own engine), so `--help`
 * answers without a configured brain. The record lives in
 * src/cli/command-table.ts (thinClient: 'refuse': relink publishes onto the
 * brain host's entity pages).
 */
import { finishCliTeardown, setCliExitVerdict } from '../../core/cli-force-exit.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(args: string[], ctx: CliDispatchContext): Promise<void> {
  const facts = await import('../../commands/facts.ts');
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(facts.factsHelpText());
    return;
  }
  const eng = await ctx.connectEngine();
  try {
    const { resolveSourceId, ALL_SOURCES } = await import('../../core/source-resolver.ts');
    let explicitSource: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--source') {
        const next = args[i + 1];
        if (!next || next.startsWith('--')) {
          console.error('gbrain facts: --source requires a value.');
          setCliExitVerdict(1);
          return;
        }
        explicitSource = next;
        i++;
      } else if (a.startsWith('--source=')) {
        const val = a.slice('--source='.length);
        if (!val) {
          console.error('gbrain facts: --source requires a value.');
          setCliExitVerdict(1);
          return;
        }
        explicitSource = val;
      }
    }
    const sourceId = args[0] === 'retry-dead' && (explicitSource === '*' || explicitSource === ALL_SOURCES)
      ? ALL_SOURCES
      : await resolveSourceId(eng, explicitSource);
    if (sourceId === ALL_SOURCES && args[0] !== 'retry-dead') {
      console.error('gbrain facts relink repairs one source at a time; pass --source <id>.');
      setCliExitVerdict(1);
      return;
    }
    const { getCliOptions } = await import('../../core/cli-options.ts');
    const config = ctx.SELECTED_CONFIG_BY_ENGINE.get(eng) ?? ({ engine: eng.kind } as never);
    const resolvedBrain = ctx.dbMarkerBrainId();
    const brainFlag = getCliOptions().brain || (resolvedBrain && resolvedBrain !== 'host' ? resolvedBrain : undefined);
    setCliExitVerdict(await facts.runFactsCommand(eng, args, config, sourceId, brainFlag));
  } finally {
    await finishCliTeardown({ engine: eng });
  }
}
