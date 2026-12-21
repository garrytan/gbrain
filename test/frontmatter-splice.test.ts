/**
 * Pure unit tests for src/core/persistence/frontmatter-splice.ts (#13043):
 * envelope parsing, targeted top-level YAML splicing, fail-closed guards on
 * complex/ambiguous YAML constructs, CRLF/LF preservation, empty & comment-only
 * frontmatter blocks, and round-trip verification.
 */
import { describe, expect, test } from 'bun:test';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import type { Page } from '../src/core/types.ts';
import {
  parseFrontmatterEnvelope,
  preserveMatchedFileFrontmatter,
  spliceYamlBlock,
} from '../src/core/persistence/frontmatter-splice.ts';

const render = (slug: string, overrides: Partial<Page>, tags: string[] = []) =>
  serializePageToMarkdown(
    {
      id: 1,
      slug,
      source_id: 'default',
      type: 'person',
      title: 'Alice Example',
      compiled_truth: 'Updated body.',
      timeline: '',
      frontmatter: {},
      content_hash: '',
      created_at: new Date(),
      updated_at: new Date(),
      ...overrides,
    },
    tags,
  );

describe('parseFrontmatterEnvelope', () => {
  test('parses LF, CRLF, BOM, leading blank lines, ---yaml, and empty frontmatter', () => {
    const lf = parseFrontmatterEnvelope('---\ntitle: A\n---\n\nBody\n');
    expect(lf).toMatchObject({ bom: '', leading: '', language: '', block: 'title: A\n', eol: '\n', body: '\nBody\n' });

    const crlf = parseFrontmatterEnvelope('\uFEFF\r\n---yaml\r\ntitle: A\r\n---\r\nBody\r\n');
    expect(crlf).toMatchObject({ bom: '\uFEFF', leading: '\r\n', language: 'yaml', block: 'title: A\r\n', eol: '\r\n', body: 'Body\r\n' });

    const emptyLf = parseFrontmatterEnvelope('---\n---\nBody\n');
    expect(emptyLf).toMatchObject({ block: '', eol: '\n', body: 'Body\n' });

    const emptyCrlf = parseFrontmatterEnvelope('---\r\n---\r\nBody\r\n');
    expect(emptyCrlf).toMatchObject({ block: '', eol: '\r\n', body: 'Body\r\n' });
  });

  test('returns null for bare markdown without frontmatter or horizontal rules', () => {
    expect(parseFrontmatterEnvelope('# Heading\n\nBody\n')).toBeNull();
    expect(parseFrontmatterEnvelope('----\nnot frontmatter\n---\n')).toBeNull();
    expect(parseFrontmatterEnvelope('--- title ---\nBody\n')).toBeNull();
  });
});

describe('spliceYamlBlock', () => {
  test('updates, adds, and removes top-level keys while preserving untouched lines, comments, and EOL', () => {
    const block = [
      '# header comment',
      'title: Alice Example',
      'zip: 02134 # inline comment',
      '',
      '# contacts (0-indent sequence of objects)',
      'contacts:',
      '- type: phone',
      '  value: "+15550100"',
      '- type: email',
      '  value: alice@example.com',
      'summary: |',
      '  # indented hash is content',
      '  line one',
      '',
      '  line two',
      'status: draft',
      'obsolete: true',
      'id_big: 1234567890123456789',
      '',
    ].join('\r\n');

    const spliced = spliceYamlBlock(
      block,
      { set: { status: 'active', trust_tier: 'agent_written' }, remove: ['obsolete'] },
      '\r\n',
    );
    expect(spliced).not.toBeNull();
    expect(spliced).toContain('# header comment\r\n');
    expect(spliced).toContain('zip: 02134 # inline comment\r\n');
    expect(spliced).toContain('- type: email\r\n  value: alice@example.com\r\n');
    expect(spliced).toContain('  # indented hash is content\r\n  line one\r\n\r\n  line two\r\n');
    expect(spliced).toContain('status: active\r\n');
    expect(spliced).toContain('trust_tier: agent_written\r\n');
    expect(spliced).toContain('id_big: 1234567890123456789\r\n');
    expect(spliced).not.toContain('obsolete');
    expect(spliced).not.toContain('status: draft');
    expect(spliced!.replace(/\r\n/g, '')).not.toContain('\n');
  });

  test('supports quoted top-level keys and colons inside plain keys', () => {
    const block = '"quoted:key": 1\n\'single\': 2\nns:key: old\nzip: 02134\n';
    const spliced = spliceYamlBlock(block, { set: { 'ns:key': 'new' }, remove: ['quoted:key'] }, '\n');
    expect(spliced).toBe("\'single\': 2\nns:key: new\nzip: 02134\n");
  });

  test('fails closed (returns null) on flow mappings, directives, merge keys, anchors on edited spans, and duplicate edited keys', () => {
    // Top-level flow mapping
    expect(spliceYamlBlock('{ a: 1, b: 2 }\n', { set: { b: 3 }, remove: [] }, '\n')).toBeNull();
    // YAML directive
    expect(spliceYamlBlock('%YAML 1.2\n---\na: 1\n', { set: { a: 2 }, remove: [] }, '\n')).toBeNull();
    // Merge key <<
    expect(spliceYamlBlock('<<: *defaults\na: 1\n', { set: { a: 2 }, remove: [] }, '\n')).toBeNull();
    // Anchor defined on edited span
    expect(spliceYamlBlock('base: &b\n  x: 1\nref: *b\n', { set: { base: { x: 2 } }, remove: [] }, '\n')).toBeNull();
    // Duplicate edited key
    expect(spliceYamlBlock('status: draft\nstatus: review\n', { set: { status: 'active' }, remove: [] }, '\n')).toBeNull();
    // Multi-line flow array closing at column 0
    expect(spliceYamlBlock('tags: [\n  alpha,\n  beta\n]\nstatus: draft\n', { set: { status: 'active' }, remove: [] }, '\n')).toBeNull();
    // Untouched no-op edit still succeeds verbatim on any block
    expect(spliceYamlBlock('{ a: 1 }\n', { set: {}, remove: [] }, '\n')).toBe('{ a: 1 }\n');
  });
});

describe('preserveMatchedFileFrontmatter', () => {
  test('preserves raw YAML verbatim on body-only writes including comments, raw scalars, and CRLF', () => {
    const before = [
      '---',
      '# top comment',
      'title: Alice Example',
      'type: person',
      'zip: 02134',
      'version: 1.10',
      'id_big: 1234567890123456789',
      'created: 2026-01-01',
      'label: "quoted"',
      'tags: [zebra, alpha]',
      '---',
      '',
      'Old body.',
      '',
    ].join('\r\n');
    const parsed = parseMarkdown(before, 'people/alice-example');
    const target = render('people/alice-example', {
      title: parsed.title,
      type: parsed.type,
      compiled_truth: 'New body line 1.\nNew body line 2.',
      frontmatter: parsed.frontmatter,
    }, ['alpha', 'zebra']);

    const out = preserveMatchedFileFrontmatter(before, target, 'people/alice-example');
    expect(out).not.toBeNull();
    expect(out).toContain('# top comment\r\n');
    expect(out).toContain('zip: 02134\r\n');
    expect(out).toContain('version: 1.10\r\n');
    expect(out).toContain('id_big: 1234567890123456789\r\n');
    expect(out).toContain('created: 2026-01-01\r\n');
    expect(out).toContain('label: "quoted"\r\n');
    // Tag order in user's file is preserved when tag set did not change
    expect(out).toContain('tags: [zebra, alpha]\r\n');
    expect(out).toContain('New body line 1.\r\nNew body line 2.\r\n');
    expect(out!.replace(/\r\n/g, '')).not.toContain('\n');
  });

  test('preserves comment-only and empty frontmatter blocks when frontmatter is unchanged', () => {
    const commentOnly = '---\n# keep this note\n---\n\n# Alice Example\n\nOld body.\n';
    const target = render('people/alice-example', {
      title: 'Alice Example',
      type: 'person',
      compiled_truth: '# Alice Example\n\nNew body.',
      frontmatter: {},
    });
    const out = preserveMatchedFileFrontmatter(commentOnly, target, 'people/alice-example');
    expect(out).toBe('---\n# keep this note\n---\n\n# Alice Example\n\nNew body.\n');
  });

  test('splices title when an H1 heading is removed from an implicit-title file so round-trip title never drifts', () => {
    const before = '---\n# no title key here\nzip: 02134\n---\n\n# Dr. Alice Example III\n\nOld body.\n';
    const parsed = parseMarkdown(before, 'people/alice-example');
    expect(parsed.title).toBe('Dr. Alice Example III');
    const target = render('people/alice-example', {
      title: 'Dr. Alice Example III',
      type: 'person',
      compiled_truth: 'Body without the heading now.',
      frontmatter: parsed.frontmatter,
    });
    const out = preserveMatchedFileFrontmatter(before, target, 'people/alice-example');
    expect(out).not.toBeNull();
    expect(out).toContain('# no title key here\n');
    expect(out).toContain('zip: 02134\n');
    expect(parseMarkdown(out!, 'people/alice-example').title).toBe('Dr. Alice Example III');
  });

  test('ignores DB-only safety assessments while splicing explicit grandfather stamps without disturbing raw YAML', () => {
    const before = '---\n# keep comment\ntitle: Alice Example\nzip: 02134\n---\n\nOld body.\n';
    const parsed = parseMarkdown(before, 'people/alice-example');
    const storedSafetyOnly: Pick<Page, 'type' | 'frontmatter'> = {
      type: 'person',
      frontmatter: { ...parsed.frontmatter, quarantine: true, embed_skip: true },
    };
    const targetSafetyOnly = render('people/alice-example', {
      title: 'Alice Example',
      type: 'person',
      compiled_truth: 'New body.',
      frontmatter: storedSafetyOnly.frontmatter,
    });
    expect(preserveMatchedFileFrontmatter(before, targetSafetyOnly, 'people/alice-example', undefined, storedSafetyOnly))
      .toBe('---\n# keep comment\ntitle: Alice Example\nzip: 02134\n---\n\nNew body.\n');

    // #6429: when a write renders validate: false onto a grandfathered page, validate: false is spliced in while comments & zip stay verbatim.
    const storedGrandfather: Pick<Page, 'type' | 'frontmatter'> = {
      type: 'person',
      frontmatter: { ...parsed.frontmatter, validate: false },
    };
    const targetGrandfather = render('people/alice-example', {
      title: 'Alice Example',
      type: 'person',
      compiled_truth: 'New body.',
      frontmatter: storedGrandfather.frontmatter,
    });
    expect(preserveMatchedFileFrontmatter(before, targetGrandfather, 'people/alice-example', undefined, storedGrandfather))
      .toBe('---\n# keep comment\ntitle: Alice Example\nzip: 02134\nvalidate: false\n---\n\nNew body.\n');
  });

  test('preserves ---json frontmatter on body-only writes and fails closed on frontmatter changes', () => {
    const before = '---json\n{"title": "Alice Example", "type": "person", "zip": "02134"}\n---\n\nOld body.\n';
    const bodyOnly = render('people/alice-example', {
      title: 'Alice Example',
      type: 'person',
      compiled_truth: 'New body.',
      frontmatter: { zip: '02134' },
    });
    expect(preserveMatchedFileFrontmatter(before, bodyOnly, 'people/alice-example')).toBe(
      '---json\n{"title": "Alice Example", "type": "person", "zip": "02134"}\n---\n\nNew body.\n',
    );
    const fmChanged = render('people/alice-example', {
      title: 'Alice Example',
      type: 'person',
      compiled_truth: 'New body.',
      frontmatter: { zip: '02134', status: 'active' },
    });
    expect(preserveMatchedFileFrontmatter(before, fmChanged, 'people/alice-example')).toBeNull();
  });

  test('removes mismatched non-string YAML slug scalars and fails closed on mismatched ---json slug', () => {
    const yamlBadSlug = '---\n# keep comment\ntitle: Doc\nslug: 123\nzip: 02134\n---\n\nOld body.\n';
    const target = render('notes/doc', {
      type: 'note',
      title: 'Doc',
      compiled_truth: 'New body.',
      frontmatter: { zip: 2134 },
    });
    const out = preserveMatchedFileFrontmatter(yamlBadSlug, target, 'notes/doc');
    expect(out).not.toBeNull();
    expect(out).toContain('# keep comment\n');
    expect(out).toContain('zip: 02134\n');
    expect(out).not.toContain('slug: 123');
    expect(parseMarkdown(out!, 'notes/doc').slug).toBe('notes/doc');

    const jsonBadSlug = '---json\n{"title": "Doc", "type": "note", "slug": 123}\n---\n\nOld body.\n';
    expect(preserveMatchedFileFrontmatter(jsonBadSlug, target, 'notes/doc')).toBeNull();
  });

  test('splices explicit type and safety keys when stored is omitted or pre-write type differs', () => {
    const implicitType = '---\n# keep comment\ntitle: Alice Example\nzip: 02134\n---\n\nOld body.\n';
    const targetCompany = render('people/alice-example', {
      type: 'company',
      title: 'Alice Example',
      compiled_truth: 'New body.',
      frontmatter: { zip: 2134, embed_skip: true },
    });

    // Without stored (writePageThrough): type: company and embed_skip: true are both spliced into raw frontmatter.
    const outNoStored = preserveMatchedFileFrontmatter(implicitType, targetCompany, 'people/alice-example');
    expect(outNoStored).not.toBeNull();
    expect(outNoStored).toContain('# keep comment\n');
    expect(outNoStored).toContain('zip: 02134\n');
    expect(outNoStored).toContain('type: company\n');
    expect(outNoStored).toContain('embed_skip: true\n');
    expect(parseMarkdown(outNoStored!, 'people/alice-example').type).toBe('company');

    // With pre-write stored (type: person): changing to company still splices type: company.
    const outWithPreStored = preserveMatchedFileFrontmatter(implicitType, targetCompany, 'people/alice-example', undefined, {
      type: 'person',
      frontmatter: { zip: 2134 },
    });
    expect(outWithPreStored).not.toBeNull();
    expect(outWithPreStored).toContain('type: company\n');
    expect(parseMarkdown(outWithPreStored!, 'people/alice-example').type).toBe('company');
  });
});
