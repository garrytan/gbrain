import type { BrainEngine } from '../../core/engine.ts';

export function rewriteEpisodeQuerySourceFlag(args: string[]): string[] {
  const out: string[] = [];
  let expectValue = false;
  let afterStop = false;
  for (const arg of args) {
    if (afterStop || expectValue) {
      out.push(arg);
      expectValue = false;
      continue;
    }
    if (arg === '--') {
      afterStop = true;
      out.push(arg);
      continue;
    }
    if (arg === '--source') {
      out.push('--source-id');
      expectValue = true;
      continue;
    }
    if (arg.startsWith('--source=')) {
      out.push('--source-id=' + arg.slice('--source='.length));
      continue;
    }
    out.push(arg);
    if (arg.startsWith('--') && !arg.includes('=') && arg !== '--json' && arg !== '--help' && arg !== '--dry-run') {
      expectValue = true;
    }
  }
  return out;
}

export async function run(engine: BrainEngine, args: string[]): Promise<void> {
  const { runEpisodes } = await import('../../commands/episodes.ts');
  await runEpisodes(engine, args);
}
