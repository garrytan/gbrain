/**
 * `tool_not_listed`: a client such as Claude Code can call only the tools on
 * its list, and a session started with `--advertise` lists fewer than it
 * serves. When gbrain's own guidance in a result (a fix, a next call, a
 * suggestion, a notice) names a served tool that is not listed, one notice says how
 * to load it with `request_tools {tools}`, once per tool and session.
 *
 * Only gbrain's guidance is read. Page text, titles, facts and frontmatter
 * never count, so a saved page that mentions `edit_page` adds nothing.
 */
import { noticeBlock, orderNotices, renderNotice, type Notice, type RenderContext, type RenderedNotice } from '../core/agent-output.ts';
import { mutedNoticeCodes, processNoticeLedger } from '../core/notice-ledger.ts';

/** Leads the host's initialize instructions on a bridge that lists fewer tools than the host does: they are written for the host's own list. */
export const BRIDGE_UNLISTED_LINE = 'Your tool list shows only the everyday tools. When these instructions name a tool that is not in it (search, query or extract_facts, for example), load it first with request_tools {"tools":["<name>"]}.';

interface ResultShape { content: Array<{ type: string; text?: string }>; isError?: boolean; _meta?: Record<string, unknown> }

/** Keys that hold gbrain's next step. */
const STEP_KEYS = ['fix', 'next', 'verify', 'then', 'mcp', 'call', 'actions', 'searchable_fix'] as const;
/** Keys that hold rows gbrain shaped, whose own STEP_KEYS may name a call. */
const ROW_KEYS = ['referenced_by', 'records', 'entities', 'card', 'cards', 'rows', 'results', 'items', 'pages', 'near_duplicates'] as const;
const RATE_LINE = /^Rate (?:after use|this answer after you use it): rate_answer \{/;
const MAX_DEPTH = 8;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Tool names in one gbrain sentence. Quoted text is somebody's title or value; a one-word name counts only as a call. */
function namesInText(text: unknown, known: ReadonlySet<string>, out: Set<string>): void {
  if (typeof text !== 'string') return;
  const own = text.replace(/"([^"]*)"/g, (_, quoted: string) => known.has(quoted) ? ` ${quoted} ` : '""');
  for (const m of own.matchAll(/(?<![\w/:.@-])([a-z][a-z0-9_]*)(?![\w/:-]|\.\w)/g)) {
    const name = m[1]!;
    if (!known.has(name)) continue;
    const called = own[m.index - 1] === '`' || /^ ?\{/.test(own.slice(m.index + name.length));
    if (name.includes('_') || called) out.add(name);
  }
}

function namesInStep(step: unknown, known: ReadonlySet<string>, out: Set<string>, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(step)) { for (const s of step) namesInStep(s, known, out, depth + 1); return; }
  if (!isObject(step)) return;
  if (typeof step.tool === 'string' && isObject(step.arguments)) { if (known.has(step.tool)) out.add(step.tool); return; }
  namesInText(step.why, known, out);
  for (const key of STEP_KEYS) namesInStep(step[key], known, out, depth + 1);
}

function namesInBody(body: unknown, known: ReadonlySet<string>, out: Set<string>, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(body)) { for (const row of body) namesInBody(row, known, out, depth + 1); return; }
  if (!isObject(body)) return;
  for (const key of STEP_KEYS) namesInStep(body[key], known, out, depth + 1);
  for (const key of ROW_KEYS) namesInBody(body[key], known, out, depth + 1);
}

/** The known tools a result's guidance names. */
export function toolsNamedInGuidance(result: ResultShape, known: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  let body: unknown;
  try { body = JSON.parse(result.content[0]?.text ?? ''); } catch { body = undefined; }
  namesInBody(body, known, out);
  if (isObject(body)) {
    for (const text of [body.suggestion, body.hint, body.fallback, body.next, isObject(body.auto_links) ? body.auto_links.hint : undefined, isObject(body.links) ? body.links.why : undefined]) namesInText(text, known, out);
    if (result.isError) namesInText(body.why, known, out);
  }
  const notices = result.isError ? (isObject(body) ? body.notices : undefined) : result._meta?.gbrain_notices;
  if (Array.isArray(notices)) for (const n of notices) namesInStep(n, known, out);
  for (const block of result.content.slice(1)) if (block.text && RATE_LINE.test(block.text)) namesInText(block.text, known, out);
  return out;
}

function notListedNotice(names: string[]): Notice {
  return {
    code: 'tool_not_listed', kind: 'info',
    why: `Not in your tool list: ${names.join(', ')}. To use ${names.length === 1 ? 'it' : 'one'}, first call request_tools {"tools":${JSON.stringify(names)}}.`,
  };
}

/**
 * The per-session step both stdio servers run on every finished result: at most one notice per answer.
 * `known` is every tool name; `unlisted` names the ones this session serves but does not list, read only when
 * the guidance names a known tool, and empty when request_tools is not callable.
 */
export function createUnlistedToolNotice(known: ReadonlySet<string>, unlisted: () => Promise<ReadonlySet<string>>) {
  const told = new Set<string>();
  return async <T extends ResultShape>(called: string, result: T, render: () => RenderContext): Promise<T> => {
    try {
      if (called === 'request_tools') return result;
      const named = [...toolsNamedInGuidance(result, known)].filter(n => n !== called && !told.has(n));
      if (named.length === 0) return result;
      const candidates = await unlisted();
      const names = named.filter(n => candidates.has(n)).sort();
      if (names.length === 0) return result;
      const [notice] = processNoticeLedger().admit([notListedNotice(names)], { transport: 'stdio' }, mutedNoticeCodes('stdio'));
      if (!notice) return result;
      const rendered = renderNotice(notice, render());
      if (result.isError) {
        const { contract_version, ...envelope } = JSON.parse(result.content[0]!.text!) as Json;
        const notices = orderNotices([...((envelope.notices as RenderedNotice[] | undefined) ?? []), rendered]);
        result.content[0] = { ...result.content[0]!, text: JSON.stringify({ ...envelope, notices, contract_version }, null, 2) };
      } else {
        result.content.push({ type: 'text', text: noticeBlock(rendered) });
        result._meta = { ...(result._meta ?? {}), gbrain_notices: [...((result._meta?.gbrain_notices as unknown[] | undefined) ?? []), rendered] };
      }
      for (const n of names) told.add(n);
      return result;
    } catch { return result; }
  };
}
