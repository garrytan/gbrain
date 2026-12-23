/**
 * Pure unit tests for src/core/persistence/frontmatter-splice.ts (#13043):
 * envelope parsing, targeted top-level YAML splicing, fail-closed guards on
 * complex/ambiguous YAML constructs, CRLF/LF preservation, empty & comment-only
 * frontmatter blocks, and round-trip verification.
 */
import { describe, expect, test } from 'bun:test';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import type { Page } from '../src/core/types.ts';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PUSH_SCAN_MAX_FILE_BYTES } from '../src/core/page-size-policy.ts';
import { FRONTMATTER_HEAD_MAX_BYTES } from '../src/core/page-body/limits.ts';
import { scanMarkdownString } from '../src/core/page-body/body-scan.ts';
import { finalizeMatchedFileTarget, frontmatterDriftWrite, isCanonicalJsonbFileHead, parseFrontmatterEnvelope, preserveMatchedFileFrontmatter, preserveMatchedFileFrontmatterResult, preservePrefixFileFrontmatterResult, preserveStreamedFileFrontmatter, sortJsonbKeys } from '../src/core/persistence/frontmatter-splice.ts';
import { readFileHeadPrefix, StreamedFileContent } from '../src/core/persistence/large-file.ts';
import { addsOnlyPageWrite } from '../src/core/persistence/pending-import.ts';
import { git } from './helpers/git-publication.ts';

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

describe('preserveMatchedFileFrontmatter envelope and YAML splicing', () => {
  test('preserves LF, CRLF, BOM, leading blank lines, ---yaml, and empty frontmatter envelopes', () => {
    const targetA = render('people/a', { title: 'A', type: 'person', compiled_truth: 'Updated.' });
    expect(preserveMatchedFileFrontmatter('---\ntitle: A\n---\n\nOld.\n', targetA, 'people/a'))
      .toBe('---\ntitle: A\n---\n\nUpdated.\n');
    expect(preserveMatchedFileFrontmatter('\uFEFF\r\n---yaml\r\ntitle: A\r\n---\r\n\r\nOld.\r\n', targetA, 'people/a'))
      .toBe('\uFEFF\r\n---yaml\r\ntitle: A\r\n---\r\n\r\nUpdated.\r\n');

    const headingTarget = render('people/a', { title: 'A', type: 'person', compiled_truth: '# A\n\nUpdated.' });
    expect(preserveMatchedFileFrontmatter('---\n---\n\n# A\n\nOld.\n', headingTarget, 'people/a'))
      .toBe('---\n---\n\n# A\n\nUpdated.\n');
    expect(preserveMatchedFileFrontmatter('---\r\n---\r\n\r\n# A\r\n\r\nOld.\r\n', headingTarget, 'people/a'))
      .toBe('---\r\n---\r\n\r\n# A\r\n\r\nUpdated.\r\n');
  });

  test('returns null for bare markdown without frontmatter or horizontal rules', () => {
    const target = render('people/a', { title: 'A', type: 'person', compiled_truth: 'Updated.' });
    expect(preserveMatchedFileFrontmatter('# Heading\n\nBody\n', target, 'people/a')).toBeNull();
    expect(preserveMatchedFileFrontmatter('----\nnot frontmatter\n---\n\nBody\n', target, 'people/a')).toBeNull();
    expect(preserveMatchedFileFrontmatter('--- title ---\nBody\n', target, 'people/a')).toBeNull();
  });

  test('updates, adds, and removes top-level keys while preserving untouched lines, comments, block scalars, 0-indent sequences, and CRLF', () => {
    const before = [
      '---',
      '# header comment',
      'title: Alice Example',
      'type: person',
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
      '---',
      '',
      'Old body.',
      '',
    ].join('\r\n');
    const parsed = parseMarkdown(before, 'people/alice-example');
    const nextFm: Record<string, unknown> = { ...parsed.frontmatter, status: 'active', trust_tier: 'agent_written' };
    delete nextFm.obsolete;
    const target = render('people/alice-example', {
      title: 'Alice Example',
      type: 'person',
      compiled_truth: 'Updated body.',
      frontmatter: nextFm,
    });

    const spliced = preserveMatchedFileFrontmatter(before, target, 'people/alice-example');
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

  test('supports quoted top-level keys and colons inside plain keys when splicing', () => {
    const before = '---\ntitle: Alice Example\ntype: person\n"quoted:key": 1\n\'single\': 2\nns:key: old\nzip: 02134\n---\n\nOld.\n';
    const parsed = parseMarkdown(before, 'people/alice-example');
    const nextFm: Record<string, unknown> = { ...parsed.frontmatter, 'ns:key': 'new' };
    delete nextFm['quoted:key'];
    const target = render('people/alice-example', {
      title: 'Alice Example',
      type: 'person',
      compiled_truth: 'New.',
      frontmatter: nextFm,
    });
    const spliced = preserveMatchedFileFrontmatter(before, target, 'people/alice-example');
    expect(spliced).toBe("---\ntitle: Alice Example\ntype: person\n'single': 2\nns:key: new\nzip: 02134\n---\n\nNew.\n");
  });

  test('splices multi-line flow arrays and fails closed (unspliceable) on frontmatter edits to flow mappings, merge keys, anchors on edited spans, and duplicate edited keys', () => {
    const bodyOnly = (before: string) => {
      const parsed = parseMarkdown(before, 'people/alice-example');
      return render('people/alice-example', { title: parsed.title, type: parsed.type, compiled_truth: 'Updated.', frontmatter: parsed.frontmatter }, parsed.tags);
    };
    const withStatus = (before: string, status: string) => {
      const parsed = parseMarkdown(before, 'people/alice-example');
      return render('people/alice-example', { title: parsed.title, type: parsed.type, compiled_truth: 'Updated.', frontmatter: { ...parsed.frontmatter, status } }, parsed.tags);
    };

    // Top-level flow mapping: body-only preserves verbatim; edited frontmatter fails closed
    const flow = '---\n{ title: Alice Example, type: person, status: draft }\n---\n\nOld.\n';
    expect(preserveMatchedFileFrontmatter(flow, bodyOnly(flow), 'people/alice-example')).toBe('---\n{ title: Alice Example, type: person, status: draft }\n---\n\nUpdated.\n');
    expect(preserveMatchedFileFrontmatter(flow, withStatus(flow, 'active'), 'people/alice-example')).toBeNull();

    // YAML directive fails closed on edit
    const directive = '---\n%YAML 1.2\n---\ntitle: Alice Example\ntype: person\nstatus: draft\n---\n\nOld.\n';
    expect(preserveMatchedFileFrontmatter(directive, render('people/alice-example', { title: 'Alice Example', type: 'person', compiled_truth: 'Updated.', frontmatter: { status: 'active' } }), 'people/alice-example')).toBeNull();

    // Merge key << fails closed on edit
    const mergeKey = '---\ndefaults: &defaults\n  org: acme\n<<: *defaults\ntitle: Alice Example\ntype: person\nstatus: draft\n---\n\nOld.\n';
    expect(preserveMatchedFileFrontmatter(mergeKey, withStatus(mergeKey, 'active'), 'people/alice-example')).toBeNull();

    // Anchor defined on edited span fails closed
    const anchor = '---\ntitle: Alice Example\ntype: person\nbase: &b\n  x: 1\nref: *b\n---\n\nOld.\n';
    const anchorParsed = parseMarkdown(anchor, 'people/alice-example');
    expect(preserveMatchedFileFrontmatter(anchor, render('people/alice-example', {
      title: 'Alice Example', type: 'person', compiled_truth: 'Updated.', frontmatter: { ...anchorParsed.frontmatter, base: { x: 2 } },
    }), 'people/alice-example')).toBeNull();

    // Multi-line flow array closing at column 0 splices cleanly while preserving untouched comments and raw scalars
    const multilineFlow = '---\ntitle: Alice Example\ntype: person\naliases: [\n  "One",\n  "Two"\n]\n# keep zip comment\nzip: 02134\nstatus: draft\n---\n\nOld.\n';
    const multilineOut = preserveMatchedFileFrontmatter(multilineFlow, withStatus(multilineFlow, 'active'), 'people/alice-example');
    expect(multilineOut).toBe('---\ntitle: Alice Example\ntype: person\naliases: [\n  "One",\n  "Two"\n]\n# keep zip comment\nzip: 02134\nstatus: active\n---\n\nUpdated.\n');

    // Result distinguishes no_frontmatter from unspliceable valid YAML
    expect(preserveMatchedFileFrontmatterResult('# Bare\n\nBody.\n', withStatus(flow, 'active'), 'people/alice-example')).toEqual({ kind: 'no_frontmatter' });
    expect(preserveMatchedFileFrontmatterResult(mergeKey, withStatus(mergeKey, 'active'), 'people/alice-example')).toEqual({ kind: 'unspliceable' });
    expect(preserveMatchedFileFrontmatterResult(flow, withStatus(flow, 'active'), 'people/alice-example')).toEqual({ kind: 'unspliceable' });

    // Duplicate edited key fails closed (yaml rejects duplicate keys or splice fails closed)
    const dupKey = '---\ntitle: Alice Example\ntype: person\nstatus: draft\nstatus: review\n---\n\nOld.\n';
    expect(preserveMatchedFileFrontmatter(dupKey, render('people/alice-example', {
      title: 'Alice Example', type: 'person', compiled_truth: 'Updated.', frontmatter: { status: 'active' },
    }), 'people/alice-example')).toBeNull();
  });

  test('handles long column-0 whitespace lines and backslash-quote runs cleanly in linear time', () => {
    const before = '---\ntitle: Whitespace Test\ntype: note\nnote: "a\nb' + ' '.repeat(50_000) + '\nc"\n---\n\nOld.\n';
    const parsed = parseMarkdown(before, 'notes/ws');
    const target = render('notes/ws', {
      title: 'Whitespace Test',
      type: 'note',
      compiled_truth: 'Updated.',
      frontmatter: { ...parsed.frontmatter, status: 'active' },
    });
    const t0 = performance.now();
    const out = preserveMatchedFileFrontmatter(before, target, 'notes/ws');
    expect(performance.now() - t0).toBeLessThan(500);
    expect(out).not.toBeNull();
    expect(out).toContain('status: active\n');
    expect(out).toContain('b' + ' '.repeat(50_000) + '\nc"\n');

    // Pathological backslash-quote plain scalar on an edited key must stay linear in hasYamlAnchor
    const quoteStress = `---\ntitle: Quote Stress\ntype: note\nsummary: ${'\\"'.repeat(5_000)}\nzip: 02134\n---\n\nOld.\n`;
    const targetQuote = render('notes/quote', {
      title: 'Quote Stress',
      type: 'note',
      compiled_truth: 'Updated.',
      frontmatter: { summary: 'clean', zip: 2134 },
    });
    const t1 = performance.now();
    const outQuote = preserveMatchedFileFrontmatter(quoteStress, targetQuote, 'notes/quote');
    expect(performance.now() - t1).toBeLessThan(500);
    expect(outQuote).toContain('summary: clean\n');
    expect(outQuote).toContain('zip: 02134\n');
  });

  test('preserves trailing indented comments when editing or removing a key while stripping literal hashes inside block scalars', () => {
    const before = [
      '---',
      'title: Comment Test',
      'type: note',
      'status: draft',
      '  # preserve this zip as entered',
      'zip: 02134',
      '---',
      '',
      'Old.',
      '',
    ].join('\n');
    const edited = render('notes/comment', {
      title: 'Comment Test',
      type: 'note',
      compiled_truth: 'New.',
      frontmatter: { status: 'final', zip: 2134 },
    });
    const outEdit = preserveMatchedFileFrontmatter(before, edited, 'notes/comment');
    expect(outEdit).toContain('status: final\n  # preserve this zip as entered\nzip: 02134\n');

    const removed = render('notes/comment', {
      title: 'Comment Test',
      type: 'note',
      compiled_truth: 'New.',
      frontmatter: { zip: 2134 },
    });
    const outRemove = preserveMatchedFileFrontmatter(before, removed, 'notes/comment');
    expect(outRemove).not.toContain('status:');
    expect(outRemove).toContain('  # preserve this zip as entered\nzip: 02134\n');

    const blockDoc = [
      '---',
      'title: Block Test',
      'type: note',
      'desc: |',
      '  line one',
      '  # literal hash inside block scalar',
      ' # outer comment after block scalar',
      'zip: 02134',
      '---',
      '',
      'Old.',
      '',
    ].join('\n');
    const blockEdited = render('notes/block', {
      title: 'Block Test',
      type: 'note',
      compiled_truth: 'New.',
      frontmatter: { desc: 'short', zip: 2134 },
    });
    const outBlock = preserveMatchedFileFrontmatter(blockDoc, blockEdited, 'notes/block');
    expect(outBlock).not.toContain('# literal hash inside block scalar');
    expect(outBlock).toContain('desc: short\n # outer comment after block scalar\nzip: 02134\n');
  });

  test('normalizes incoming CRLF body down to LF when existing frontmatter envelope is LF (including identical-head fast path)', () => {
    const before = '---\ntype: note\ntitle: LF Page\n---\n\nOld line.\n';
    const incomingSameHead = '---\ntype: note\ntitle: LF Page\n---\n\nNew line.\r\nOther line.\r\n';
    const outSame = preserveMatchedFileFrontmatter(before, incomingSameHead, 'notes/lf');
    expect(outSame).toBe('---\ntype: note\ntitle: LF Page\n---\n\nNew line.\nOther line.\n');
    expect(outSame).not.toContain('\r');

    const beforeComment = '---\n# keep\ntype: note\ntitle: LF Page\n---\n\nOld line.\n';
    const outComment = preserveMatchedFileFrontmatter(beforeComment, incomingSameHead, 'notes/lf');
    expect(outComment).toBe('---\n# keep\ntype: note\ntitle: LF Page\n---\n\nNew line.\nOther line.\n');
  });

  test('preserves raw YAML on schema-pack retyped pages (legacy_type), ---json with DB-only safety keys, and last-tag removal', () => {
    // Retyped page: file has type: writing while stored has type: essay + legacy_type: writing
    const retypedBefore = '---\n# keep retype comment\ntitle: Essay Title\ntype: writing\nzip: 02134\n---\n\nOld.\n';
    const retypedStored: Pick<Page, 'type' | 'frontmatter'> = {
      type: 'essay',
      frontmatter: { zip: 2134, legacy_type: 'writing' },
    };
    const retypedTarget = render('notes/essay', {
      type: 'essay',
      title: 'Essay Title',
      compiled_truth: 'Updated body.',
      frontmatter: retypedStored.frontmatter,
    });
    const retypedOut = preserveMatchedFileFrontmatter(retypedBefore, retypedTarget, 'notes/essay', undefined, retypedStored);
    expect(retypedOut).toBe('---\n# keep retype comment\ntitle: Essay Title\ntype: writing\nzip: 02134\n---\n\nUpdated body.\n');

    // ---json with DB-only RECONCILE_SAFETY_KEYS preserves ---json verbatim on body-only writes
    const jsonBefore = '---json\n{"title": "Test", "type": "note", "zip": "02134"}\n---\n\nOld.\n';
    const jsonStored: Pick<Page, 'type' | 'frontmatter'> = {
      type: 'note',
      frontmatter: { zip: '02134', embed_skip: { reason: 'oversized' } },
    };
    const jsonTarget = render('notes/test', {
      type: 'note',
      title: 'Test',
      compiled_truth: 'Updated.',
      frontmatter: jsonStored.frontmatter,
    });
    expect(preserveMatchedFileFrontmatter(jsonBefore, jsonTarget, 'notes/test', undefined, jsonStored))
      .toBe('---json\n{"title": "Test", "type": "note", "zip": "02134"}\n---\n\nUpdated.\n');

    // Removing the last tag deletes tags key while keeping comments & raw values
    const lastTagBefore = '---\n# keep tag comment\ntitle: Alice Example\ntype: person\nzip: 02134\ntags: [only]\n---\n\nOld.\n';
    const noTagTarget = render('people/alice-example', {
      title: 'Alice Example',
      type: 'person',
      compiled_truth: 'Updated.',
      frontmatter: { zip: 2134 },
    }, []);
    expect(preserveMatchedFileFrontmatter(lastTagBefore, noTagTarget, 'people/alice-example'))
      .toBe('---\n# keep tag comment\ntitle: Alice Example\ntype: person\nzip: 02134\n---\n\nUpdated.\n');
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

  test('ignores DB-only safety assessments, inferred subtypes, and grandfather stamps without disturbing raw YAML or ---json', () => {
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

    // Schema-pack inferred DB-only subtype aligns via alignWithStored and preserves raw YAML and ---json verbatim (never unspliceable).
    const jsonBefore = '---json\n{"title":"Acme Co","type":"company","zip":"02134"}\n---\n\nOld body.\n';
    const jsonStored: Pick<Page, 'type' | 'frontmatter'> = {
      type: 'company',
      frontmatter: { zip: '02134', subtype: 'client' },
    };
    const jsonTarget = render('companies/acme-co', {
      title: 'Acme Co',
      type: 'company',
      compiled_truth: 'Scrubbed body.',
      frontmatter: jsonStored.frontmatter,
    });
    const jsonRes = preserveMatchedFileFrontmatterResult(jsonBefore, jsonTarget, 'companies/acme-co', undefined, jsonStored);
    expect(jsonRes.kind).toBe('preserved');
    if (jsonRes.kind === 'preserved') {
      expect(jsonRes.content).toBe('---json\n{"title":"Acme Co","type":"company","zip":"02134"}\n---\n\nScrubbed body.\n');
    }

    // Changing subtype explicitly still refuses on ---json.
    const changedSubtypeTarget = render('companies/acme-co', {
      title: 'Acme Co',
      type: 'company',
      compiled_truth: 'Scrubbed body.',
      frontmatter: { zip: '02134', subtype: 'vendor' },
    });
    expect(preserveMatchedFileFrontmatterResult(jsonBefore, changedSubtypeTarget, 'companies/acme-co', undefined, jsonStored).kind).toBe('unspliceable');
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

  test('preserves non-strict YAML readable by parseMarkdown (unquoted colon, bracketed title) across body writes, tag add/remove, and key removal, while failing closed on slug edits or holds', () => {
    const colonDoc = [
      '---',
      '# keep comment',
      'title: Re: budget for Q3',
      'type: note',
      'zip: 02134',
      'version: 1.10',
      'tags: [finance]',
      'extra: drop-me',
      '---',
      '',
      'Old body.',
      '',
    ].join('\n');

    const targetCleared = render('notes/colon', {
      type: 'note',
      title: 'Re: budget for Q3',
      compiled_truth: 'Updated body.',
      frontmatter: { zip: 2134, version: 1.1 },
    }, []);
    const out = preserveMatchedFileFrontmatter(colonDoc, targetCleared, 'notes/colon');
    expect(out).not.toBeNull();
    expect(out).toContain('# keep comment\n');
    expect(out).toContain('title: Re: budget for Q3\n');
    expect(out).toContain('zip: 02134\n');
    expect(out).toContain('version: 1.10\n');
    expect(out).not.toContain('tags:');
    expect(out).not.toContain('extra:');
    expect(parseMarkdown(out!, 'notes/colon').title).toBe('Re: budget for Q3');
    expect(parseMarkdown(out!, 'notes/colon').tags).toEqual([]);

    // Bracketed title (#5988 recovery) with CRLF
    const bracketDoc = [
      '---',
      '# keep bracket comment',
      'title: [Draft] Budget for Q3',
      'type: note',
      'zip: 02134',
      '---',
      '',
      'Old body.',
      '',
    ].join('\r\n');
    const targetBracket = render('notes/bracket', {
      type: 'note',
      title: '[Draft] Budget for Q3',
      compiled_truth: 'New body.',
      frontmatter: { zip: 2134 },
    }, ['q3']);
    const outBracket = preserveMatchedFileFrontmatter(bracketDoc, targetBracket, 'notes/bracket');
    expect(outBracket).not.toBeNull();
    expect(outBracket).toContain('# keep bracket comment\r\n');
    expect(outBracket).toContain('title: [Draft] Budget for Q3\r\n');
    expect(outBracket).toContain('zip: 02134\r\n');
    expect(outBracket).not.toMatch(/(?<!\r)\n/);
    expect(parseMarkdown(outBracket!, 'notes/bracket').tags).toEqual(['q3']);

    // Fail closed when a non-strict block would mutate slug or trigger an import hold (ambiguous protected key).
    const targetWithSlug = render('notes/colon', {
      type: 'note',
      title: 'Re: budget for Q3',
      compiled_truth: 'Updated body.',
      frontmatter: { zip: 2134, version: 1.1, slug: 'notes/colon' },
    }, []);
    expect(preserveMatchedFileFrontmatter(colonDoc, targetWithSlug, 'notes/colon')).toBeNull();

    const hazardous = '---\nvisibility: private: extra\ntitle: Bad\ntype: note\n---\n\nOld.\n';
    const targetHazard = render('notes/bad', { type: 'note', title: 'Bad', compiled_truth: 'New.', frontmatter: {} });
    expect(preserveMatchedFileFrontmatter(hazardous, targetHazard, 'notes/bad')).toBeNull();

    // Changing a >2^53 integer by 1 must update the key instead of being masked by IEEE-754 float rounding.
    const bigDoc = '---\ntitle: IDs\ntype: note\nid_big: 1234567890123456789\n---\n\nBody.\n';
    const bigEdited = render('notes/ids', {
      type: 'note',
      title: 'IDs',
      compiled_truth: 'Body.',
      frontmatter: { id_big: '1234567890123456790' },
    });
    const outBig = preserveMatchedFileFrontmatter(bigDoc, bigEdited, 'notes/ids');
    expect(outBig).not.toBeNull();
    expect(parseMarkdown(outBig!, 'notes/ids').frontmatter.id_big).toBe('1234567890123456790');
  });

  test('preserves import-clean non-strict quoted-prefix titles and merge-key YAML on body-only writes and refuses frontmatter edits as unspliceable (never invalid_before)', () => {
    for (const titleLine of [
      'title: "Attention" is all you need',
      'title: "He said "hi" to me"',
      'title: "unclosed',
    ]) {
      const before = ['---', '# keep comment', titleLine, 'zip: 02134', 'version: 1.10', 'id_big: 1234567890123456789', '---', '', 'Old.', ''].join('\n');
      const parsed = parseMarkdown(before, 'notes/quoted', { validate: true });
      const bodyOnly = render('notes/quoted', {
        title: parsed.title,
        type: parsed.type,
        compiled_truth: 'Updated body.',
        frontmatter: parsed.frontmatter,
      }, parsed.tags);
      const bodyRes = preserveMatchedFileFrontmatterResult(before, bodyOnly, 'notes/quoted');
      expect(bodyRes.kind).toBe('preserved');
      if (bodyRes.kind === 'preserved') {
        expect(bodyRes.content).toContain('# keep comment\n');
        expect(bodyRes.content).toContain(titleLine + '\n');
        expect(bodyRes.content).toContain('zip: 02134\n');
        expect(bodyRes.content).toContain('version: 1.10\n');
        expect(bodyRes.content).toContain('id_big: 1234567890123456789\n');
        expect(bodyRes.content).toContain('Updated body.\n');
      }
      const tagEdit = render('notes/quoted', {
        title: parsed.title,
        type: parsed.type,
        compiled_truth: 'Old.',
        frontmatter: parsed.frontmatter,
      }, ['added']);
      expect(preserveMatchedFileFrontmatterResult(before, tagEdit, 'notes/quoted')).toEqual({ kind: 'unspliceable' });
    }

    // Non-strict YAML combined with merge keys: body-only preserves verbatim; status edit returns unspliceable.
    const mergeNonStrict = [
      '---',
      '# keep me',
      'summary: example: unquoted',
      'defaults: &defaults',
      '  env: prod',
      '<<: *defaults',
      'zip: 02134',
      '---',
      '',
      'Old.',
      '',
    ].join('\n');
    const mp = parseMarkdown(mergeNonStrict, 'notes/merge-ns', { validate: true });
    const mergeBody = render('notes/merge-ns', {
      title: mp.title,
      type: mp.type,
      compiled_truth: 'Updated.',
      frontmatter: mp.frontmatter,
    }, mp.tags);
    const mergeBodyRes = preserveMatchedFileFrontmatterResult(mergeNonStrict, mergeBody, 'notes/merge-ns');
    expect(mergeBodyRes.kind).toBe('preserved');
    if (mergeBodyRes.kind === 'preserved') {
      expect(mergeBodyRes.content).toContain('# keep me\n');
      expect(mergeBodyRes.content).toContain('<<: *defaults\n');
      expect(mergeBodyRes.content).toContain('zip: 02134\n');
    }
    const mergeStatus = render('notes/merge-ns', {
      title: mp.title,
      type: mp.type,
      compiled_truth: 'Old.',
      frontmatter: { ...mp.frontmatter, status: 'active' },
    }, mp.tags);
    expect(preserveMatchedFileFrontmatterResult(mergeNonStrict, mergeStatus, 'notes/merge-ns')).toEqual({ kind: 'unspliceable' });

    // Truly unrecoverable / held broken YAML still returns invalid_before.
    const broken = '---\n: broken: [yaml\n---\n\nOld.\n';
    const cleanTarget = render('notes/broken', { type: 'note', title: 'Broken', compiled_truth: 'Recovered.', frontmatter: {} });
    expect(preserveMatchedFileFrontmatterResult(broken, cleanTarget, 'notes/broken')).toEqual({ kind: 'invalid_before' });
    const unclosedArr = '---\nfoo: [unclosed\n---\n\nOld.\n';
    expect(preserveMatchedFileFrontmatterResult(unclosedArr, cleanTarget, 'notes/broken')).toEqual({ kind: 'invalid_before' });
  });

  test('preserveStreamedFileFrontmatter preserves stored filename title when streamed body appends an H1 to a title-less comment-only page', async () => {
    const before = Buffer.from('---\n# keep reading log comment\n---\n\nInitial body without heading.\n', 'utf8');
    const canonicalHead = render('notes/reading-log', {
      type: 'note',
      title: 'Reading Log',
      compiled_truth: '',
      frontmatter: {},
    }).slice(0, -1);
    const stream = await StreamedFileContent.measure(null as never, async function* () {
      yield canonicalHead;
      yield Buffer.from('Initial body without heading.\n\n```md\n# Not an H1 inside fence\n```\n', 'utf8');
      yield Buffer.from('# Later heading\nAppended notes.\n', 'utf8');
    });
    const res = await preserveStreamedFileFrontmatter(null as never, before, stream, 'notes/reading-log');
    expect(res.kind).toBe('preserved');
    if (res.kind === 'preserved') {
      const parts: Buffer[] = [];
      for await (const chunk of res.content.pieces(null as never)) {
        parts.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
      }
      const out = Buffer.concat(parts).toString('utf8');
      expect(out).toContain('# keep reading log comment\n');
      expect(out).toContain('title: Reading Log\n');
      expect(out).toContain('# Later heading\n');
      expect(parseMarkdown(out, 'notes/reading-log').title).toBe('Reading Log');
    }

    // Fenced # line alone does not trigger unnecessary title insertion.
    const fencedOnly = await StreamedFileContent.measure(null as never, async function* () {
      yield canonicalHead;
      yield Buffer.from('Initial body.\n\n```md\n# Inside fence only\n```\n', 'utf8');
    });
    const fencedRes = await preserveStreamedFileFrontmatter(null as never, before, fencedOnly, 'notes/reading-log');
    expect(fencedRes.kind).toBe('preserved');
    if (fencedRes.kind === 'preserved') {
      expect(fencedRes.preservedHead).toBe('---\n# keep reading log comment\n---\n');
    }

    // Long H1 (>8192 spaces before text AND >4096-char heading text) must still splice explicit title on both stream & prefix paths.
    const longSpacedBody = 'Initial body.\n\n#' + ' '.repeat(8200) + 'Changed\n' + 'x'.repeat(2048) + '\n';
    const longSpacedStream = await StreamedFileContent.measure(null as never, async function* () {
      yield canonicalHead;
      yield Buffer.from(longSpacedBody.slice(0, 4000), 'utf8');
      yield Buffer.from(longSpacedBody.slice(4000), 'utf8');
    });
    const longSpacedRes = await preserveStreamedFileFrontmatter(null as never, before, longSpacedStream, 'notes/reading-log');
    expect(longSpacedRes.kind).toBe('preserved');
    if (longSpacedRes.kind === 'preserved') {
      const parts: Buffer[] = [];
      for await (const chunk of longSpacedRes.content.pieces(null as never)) parts.push(Buffer.from(chunk));
      const out = Buffer.concat(parts).toString('utf8');
      expect(out).toContain('# keep reading log comment\n');
      expect(out).toContain('title: Reading Log\n');
      const scanned = scanMarkdownString(out, 'notes/reading-log');
      expect(scanned.kind).toBe('ok');
      if (scanned.kind === 'ok') expect(scanned.parsed.title).toBe('Reading Log');
    }
    const longSpacedPrefix = preservePrefixFileFrontmatterResult(before, canonicalHead + '\n' + longSpacedBody, 'notes/reading-log');
    expect(longSpacedPrefix.kind).toBe('preserved');
    if (longSpacedPrefix.kind === 'preserved') {
      expect(longSpacedPrefix.content).toContain('title: Reading Log\n');
      expect(parseMarkdown(longSpacedPrefix.content, 'notes/reading-log').title).toBe('Reading Log');
    }
    const hugeH1Body = 'Initial body.\n\n# ' + 'H'.repeat(5000) + '\n';
    const hugeH1Stream = await StreamedFileContent.measure(null as never, async function* () {
      yield canonicalHead;
      yield Buffer.from(hugeH1Body, 'utf8');
    });
    const hugeH1Res = await preserveStreamedFileFrontmatter(null as never, before, hugeH1Stream, 'notes/reading-log');
    expect(hugeH1Res.kind).toBe('preserved');
    if (hugeH1Res.kind === 'preserved') {
      expect(hugeH1Res.preservedHead).toContain('title: Reading Log\n');
    }

    // Double-hash closing H1 (# Reading Log # #) must not be normalized twice (parseMarkdown yields 'Reading Log #', not 'Reading Log').
    const doubleHashBody = 'Initial body.\n\n# Reading Log # #\n';
    const doubleHashStream = await StreamedFileContent.measure(null as never, async function* () {
      yield canonicalHead;
      yield Buffer.from(doubleHashBody, 'utf8');
    });
    const doubleHashRes = await preserveStreamedFileFrontmatter(null as never, before, doubleHashStream, 'notes/reading-log');
    expect(doubleHashRes.kind).toBe('preserved');
    if (doubleHashRes.kind === 'preserved') {
      const parts: Buffer[] = [];
      for await (const chunk of doubleHashRes.content.pieces(null as never)) parts.push(Buffer.from(chunk));
      const out = Buffer.concat(parts).toString('utf8');
      expect(out).toContain('# keep reading log comment\n');
      expect(out).toContain('title: Reading Log\n');
      expect(parseMarkdown(out, 'notes/reading-log').title).toBe('Reading Log');
      const scanned = scanMarkdownString(out, 'notes/reading-log');
      expect(scanned.kind).toBe('ok');
      if (scanned.kind === 'ok') expect(scanned.parsed.title).toBe('Reading Log');
    }
    const doubleHashPrefix = preservePrefixFileFrontmatterResult(before, canonicalHead + '\n' + doubleHashBody, 'notes/reading-log');
    expect(doubleHashPrefix.kind).toBe('preserved');
    if (doubleHashPrefix.kind === 'preserved') {
      expect(doubleHashPrefix.content).toContain('title: Reading Log\n');
      expect(parseMarkdown(doubleHashPrefix.content, 'notes/reading-log').title).toBe('Reading Log');
    }
  });

  test('readFileHeadPrefix returns null only for absent/non-regular/empty files and throws on I/O errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-head-prefix-'));
    try {
      expect(readFileHeadPrefix(join(dir, 'absent.md'))).toBeNull();
      const empty = join(dir, 'empty.md');
      writeFileSync(empty, '');
      expect(readFileHeadPrefix(empty)).toBeNull();
      const target = join(dir, 'target.md');
      writeFileSync(target, '---\ntitle: Target\n---\n');
      const link = join(dir, 'link.md');
      symlinkSync(target, link);
      expect(readFileHeadPrefix(link)).toBeNull();
      // ENAMETOOLONG fails lstatSync even as root; must throw rather than return null.
      expect(() => readFileHeadPrefix(join(dir, 'a'.repeat(5000)))).toThrow();
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        chmodSync(target, 0o000);
        try {
          expect(() => readFileHeadPrefix(target)).toThrow();
        } finally {
          chmodSync(target, 0o600);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('preserveStreamedFileFrontmatter and finalizeMatchedFileTarget support >25 MiB managed segmented streams while optional maxBytes caps unmanaged write-through', async () => {
    const beforeHead = Buffer.from('---\ntype: note\ntitle: Huge Segmented\n# keep huge comment\nzip: 02134\n---\n\nBody.\n', 'utf8');
    const canonicalHead = render('notes/huge-seg', { type: 'note', title: 'Huge Segmented', compiled_truth: '', frontmatter: { zip: 2134 } }, ['added-tag']).slice(0, -1);
    const oneMiB = Buffer.alloc(1024 * 1024, 'a');
    oneMiB[oneMiB.length - 1] = 0x0a;
    const stream27MiB = await StreamedFileContent.measure(null as never, async function* () {
      yield canonicalHead;
      for (let i = 0; i < 27; i++) yield oneMiB;
    });
    expect(stream27MiB.bytes).toBeGreaterThan(PUSH_SCAN_MAX_FILE_BYTES);

    // Managed streamed path (no maxBytes cap) preserves >25 MiB segmented writes cleanly.
    const managedRes = await preserveStreamedFileFrontmatter(null as never, beforeHead, stream27MiB, 'notes/huge-seg');
    expect(managedRes.kind).toBe('preserved');
    if (managedRes.kind === 'preserved') {
      expect(managedRes.content.bytes).toBeGreaterThan(27 * 1024 * 1024);
      expect(managedRes.preservedHead).toContain('# keep huge comment\n');
      expect(managedRes.preservedHead).toContain('zip: 02134\n');
      expect(managedRes.preservedHead).toContain('added-tag');
    }

    // finalizeMatchedFileTarget on a 27 MiB canonical LF head + added tag succeeds without throwing frontmatter_over_push_scan_cap.
    const canonBefore = Buffer.from(render('notes/huge-seg', { type: 'note', title: 'Huge Segmented', compiled_truth: '', frontmatter: { zip: 2134 } }, []), 'utf8');
    const finalized = await finalizeMatchedFileTarget(null as never, {
      matches: true,
      exactContent: false,
      content: stream27MiB,
      before: canonBefore,
      beforeUtf8: null,
      beforeHash: 'deadbeef',
      expectedHeadPin: undefined,
      path: '/tmp/nonexistent/notes/huge-seg.md',
      root: '/tmp/nonexistent',
      slug: 'notes/huge-seg',
      snapshot: { page: { type: 'note', frontmatter: { zip: 2134 } } } as never,
    });
    expect((finalized.content as StreamedFileContent).bytes).toBeGreaterThan(27 * 1024 * 1024);

    // Explicit maxBytes (unmanaged writePageThrough) still enforces the 25 MiB push-scan cap.
    const cappedRes = await preserveStreamedFileFrontmatter(null as never, beforeHead, stream27MiB, 'notes/huge-seg', undefined, undefined, PUSH_SCAN_MAX_FILE_BYTES);
    expect(cappedRes).toEqual({ kind: 'over_push_scan_cap' });
  });

  test('addsOnlyPageWrite streams HEAD blobs without full-blob buffering and fails closed on uncommitted lines', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-adds-only-stream-'));
    try {
      git(repo, 'init', '-b', 'main');
      git(repo, 'config', 'user.email', 'test@example.com');
      git(repo, 'config', 'user.name', 'Test');
      const head = '---\n# keep committed comment\ntype: note\ntitle: Big Blob\nzip: 02134\n---\n';
      const notePath = join(repo, 'big.md');
      // 4 MiB committed body with a >1 MiB single line to verify streaming skip of overlong lines.
      writeFileSync(notePath, head + '\n' + 'x'.repeat(1_500_000) + '\n' + 'body line\n'.repeat(250_000));
      git(repo, 'add', 'big.md');
      git(repo, 'commit', '-m', 'seed big blob');
      const canonical = '---\ntype: note\ntitle: Big Blob\nzip: 2134\ntags:\n  - new-tag\n---\n';
      expect(await addsOnlyPageWrite(repo, notePath, head + 'tags:\n  - new-tag\n', canonical)).toBe(true);
      expect(await addsOnlyPageWrite(repo, notePath, head + '# uncommitted-secret-comment\n', canonical)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('preserveStreamedFileFrontmatter and preservePrefixFileFrontmatterResult enforce FRONTMATTER_HEAD_MAX_BYTES and detect truncated heads', async () => {
    const fixed = '---\ntype: note\ntitle: Big Head\n# \n---\n';
    const nearCapHead = '---\ntype: note\ntitle: Big Head\n# ' + 'a'.repeat(262_132 - Buffer.byteLength(fixed, 'utf8')) + '\n---\n';
    expect(Buffer.byteLength(nearCapHead, 'utf8')).toBe(262_132);
    const canonicalWithTag = render('notes/big-head', { type: 'note', title: 'Big Head', compiled_truth: '', frontmatter: {} }, ['added-tag']).slice(0, -1);
    const streamWithTag = await StreamedFileContent.measure(null as never, async function* () {
      yield canonicalWithTag;
      yield Buffer.from('Body text.\n', 'utf8');
    });
    // Splicing tags onto a 262,132-byte head would exceed 262,144 bytes -> refuse as unspliceable instead of emitting unreadable head.
    const growRes = await preserveStreamedFileFrontmatter(null as never, Buffer.from(nearCapHead + '\nBody text.\n', 'utf8'), streamWithTag, 'notes/big-head');
    expect(growRes).toEqual({ kind: 'unspliceable' });
    const growPrefix = preservePrefixFileFrontmatterResult(Buffer.from(nearCapHead + '\nBody text.\n', 'utf8'), canonicalWithTag + '\nBody text.\n', 'notes/big-head');
    expect(growPrefix).toEqual({ kind: 'unspliceable' });

    // A prior head that does not close within FRONTMATTER_HEAD_MAX_BYTES returns unspliceable (never unchanged/no_frontmatter).
    const unboundedPrefix = Buffer.from('---\ntype: note\ntitle: Big Head\n# ' + 'b'.repeat(FRONTMATTER_HEAD_MAX_BYTES), 'utf8').subarray(0, FRONTMATTER_HEAD_MAX_BYTES);
    expect(await preserveStreamedFileFrontmatter(null as never, unboundedPrefix, streamWithTag, 'notes/big-head')).toEqual({ kind: 'unspliceable' });
    expect(preservePrefixFileFrontmatterResult(unboundedPrefix, canonicalWithTag + '\nBody text.\n', 'notes/big-head')).toEqual({ kind: 'unspliceable' });
  });

  test('isCanonicalJsonbFileHead returns true only for exact LF JSONB-ordered canonical frontmatter', () => {
    const canonical = Buffer.from(
      '---\ntype: person\ntitle: Twin Example\ntrust_tier: agent_written\ningested_at: \'2026-12-23T00:00:00.000Z\'\nsource_kind: put_page\ningested_via: put_page\n---\n\n# Twin Example\n',
      'utf8',
    );
    expect(isCanonicalJsonbFileHead(canonical, 'people/twin-example')).toBe(true);

    // Comments, CRLF, leading-zero formatting, custom quoting, custom key order, omitted type/title, BOM, non-strict YAML all return false.
    const nonCanonical = [
      '---\n# keep comment\ntype: person\ntitle: Twin Example\n---\n\n# Twin Example\n',
      '---\r\ntype: person\r\ntitle: Twin Example\r\n---\r\n\r\n# Twin Example\r\n',
      '---\ntype: person\ntitle: Twin Example\nzip: 00742\n---\n\n# Twin Example\n',
      '---\ntype: person\ntitle: "Twin Example"\n---\n\n# Twin Example\n',
      '---\ntype: person\ntitle: Twin Example\nz_key: 1\na_key: 2\n---\n\n# Twin Example\n',
      '---\ntitle: Twin Example\n---\n\n# Twin Example\n',
      '---\ntype: person\n---\n\n# Twin Example\n',
      '\uFEFF---\ntype: person\ntitle: Twin Example\n---\n\n# Twin Example\n',
      '---\ntype: person\ntitle: A: B\n---\n\n# Twin Example\n',
      '---\n---\n\n# Twin Example\n',
      '---\ntype: person\ntitle: Twin Example\nratio: .nan\n---\n\n# Twin Example\n',
      '---\ntype: person\ntitle: Twin Example\nwhen: 2026-01-01T00:00:00.000Z\n---\n\n# Twin Example\n',
      '---\ntype: person\ntitle: Twin Example\nzero: -0\n---\n\n# Twin Example\n',
    ];
    for (const sample of nonCanonical) {
      expect(isCanonicalJsonbFileHead(Buffer.from(sample, 'utf8'), 'people/twin-example')).toBe(false);
    }

    // sortJsonbKeys breaks equal-byte-length ties by UTF-8 byte order (ee808061 < f0908080), not UTF-16 order.
    const kUcs = Buffer.from('ee808061', 'hex').toString('utf8');
    const kSupp = Buffer.from('f0908080', 'hex').toString('utf8');
    const ordered = Object.keys(sortJsonbKeys({ [kSupp]: 2, [kUcs]: 1 }));
    expect(ordered).toEqual([kUcs, kSupp]);
  });

  test('parseFrontmatterEnvelope and streamed/prefix splicers preserve leading newline+BOM and Unicode blank lines lifted by parseMarkdown', async () => {
    const cases = [
      { label: 'newline+BOM', prefix: '\n\uFEFF' },
      { label: 'newline+NBSP', prefix: '\n\u00a0\n' },
      { label: 'newline+NBSP+BOM', prefix: '\n\u00a0\n\uFEFF' },
    ];
    for (const c of cases) {
      const before = c.prefix + '---\n# keep ' + c.label + '\ntype: note\ntitle: Prefix Case\nzip: 02134\n---\n\nOriginal body.\n';
      const env = parseFrontmatterEnvelope(before);
      expect(env).not.toBeNull();
      expect(env?.head.startsWith(c.prefix + '---\n')).toBe(true);

      const target = render('notes/prefix-case', { type: 'note', title: 'Prefix Case', compiled_truth: 'Original body.\n\nAppended.', frontmatter: { zip: 2134 } }, []);
      const inlineRes = preserveMatchedFileFrontmatterResult(before, target, 'notes/prefix-case');
      expect(inlineRes.kind).toBe('preserved');
      if (inlineRes.kind === 'preserved') {
        expect(inlineRes.content.startsWith(c.prefix + '---\n# keep ' + c.label + '\n')).toBe(true);
        expect(inlineRes.content).toContain('zip: 02134\n');
        expect(parseMarkdown(inlineRes.content, 'notes/prefix-case').title).toBe('Prefix Case');
        const scanned = scanMarkdownString(inlineRes.content, 'notes/prefix-case');
        expect(scanned.kind).toBe('ok');
      }

      const streamHead = render('notes/prefix-case', { type: 'note', title: 'Prefix Case', compiled_truth: '', frontmatter: { zip: 2134 } }, []).slice(0, -1);
      const stream = await StreamedFileContent.measure(null as never, async function* () {
        yield streamHead;
        yield Buffer.from('Original body.\n\nAppended.\n', 'utf8');
      });
      const streamedRes = await preserveStreamedFileFrontmatter(null as never, Buffer.from(before, 'utf8'), stream, 'notes/prefix-case');
      expect(streamedRes.kind).toBe('preserved');
      if (streamedRes.kind === 'preserved') {
        expect(streamedRes.preservedHead.startsWith(c.prefix + '---\n# keep ' + c.label + '\n')).toBe(true);
        expect(streamedRes.preservedHead).toContain('zip: 02134\n');
      }
    }

    // 256 KiB+ truncated heads with leading newline+BOM or Unicode blank lines fail closed as unspliceable.
    const truncBom = Buffer.from('\n\uFEFF---\n' + 'k: v\n'.repeat(60_000) + '---\n\nBody.\n', 'utf8');
    const truncNbsp = Buffer.from('\n' + '\u00a0\n'.repeat(100_000) + '---\ntitle: Late\n---\n\nBody.\n', 'utf8');
    const targetHead = render('notes/trunc-lead', { type: 'note', title: 'Late', compiled_truth: '' }, []).slice(0, -1);
    const dummyStream = await StreamedFileContent.measure(null as never, async function* () {
      yield targetHead;
      yield Buffer.from('Body.\n', 'utf8');
    });
    expect((await preserveStreamedFileFrontmatter(null as never, truncBom, dummyStream, 'notes/trunc-lead')).kind).toBe('unspliceable');
    expect((await preserveStreamedFileFrontmatter(null as never, truncNbsp, dummyStream, 'notes/trunc-lead')).kind).toBe('unspliceable');
    expect(preservePrefixFileFrontmatterResult(truncBom, targetHead + '\nBody.\n', 'notes/trunc-lead').kind).toBe('unspliceable');
    expect(preservePrefixFileFrontmatterResult(truncNbsp, targetHead + '\nBody.\n', 'notes/trunc-lead').kind).toBe('unspliceable');
  });

  test('BodyScanner-backed implicit title check matches parseMarkdown on whitespace-only H1 and immediate empty embedded fence', async () => {
    const beforeWsH1 = Buffer.from('---\n# keep comment\n---\n\n# Original\n\nInitial.\n', 'utf8');
    const before = Buffer.from('---\n# keep comment\n---\n\nInitial.\n', 'utf8');

    // 1. Whitespace-only H1 line (#  ) stops parseMarkdown/BodyScanner before # Original, so title falls back to filename unless spliced.
    const wsH1Head = render('notes/ws-h1', { type: 'concept', title: 'Original', compiled_truth: '' }, []).slice(0, -1);
    const wsH1Body = '#  \n# Original\n\nBody.\n';
    const wsH1Stream = await StreamedFileContent.measure(null as never, async function* () {
      yield wsH1Head;
      yield Buffer.from(wsH1Body, 'utf8');
    });
    const wsH1StreamRes = await preserveStreamedFileFrontmatter(null as never, beforeWsH1, wsH1Stream, 'notes/ws-h1');
    expect(wsH1StreamRes.kind).toBe('preserved');
    if (wsH1StreamRes.kind === 'preserved') {
      const parts: Buffer[] = [];
      for await (const c of wsH1StreamRes.content.pieces(null as never)) parts.push(Buffer.from(c));
      const out = Buffer.concat(parts).toString('utf8');
      expect(out).toContain('# keep comment\n');
      expect(out).toContain('title: Original\n');
      expect(parseMarkdown(out, 'notes/ws-h1').title).toBe('Original');
      const scanned = scanMarkdownString(out, 'notes/ws-h1');
      expect(scanned.kind).toBe('ok');
      if (scanned.kind === 'ok') expect(scanned.parsed.title).toBe('Original');
    }
    const wsH1PrefixRes = preservePrefixFileFrontmatterResult(beforeWsH1, wsH1Head + '\n' + wsH1Body, 'notes/ws-h1');
    expect(wsH1PrefixRes.kind).toBe('preserved');
    if (wsH1PrefixRes.kind === 'preserved') {
      expect(wsH1PrefixRes.content).toContain('title: Original\n');
      expect(parseMarkdown(wsH1PrefixRes.content, 'notes/ws-h1').title).toBe('Original');
    }

    // 2. Immediate double --- (---\n---\ntitle: Unrelated\n...\n---): BodyScanner requires index >= opener + 2 to close,
    // so appending --- closes the embedded block and captures 'Unrelated' unless explicit title is spliced.
    const embHead = render('notes/emb-empty', { type: 'concept', title: 'Emb Empty', compiled_truth: '' }, []).slice(0, -1);
    const embBody = '---\n---\ntitle: Unrelated\n' + 'pad\n'.repeat(200) + '---\n';
    const embStream = await StreamedFileContent.measure(null as never, async function* () {
      yield embHead;
      yield Buffer.from(embBody, 'utf8');
    });
    const embStreamRes = await preserveStreamedFileFrontmatter(null as never, before, embStream, 'notes/emb-empty');
    expect(embStreamRes.kind).toBe('preserved');
    if (embStreamRes.kind === 'preserved') {
      const parts: Buffer[] = [];
      for await (const c of embStreamRes.content.pieces(null as never)) parts.push(Buffer.from(c));
      const out = Buffer.concat(parts).toString('utf8');
      expect(out).toContain('# keep comment\n');
      expect(out).toContain('title: Emb Empty\n');
      expect(parseMarkdown(out, 'notes/emb-empty').title).toBe('Emb Empty');
      const scanned = scanMarkdownString(out, 'notes/emb-empty');
      expect(scanned.kind).toBe('ok');
      if (scanned.kind === 'ok') expect(scanned.parsed.title).toBe('Emb Empty');
    }
    const embPrefixRes = preservePrefixFileFrontmatterResult(before, embHead + '\n' + embBody, 'notes/emb-empty');
    expect(embPrefixRes.kind).toBe('preserved');
    if (embPrefixRes.kind === 'preserved') {
      expect(embPrefixRes.content).toContain('title: Emb Empty\n');
      expect(parseMarkdown(embPrefixRes.content, 'notes/emb-empty').title).toBe('Emb Empty');
    }
  });

  test('scanTopLevelSpans handles 80k-space nested line in linear time without regex backtracking', () => {
    const before = '---\ntype: note\ntitle: Backtrack\n# keep comment\nouter:\n' + ' '.repeat(80_000) + 'nested_val\nzip: 02134\n---\n\nBody.\n';
    const target = render('notes/backtrack', { type: 'note', title: 'Backtrack', compiled_truth: 'Updated.', frontmatter: { outer: 'nested_val', zip: 2134 } }, ['tagged']);
    const t0 = performance.now();
    const res = preserveMatchedFileFrontmatterResult(before, target, 'notes/backtrack');
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1000);
    expect(res.kind).toBe('preserved');
    if (res.kind === 'preserved') {
      expect(res.content).toContain('# keep comment\n');
      expect(res.content).toContain('zip: 02134\n');
      expect(res.content).toContain('tagged');
    }
  });

  test('EOF closing fence without trailing newline counts the joined EOL against FRONTMATTER_HEAD_MAX_BYTES', async () => {
    // 262,129-byte head ending in '---' at EOF (no trailing newline): adding tags: [beta] (+15 bytes) + joined '\n' (+1 byte) = 262,145 > 262,144.
    const prefix = '---\ntype: note\ntitle: Boundary EOF\n';
    const close = '---';
    const fixed = prefix.length + close.length;
    const padLen = FRONTMATTER_HEAD_MAX_BYTES - 15 - fixed; // 262,129 total head bytes
    const linePrefix = 'pad: ';
    const padLine = linePrefix + 'x'.repeat(padLen - linePrefix.length - 1) + '\n';
    const before = prefix + padLine + close;
    expect(Buffer.byteLength(before, 'utf8')).toBe(FRONTMATTER_HEAD_MAX_BYTES - 15);
    expect(scanMarkdownString(before, 'notes/boundary-eof').kind).toBe('ok');

    const target = render('notes/boundary-eof', {
      type: 'note',
      title: 'Boundary EOF',
      compiled_truth: 'Line.\n'.repeat(10),
      frontmatter: { pad: 'x'.repeat(padLen - linePrefix.length - 1) },
    }, ['beta']);
    const res = preserveMatchedFileFrontmatterResult(before, target, 'notes/boundary-eof');
    expect(res.kind).toBe('unspliceable');
  });

  test('DB-only grandfather stamp validate: false preserves ---json and merge-key files on body-only writes while normal YAML still splices it', () => {
    const jsonBefore = '---json\n{"title":"JSON GF","type":"note","zip":"02134"}\n---\n\nOld body.\n';
    const jsonStored = { type: 'note', frontmatter: { zip: '02134', validate: false } } as Pick<Page, 'type' | 'frontmatter'>;
    const jsonTarget = render('notes/json-gf', { type: 'note', title: 'JSON GF', compiled_truth: 'New body.', frontmatter: { zip: '02134', validate: false } });
    const jsonRes = preserveMatchedFileFrontmatterResult(jsonBefore, jsonTarget, 'notes/json-gf', undefined, jsonStored);
    expect(jsonRes.kind).toBe('preserved');
    if (jsonRes.kind === 'preserved') {
      expect(jsonRes.content.startsWith('---json\n{"title":"JSON GF","type":"note","zip":"02134"}\n---\n')).toBe(true);
      expect(jsonRes.content).toContain('New body.');
    }

    const mergeBefore = '---\n# keep gf comment\ndefaults: &d\n  env: prod\n<<: *d\ntitle: Merge GF\ntype: note\nzip: 02134\n---\n\nOld body.\n';
    const mergeStored = { type: 'note', frontmatter: { defaults: { env: 'prod' }, env: 'prod', zip: 2134, validate: false } } as Pick<Page, 'type' | 'frontmatter'>;
    const mergeTarget = render('notes/merge-gf', { type: 'note', title: 'Merge GF', compiled_truth: 'New body.', frontmatter: { defaults: { env: 'prod' }, env: 'prod', zip: 2134, validate: false } });
    const mergeRes = preserveMatchedFileFrontmatterResult(mergeBefore, mergeTarget, 'notes/merge-gf', undefined, mergeStored);
    expect(mergeRes.kind).toBe('preserved');
    if (mergeRes.kind === 'preserved') {
      expect(mergeRes.content).toContain('# keep gf comment\n');
      expect(mergeRes.content).toContain('<<: *d\n');
      expect(mergeRes.content).toContain('zip: 02134\n');
      expect(mergeRes.content).toContain('New body.');
    }

    // Normal spliceable YAML still splices validate: false (preserves put-page-write-through.test.ts:357).
    const plainBefore = '---\n# keep\ntitle: Plain GF\ntype: note\nzip: 02134\n---\n\nOld body.\n';
    const plainStored = { type: 'note', frontmatter: { zip: 2134, validate: false } } as Pick<Page, 'type' | 'frontmatter'>;
    const plainTarget = render('notes/plain-gf', { type: 'note', title: 'Plain GF', compiled_truth: 'New body.', frontmatter: { zip: 2134, validate: false } });
    const plainRes = preserveMatchedFileFrontmatterResult(plainBefore, plainTarget, 'notes/plain-gf', undefined, plainStored);
    expect(plainRes.kind).toBe('preserved');
    if (plainRes.kind === 'preserved') {
      expect(plainRes.content).toContain('validate: false');
      expect(plainRes.content).toContain('zip: 02134\n');
    }
  });

  test('frontmatterDriftWrite refuses EOF-fenced head whose joined closeLine exceeds FRONTMATTER_HEAD_MAX_BYTES', async () => {
    const prefix = '---\ntype: note\ntitle: Drift EOF\ncustom_note: local\n';
    const close = '---';
    const fixed = prefix.length + close.length;
    const padLen = FRONTMATTER_HEAD_MAX_BYTES - fixed; // exactly 262,144 bytes before adding joined '\n'
    const linePrefix = 'pad: ';
    const padVal = 'x'.repeat(padLen - linePrefix.length - 1);
    const before = prefix + linePrefix + padVal + '\n' + close;
    expect(Buffer.byteLength(before, 'utf8')).toBe(FRONTMATTER_HEAD_MAX_BYTES);
    expect(scanMarkdownString(before, 'notes/drift-eof').kind).toBe('ok');

    const storedPage = {
      id: 1,
      slug: 'notes/drift-eof',
      source_id: 'default',
      type: 'note',
      title: 'Drift EOF',
      compiled_truth: '',
      timeline: '',
      frontmatter: { custom_note: 'stored', pad: padVal },
      content_hash: '',
      created_at: new Date(),
      updated_at: new Date(),
    } as Page;
    const snapshot = {
      page: storedPage,
      tags: [],
      revision: '1',
      withdrawals: [],
      sourceIncarnation: '1',
    };
    const renderedUpdate = render('notes/drift-eof', {
      type: 'note',
      title: 'Drift EOF',
      compiled_truth: 'Updated body line.\n',
      frontmatter: { custom_note: 'stored', pad: padVal },
    });
    const fakeEngine = { executeRaw: async () => [] } as never;
    const driftRes = await frontmatterDriftWrite(fakeEngine, 'notes/drift-eof', before, snapshot as never, renderedUpdate);
    expect(driftRes).toBeNull();
  });
});
