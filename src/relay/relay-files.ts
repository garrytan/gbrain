/**
 * Shared file inventory, SHA-256 digest collector, and forbidden-import scanner
 * for `src/relay/`. Used by both `scripts/build-relay-digests.ts` (at build/regen
 * time for standalone compiled binaries) and `src/relay/canary.ts` (at runtime in
 * source checkouts), so both modes compute identical release and adapter SHAs.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const lf = (text: string): string => text.replace(/\r\n/g, '\n');

export const RELAY_SOURCE_DIR = resolve(import.meta.dir);

export const FORBIDDEN_RELAY_IMPORTS: readonly RegExp[] = [
  /core\/engine\.ts/,
  /core\/pglite-engine/,
  /core\/postgres-engine/,
  /core\/operations\.ts/,
  /mcp\/dispatch\.ts/,
  /mcp\/surface\.ts/,
  /openclaw-context-engine/,
  /openclaw-core/,
];

/** True when running from a source checkout where `src/relay/*.ts` files exist on disk. */
export function relaySourcesOnDisk(dir: string = RELAY_SOURCE_DIR): boolean {
  return existsSync(join(dir, 'canary.ts')) && existsSync(join(dir, 'harness', 'openclaw-adapter.ts'));
}

/** Sorted list of all non-test, non-generated `.ts` files under `src/relay/`. */
export function collectRelayFilePaths(dir: string = RELAY_SOURCE_DIR, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    const st = statSync(abs);
    if (st.isDirectory()) {
      out.push(...collectRelayFilePaths(abs, rel));
    } else if (
      entry.endsWith('.ts') &&
      !entry.endsWith('.test.ts') &&
      rel !== 'relay-digests.generated.ts'
    ) {
      out.push(rel);
    }
  }
  return out.sort();
}

/** [path relative to src/relay, LF-normalized SHA-256 hex] in sorted path order. */
export function collectRelayFileDigests(dir: string = RELAY_SOURCE_DIR): Array<[string, string]> {
  return collectRelayFilePaths(dir).map((rel) => [
    rel,
    createHash('sha256').update(lf(readFileSync(join(dir, rel), 'utf8'))).digest('hex'),
  ]);
}

/** Return any offending `<file>: <specifier>` strings matching forbidden owner-brain imports. */
export function scanRelayFilesForForbiddenImports(dir: string = RELAY_SOURCE_DIR): string[] {
  const offenders: string[] = [];
  for (const rel of collectRelayFilePaths(dir)) {
    const text = readFileSync(join(dir, rel), 'utf8');
    const specifiers = [...text.matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
    for (const spec of specifiers) {
      for (const pat of FORBIDDEN_RELAY_IMPORTS) {
        if (pat.test(spec)) offenders.push(`${rel}: ${spec}`);
      }
    }
  }
  return offenders;
}
