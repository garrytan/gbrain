/**
 * Which tools of a service an agent may use: those the service itself marks as
 * reading. Granola documents which of its tools only read but may send no mark.
 * For its address alone, and only while none of its tools carries the mark, the
 * names from its own help page count instead. There is no setting for it.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

interface Documented {
  /** The service's own page the names are from, and when it was read. */
  page: string;
  readOn: string;
  reads: ReadonlySet<string>;
  /** Refused even with a reading mark: the page says they write, and the service has no permission that only reads. */
  writes: ReadonlySet<string>;
}

export const DOCUMENTED_TOOLS: Readonly<Record<string, Documented>> = {
  'https://mcp.granola.ai/mcp': {
    page: 'https://docs.granola.ai/help-center/sharing/integrations/mcp',
    readOn: '2027-01-02',
    reads: new Set(['search_meetings', 'search_transcripts', 'get_meetings', 'get_meeting_transcript', 'get_meeting_attachment', 'list_meeting_folders', 'list_templates', 'get_agent_brief', 'get_account_info']),
    writes: new Set(['create_folder', 'update_folder', 'add_note_to_folder', 'remove_note_from_folder', 'update_meeting_title', 'update_private_notes', 'update_summary', 'generate_summary',
      'create_meeting_note_from_transcript', 'share_meeting', 'confirm_share_meeting', 'give_feedback', 'switch_workspace', 'sign_out']),
  },
};

const marksReading = (tool: Tool) => tool.annotations?.readOnlyHint === true;
const marksWriting = (tool: Tool) => tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint === true;

/** The entry for the address requests really go to, however the owner wrote it. */
export function documentedFor(url: string): Documented | undefined {
  if (!URL.canParse(url)) return undefined;
  const sent = new URL(url);
  sent.hash = '';
  return Object.hasOwn(DOCUMENTED_TOOLS, sent.href) ? DOCUMENTED_TOOLS[sent.href] : undefined;
}

/**
 * Why an agent may not use `tool`, or null when it only reads. `all` is the
 * service's whole tool list; a name listed twice must pass with every entry,
 * because a call carries only the name.
 */
export function notReading(url: string, all: readonly Tool[], tool: Tool): 'writes' | 'not_listed' | null {
  const documented = documentedFor(url);
  const same = [tool, ...all.filter(t => t.name === tool.name)];
  if (!documented) return same.every(marksReading) ? null : 'writes';
  if (documented.writes.has(tool.name) || same.some(marksWriting)) return 'writes';
  if (all.some(marksReading)) return same.every(marksReading) ? null : 'writes';
  return documented.reads.has(tool.name) ? null : 'not_listed';
}

/** The tools as the owner sees them when choosing. */
export const toolList = (url: string, all: readonly Tool[]) => all.map(t => ({ name: t.name, read_only: notReading(url, all, t) === null }));
