/**
 * #5616 partial page edit. Never import from '../operations.ts' here (cycle).
 */
import type { Operation } from './contract.ts';
import { enforceClientSlugFence, enforceSubagentSlugFence, validatePageSlug } from './context.ts';
import { pageMutationSource, submitPageMutation } from '../persistence/page-mutations.ts';
import { PAGE_MUTATION_PARAMS, REASON_PARAM, REFUSE_LOWERING_PARAM, WRITE_REQUEST_PARAM, WRITE_WAIT_PARAM } from '../persistence/params.ts';
import { EDIT_PAGE_MAX_EDITS, EDIT_PAGE_MAX_EXPECT_MATCHES, parseEditInput, parseEditTarget } from '../persistence/page-edit.ts';
import { rethrowNamingRevisionSource } from './put-page-revision-source.ts';
import { guardUnsourcedPutEarly } from '../persistence/unsourced-put-fork.ts';

const edit_page: Operation = {
  name: 'edit_page',
  idempotent: true,
  outputRedaction: { exempt: "the diff is the caller's own authorized view of the page it just edited (the get_page boundary), secret-redacted when created because the receipt retains it" },
  description: 'Small changes: prefer this over put_page. Pass edits (each old_text matches exactly once, all or none) or section. Section append/prepend needs no expected_revision, just request_id. Stale: revision_conflict.',
  params: {
    slug: { type: 'string', description: 'Page slug.', required: true },
    expected_revision: { type: 'string', description: 'From get_page.' },
    edits: {
      type: 'array',
      description: `1-${EDIT_PAGE_MAX_EDITS} replacements (or use section).`,
      items: {
        type: 'object',
        properties: {
          old_text: { type: 'string', required: true, description: 'Exact text to replace.' },
          new_text: { type: 'string', required: true, description: 'Replacement; empty deletes.' },
          expect_matches: { type: 'integer', fullSurfaceOnly: true, description: `Expected non-overlapping match count (1-${EDIT_PAGE_MAX_EXPECT_MATCHES}, default 1); replaces all if exact.` },
        },
      },
    },
    section: {
      type: 'object',
      description: 'Heading section edit (not with edits).',
      properties: {
        heading: { type: 'string', required: true, description: 'Heading text.' },
        mode: { type: 'string', required: true, enum: ['replace', 'append', 'prepend'], description: 'Edit mode.' },
        content: { type: 'string', required: true, description: 'Markdown body.' },
        occurrence: { type: 'integer', description: '1-based index.' },
        create_if_missing: { type: 'boolean', description: 'Append if missing.' },
      },
    },
    within: {
      type: 'object',
      description: "Match only in this stored-body range: edit_target's byte_start/byte_end from a get_page window read.",
      fullSurfaceOnly: true,
      properties: {
        byte_start: { type: 'number', required: true, description: 'First stored byte.' },
        byte_end: { type: 'number', required: true, description: 'End stored byte (exclusive).' },
      },
    },
    source_id: PAGE_MUTATION_PARAMS.source_id,
    request_id: WRITE_REQUEST_PARAM,
    wait_ms: { ...WRITE_WAIT_PARAM, fullSurfaceOnly: true },
    reason: REASON_PARAM,
    refuse_lowering: REFUSE_LOWERING_PARAM,
  },
  mutating: true,
  scope: 'write',
  area: 'pages',
  cliHints: { name: 'edit', positional: ['slug'] },
  handler: async (ctx, p) => {
    const sourceId = pageMutationSource(ctx, p, 'edit_page');
    parseEditTarget(p);
    if (ctx.dryRun) {
      parseEditInput(p, ctx.remote !== false);
      if (typeof p.slug === 'string') {
        validatePageSlug(p.slug);
        enforceClientSlugFence(ctx, p.slug, 'edit_page');
        enforceSubagentSlugFence(ctx, p.slug, 'edit_page');
      }
      await guardUnsourcedPutEarly(ctx, sourceId, p, 'edit_page');
      return { dry_run: true, action: 'edit_page', slug: p.slug };
    }
    await guardUnsourcedPutEarly(ctx, sourceId, p, 'edit_page');
    return submitPageMutation(ctx, { operation: 'edit_page', params: p, sentText: {}, unsourcedForkGuard: true, includeDanglingLinks: true }).catch(error => rethrowNamingRevisionSource(ctx, sourceId, p, error));
  },
};

export const pageEditOperations: Operation[] = [edit_page];
