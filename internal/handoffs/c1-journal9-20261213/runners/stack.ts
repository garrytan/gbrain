// Scratch preload (not committed): logs the JS stack of every capability refusal to $PROBE_STACK_LOG.
import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
plugin({ name: 'probe-stack', setup(build) {
  build.onLoad({ filter: /rust-engine\/errors\.ts$/ }, args => {
    const src = readFileSync(args.path, 'utf8').replace(
      "const nothingRan = outcome === 'none';",
      "const nothingRan = outcome === 'none'; if (process.env.PROBE_STACK_LOG) require('node:fs').appendFileSync(process.env.PROBE_STACK_LOG, `=== ${member} ${capability}\\n${new Error().stack}\\n`);");
    return { contents: src, loader: 'ts' };
  });
  build.onLoad({ filter: /persistence\/consumer\.ts$/ }, args => {
    const src = readFileSync(args.path, 'utf8').replace(
      "if (this.opts.onError) this.opts.onError(error);",
      "if (process.env.PROBE_STACK_LOG) require('node:fs').appendFileSync(process.env.PROBE_STACK_LOG, `=== LOGGED-BY-CONSUMER\\n${(error as Error)?.stack}\\n`); if (this.opts.onError) this.opts.onError(error);");
    return { contents: src, loader: 'ts' };
  });
} });
