/**
 * `gbrain imessage-attachment`: post-connect dispatch; the implementation is src/commands/imessage-attachment.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';
import type { CliDispatchContext } from '../command-table.ts';

export async function run(engine: BrainEngine, args: string[], _ctx: CliDispatchContext): Promise<void> {
  const { runImessageAttachment } = await import('../../commands/imessage-attachment.ts');
  await runImessageAttachment(engine, args);
}
