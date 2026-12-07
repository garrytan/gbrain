/**
 * Parity fixture for a member's writes onto the owner's private page, through `gbrain serve --http`: the key, the pages, one
 * tools/call as the caller sees it, and everything a write could change on or around the private page. Used by
 * member-writes-on-hidden-pages.test.ts and member-writes-hidden-entities.test.ts.
 */
import { expect } from 'bun:test';
import { stopOnMemberKeyRefusal } from './harness.ts';
import { bindKey } from './bound-key.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { callTool } from '../helpers/live-mcp-servers.ts';
import { hashToken } from '../../src/core/utils.ts';

export const HIDDEN = 'people/jo-example';
export const OPEN = 'people/ann-example';
export const MISSING = 'people/nobody-example';
export const KEY = 'tok-hidden-writer';
export const SECRET_TEXT = 'Jo Example private ledger text';

/** A page by slug: the hidden one carries the secret text and the title the entity name Jo Example maps to. */
export const put = (engine: BrainEngine, slug: string, frontmatter: Record<string, unknown> = {}, extra: { text?: string; title?: string } = {}) =>
  engine.putPage(slug, { type: 'person' as never, title: extra.title ?? slug, compiled_truth: extra.text ?? (slug === HIDDEN ? SECRET_TEXT : `About ${slug}.`), timeline: '', frontmatter });

/** An access key bound to a member that is not the owner, on every arm (the owner's key reads private pages). */
export async function memberKey(engine: BrainEngine): Promise<void> {
  await engine.insertAccessToken({
    name: `writer-${KEY}`, token_hash: hashToken(KEY), scopes: ['read', 'write'], permissions: {}, source_grant: 'default',
    source_id: null, federated_read: null, allowed_operations: null, takes_holders: null,
  } as never);
  await bindKey(engine, { token: `writer-${KEY}` }, 'member');
}

/** One tools/call as the caller sees it: the whole reply text (parsed when JSON) and, for a refusal, its public fields. */
export interface Reply { ok: boolean; text: string; body: any; code: string; message: string; suggestion: string }

export async function rawCall(base: string, tool: string, args: Record<string, unknown>): Promise<Reply> {
  const result = await callTool(base, KEY, tool, { ...args, _meta: { hot_memory: 'off' } });
  const text = result.content[0]?.text ?? '';
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* plain text */ }
  if (result.isError) stopOnMemberKeyRefusal(text); // the served front refuses a member's key by design: the case stops here on the served arm
  const refusal = result.isError === true;
  return {
    ok: !refusal, text, body,
    code: refusal ? String(body?.code ?? body?.error?.code ?? body?.error ?? text).slice(0, 120) : '',
    message: refusal ? String(body?.message ?? '') : '', suggestion: refusal ? String(body?.suggestion ?? '') : '',
  };
}

/** A reply with the call's own slugs and generated ids replaced, so two replies about different slugs compare. */
export const normalized = (text: string, slugs: readonly string[]): string =>
  slugs.reduce((t, s) => t.split(s).join('<slug>'), text)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');

/** Everything a write tool could change on or around the hidden page, and the slugs the brain holds. */
export async function held(engine: BrainEngine, slug = HIDDEN): Promise<unknown> {
  const page = await engine.getPage(slug, { includeDeleted: true });
  return {
    page: page && { text: page.compiled_truth, timeline: page.timeline, frontmatter: page.frontmatter, deleted: page.deleted_at ?? null, updated: String(page.updated_at) },
    tags: await engine.getTags(slug),
    links: (await engine.getLinks(slug)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    backlinks: (await engine.getBacklinks(slug)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    openLinks: (await engine.getLinks(OPEN)).map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`),
    raw: await engine.getRawData(slug),
    ontology: await engine.getOntology(slug, { asof: '2031-01-01' }),
    takes: await engine.listTakes({ page_slug: slug } as never),
    timelineEntries: (await engine.getTimeline(slug)).map(t => `${t.date}:${t.summary}`),
    facts: (await engine.listFactsByEntity('default', slug, {})).map(f => f.fact),
    slugs: [...(await engine.getAllSlugs())].sort(),
  };
}

/** The refusal a private page answers with: `page_not_found`, the public "Page not found." wording, the fixed suggestion. */
export const PUBLIC_NOT_FOUND = {
  code: 'page_not_found',
  message: 'Page not found.',
  suggestion: 'This page does not exist or is not visible to this connection, so nothing was written. Do not retry this slug as a create; ask the user whether the page exists and who can read it, or write to a different slug.',
} as const;

export const expectPublicNotFound = (reply: Reply): void => {
  expect({ ok: reply.ok, code: reply.code, message: reply.message, suggestion: reply.suggestion }).toEqual({ ok: false, ...PUBLIC_NOT_FOUND });
};
