import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import type { OperationMeta } from '../src/core/ops/contract.ts';
import { VERB_NAMES } from '../src/core/verbs.ts';
import {
  CORE_OPS,
  STARTER_CALLABLE_PARAMS,
  STARTER_OPS,
  STARTER_PARAM_CEILINGS,
  STARTER_PARAM_VALUES,
  TOOL_PACK_NAMES,
  TOOL_PACKS,
  filterOpsForSurface,
} from '../src/mcp/surface.ts';
import {
  TOOL_REFERENCE_PATH,
  loadToolReferenceNotes,
  main,
  renderToolReferenceMarkdown,
} from '../scripts/generate-tool-reference.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const DOC_PATH = join(REPO_ROOT, TOOL_REFERENCE_PATH);

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-tool-ref-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('docs/mcp/TOOL_REFERENCE.md generator', () => {
  test('committed TOOL_REFERENCE.md is fresh and matches live MCP registry + curated notes', () => {
    expect(existsSync(DOC_PATH)).toBe(true);

    const notes = loadToolReferenceNotes(REPO_ROOT);
    const expected = renderToolReferenceMarkdown(OPERATION_MANIFEST, notes);
    const actual = readFileSync(DOC_PATH, 'utf8');

    expect(actual).toBe(expected);
    expect(main(['--check'], REPO_ROOT)).toBe(0);
  });

  test('documents every live starter tool and excludes non-starter tools', () => {
    const doc = readFileSync(DOC_PATH, 'utf8');
    const headings = [...doc.matchAll(/^## `([a-z0-9_]+)`$/gm)].map((m) => m[1]);
    const expectedStarter = [...STARTER_OPS].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    expect(headings).toEqual(expectedStarter);
    expect(headings).toHaveLength(STARTER_OPS.size);

    for (const stale of ['get_skill', 'get_skill_asset', 'list_brain_skillpack', 'list_skills', 'list_write_conflicts']) {
      expect(headings).not.toContain(stale);
    }
    for (const added of ['correct', 'entity_timeline', 'find_conflicts', 'memory_conversation_mode', 'mute_notice']) {
      expect(headings).toContain(added);
    }
  });

  test('documents every live parameter, value restrictions, ceilings, hints, and curated long guidance', () => {
    const doc = readFileSync(DOC_PATH, 'utf8');
    const nonLocalOps = OPERATION_MANIFEST.filter((op) => !op.localOnly);
    const fullByName = new Map(nonLocalOps.map((op) => [op.name, op]));
    const starterOps = filterOpsForSurface([...nonLocalOps], 'starter');

    for (const starterOp of starterOps) {
      const fullOp = fullByName.get(starterOp.name)!;
      const heading = '## `' + starterOp.name + '`';
      const sectionStart = doc.indexOf(heading);
      expect(sectionStart).toBeGreaterThan(-1);
      const nextSection = doc.indexOf('\n## `', sectionStart + 1);
      const section = nextSection > -1 ? doc.slice(sectionStart, nextSection) : doc.slice(sectionStart);

      const advertised = new Set(Object.keys(starterOp.params));
      const callable = STARTER_CALLABLE_PARAMS[starterOp.name] ?? {};
      const sectionLines = section.split('\n');
      for (const paramName of Object.keys(fullOp.params)) {
        const row = sectionLines.find((l) => l.startsWith('| `' + paramName + '`'));
        expect(row).toBeDefined();
        let expectedAvail = 'full only';
        if (advertised.has(paramName)) {
          expectedAvail = 'starter';
        } else if (Object.prototype.hasOwnProperty.call(callable, paramName)) {
          const vals = STARTER_PARAM_VALUES[starterOp.name]?.[paramName];
          const ceiling = STARTER_PARAM_CEILINGS[starterOp.name]?.[paramName];
          if (vals && vals.length > 0) {
            expectedAvail = 'starter (callable: ' + [...vals].sort().map((v) => '`' + v + '`').join(', ') + ' only)';
          } else if (ceiling !== undefined) {
            expectedAvail = 'starter (callable: `<= ' + ceiling + '`)';
          } else {
            expectedAvail = 'starter (callable)';
          }
        }
        expect(row!).toContain('| ' + expectedAvail + ' |');
      }
    }

    const rememberVals = [...STARTER_PARAM_VALUES.remember.content_origin].sort();
    expect(doc).toContain('starter (callable: ' + rememberVals.map((v) => '`' + v + '`').join(', ') + ' only)');
    expect(doc).toContain('starter (callable: `<= ' + STARTER_PARAM_CEILINGS.submit_agent.max_turns + '`)');

    for (const mutatingOp of ['remember', 'forget', 'correct']) {
      const idx = doc.indexOf('## `' + mutatingOp + '`');
      const slice = doc.slice(idx, idx + 300);
      expect(slice).toContain('**Hints:** mutating');
    }

    expect(doc).toContain('agent.search_snippet_chars');
    expect(doc).toContain('search.return_unit');
    expect(doc).toContain('search.expansion');
    expect(doc).toContain('auto_links.mention_links');

    expect(doc).toContain('| `verbs` | ' + VERB_NAMES.length + ' |');
    expect(doc).toContain('| `core` | ' + CORE_OPS.size + ' |');
    expect(doc).toContain('| `starter` | ' + STARTER_OPS.size + ' |');
    expect(doc).toContain('| `full` | ' + nonLocalOps.length + ' |');
    for (const packName of TOOL_PACK_NAMES) {
      expect(doc).toContain('| `' + packName + '` | ' + TOOL_PACKS[packName].ops.size + ' |');
    }
  });

  test('docs/INSTALL.md and docs/README.md stay synced with live MCP surface counts', () => {
    const installDoc = readFileSync(join(REPO_ROOT, 'docs/INSTALL.md'), 'utf8');
    const readmeDoc = readFileSync(join(REPO_ROOT, 'docs/README.md'), 'utf8');

    expect(installDoc).toContain(STARTER_OPS.size + '-tool starter');
    expect(installDoc).toContain(CORE_OPS.size + ' pure memory tools');
    expect(installDoc).toContain('core = ' + CORE_OPS.size + ' tools');
    expect(installDoc).toContain(VERB_NAMES.length + ' memory verbs');
    for (const packName of TOOL_PACK_NAMES) {
      expect(installDoc).toContain('`' + packName + '`');
    }
    expect(readmeDoc).toContain(STARTER_OPS.size + '-tool starter surface');
  });

  test('rejects stale tool or parameter keys in curated notes', () => {
    expect(() =>
      renderToolReferenceMarkdown(OPERATION_MANIFEST, {
        nonexistent_tool: { description: 'stale' },
      }),
    ).toThrow(/Stale tool "nonexistent_tool"/);

    expect(() =>
      renderToolReferenceMarkdown(OPERATION_MANIFEST, {
        search: { params: { nonexistent_param: 'stale' } },
      }),
    ).toThrow(/Stale parameter "search.nonexistent_param"/);
  });

  test('formats enum, anyOf, array, and object parameter types cleanly in rendered output', () => {
    const synthetic: OperationMeta = {
      name: 'recall',
      description: 'Synthetic test op.',
      scope: 'read',
      area: 'memory-verbs',
      outputRedaction: 'no_stored_text',
      params: {
        mode: { type: 'string', enum: ['a', 'b'], description: 'Mode.' },
        items: { type: 'array', items: { type: 'string' }, description: 'List.' },
        union: { type: 'string', anyOf: [{ type: 'string' }, { type: 'number' }], description: 'Union.' },
        obj: {
          type: 'object',
          properties: { x: { type: 'number', description: '' }, y: { type: 'string', description: '' } },
          description: 'Object.',
        },
      },
    };
    const rendered = renderToolReferenceMarkdown([synthetic], {});
    expect(rendered).toContain('| `mode` | string (`a`, `b`) |');
    expect(rendered).toContain('| `items` | string[] |');
    expect(rendered).toContain('| `union` | string \\| number |');
    expect(rendered).toContain('| `obj` | object { x, y } |');
  });

  test('main rejects unknown flags (exit 2), fails when notes file is missing (exit 1), and checks freshness', () => {
    const dir = makeTmpDir();
    const notes = loadToolReferenceNotes(REPO_ROOT);

    expect(main(['--chek'], dir, OPERATION_MANIFEST, notes)).toBe(2);
    expect(existsSync(join(dir, TOOL_REFERENCE_PATH))).toBe(false);

    expect(main([], dir, OPERATION_MANIFEST)).toBe(1);
    expect(existsSync(join(dir, TOOL_REFERENCE_PATH))).toBe(false);

    expect(main(['--check'], dir, OPERATION_MANIFEST, notes)).toBe(1);
    expect(main([], dir, OPERATION_MANIFEST, notes)).toBe(0);
    expect(main(['--check'], dir, OPERATION_MANIFEST, notes)).toBe(0);

    writeFileSync(join(dir, TOOL_REFERENCE_PATH), '# stale\n');
    expect(main(['--check'], dir, OPERATION_MANIFEST, notes)).toBe(1);
  });
});
