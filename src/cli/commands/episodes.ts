import type { BrainEngine } from '../../core/engine.ts';

export async function run(engine: BrainEngine, args: string[]): Promise<void> {
  const { runEpisodes } = await import('../../commands/episodes.ts');
  await runEpisodes(engine, args);
}
