/**
 * `gbrain extract`: post-connect dispatch, run by handleCliOnly with the
 * engine connectEngine() opened. Moved verbatim from the src/cli.ts
 * handleCliOnly switch (refactor wave 1, W4 cli); the record lives in
 * src/cli/command-table.ts.
 */
import type { BrainEngine } from '../../core/engine.ts';

export async function run(engine: BrainEngine, args: string[]): Promise<void> {
  // #8358: the link drift preview/apply is its own operator surface (commands/extract-link-drift.ts).
  if (args.includes('--link-drift')) return (await import('../../commands/extract-link-drift.ts')).runLinkDrift(engine, args);
  const { runExtract } = await import('../../commands/extract.ts');
  await runExtract(engine, args);
}
