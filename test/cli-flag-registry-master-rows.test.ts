/**
 * The known-flags registry decides which flags a CLI_ONLY command accepts
 * (src/cli/flag-equals.ts: findUnknownFlag over CLI_FLAG_REGISTRY[command]).
 * A row that loses a flag turns a working invocation into an unknown-flag
 * error; a row that gains one silently accepts a flag the command ignores.
 * Both change user-visible CLI output, so these rows stay at master's value.
 *
 * - features: master accepts --force and --embedding-model (they reached the
 *   row through embed.ts's keyless-refusal hint). The Rust-brain hint fix
 *   removed that literal argv, so the row declares them in EXTRA_FLAGS.
 * - creds, google, reinit-pglite: they import one helper from init.ts and must
 *   not inherit init's Rust engine opt-in. Only `gbrain init` takes --rust.
 */
import { describe, expect, test } from 'bun:test';
import { CLI_FLAG_REGISTRY } from '../src/core/cli-flag-registry.generated.ts';
import { findUnknownFlag } from '../src/cli/flag-equals.ts';

const MASTER_FEATURES_ROW = [
  '--all', '--apply', '--auto', '--auto-fix', '--background', '--batch-size', '--brain', '--by-mention',
  '--catch-up', '--concurrency', '--dir', '--embedding-model', '--expect', '--explain', '--facts', '--force',
  '--from-meetings', '--held', '--help', '--images', '--include-frontmatter', '--include-null-signature',
  '--infer-dates', '--json', '--kind', '--limit', '--max-cost', '--max-usd', '--member', '--ner', '--no-images',
  '--non-interactive', '--only', '--oversized', '--overwrite', '--pace', '--pace-max-concurrency', '--pack',
  '--page', '--path', '--priority', '--probe', '--prune-orphans', '--rebuild', '--refresh', '--retry-held',
  '--save', '--since', '--slugs', '--source', '--source-id', '--stale', '--target', '--token', '--trust',
  '--type', '--verbose', '--workers', '--yes',
];

const legal = (command: string) => new Set(CLI_FLAG_REGISTRY[command as keyof typeof CLI_FLAG_REGISTRY]);

describe('CLI flag registry rows match master', () => {
  test('features row is master\'s row', () => {
    expect([...CLI_FLAG_REGISTRY.features]).toEqual(MASTER_FEATURES_ROW);
  });

  test('gbrain features accepts --force and --embedding-model like master', () => {
    expect(findUnknownFlag(['--force'], legal('features'))).toBeNull();
    expect(findUnknownFlag(['--embedding-model', 'x'], legal('features'))).toBeNull();
  });

  test('only gbrain init takes --rust', () => {
    expect(findUnknownFlag(['--rust'], legal('init'))).toBeNull();
    for (const command of ['creds', 'google', 'reinit-pglite']) {
      expect({ command, unknown: findUnknownFlag(['--rust'], legal(command)) }).toEqual({ command, unknown: '--rust' });
    }
  });
});
