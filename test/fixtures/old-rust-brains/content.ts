/** The synthetic records every store in this folder holds. make.ts writes them; test/recover-rust-brain.test.ts looks for each in the export. */
export const TEXT = 'Zürich 東京 🙂 "quotes" \\ back\nline two';

export const PAGES = [
  { folder: 'pages', source: 'default', slug: 'people/alice-example', type: 'person', title: 'Alice: "Example"', compiled_truth: `Alice body. ${TEXT}`, timeline: '- 2026-01-01: met', frontmatter: { role: 'engineer', nested: { a: [1, 2, { b: null }] } } },
  { folder: 'pages', source: 'default', slug: 'notes/beta', type: 'note', title: 'Beta', compiled_truth: 'Beta text', timeline: '', frontmatter: {} },
  { folder: 'pages', source: 'second', slug: 'notes/beta', type: 'note', title: 'Beta two', compiled_truth: 'Second source beta', timeline: '', frontmatter: {} },
  { folder: 'deleted-pages', source: 'default', slug: 'notes/gone', type: 'note', title: 'Gone', compiled_truth: 'Deleted text', timeline: '', frontmatter: {} },
  { folder: 'owner-only-pages', source: 'secretbox', slug: 'notes/secret', type: 'note', title: 'Secret', compiled_truth: 'Owner text', timeline: '', frontmatter: {} },
  // Owner-only because it was synthesized from an owner-only page, and because the purge of such a page marked it.
  { folder: 'owner-only-pages', source: 'default', slug: 'concepts/derived', type: 'concept', title: 'Derived', compiled_truth: 'Derived from owner text', timeline: '', frontmatter: {} },
  { folder: 'owner-only-pages', source: 'default', slug: 'concepts/marked', type: 'concept', title: 'Marked', compiled_truth: 'Marked when its input was purged', timeline: '', frontmatter: {} },
] as const;

export const SEGMENTED = { slug: 'notes/segmented', title: 'Segmented', truth: ['# One 東京\nfirst\n', '## New two\nreplaced\n'], replaced: '## Two\nold\n', timeline: '- 2026-03-01: seg entry\n' };
export const LINK_CONTEXT = `why ${TEXT}`;
export const TIMELINE = { date: '2026-02-03', source: 'mail', summary: 'Signed the lease', detail: TEXT };
export const RAW_DATA = { k: TEXT, n: 12345678.25, deep: [{ x: null }] };
export const INGEST = { source_type: 'manual', source_ref: 'ref-1', pages_updated: ['notes/beta'], summary: `ingested ${TEXT}` };
export const LOOP = { sourceId: 'default', dedupKey: 'd1', loopType: 'commitment_owed_by_me', counterpartyEmail: 'a@example.com', summary: `Reply to Alice ${TEXT}`, evidence: [{ message_id: 'm1', quote: 'please reply' }], detector: 'manual', confidence: 0.9 };
export const TAKE = { row_num: 1, claim: 'Alice will ship it', kind: 'take', holder: 'self', weight: 0.75, since_date: '2026-01-02' };
export const FILE = { source_id: 'default', page_slug: 'people/alice-example', filename: 'a.pdf', storage_path: 'files/a.pdf', mime_type: 'application/pdf', size_bytes: 3, content_hash: '0'.repeat(64), metadata: { note: TEXT } };
export const JOB = { name: 'sync', queue: 'default', status: 'waiting', priority: 0, data: { note: TEXT }, max_attempts: 3, backoff_type: 'fixed', backoff_delay: 1000, backoff_jitter: 0, on_child_fail: 'fail_parent', remove_on_complete: false, remove_on_fail: false };
