/**
 * The S5b gates a swap run checks before it writes anything, beyond S5a's readiness verdict: what the Rust engine
 * cannot serve yet for this brain (folder rules, until the Rust engine reports `access_control`; access tokens, OAuth
 * clients and remote MCP, until it checks a bearer token).
 *
 * Each gate reads only, and names what it found without values (rule ids, token names and secrets are never read
 * out). A table an older schema lacks counts as empty.
 */
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import { readAccessRuleCount, readActiveAccessTokenCount, readOauthClientCount, readSourceLocalPaths } from '../../core/engine-sql/engine-swap.ts';
import type { EngineCapabilities } from '../../core/engine-capabilities.ts';
import { servedCapabilities } from '../../core/rust-engine/store-capabilities.ts';
import { foreignPartitionLeaves } from '../../core/engine-sql/graduation-fence.ts';
import { swapRefusal } from '../../core/engine-swap/refusals.ts';
import type { OperationError } from '../../core/ops/contract.ts';

export interface SwapBlocker {
  reason: 'folder_rules_unserved' | 'remote_access_unserved' | 'unsupported_partition_layout';
  /** What was found, as counts and file names only. */
  detail: string;
}

async function count(read: () => Promise<number | undefined>): Promise<number> {
  try {
    return Number((await read()) ?? 0);
  } catch (error) {
    rethrowCapabilityRefusal(error);
    if (/does not exist/i.test(String((error as Error)?.message ?? error))) return 0;
    throw error;
  }
}

/** The local paths of this brain's sources (where `.gbrain/access.yml` would be). */
async function sourceRoots(engine: BrainEngine): Promise<string[]> {
  try {
    return (await readSourceLocalPaths(engine)).map(p => p!).filter(Boolean);
  } catch (error) {
    rethrowCapabilityRefusal(error);
    if (/does not exist/i.test(String((error as Error)?.message ?? error))) return [];
    throw error;
  }
}

/** Every S5b gate this brain trips, in a fixed order. Empty when none. */
export async function swapBlockers(
  engine: BrainEngine,
  opts: { remoteMcpConfigured: boolean; rustServes?: EngineCapabilities },
): Promise<SwapBlocker[]> {
  const out: SwapBlocker[] = [];
  // Folder rules lift once the Rust member table serves every access_control member (rule add, rm, revert and
  // import included); rust-engine/access-serves-rust f9e6f6876f is the first head where it does.
  const rulesServed = (opts.rustServes ?? servedCapabilities()).has('access_control');
  const rules = await count(() => readAccessRuleCount(engine));
  const files = (await sourceRoots(engine)).filter(root => existsSync(join(root, '.gbrain', 'access.yml')));
  if (!rulesServed && (rules > 0 || files.length > 0)) {
    out.push({ reason: 'folder_rules_unserved', detail: `${rules} access rule row(s); ${files.length} source(s) with .gbrain/access.yml` });
  }
  const tokens = await count(() => readActiveAccessTokenCount(engine));
  const clients = await count(() => readOauthClientCount(engine));
  if (tokens > 0 || clients > 0 || opts.remoteMcpConfigured) {
    out.push({ reason: 'remote_access_unserved', detail: `${tokens} active access token(s); ${clients} OAuth client(s); remote MCP ${opts.remoteMcpConfigured ? 'configured' : 'not configured'}` });
  }
  // The write fence puts triggers on the ordinary and partitioned tables of the current schema; a foreign table or a table elsewhere would take writes the fence cannot refuse.
  const leaves = await foreignPartitionLeaves(engine);
  if (leaves.length) out.push({ reason: 'unsupported_partition_layout', detail: `${leaves.length} partition leaf(s) that are foreign tables or in another schema (names only): ${leaves.join(', ')}` });
  return out;
}

/** The refusal for the first blocker (the plan lists them all). */
export function blockerRefusal(b: SwapBlocker): OperationError {
  if (b.reason === 'unsupported_partition_layout') {
    return swapRefusal('unsupported_partition_layout', `a partitioned table of this brain has a partition leaf that the write fence cannot cover (${b.detail}).`,
      'The write fence covers the ordinary and partitioned tables of the current schema only, so that leaf could take writes the fence does not refuse. Detach the leaf (ALTER TABLE ... DETACH PARTITION). For an ordinary table in another schema you can instead move it into the brain\'s schema (ALTER TABLE ... SET SCHEMA). Then read the plan again.');
  }
  return b.reason === 'folder_rules_unserved'
    ? swapRefusal('folder_rules_unserved', `this brain has folder rules (${b.detail}), which the Rust engine cannot edit yet.`,
      'gbrain access rule add, rm, revert and import refuse on this build\'s Rust engine (it does not report access_control), so a swapped brain could not change who reads its folders.')
    : swapRefusal('remote_access_unserved', `remote callers use this brain (${b.detail}), and the swap does not move a brain with remote callers yet.`,
      'The Rust engine checks bearer tokens, but some remote fact reads refuse by name (RUST_ENGINE.md row 32e-b-5) and OAuth apps get no refresh token (row OA-1).');
}
