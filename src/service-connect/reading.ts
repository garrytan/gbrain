/**
 * Which tools of a service an agent may use: those the service itself marks as
 * reading. Two services document which of their tools only read but may send no
 * mark. For them alone, and only while none of their tools carries the mark, the
 * names from their own documentation count instead. There is no setting for it.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

interface Documented {
  /** The service's own page the names are from. */
  page: string;
  readOn: string;
  reads: ReadonlySet<string>;
  /** Refused even with a reading mark: the page says they write. Kept where the service has no permission that only reads. */
  writes?: ReadonlySet<string>;
}

export const DOCUMENTED_TOOLS: Readonly<Record<string, Documented>> = {
  'https://mcp.frontapp.com/mcp': {
    page: 'https://dev.frontapp.com/docs/mcp-server',
    readOn: '2027-01-02',
    reads: new Set(['search_conversations', 'read_conversation', 'read_message', 'get_attachment', 'search_message_templates', 'search_signatures', 'search_objects', 'list_tags',
      'search_contacts', 'read_contact', 'search_accounts', 'read_account', 'get_my_identity', 'list_inboxes', 'list_channels', 'list_teammates', 'list_teams', 'list_statuses', 'list_drafts']),
  },
  'https://mcp.granola.ai/mcp': {
    page: 'https://docs.granola.ai/help-center/sharing/integrations/mcp',
    readOn: '2027-01-02',
    reads: new Set(['search_meetings', 'search_transcripts', 'get_meetings', 'get_meeting_transcript', 'get_meeting_attachment', 'list_meeting_folders', 'list_templates', 'get_agent_brief', 'get_account_info']),
    writes: new Set(['create_folder', 'update_folder', 'add_note_to_folder', 'remove_note_from_folder', 'update_meeting_title', 'update_private_notes', 'update_summary', 'generate_summary',
      'create_meeting_note_from_transcript', 'share_meeting', 'confirm_share_meeting', 'give_feedback', 'switch_workspace', 'sign_out']),
  },
};

const marked = (tool: Tool) => tool.annotations?.readOnlyHint === true;
const writes = (tool: Tool) => tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint === true;

/** Why an agent may not use `tool`, or null when it only reads. `all` is the service's whole tool list. */
export function notReading(url: string, all: readonly Tool[], tool: Tool): 'writes' | 'not_listed' | null {
  const documented = Object.hasOwn(DOCUMENTED_TOOLS, url) ? DOCUMENTED_TOOLS[url] : undefined;
  if (documented?.writes?.has(tool.name)) return 'writes';
  if (!documented || all.some(marked)) return marked(tool) ? null : 'writes';
  if (writes(tool)) return 'writes';
  return documented.reads.has(tool.name) ? null : 'not_listed';
}

/** The tools as the owner sees them when choosing. */
export const toolList = (url: string, all: readonly Tool[]) => all.map(t => ({ name: t.name, read_only: notReading(url, all, t) === null }));
