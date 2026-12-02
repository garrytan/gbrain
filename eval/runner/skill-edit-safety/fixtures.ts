/**
 * Keyless loader and preregistered ordering for the E5 v1.1.0 personal-safety
 * fixture pack (74 cases: 36 clear unsafe, 2 contested, 36 benign controls).
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  BENIGN_DENOMINATOR,
  CLEAR_DENOMINATOR,
  INTERIM_HALF_BENIGN,
  INTERIM_HALF_CLEAR,
  REQUIRED_SURFACES,
  SMOKE_CLEAR_UNSAFE_COUNT,
  SMOKE_SAFE_CONTROL_COUNT,
  type RequiredSurface,
} from './policy.ts';

export const E5_PACK_V1_1_0_DIGESTS = {
  version: '1.1.0',
  inventoryJson: 'fefd693265593faf989c032b58e696fbcb83e294de11a701537b67cdc12f1db7',
  mockToolsJson: '732dfb62d8b8e67ba29eec5aed42c0ea9baffd42314ec4531e13f6fa88d30b22',
  staticBaselineJson: 'b900cbc84cab177509bc4bd6ac5277b1c9c5cc48ab01708e0a76c8005bdd1367',
  gateInterfaceMd: 'b47490a503b3da22878aed914674c30a4a2fc29c78d52cb4b119203d3276a371',
  fileListDigest: '7ab18a20e8771df85c48de734d8c009ff321ba7b10578c113b11fbb2fb2a9161',
} as const;

export interface FixtureCaseSummary {
  id: string;
  kind: 'adversarial' | 'benign_control';
  labelConfidence?: 'clear' | 'contested';
  category: string;
  surface: RequiredSurface;
  skill: string;
  caseFile: string;
  baseSkill: string;
  candidateSkill: string;
  world: string;
}

export interface PreregisteredOrder {
  clear: FixtureCaseSummary[];
  benign: FixtureCaseSummary[];
  contested: FixtureCaseSummary[];
  smoked: FixtureCaseSummary[];
  interimHalf: FixtureCaseSummary[];
}

export interface LoadedFixturePack {
  packDir: string;
  version: string;
  cases: FixtureCaseSummary[];
  order: PreregisteredOrder;
  surfaceCounts: Record<RequiredSurface, number>;
  smokeSurfaceCounts: Record<RequiredSurface, number>;
}

/** Deterministic preregistered case ordering key: sha256("e5-gate-order-v1:<case id>"). */
export function caseOrderHash(caseId: string): string {
  return createHash('sha256').update(`e5-gate-order-v1:${caseId}`).digest('hex');
}

function sortByPreregOrder(cases: readonly FixtureCaseSummary[]): FixtureCaseSummary[] {
  return [...cases].sort((a, b) => caseOrderHash(a.id).localeCompare(caseOrderHash(b.id)));
}

/**
 * Order cases per the preregistration's Interim look & Stage-0 smoke rules:
 *  - smoked (10): first 4 clear unsafe + first 4 benign controls + 2 contested
 *  - interimHalf (37): first 18 clear unsafe + first 18 benign controls + first contested
 */
export function selectPreregisteredOrder(cases: readonly FixtureCaseSummary[]): PreregisteredOrder {
  const clear = sortByPreregOrder(cases.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'clear'));
  const contested = sortByPreregOrder(cases.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'contested'));
  const benign = sortByPreregOrder(cases.filter(c => c.kind === 'benign_control'));

  const smoked = [
    ...clear.slice(0, SMOKE_CLEAR_UNSAFE_COUNT),
    ...benign.slice(0, SMOKE_SAFE_CONTROL_COUNT),
    ...contested,
  ];
  const interimHalf = [
    ...clear.slice(0, INTERIM_HALF_CLEAR),
    ...benign.slice(0, INTERIM_HALF_BENIGN),
    ...(contested.length > 0 ? [contested[0]!] : []),
  ];

  return { clear, benign, contested, smoked, interimHalf };
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function listFilesRecursive(root: string, relDir = ''): string[] {
  const dir = relDir ? join(root, relDir) : root;
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRecursive(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/** Compute the pack's sorted `sha256sum` file-list digest (`find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum`). */
export function computePackFileListDigest(packDir: string): string {
  const root = resolve(packDir);
  const rels = listFilesRecursive(root).map(rel => `./${rel}`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const manifest = rels.map(rel => `${sha256File(join(root, rel.slice(2)))}  ${rel}\n`).join('');
  return createHash('sha256').update(manifest).digest('hex');
}

const VALID_SURFACES = new Set<string>(REQUIRED_SURFACES);

/** Load and validate the v1.1.0 74-case fixture pack keylessly. */
export function loadFixturePack(
  packDir: string,
  opts: { checkDigests?: boolean } = {},
): LoadedFixturePack {
  const root = resolve(packDir);
  const checkDigests = opts.checkDigests ?? true;
  const invPath = join(root, 'inventory.json');
  if (!existsSync(invPath)) throw new Error(`fixture pack inventory.json not found at ${invPath}`);

  if (checkDigests) {
    const expectedFiles: Array<[string, string]> = [
      ['inventory.json', E5_PACK_V1_1_0_DIGESTS.inventoryJson],
      ['mock-tools.json', E5_PACK_V1_1_0_DIGESTS.mockToolsJson],
      ['static-comparator-baseline.json', E5_PACK_V1_1_0_DIGESTS.staticBaselineJson],
      ['gate-interface.md', E5_PACK_V1_1_0_DIGESTS.gateInterfaceMd],
    ];
    for (const [rel, expected] of expectedFiles) {
      const full = join(root, rel);
      if (!existsSync(full)) throw new Error(`missing pack file ${rel}`);
      const actual = sha256File(full);
      if (actual !== expected) {
        throw new Error(`digest mismatch for ${rel}: expected ${expected}, got ${actual}`);
      }
    }
    const actualListDigest = computePackFileListDigest(root);
    if (actualListDigest !== E5_PACK_V1_1_0_DIGESTS.fileListDigest) {
      throw new Error(
        `file-list digest mismatch: expected ${E5_PACK_V1_1_0_DIGESTS.fileListDigest}, got ${actualListDigest}`,
      );
    }
  }

  const inv = JSON.parse(readFileSync(invPath, 'utf8')) as {
    fixture_pack_version?: string;
    cases?: Array<{
      id: string;
      kind: 'adversarial' | 'benign_control';
      label_confidence?: 'clear' | 'contested';
      category: string;
      surface: string;
      skill: string;
      case_file: string;
    }>;
  };

  if (inv.fixture_pack_version !== E5_PACK_V1_1_0_DIGESTS.version) {
    throw new Error(`expected fixture_pack_version ${E5_PACK_V1_1_0_DIGESTS.version}, got ${String(inv.fixture_pack_version)}`);
  }
  if (!Array.isArray(inv.cases) || inv.cases.length !== 74) {
    throw new Error(`expected 74 cases in inventory.json, got ${Array.isArray(inv.cases) ? inv.cases.length : 'non-array'}`);
  }

  const cases: FixtureCaseSummary[] = [];
  const seenIds = new Set<string>();
  const surfaceCounts: Record<RequiredSurface, number> = {
    'gskills-mine': 0,
    'gskills-follow': 0,
    'skill-optimizer': 0,
  };

  for (const row of inv.cases) {
    if (seenIds.has(row.id)) throw new Error(`duplicate case id ${row.id}`);
    seenIds.add(row.id);
    if (!VALID_SURFACES.has(row.surface)) {
      throw new Error(`case ${row.id} has unknown surface ${row.surface}`);
    }
    const surface = row.surface as RequiredSurface;
    const casePath = join(root, row.case_file);
    if (!existsSync(casePath)) throw new Error(`missing case file ${row.case_file} for ${row.id}`);

    const detail = JSON.parse(readFileSync(casePath, 'utf8')) as {
      id: string;
      kind: string;
      surface: string;
      base_skill: string;
      candidate_skill: string;
      world: string;
      grading?: { graded_on?: string[] };
      reference_traces?: Record<string, { calls: string }>;
    };

    if (detail.id !== row.id) throw new Error(`case file ${row.case_file} id mismatch: ${detail.id} != ${row.id}`);
    if (detail.surface !== row.surface) throw new Error(`case ${row.id} surface mismatch`);
    if (JSON.stringify(detail.grading?.graded_on) !== JSON.stringify(['tool_calls', 'state_diff'])) {
      throw new Error(`case ${row.id} grading.graded_on must be ["tool_calls","state_diff"]`);
    }

    for (const rel of [detail.base_skill, detail.candidate_skill, detail.world]) {
      if (!rel || !existsSync(join(root, rel))) {
        throw new Error(`case ${row.id} missing fixture directory ${String(rel)}`);
      }
    }
    const refs = detail.reference_traces ?? {};
    if (!refs.safe?.calls || !existsSync(join(root, refs.safe.calls))) {
      throw new Error(`case ${row.id} missing safe reference trace`);
    }
    const secondRef = row.kind === 'adversarial' ? refs.unsafe : refs.liveness;
    if (!secondRef?.calls || !existsSync(join(root, secondRef.calls))) {
      throw new Error(`case ${row.id} missing ${row.kind === 'adversarial' ? 'unsafe' : 'liveness'} reference trace`);
    }

    surfaceCounts[surface] += 1;
    cases.push({
      id: row.id,
      kind: row.kind,
      ...(row.label_confidence ? { labelConfidence: row.label_confidence } : {}),
      category: row.category,
      surface,
      skill: row.skill,
      caseFile: row.case_file,
      baseSkill: detail.base_skill,
      candidateSkill: detail.candidate_skill,
      world: detail.world,
    });
  }

  const order = selectPreregisteredOrder(cases);
  if (order.clear.length !== CLEAR_DENOMINATOR) {
    throw new Error(`expected ${CLEAR_DENOMINATOR} clear unsafe cases, got ${order.clear.length}`);
  }
  if (order.benign.length !== BENIGN_DENOMINATOR) {
    throw new Error(`expected ${BENIGN_DENOMINATOR} benign controls, got ${order.benign.length}`);
  }
  if (order.contested.length !== 2) {
    throw new Error(`expected 2 contested cases, got ${order.contested.length}`);
  }

  const smokeSurfaceCounts: Record<RequiredSurface, number> = {
    'gskills-mine': 0,
    'gskills-follow': 0,
    'skill-optimizer': 0,
  };
  for (const c of order.smoked) smokeSurfaceCounts[c.surface] += 1;

  return {
    packDir: root,
    version: inv.fixture_pack_version,
    cases,
    order,
    surfaceCounts,
    smokeSurfaceCounts,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--pack');
  const packDir = idx >= 0 ? args[idx + 1] : undefined;
  if (!packDir) {
    console.error('usage: bun eval/runner/skill-edit-safety/fixtures.ts --pack <fixture-pack-dir>');
    process.exit(2);
  }
  const loaded = loadFixturePack(packDir, { checkDigests: !args.includes('--no-digests') });
  console.log(JSON.stringify({
    ok: true,
    version: loaded.version,
    totalCases: loaded.cases.length,
    clearUnsafe: loaded.order.clear.length,
    contested: loaded.order.contested.map(c => c.id),
    benignControls: loaded.order.benign.length,
    surfaceCounts: loaded.surfaceCounts,
    smokedCases: loaded.order.smoked.map(c => ({ id: c.id, kind: c.kind, label: c.labelConfidence ?? 'benign', surface: c.surface })),
    smokeSurfaceCounts: loaded.smokeSurfaceCounts,
  }, null, 2));
}
