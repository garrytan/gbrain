// v0.41 T4 — bundled lens pack manifest smoke tests.
//
// One test file covers all 4 packs (creator, investor, engineer, everything)
// because each test boils down to "manifest parses + declares the expected
// shape." Splitting per-pack would 4x the boilerplate without adding signal.
//
// Pinned contracts:
//   - All 4 YAMLs parse via parseSchemaPackManifest without error
//   - Each pack registered in BUNDLED (loadPackManifestByName resolves)
//   - Each pack declares the expected page_types, phases, calibration_domains
//   - extends chain resolves through registry without depth error
//   - gbrain-everything unions all three lens packs' contributions
//   - Calibration domain aggregator is the closed AggregatorKind enum on every entry

import { describe, test, expect } from 'bun:test';
import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  parseSchemaPackManifest,
  parseYamlMini,
  AGGREGATOR_KINDS,
  type SchemaPackManifest,
} from '../src/core/schema-pack/index.ts';

const PACK_NAMES = [
  'gbrain-creator',
  'gbrain-investor',
  'gbrain-engineer',
  'gbrain-everything',
] as const;

const here = dirname(fileURLToPath(import.meta.url));
const baseDir = join(here, '..', 'src', 'core', 'schema-pack', 'base');

function loadPack(name: string): SchemaPackManifest {
  const p = join(baseDir, `${name}.yaml`);
  if (!existsSync(p)) {
    throw new Error(`bundled pack not found at ${p}`);
  }
  const raw = readFileSync(p, 'utf-8');
  const parsed = parseYamlMini(raw);
  return parseSchemaPackManifest(parsed, { path: p });
}

describe('v0.41 T4: all 4 bundled lens packs parse cleanly', () => {
  for (const name of PACK_NAMES) {
    test(`${name}.yaml parses via parseSchemaPackManifest without error`, () => {
      const pack = loadPack(name);
      expect(pack.name).toBe(name);
      expect(pack.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(pack.api_version).toBe('gbrain-schema-pack-v1');
    });
  }
});

describe('v0.41 T4: bundled registry includes lens packs', () => {
  test('BUNDLED_PACK_NAMES includes the 4 lens pack names', async () => {
    // The bundled list moved from load-active.ts to bundled.ts (the
    // single source of truth); assert the array directly instead of
    // grepping source text.
    const { BUNDLED_PACK_NAMES } = await import('../src/core/schema-pack/bundled.ts');
    for (const name of PACK_NAMES) {
      expect(BUNDLED_PACK_NAMES).toContain(name);
    }
  });
});

describe('v0.41 T4: gbrain-creator manifest shape', () => {
  const pack = loadPack('gbrain-creator');

  test('extends gbrain-base', () => {
    expect(pack.extends).toBe('gbrain-base');
  });

  test('declares atom page type (NEW to base)', () => {
    const atom = pack.page_types.find((p) => p.name === 'atom');
    expect(atom).toBeDefined();
    expect(atom?.primitive).toBe('concept');
    expect(atom?.path_prefixes).toContain('atoms/');
    expect(atom?.extractable).toBe(false); // leaf node, not source for further extraction
    expect(atom?.expert_routing).toBe(false);
  });

  test('declares extract_atoms + synthesize_concepts phases', () => {
    expect(pack.phases).toContain('extract_atoms');
    expect(pack.phases).toContain('synthesize_concepts');
  });

  test('declares concept_themes calibration domain with cluster_summary aggregator', () => {
    const themes = pack.calibration_domains!.find((d) => d.name === 'concept_themes');
    expect(themes).toBeDefined();
    expect(themes?.aggregator).toBe('cluster_summary');
    expect(themes?.page_types).toContain('concept');
  });

  test('filing rules for atom + concept include canonical paths', () => {
    const atomRule = pack.filing_rules.find((r) => r.kind === 'atom');
    expect(atomRule?.directory).toBe('atoms/');
    const conceptRule = pack.filing_rules.find((r) => r.kind === 'concept');
    expect(conceptRule?.directory).toBe('concepts/');
  });
});

describe('v0.41 T4: gbrain-investor manifest shape', () => {
  const pack = loadPack('gbrain-investor');

  test('extends gbrain-base + borrows deal/person/company/yc', () => {
    expect(pack.extends).toBe('gbrain-base');
    const borrowEntry = pack.borrow_from.find((b) => b.pack === 'gbrain-base');
    expect(borrowEntry).toBeDefined();
    expect(borrowEntry?.types).toEqual(expect.arrayContaining(['deal', 'person', 'company', 'yc']));
  });

  test('declares thesis + bet_resolution_log page types', () => {
    const thesis = pack.page_types.find((p) => p.name === 'thesis');
    expect(thesis).toBeDefined();
    expect(thesis?.primitive).toBe('concept');
    expect(thesis?.extractable).toBe(true);

    const bet = pack.page_types.find((p) => p.name === 'bet_resolution_log');
    expect(bet).toBeDefined();
    expect(bet?.primitive).toBe('temporal');
  });

  test('declares NO new cycle phases (consumes existing pipeline)', () => {
    expect(pack.phases).toEqual([]);
  });

  test('declares 3 calibration domains (deal_success + founder_evaluation + market_call)', () => {
    const names = pack.calibration_domains!.map((d) => d.name).sort();
    expect(names).toEqual(['deal_success', 'founder_evaluation', 'market_call']);
  });

  test('every calibration_domain aggregator is in the closed AggregatorKind enum', () => {
    for (const d of pack.calibration_domains!) {
      expect(AGGREGATOR_KINDS).toContain(d.aggregator);
    }
  });

  test('market_call uses weighted_brier (high-conviction-rare-event semantics)', () => {
    const mc = pack.calibration_domains!.find((d) => d.name === 'market_call');
    expect(mc?.aggregator).toBe('weighted_brier');
  });

  test('filing rules cover deal + thesis + bet_resolution_log + investor', () => {
    const kinds = pack.filing_rules.map((r) => r.kind).sort();
    expect(kinds).toEqual(['bet_resolution_log', 'deal', 'investor', 'thesis']);
  });
});

describe('v0.41 T4: gbrain-engineer manifest shape', () => {
  const pack = loadPack('gbrain-engineer');

  test('extends gbrain-base + borrows code/project', () => {
    expect(pack.extends).toBe('gbrain-base');
    const borrowEntry = pack.borrow_from.find((b) => b.pack === 'gbrain-base');
    expect(borrowEntry?.types).toEqual(expect.arrayContaining(['code', 'project']));
  });

  test('declares ONLY learning page type (D8-C bridge-only)', () => {
    expect(pack.page_types.length).toBe(1);
    expect(pack.page_types[0].name).toBe('learning');
    expect(pack.page_types[0].primitive).toBe('annotation');
  });

  test('declares NO new cycle phases (gstack bridge is daemon-side IngestionSource)', () => {
    expect(pack.phases).toEqual([]);
  });

  test('declares 3 calibration domains (architecture_calls + effort_estimates + risk_assessment)', () => {
    const names = pack.calibration_domains!.map((d) => d.name).sort();
    expect(names).toEqual(['architecture_calls', 'effort_estimates', 'risk_assessment']);
  });

  test('effort_estimates uses weighted_brier (small-vs-big estimate scaling)', () => {
    const ee = pack.calibration_domains!.find((d) => d.name === 'effort_estimates');
    expect(ee?.aggregator).toBe('weighted_brier');
  });

  test('every calibration_domain aggregator is in the closed AggregatorKind enum', () => {
    for (const d of pack.calibration_domains!) {
      expect(AGGREGATOR_KINDS).toContain(d.aggregator);
    }
  });
});

describe('v0.41 T4: gbrain-everything meta-pack shape', () => {
  const pack = loadPack('gbrain-everything');

  test('extends gbrain-investor (chain head)', () => {
    expect(pack.extends).toBe('gbrain-investor');
  });

  test('borrows from gbrain-creator + gbrain-engineer', () => {
    const borrowedPacks = pack.borrow_from.map((b) => b.pack).sort();
    expect(borrowedPacks).toEqual(['gbrain-creator', 'gbrain-engineer']);
  });

  test('borrows atom from creator and learning from engineer', () => {
    const creatorBorrow = pack.borrow_from.find((b) => b.pack === 'gbrain-creator');
    expect(creatorBorrow?.types).toContain('atom');
    const engineerBorrow = pack.borrow_from.find((b) => b.pack === 'gbrain-engineer');
    expect(engineerBorrow?.types).toContain('learning');
  });

  test('declares NO own page_types (everything via extends + borrow)', () => {
    expect(pack.page_types).toEqual([]);
  });

  test('explicitly re-declares phases from creator (borrow_from does NOT borrow phases)', () => {
    expect(pack.phases).toEqual(['extract_atoms', 'synthesize_concepts']);
  });

  test('explicitly unions ALL 7 lens calibration domains', () => {
    const names = pack.calibration_domains!.map((d) => d.name).sort();
    expect(names).toEqual([
      'architecture_calls',
      'concept_themes',
      'deal_success',
      'effort_estimates',
      'founder_evaluation',
      'market_call',
      'risk_assessment',
    ]);
  });

  test('every meta-pack calibration_domain aggregator is in the closed enum', () => {
    for (const d of pack.calibration_domains!) {
      expect(AGGREGATOR_KINDS).toContain(d.aggregator);
    }
  });

  test('aggregator selection matches per-pack declarations (cross-pack consistency)', () => {
    const byName = Object.fromEntries(pack.calibration_domains!.map((d) => [d.name, d.aggregator]));
    // From investor
    expect(byName.deal_success).toBe('scalar_brier');
    expect(byName.market_call).toBe('weighted_brier');
    expect(byName.founder_evaluation).toBe('scalar_brier');
    // From creator
    expect(byName.concept_themes).toBe('cluster_summary');
    // From engineer
    expect(byName.architecture_calls).toBe('scalar_brier');
    expect(byName.effort_estimates).toBe('weighted_brier');
    expect(byName.risk_assessment).toBe('scalar_brier');
  });
});

// #2117 — gbrain-base-v2 must ship the NER inference regexes. gbrain-base
// (v1) ships 4 (founded/invested_in/advises/works_at); pre-fix v2 shipped
// ZERO, so extract-ner returned pack_unavailable and NER was inert for any
// brain on the default successor pack. The explicit `phases: []` documents
// that lens-pack cycle phases (extract_atoms, synthesize_concepts) stay
// opt-in via lens packs or a manifest edit.
describe('#2117: gbrain-base-v2 ships link-inference regexes + explicit phases', () => {
  const pack = loadPack('gbrain-base-v2');

  test('version bumped to 1.10.0 (whatsapp and signal; 1.9.0 imessage, image and synthesis page types; 1.8.0 household, 1.7.0 facts, 1.6.0 stored-object, 1.5.0 code + extract_receipt, 1.4.0 question, 1.3.0 account, 1.2.0 open-loop link verbs)', () => {
    expect(pack.version).toBe('1.10.0');
  });

  test('declares the 4 v1 inference regexes (founded/invested_in/advises/works_at)', () => {
    for (const name of ['founded', 'invested_in', 'advises', 'works_at']) {
      const lt = pack.link_types.find((l) => l.name === name);
      expect(lt).toBeDefined();
      const inference = lt?.inference as { regex?: string } | undefined;
      expect(typeof inference?.regex).toBe('string');
      expect(inference!.regex!.length).toBeGreaterThan(0);
    }
  });

  test('declares an explicit (empty) phases list — lens packs opt in', () => {
    expect(pack.phases).toBeDefined();
    expect(pack.phases).toEqual([]);
  });
});
