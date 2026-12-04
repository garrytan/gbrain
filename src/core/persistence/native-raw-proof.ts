import { AsyncLocalStorage } from 'node:async_hooks';
import { digest } from './digest.ts';
import type { NativeRawProof } from './native-raw-baseline.ts';
import type { GitHubItemData } from '../github-source.ts';
export class NativeRawProofError extends Error {}

// The full digest retains original provider truth. A separate, versioned digest
// uses the explicit native API source-content fields below, never Markdown or
// an exclusion heuristic over arbitrary provider metadata.
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new NativeRawProofError('Invalid native provider object.');
  // The runtime boundary above validates the dictionary, individual values stay unknown.
  return value as Record<string, unknown>;
}
function optionalObject(value: unknown): Record<string, unknown> { return value == null ? {} : object(value); }
function array(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new NativeRawProofError('Invalid native provider array.');
  return value;
}
function primaryRecord(value: unknown): Record<string, unknown> {
  const records = array(value).map(object);
  return records.find(record => optionalObject(record.metadata).primary === true) ?? records[0] ?? {};
}
function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  const object = optionalObject(value);
  return Object.fromEntries(names.filter(name => object[name] !== undefined).map(name => [name, object[name]]));
}
const GMAIL_SOURCE_HEADERS = new Set(['from', 'to', 'cc', 'subject']);
function gmailPayloadContent(value: unknown): unknown {
  const payload = object(value);
  const headers = array(payload.headers).flatMap(value => {
    const header = object(value);
    if (typeof header.name !== 'string' || typeof header.value !== 'string') throw new NativeRawProofError('Invalid Gmail source header.');
    const name = header.name.toLowerCase();
    return GMAIL_SOURCE_HEADERS.has(name) ? [{ name, value: header.value }] : [];
  });
  const body = optionalObject(payload.body);
  if (body.data !== undefined && (typeof body.data !== 'string' || !/^[A-Za-z0-9_+/-]*={0,2}$/.test(body.data) ||
      body.data.length % 4 === 1)) throw new NativeRawProofError('Invalid Gmail body encoding.');
  return { ...fields(payload, ['mimeType', 'filename']), headers,
    body: typeof body.data === 'string' ? { data: Buffer.from(body.data, 'base64url').toString('base64') } : {},
    parts: array(payload.parts).map(gmailPayloadContent) };
}
function googleSourceContent(service: string, payload: unknown): unknown {
  const raw = object(payload);
  if (service === 'gmail') {
    if (typeof raw.id !== 'string' || !Array.isArray(raw.messages)) throw new NativeRawProofError('Incomplete full Gmail thread payload.');
    return { id: raw.id, messages: raw.messages.map(message => {
      const data = object(message);
      if (typeof data.id !== 'string' || !data.payload || typeof data.payload !== 'object') throw new NativeRawProofError('Incomplete Gmail message payload.');
      return { ...fields(data, ['id', 'internalDate']), payload: gmailPayloadContent(data.payload) };
    }) };
  }
  if (service === 'calendar') {
    return { ...fields(raw, ['summary', 'description', 'location', 'hangoutLink']),
      start: fields(raw.start, ['date', 'dateTime']), end: fields(raw.end, ['date', 'dateTime']),
      attendees: array(raw.attendees).filter(attendee => typeof object(attendee).email === 'string' && object(attendee).email !== '')
        .map(attendee => fields(attendee, ['email', 'displayName', 'responseStatus'])) };
  }
  // Only the selected contact name/organization and usable email values reach
  // the body. People API source metadata and unused editable fields cannot
  // authorize historical reformatting either.
  if (service !== 'contacts' || typeof raw.resourceName !== 'string') throw new NativeRawProofError('Invalid native contact resource.');
  const name = primaryRecord(raw.names), organization = primaryRecord(raw.organizations);
  const emails = array(raw.emailAddresses).map(address => object(address).value)
    .filter((email): email is string => typeof email === 'string')
    .map(email => email.trim().toLowerCase()).filter(email => email.includes('@'));
  return { name: name.displayName ?? emails[0] ?? null, emails,
    organization: organization.name || null, title: organization.name ? organization.title || null : null };
}
function githubSourceContent(url: string, payload: unknown): unknown {
  const path = new URL(url).pathname;
  if (/\/comments$/.test(path) && Array.isArray(payload)) return payload.map(comment => ({ ...fields(comment, ['body', 'created_at', 'path', 'line']), user: fields(object(comment).user, ['login']) }));
  if (/\/reviews$/.test(path) && Array.isArray(payload)) return payload.map(review => ({ ...fields(review, ['body', 'state', 'submitted_at']), user: fields(object(review).user, ['login']) }));
  if (/\/check-runs$/.test(path)) {
    const runs = Array.isArray(payload) ? payload : object(payload).check_runs;
    return array(runs).map(run => fields(run, ['name', 'status', 'conclusion']));
  }
  if (/\/status$/.test(path)) {
    const statuses = Array.isArray(payload) ? payload : object(payload).statuses;
    return array(statuses).map(status => fields(status, ['state', 'context']));
  }
  if (/\/(issues|pulls)\/\d+$/.test(path)) {
    const raw = object(payload);
    if (typeof raw.number !== 'number' || typeof raw.title !== 'string' || typeof raw.state !== 'string' ||
        !(raw.body === null || typeof raw.body === 'string')) throw new NativeRawProofError('Incomplete native issue/pull payload.');
    return { ...fields(raw, ['number', 'title', 'body', 'state', 'merged', 'html_url']),
      ...(!raw.body ? { labels: array(raw.labels).map(label => object(label).name), assignees: array(raw.assignees).map(assignee => object(assignee).login), milestone: fields(raw.milestone, ['title']) } : {}) };
  }
  if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) {
    const raw = object(payload);
    if (typeof raw.full_name !== 'string' || typeof raw.default_branch !== 'string') throw new NativeRawProofError('Incomplete native repository payload.');
    return fields(raw, ['description', 'default_branch']);
  }
  throw new NativeRawProofError('Provider response is outside the native source-content contract.');
}
export function nativeRawProof(resource: string, payload: unknown, upstreamRevision?: string): NativeRawProof {
  const parts: unknown = JSON.parse(resource);
  if (!Array.isArray(parts) || !parts.every(part => typeof part === 'string' || typeof part === 'number') ||
      typeof parts[1] !== 'string' || typeof parts[2] !== 'string') throw new NativeRawProofError('Invalid native resource identity.');
  const content = parts[0] === 'google' ? googleSourceContent(parts[2], payload)
    : githubSourceContent(`https://api.github.com/repos/${parts[1]}`, payload);
  return { version: 1, resource, rawSha256: digest(payload), contentScheme: 'native-source-content-v1', contentSha256: digest(content), ...(upstreamRevision ? { upstreamRevision } : {}) };
}
/**
 * Connector-sync proof: a provider payload outside the native content contract
 * leaves the import unproven (held under the current-projections policy)
 * instead of failing a read the connector itself tolerates. The baseline
 * runner calls `nativeRawProof` directly and stays strict.
 */
export function optionalNativeRawProof(resource: string, payload: unknown, upstreamRevision?: string): NativeRawProof | undefined {
  try { return nativeRawProof(resource, payload, upstreamRevision); }
  catch (error) { if (error instanceof NativeRawProofError) return undefined; throw error; }
}
interface CapturedReads { digests: Map<string, string>; invalid: boolean }
const reads = new AsyncLocalStorage<CapturedReads>();
// Explicit original-source inputs to body rendering, not rendered Markdown.
// Frontmatter and fetch-route metadata (draft/head SHA/ref, pagination URLs,
// author/updated_at, all-passing check details) cannot authorize an old-body
// rewrite when a newer formatter differs from the frozen historical body.
function githubItemBodyContent(data: GitHubItemData): unknown {
  const detail = data.detail;
  return {
    repo: data.repo, kind: data.kind,
    detail: { number: detail.number, title: detail.title, body: detail.body || '', state: detail.state,
      html_url: detail.html_url, ...(data.kind === 'pr' ? { merged: !!('merged' in detail && detail.merged) } : {}),
      ...(!detail.body ? { labels: detail.labels.map(label => label.name),
        assignees: detail.assignees.map(assignee => assignee.login), milestone: detail.milestone?.title ?? '' } : {}) },
    comments: data.comments.map(comment => ({ body: comment.body, created_at: comment.created_at, user: comment.user?.login ?? 'ghost' })),
    reviews: data.reviews.map(review => ({ body: review.body || '', state: review.state, submitted_at: review.submitted_at || '', user: review.user?.login ?? 'ghost' })),
    reviewComments: data.reviewComments.map(comment => ({ body: comment.body, created_at: comment.created_at,
      user: comment.user?.login ?? 'ghost', path: comment.path, line: comment.line || null })),
    checks: data.checks && data.checks.fail > 0 ? data.checks : null,
  };
}
export function observeNativeRawResponse(url: string, payload: unknown): void {
  const captured = reads.getStore();
  if (!captured) return;
  // Validate the original provider route/payload; one outside the contract leaves the resource unproven.
  try { githubSourceContent(url, payload); }
  catch (error) { if (!(error instanceof NativeRawProofError)) throw error; captured.invalid = true; return; }
  captured.digests.set(url, digest(payload));
}
/** `proof` is null when any original response fell outside the native content contract (or none was read). */
export async function captureNativeRawResponses(resource: string, read: () => Promise<GitHubItemData>): Promise<{ value: GitHubItemData; proof: NativeRawProof | null }> {
  const captured: CapturedReads = { digests: new Map(), invalid: false };
  return reads.run(captured, async () => {
    const value = await read();
    if (captured.invalid || !captured.digests.size) return { value, proof: null };
    const entries = [...captured.digests].sort(([a], [b]) => a.localeCompare(b));
    return { value, proof: { version: 1, resource, contentScheme: 'native-source-content-v1',
      rawSha256: digest(entries),
      contentSha256: digest(githubItemBodyContent(value)) } };
  });
}
export const googleNativeResource = (account: string, service: string, id: string, calendarId?: string) =>
  JSON.stringify(['google', account.toLowerCase(), service, ...(calendarId ? [calendarId] : []), id]);
export const githubNativeResource = (repo: string, kind: string, number?: number) =>
  JSON.stringify(['github', repo.toLowerCase(), kind, ...(number === undefined ? [] : [number])]);
