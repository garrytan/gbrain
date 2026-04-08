import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { apiFetch } from './shared/helpers';
import { useToast, Toast } from './shared/useToast';
import { ItemList, FilterTabs, SidebarSearch, LoadMoreButton } from './shared/ItemList';
import { UserContextPanel } from './shared/UserContextPanel';
import type { SocialConnection, Memory, ScreeningFlag } from './shared/types';
import { useListNavigation } from './shared/useListNavigation';
import { useHashSelection } from './shared/useHashSelection';
import { useIsMobile } from './shared/useIsMobile';
import { useInFlightActions } from './shared/useInFlightActions';
import { MobileOverlay, MobileHeaderBar } from './shared/MobileLayout';
import DeliveryTimeline from './shared/DeliveryTimeline';
import type { DeliveryEvent } from './shared/DeliveryTimeline';
import { scoreBadgeColor } from './shared/SourceClusters';
import type { SearchResult } from './shared/SourceClusters';

// ─── Types ──────────────────────────────────────────────────────

interface UserContext {
  id: number;
  name: string;
  email: string;
  affinity_score: number | null;
  admin_summary: string | null;
  membership_status: string | null;
  social_connections: SocialConnection[];
  memories: Memory[];
  location?: string | null;
  applied_at?: string | null;
  approved_at?: string | null;
  lifetime?: boolean;
  recommendation?: string | null;
  affinity_reasoning?: string | null;
  flags?: ScreeningFlag[] | null;
  essays?: Record<string, string | null> | null;
}

interface EmailAttachment {
  id: number;
  filename: string;
  content_type: string;
  byte_size: number | null;
  url: string | null;
  large_url: string | null;
  visual_description: string | null;
  processing_status: string;
}

interface Message {
  direction: 'outbound' | 'inbound' | 'draft' | 'reminder_draft';
  from?: string;
  to?: string[];
  cc?: string[];
  subject?: string | null;
  body: string | null;
  html_body?: string | null;
  timestamp?: string;
  email_type?: string;
  email_id?: number;
  inbox_status?: string;
  reply_id?: number;
  attachments?: EmailAttachment[];
  // draft / reminder_draft fields
  generated_body?: string | null;
  final_body?: string | null;
  status?: string;
  response_id?: number;
  reminder_for_email_id?: number;
  // Header fields (To/CC/BCC/Subject) editable in: generated, skipped
  default_to?: string[];
  default_cc?: string[];
  default_subject?: string | null;
  final_to?: string[] | null;
  final_cc?: string[] | null;
  final_bcc?: string[] | null;
  final_subject?: string | null;
  delivery_events?: DeliveryEvent[];
}

interface Conversation {
  conversation_id: number;
  user: UserContext;
  latest_at: string | null;
  subject: string | null;
  has_needs_review: boolean;
  messages: Message[];
  status: string; // derived from messages on load, updated optimistically
}

interface ListItemData {
  id: number | string;
  type?: 'conversation' | 'article_idea';
  label: string;
  sub_label: string;
  status: string;
  latest_at: string | null;
}

interface InboxQueueProps {
  inboxUrl: string;
  detailUrl: string;
  sendQueuedUrl: string;
  retryFailedUrl: string;
  articleIdeaDetailUrl: string;
  skipArticleIdeaUrl: string;
  unskipArticleIdeaUrl: string;
  generateFromIdeaUrl: string;
  csrfToken: string;
  filter?: string;
}

// ─── Article Idea Types ──────────────────────────────────────────

interface ArticleIdeaUser {
  id: number;
  name: string;
  email: string;
  affinity_score: number | null;
  admin_summary: string | null;
  membership_status: string | null;
  social_connections: SocialConnection[];
  memories: Memory[];
  location?: string | null;
  applied_at?: string | null;
  approved_at?: string | null;
  lifetime?: boolean;
  recommendation?: string | null;
  affinity_reasoning?: string | null;
  flags?: ScreeningFlag[] | null;
  essays?: Record<string, string | null> | null;
}

interface ArticleIdeaDetail {
  id: number;
  body: string;
  status: string;
  created_at: string;
  user: ArticleIdeaUser;
  enrichment_data: SearchResult | null;
  post_id: number | null;
  post_title: string | null;
}

interface EditFields {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
}

const emptyEditFields: EditFields = { to: '', cc: '', bcc: '', subject: '', body: '' };

// ─── Helpers ────────────────────────────────────────────────────

function formatDate(dateStr: string | null): string {
  if (!dateStr) return '';
  return new Date(dateStr).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

/** Derive a single display status from conversation messages */
function deriveStatus(conv: { messages: Message[] }): string {
  const inbound = conv.messages.filter(m => m.direction === 'inbound');
  const lastReply = inbound[inbound.length - 1];

  // Reply inbox_status takes precedence
  if (lastReply?.inbox_status === 'skipped') return 'skipped';
  if (lastReply?.inbox_status === 'approved') return 'approved';
  if (lastReply?.inbox_status === 'responded') return 'sent';
  if (lastReply?.inbox_status === 'generating') return 'generating';

  // Fall back to draft status
  const drafts = conv.messages.filter(m => m.direction === 'draft');
  const lastDraft = drafts[drafts.length - 1];
  if (!lastDraft) return 'pending';

  switch (lastDraft.status) {
    case 'generating': return 'generating';
    case 'approved': return 'approved';
    case 'sending': return 'sending';
    case 'sent': return 'sent';
    default: return 'generated';
  }
}

function conversationSender(conv: Conversation): string {
  const inbound = conv.messages.filter(m => m.direction === 'inbound');
  if (inbound.length > 0) return inbound[inbound.length - 1].from || 'Unknown';
  return conv.user.email;
}

function getActiveDraft(conv: Conversation): Message | null {
  const drafts = conv.messages.filter(m => m.direction === 'draft');
  return drafts.length > 0 ? drafts[drafts.length - 1] : null;
}

function getActiveResponseId(conv: Conversation): number | null {
  const draft = getActiveDraft(conv);
  return draft?.response_id || null;
}

function getActiveReminderDraft(conv: Conversation): Message | null {
  const reminders = conv.messages.filter(m => m.direction === 'reminder_draft');
  return reminders.length > 0 ? reminders[reminders.length - 1] : null;
}

/** Find the email ID of the last sent response (for creating reminders) */
function getSentResponseEmailId(conv: Conversation): number | null {
  const sentResponses = conv.messages.filter(
    m => m.direction === 'outbound' && m.email_type === 'response'
  );
  const last = sentResponses[sentResponses.length - 1];
  return last?.email_id || null;
}

function getActiveReplyId(conv: Conversation): number | null {
  const inbound = conv.messages.filter(m => m.direction === 'inbound');
  if (inbound.length === 0) return null;
  return inbound[inbound.length - 1].reply_id || null;
}

/** Build initial edit fields from a draft message */
function buildEditFields(draft: Message | null): EditFields {
  if (!draft) return emptyEditFields;
  return {
    to: (draft.final_to || draft.default_to || []).join(', '),
    cc: (draft.final_cc || draft.default_cc || []).join(', '),
    bcc: (draft.final_bcc || []).join(', '),
    subject: draft.final_subject || draft.default_subject || '',
    body: draft.final_body || draft.body || draft.generated_body || '',
  };
}

/** Parse comma-separated emails to array, filtering blanks */
function parseEmails(s: string): string[] {
  return s.split(',').map(e => e.trim()).filter(Boolean);
}

/** Build a payload of only changed edit fields (DRY helper for approve, send, auto-save) */
function buildEditPayload(editFields: EditFields, defaults: EditFields): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (editFields.body !== defaults.body) body.final_body = editFields.body;
  if (editFields.to !== defaults.to) body.final_to = parseEmails(editFields.to);
  if (editFields.cc !== defaults.cc) body.final_cc = parseEmails(editFields.cc);
  if (editFields.bcc !== defaults.bcc) body.final_bcc = parseEmails(editFields.bcc);
  if (editFields.subject !== defaults.subject) body.final_subject = editFields.subject;
  return body;
}

// ─── Sub-Components ─────────────────────────────────────────────

function EmailHeader({ msg }: { msg: Message }) {
  if (msg.direction === 'draft') return null;

  return (
    <div className="mb-2">
      <div className="flex gap-1 text-xs leading-relaxed">
        <span className="text-gray-400 min-w-[52px] shrink-0">From:</span>
        <span className="text-gray-700">{msg.from}</span>
      </div>
      {msg.to && msg.to.length > 0 && (
        <div className="flex gap-1 text-xs leading-relaxed">
          <span className="text-gray-400 min-w-[52px] shrink-0">To:</span>
          <span className="text-gray-700">{msg.to.join(', ')}</span>
        </div>
      )}
      {msg.cc && msg.cc.length > 0 && (
        <div className="flex gap-1 text-xs leading-relaxed">
          <span className="text-gray-400 min-w-[52px] shrink-0">CC:</span>
          <span className="text-gray-700">{msg.cc.join(', ')}</span>
        </div>
      )}
      {msg.subject && (
        <div className="flex gap-1 text-xs leading-relaxed">
          <span className="text-gray-400 min-w-[52px] shrink-0">Subject:</span>
          <span className="text-gray-700">{msg.subject}</span>
        </div>
      )}
      <div className="flex gap-1 text-xs leading-relaxed">
        <span className="text-gray-400 min-w-[52px] shrink-0">Date:</span>
        <span className="text-gray-700">{formatDate(msg.timestamp || null)}</span>
      </div>
    </div>
  );
}

const SPLITTER_KEY = 'inbox-draft-split-pct';
const DEFAULT_SPLIT_PCT = 55; // thread gets 55%, draft gets 45%

function readSplitPct(): number {
  try { const v = localStorage.getItem(SPLITTER_KEY); return v ? Math.max(20, Math.min(80, parseFloat(v))) : DEFAULT_SPLIT_PCT; }
  catch { return DEFAULT_SPLIT_PCT; }
}

function saveSplitPct(pct: number) {
  try { localStorage.setItem(SPLITTER_KEY, String(pct)); } catch { /* noop */ }
}

/** Draggable horizontal splitter between thread and draft */
function useDraftSplitter(containerRef: React.RefObject<HTMLDivElement | null>) {
  const [splitPct, setSplitPct] = useState(readSplitPct);
  const dragging = useRef(false);

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;

    const onMouseMove = (ev: MouseEvent) => {
      if (!dragging.current || !containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      const pct = ((ev.clientY - rect.top) / rect.height) * 100;
      const clamped = Math.max(20, Math.min(80, pct));
      setSplitPct(clamped);
    };

    const onMouseUp = () => {
      dragging.current = false;
      setSplitPct(prev => {
        saveSplitPct(prev);
        return prev;
      });
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }, [containerRef]);

  return { splitPct, onMouseDown };
}

/** Renders a single email attachment — images inline, files as cards */
function AttachmentDisplay({ attachment }: { attachment: EmailAttachment }) {
  if (attachment.processing_status !== 'complete') {
    return (
      <div className="inline-flex items-center gap-2 text-xs text-gray-400 bg-gray-50 border border-gray-200 rounded px-2 py-1">
        <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
        Processing {attachment.filename}...
      </div>
    );
  }

  const isImage = attachment.content_type?.startsWith('image/');

  if (isImage && (attachment.large_url || attachment.url)) {
    return (
      <a href={attachment.url || '#'} target="_blank" rel="noopener noreferrer" className="block">
        <img
          src={attachment.large_url || attachment.url || ''}
          alt={attachment.filename}
          className="rounded border border-gray-200"
          style={{ maxHeight: '80vh', width: 'auto', maxWidth: '100%' }}
        />
      </a>
    );
  }

  // Non-image file card
  const sizeStr = attachment.byte_size
    ? attachment.byte_size > 1024 * 1024
      ? `${(attachment.byte_size / (1024 * 1024)).toFixed(1)} MB`
      : `${Math.round(attachment.byte_size / 1024)} KB`
    : '';

  return (
    <a
      href={attachment.url || '#'}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-2 bg-gray-50 border border-gray-200 rounded px-3 py-2 text-xs text-gray-700 hover:bg-gray-100 transition-colors"
    >
      <svg className="h-4 w-4 text-gray-400 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth="1.5" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
      </svg>
      <span className="font-medium">{attachment.filename}</span>
      {sizeStr && <span className="text-gray-400">{sizeStr}</span>}
    </a>
  );
}

/** Thread messages only — no draft rendering. Reverse chronological (newest first). */
function ThreadMessages({ conv }: { conv: Conversation }) {
  const threadMessages = [...conv.messages.filter(m => m.direction !== 'draft' && m.direction !== 'reminder_draft')].reverse();

  return (
    <div className="overflow-y-auto flex-1 p-4 bg-[#f5f5f5]">
      {threadMessages.map((msg, i) => {
        const isInbound = msg.direction === 'inbound';
        return (
          <div key={`msg-${i}`} className={`mb-4 ${isInbound ? 'bg-white rounded-lg p-3 -mx-1 shadow-sm' : ''}`}>
            {i > 0 && <hr className="border-0 border-t border-gray-200 mb-3" />}
            <EmailHeader msg={msg} />
            <div
              className="text-sm leading-normal text-gray-800 whitespace-pre-line pl-3"
              style={{ borderLeft: isInbound ? '3px solid var(--bridge, #B04A32)' : '3px solid #d1d5db' }}
              dangerouslySetInnerHTML={{
                __html: msg.html_body
                  ? msg.html_body
                  : msg.body
                    ? DOMPurify.sanitize(marked.parse(msg.body, { async: false }) as string)
                    : ''
              }}
            />
            {isInbound && msg.attachments && msg.attachments.length > 0 && (
              <div className="mt-2 pl-3 space-y-2">
                {msg.attachments.map(att => (
                  <AttachmentDisplay key={att.id} attachment={att} />
                ))}
              </div>
            )}
            {!isInbound && msg.delivery_events && msg.delivery_events.length > 0 && (
              <div className="mt-1.5 pl-3">
                <DeliveryTimeline events={msg.delivery_events} />
              </div>
            )}
          </div>
        );
      })}

      {threadMessages.length === 0 && (
        <div className="text-[13px] text-gray-400 text-center p-6">
          No messages in this conversation
        </div>
      )}
    </div>
  );
}

/** Collapsible header row for To/CC/BCC/Subject
 *
 *  COLLAPSED (default):
 *  ┌──────────────────────────────────────────────────┐
 *  │ To: sarah@ex.com · Subject: Re: Welcome    [Edit]│
 *  └──────────────────────────────────────────────────┘
 *
 *  EXPANDED (click Edit):
 *  ┌──────────────────────────────────────────────────┐
 *  │                                       [Collapse] │
 *  │ To:      [sarah@example.com                    ] │
 *  │ CC:      [friend@example.com                   ] │
 *  │ BCC:     [                                     ] │
 *  │ Subject: [Re: Welcome!                         ] │
 *  └──────────────────────────────────────────────────┘
 */
function DraftHeaderFields({ fields, onChange }: {
  fields: EditFields;
  onChange: (patch: Partial<EditFields>) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!expanded) {
    const toSummary = fields.to || '(none)';
    const subjSummary = fields.subject || '(none)';
    return (
      <div
        className="px-3 py-1.5 bg-gray-50 border-b border-gray-200 flex items-center gap-2 cursor-pointer"
        onClick={() => setExpanded(true)}
        data-testid="draft-header-collapsed"
      >
        <span className="text-[12px] text-gray-600 truncate flex-1">
          To: {toSummary} &middot; Subject: {subjSummary}
        </span>
        <button
          className="text-[11px] text-blue-600 bg-transparent border-0 cursor-pointer shrink-0 px-1"
          onClick={(e) => { e.stopPropagation(); setExpanded(true); }}
        >
          Edit
        </button>
      </div>
    );
  }

  const inputClass = "flex-1 text-[13px] px-1.5 py-0.5 border border-gray-200 rounded bg-white outline-none focus:border-blue-400 font-[Arial,Helvetica,sans-serif]";
  const labelClass = "text-gray-400 text-[11px] min-w-[52px] shrink-0 pt-0.5";

  return (
    <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 space-y-1" data-testid="draft-header-expanded">
      <div className="flex justify-end">
        <button
          onClick={() => setExpanded(false)}
          className="text-[11px] text-gray-400 bg-transparent border-0 cursor-pointer"
        >
          Collapse
        </button>
      </div>
      <div className="flex items-center gap-1">
        <span className={labelClass}>To:</span>
        <input data-testid="draft-to" className={inputClass} value={fields.to} onChange={e => onChange({ to: e.target.value })} />
      </div>
      <div className="flex items-center gap-1">
        <span className={labelClass}>CC:</span>
        <input data-testid="draft-cc" className={inputClass} value={fields.cc} onChange={e => onChange({ cc: e.target.value })} />
      </div>
      <div className="flex items-center gap-1">
        <span className={labelClass}>BCC:</span>
        <input data-testid="draft-bcc" className={inputClass} value={fields.bcc} onChange={e => onChange({ bcc: e.target.value })} />
      </div>
      <div className="flex items-center gap-1">
        <span className={labelClass}>Subject:</span>
        <input data-testid="draft-subject" className={inputClass} value={fields.subject} onChange={e => onChange({ subject: e.target.value })} />
      </div>
    </div>
  );
}

/** Split-pane editor (left) + preview (right) for the AI draft.
 *  On mobile: editor only, with a "Preview" button that opens a modal. */
function DraftEditor({ draft, editFields, onFieldChange, isGenerating, onGenerate, textareaRef, isMobile, onOpenPreview, onRewrite, isRegenerating, title }: {
  draft: Message | null;
  editFields: EditFields;
  onFieldChange: (patch: Partial<EditFields>) => void;
  isGenerating: boolean;
  onGenerate?: () => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  isMobile?: boolean;
  onOpenPreview?: () => void;
  onRewrite?: (instructions: string) => void;
  isRegenerating?: boolean;
  title?: string;
}) {
  const [showRewriteInput, setShowRewriteInput] = useState(false);
  const [rewriteInstructions, setRewriteInstructions] = useState('');
  const rewriteRef = useRef<HTMLTextAreaElement>(null);

  const previewHtml = useMemo(() => {
    if (!editFields.body) return '';
    const raw = marked.parse(editFields.body, { async: false }) as string;
    return DOMPurify.sanitize(raw);
  }, [editFields.body]);

  if (!draft && !isGenerating) {
    return (
      <div className="text-[13px] text-gray-400 text-center py-4 border-t-2 border-dashed border-gray-300">
        No AI draft generated yet
        {onGenerate && (
          <button
            onClick={onGenerate}
            className="ml-2 text-rose-700 hover:underline font-medium cursor-pointer"
          >
            [r] Generate AI Reply
          </button>
        )}
      </div>
    );
  }

  if (isGenerating) {
    return (
      <div className="text-center py-6 border-t-2 border-dashed border-gray-300">
        <div className="inline-block w-6 h-6 border-2 border-gray-300 border-t-amber-600 rounded-full animate-spin mb-2" />
        <div className="text-[13px] text-amber-600">Generating AI reply...</div>
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <div className="text-xs font-semibold text-gray-500 px-3 py-1.5 bg-gray-50 border-b border-gray-200 shrink-0">
        {title || 'AI Draft'}
      </div>
      <DraftHeaderFields fields={editFields} onChange={onFieldChange} />
      <div className="flex flex-1 overflow-hidden">
        {/* Left: Markdown editor */}
        <div className={`flex-1 flex flex-col${!isMobile ? ' border-r border-gray-200' : ''}`}>
          {!isMobile && (
            <div className="text-[10px] text-gray-400 px-2 py-1 bg-gray-50 border-b border-gray-100 shrink-0 flex items-center justify-between">
              <span>Editor</span>
              {onRewrite && (
                <button
                  onClick={() => {
                    setShowRewriteInput(v => !v);
                    if (!showRewriteInput) setTimeout(() => rewriteRef.current?.focus(), 0);
                  }}
                  disabled={isRegenerating}
                  className="text-[10px] text-rose-700 hover:text-rose-800 font-medium cursor-pointer bg-transparent border-0 px-1"
                >
                  {showRewriteInput ? 'Cancel' : 'Rewrite Reply'}
                </button>
              )}
            </div>
          )}
          {showRewriteInput && (
            <div className="flex items-start gap-1.5 px-2 py-1.5 bg-amber-50 border-b border-amber-200 shrink-0">
              <textarea
                ref={rewriteRef}
                value={rewriteInstructions}
                onChange={e => {
                  setRewriteInstructions(e.target.value);
                  e.target.style.height = 'auto';
                  e.target.style.height = Math.min(e.target.scrollHeight, 80) + 'px';
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && rewriteInstructions.trim() && onRewrite) {
                    e.preventDefault();
                    onRewrite(rewriteInstructions.trim());
                    setRewriteInstructions('');
                    setShowRewriteInput(false);
                  }
                }}
                placeholder="e.g. Make it shorter, mention the housing bill..."
                rows={1}
                className="flex-1 text-[12px] p-1.5 border border-amber-300 rounded resize-none outline-none bg-white leading-[1.4]"
                style={{ minHeight: '24px', maxHeight: '80px' }}
              />
              <button
                onClick={() => {
                  if (rewriteInstructions.trim() && onRewrite) {
                    onRewrite(rewriteInstructions.trim());
                    setRewriteInstructions('');
                    setShowRewriteInput(false);
                  }
                }}
                disabled={!rewriteInstructions.trim() || isRegenerating}
                className="text-[11px] px-2 py-1 rounded border-0 text-white font-medium shrink-0"
                style={{
                  backgroundColor: rewriteInstructions.trim() && !isRegenerating ? '#b45309' : '#d1d5db',
                  cursor: rewriteInstructions.trim() && !isRegenerating ? 'pointer' : 'default',
                }}
              >
                {isRegenerating ? 'Rewriting...' : 'Rewrite'}
              </button>
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={editFields.body}
            onChange={e => onFieldChange({ body: e.target.value })}
            className="flex-1 p-2 text-[13px] font-[Arial,Helvetica,sans-serif] leading-[1.5] resize-none border-0 outline-none bg-white"
          />
          {isMobile && onOpenPreview && (
            <button
              onClick={onOpenPreview}
              className="mx-2 mb-2 px-3 py-1.5 text-[13px] border border-gray-300 rounded bg-white text-gray-600 cursor-pointer shrink-0"
              data-testid="mobile-preview-btn"
            >
              Preview
            </button>
          )}
        </div>
        {/* Right: Preview (rendered markdown) — desktop only */}
        {!isMobile && (
          <div className="flex-1 flex flex-col">
            <div className="text-[10px] text-gray-400 px-2 py-1 bg-gray-50 border-b border-gray-100 shrink-0">
              Preview
            </div>
            {previewHtml ? (
              <div
                className="flex-1 overflow-y-auto p-2 text-[13px] font-[Arial,Helvetica,sans-serif] leading-[1.5] text-[#222] bg-gray-50 [&_p]:mb-[1em] [&_p:last-child]:mb-0"
                dangerouslySetInnerHTML={{ __html: previewHtml }}
              />
            ) : (
              <div className="flex-1 overflow-y-auto p-2 text-[13px] font-[Arial,Helvetica,sans-serif] leading-[1.5] text-gray-400">
                (empty)
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Main Component ─────────────────────────────────────────────

// ─── State Machine ──────────────────────────────────────────
//
//                      INBOX RESPONSE LIFECYCLE
//
//   (no draft) ──→ generating ──→ generated ──┬──→ approved ──→ sending ──→ sent
//        ↑                          ↑         │       ↑ │                      │
//        │                    [r] regen    [x] skip   │ │          [r] reply again
//        │                          ↑         │    [a]│ │[a]                   │
//        │                        skipped ←───┘       │ ↓                     │
//        │                      [x] unskip      (unapprove)                   │
//        └────────────────────────────────────────────────────────────────────┘
//
// ┌─────────────┬────────────┬─────────────┬────────────┬────────┐
// │ Draft State │ [x]        │ [a]         │ Send       │ [r]    │
// ├─────────────┼────────────┼─────────────┼────────────┼────────┤
// │ no draft    │  Skip  ▶   │  -          │  -         │  -     │
// │ generating  │  Skip  ▶   │  -          │  -         │  -     │
// │ generated   │  Skip  ▶   │  Queue ▶    │  Send      │  ↻     │
// │ approved    │  Skip  ▶   │  Unapprove  │  -         │  ↻     │
// │ skipped     │  Unskip    │  Queue ▶    │  -         │  ↻     │
// │ sending     │  -         │  -          │  -         │  -     │
// │ sent        │  -         │  -          │  -         │ ↻ reply│
// └─────────────┴────────────┴─────────────┴────────────┴────────┘
//
// ▶ = auto-advance to next needs-review item
// Skip is very common — "I don't need to reply to this"
// Batch: "Send All Queued (N)" sends all approved responses
//
// Keys: j/k nav · a approve/unapprove · x skip · r regen · ⌘⏎ approve

function InboxQueue({ inboxUrl, detailUrl, sendQueuedUrl, retryFailedUrl, articleIdeaDetailUrl, skipArticleIdeaUrl, unskipArticleIdeaUrl, generateFromIdeaUrl, csrfToken, filter: initialFilter }: InboxQueueProps) {
  // ─── List + detail state ────────────────────────────────────
  const [listItems, setListItems] = useState<ListItemData[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [detail, setDetail] = useState<Conversation | null>(null);
  const [ideaDetail, setIdeaDetail] = useState<ArticleIdeaDetail | null>(null);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const [selectedId, setSelectedId] = useState<number | string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [editFields, setEditFields] = useState<EditFields>(emptyEditFields);
  const [activeFilter, setActiveFilter] = useState<string>(initialFilter || 'needs_review');
  const activeFilterRef = useRef(activeFilter);
  activeFilterRef.current = activeFilter;
  const [searchText, setSearchText] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const { toast: actionToast, showToast } = useToast();
  const editMapRef = useRef<Map<number | string, EditFields>>(new Map());
  const handleFieldChange = useCallback((patch: Partial<EditFields>) => {
    setEditFields(prev => {
      const next = { ...prev, ...patch };
      if (selectedId !== null) editMapRef.current.set(selectedId, next);
      return next;
    });
  }, [selectedId]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const { splitPct, onMouseDown: onSplitterMouseDown } = useDraftSplitter(splitContainerRef);

  // ─── Article idea state ────────────────────────────────────
  const [selectedTier, setSelectedTier] = useState<'quick' | 'lfg'>('quick');
  const isIdeaSelected = typeof selectedId === 'string' && selectedId.startsWith('idea_');
  const selectedIdeaNumericId = isIdeaSelected ? parseInt((selectedId as string).replace('idea_', ''), 10) : null;

  // Mobile layout state
  const isMobile = useIsMobile();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  // Sync selected conversation ↔ URL hash (e.g. #conv-100)
  const hashConvId = useHashSelection('conv', selectedId, setSelectedId);

  // ─── URL builder ────────────────────────────────────────────
  const buildInboxUrl = useCallback((filterValue: string, searchValue: string, pageValue: number) => {
    const url = new URL(inboxUrl, window.location.origin);
    url.searchParams.set('filter', filterValue);
    if (searchValue) url.searchParams.set('q', searchValue);
    url.searchParams.set('page', String(pageValue));
    return url.pathname + url.search;
  }, [inboxUrl]);

  // ─── Debounce search ───────────────────────────────────────
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchText), 300);
    return () => clearTimeout(t);
  }, [searchText]);

  // Reset page on filter/search change
  useEffect(() => {
    setPage(1);
  }, [activeFilter, debouncedSearch]);

  // ─── Fetch list ─────────────────────────────────────────────
  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isLoadMore = page > 1;
    if (isLoadMore) setLoadingMore(true);
    // Only show full-screen loading spinner on initial mount
    else if (!initialLoadDone.current) setLoading(true);

    const url = buildInboxUrl(activeFilter, debouncedSearch, page);
    apiFetch(url, csrfToken)
      .then(r => r.json())
      .then((data: { items: ListItemData[]; counts: Record<string, number>; page: number; pages: number; has_more: boolean }) => {
        if (isLoadMore) {
          setListItems(prev => [...prev, ...data.items]);
        } else {
          setListItems(data.items);
        }
        setCounts(data.counts);
        setHasMore(data.has_more);

        // Auto-select: only on initial load or if nothing is selected
        if (!isLoadMore && selectedId === null) {
          const preferredId = hashConvId ?? null;
          if (preferredId !== null && data.items.find(i => i.id === preferredId)) {
            setSelectedId(preferredId);
          } else if (data.items.length > 0) {
            setSelectedId(data.items[0].id);
          }
        }
      })
      .finally(() => {
        initialLoadDone.current = true;
        setLoading(false);
        setLoadingMore(false);
      });
  }, [activeFilter, debouncedSearch, page, refreshKey]);

  // ─── Fetch detail (conversations vs article ideas) ──────────
  useEffect(() => {
    if (selectedId === null) { setDetail(null); setIdeaDetail(null); return; }

    if (isIdeaSelected && selectedIdeaNumericId) {
      // Article idea detail
      setDetail(null);
      const url = `${articleIdeaDetailUrl}${articleIdeaDetailUrl.includes('?') ? '&' : '?'}id=${selectedIdeaNumericId}`;
      apiFetch(url, csrfToken)
        .then(r => r.json())
        .then((idea: ArticleIdeaDetail) => setIdeaDetail(idea))
        .catch(() => setIdeaDetail(null));
    } else {
      // Conversation detail
      setIdeaDetail(null);
      const url = `${detailUrl}${detailUrl.includes('?') ? '&' : '?'}id=${selectedId}`;
      apiFetch(url, csrfToken)
        .then(r => r.json())
        .then((conv: Conversation) => {
          setDetail({ ...conv, status: conv.status || deriveStatus(conv) });
        })
        .catch(() => setDetail(null));
    }
  }, [selectedId, detailUrl, articleIdeaDetailUrl, csrfToken]);

  // ─── Per-item in-flight tracking (prevents double-action on same item
  // while allowing concurrent actions on different items) ──
  const { isInFlight, markInFlight, clearInFlight } = useInFlightActions();

  // ─── Server-side counts ─────────────────────────────────────
  const approvedCount = counts.approved || 0;
  const pendingCount = counts.needs_review || 0;
  const skippedCount = counts.skipped || 0;
  const sendingCount = counts.sending || 0;
  const sentCount = counts.sent || 0;
  const failedCount = counts.failed || 0;

  // ─── Derived from detail ────────────────────────────────────
  const currentStatus = detail?.status || null;
  const isSent = currentStatus === 'sent';
  const activeDraft = detail ? getActiveDraft(detail) : null;
  const responseId = detail ? getActiveResponseId(detail) : null;
  const replyId = detail ? getActiveReplyId(detail) : null;

  // Reminder draft state (active when conversation is sent + has unsent reminder)
  const reminderDraft = detail ? getActiveReminderDraft(detail) : null;
  const sentResponseEmailId = detail ? getSentResponseEmailId(detail) : null;
  const isReminderMode = isSent && reminderDraft != null;
  const isReminderGenerating = reminderDraft?.status === 'generating';
  const canCreateReminder = isSent && !reminderDraft && sentResponseEmailId != null;

  const { navigateNext, navigatePrev, removeItem } = useListNavigation(
    listItems, selectedId, setSelectedId, i => i.id
  );

  // Button availability per state machine
  // In reminder mode, use the reminder's status for button state
  const effectiveStatus = isReminderMode ? (reminderDraft!.status || 'generating') : currentStatus;
  const canApprove = effectiveStatus === 'generated' || effectiveStatus === 'skipped';
  const canUnapprove = effectiveStatus === 'approved';
  const canSendSingle = effectiveStatus === 'generated';
  const canSkip = effectiveStatus != null && !['sending', 'sent', 'skipped'].includes(effectiveStatus);
  const canUnskip = effectiveStatus === 'skipped';
  const canRegen = (activeDraft != null && !['sending', 'sent'].includes(currentStatus || '') && !isReminderMode) ||
    (isReminderMode && reminderDraft != null && !['sending', 'sent'].includes(reminderDraft.status || ''));
  const isGenerating = effectiveStatus === 'generating';

  // Track whether editor content has been modified from the original draft
  // Use reminder draft for defaults when in reminder mode
  const effectiveDraft = isReminderMode ? reminderDraft : activeDraft;
  const draftDefaults = useMemo(() => buildEditFields(effectiveDraft), [effectiveDraft]);
  const hasEdits = editFields.body !== draftDefaults.body ||
    editFields.to !== draftDefaults.to ||
    editFields.cc !== draftDefaults.cc ||
    editFields.bcc !== draftDefaults.bcc ||
    editFields.subject !== draftDefaults.subject;

  // ─── Optimistic status update (list + detail + counts) ──────
  const updateConvStatus = useCallback((convId: number, newStatus: string) => {
    setListItems(prev => prev.map(i => i.id === convId ? { ...i, status: newStatus } : i));
    setDetail(prev => prev && prev.conversation_id === convId ? { ...prev, status: newStatus } : prev);
  }, []);

  // Map display statuses to count keys (pending/generating/generated all map to needs_review)
  const countKey = (status: string): string =>
    ['pending', 'generating', 'generated'].includes(status) ? 'needs_review' : status;

  const updateCounts = useCallback((from: string, to: string) => {
    setCounts(prev => {
      const next = { ...prev };
      const fk = countKey(from);
      const tk = countKey(to);
      if (fk in next) next[fk] = Math.max(0, (next[fk] || 0) - 1);
      if (tk in next) next[tk] = (next[tk] || 0) + 1;
      return next;
    });
  }, []);

  // ─── Refresh list helper for batch actions ──────────────────
  const refreshList = useCallback(() => {
    if (page === 1) setRefreshKey(k => k + 1);
    else setPage(1);
  }, [page]);

  // Debounced refresh to self-heal counts after rapid actions (e.g. [a]-[a]-[a])
  const debouncedRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debouncedRefresh = useCallback(() => {
    if (debouncedRefreshRef.current) clearTimeout(debouncedRefreshRef.current);
    debouncedRefreshRef.current = setTimeout(() => refreshList(), 2000);
  }, [refreshList]);

  // Find next conversation needing review
  const findNextToReview = useCallback(() => {
    const currentIdx = listItems.findIndex(i => i.id === selectedId);
    for (let i = currentIdx + 1; i < listItems.length; i++) {
      if (['pending', 'generated'].includes(listItems[i].status)) return listItems[i].id;
    }
    for (let i = 0; i < currentIdx; i++) {
      if (['pending', 'generated'].includes(listItems[i].status)) return listItems[i].id;
    }
    return null;
  }, [listItems, selectedId]);

  // When selected changes (or a new draft/reminder arrives after regen), load editor content
  // from map (or fall back to draft defaults). activeDraft?.response_id changes when
  // the old response is destroyed and a new one is generated.
  useEffect(() => {
    if (detail) {
      const stored = editMapRef.current.get(detail.conversation_id);
      if (stored) {
        setEditFields(stored);
      } else {
        const draft = getActiveDraft(detail);
        const reminder = getActiveReminderDraft(detail);
        const effective = ((detail.status || deriveStatus(detail)) === 'sent' && reminder) ? reminder : draft;
        setEditFields(buildEditFields(effective));
      }
    }
  }, [selectedId, activeDraft?.response_id, reminderDraft?.response_id]);

  // ─── Poll detail for generating/sending transitions ─────────
  // Also poll when a reminder draft is generating (conversation status is still 'sent')
  const needsPoll = detail && (detail.status === 'generating' || detail.status === 'sending' || isReminderGenerating);
  useEffect(() => {
    if (!needsPoll || !selectedId) return;
    const interval = setInterval(() => {
      const url = `${detailUrl}${detailUrl.includes('?') ? '&' : '?'}id=${selectedId}`;
      apiFetch(url, csrfToken)
        .then(r => r.json())
        .then((conv: Conversation) => {
          const newStatus = conv.status || deriveStatus(conv);
          const newReminder = getActiveReminderDraft(conv);
          const oldReminderStatus = reminderDraft?.status;
          const newReminderStatus = newReminder?.status;

          // For reminder polling: update detail when reminder status changes
          if (oldReminderStatus !== newReminderStatus) {
            setDetail({ ...conv, status: newStatus });
            if (newReminderStatus && newReminderStatus !== 'generating') {
              // Reminder finished generating — update editor fields
              editMapRef.current.delete(conv.conversation_id);
            }
            return;
          }

          // Don't regress from 'generating' to 'pending' — the old draft was
          // destroyed but the generation job hasn't created the new one yet.
          // Keep the spinner until we get a real terminal status.
          if (newStatus !== detail?.status && !(detail?.status === 'generating' && newStatus === 'pending')) {
            setDetail({ ...conv, status: newStatus });
            // Remove sent items from needs_review filter; keep in other filters
            if (newStatus === 'sent' && activeFilterRef.current === 'needs_review') {
              removeItem(selectedId!, setListItems);
            } else {
              setListItems(prev => prev.map(i => i.id === selectedId ? { ...i, status: newStatus } : i));
            }
            // Refetch counts if status changed significantly
            if (['sent', 'generated'].includes(newStatus)) {
              refreshList();
            }
          }
        });
    }, 3000);
    return () => clearInterval(interval);
  }, [needsPoll, selectedId, detailUrl, csrfToken, detail?.status, reminderDraft?.status, refreshList]);

  // ─── Actions ────────────────────────────────────────────────

  const handleApprove = useCallback(async () => {
    if (!detail || !canApprove || !responseId) return;
    if (isInFlight(responseId)) return;
    markInFlight(responseId);
    const capturedId = responseId; // capture before selection changes detail
    const convId = detail.conversation_id;
    const prevStatus = currentStatus || 'generated';

    updateConvStatus(convId, 'approved');
    updateCounts(prevStatus, 'approved');
    showToast('Approved');
    const next = findNextToReview();
    if (next) setSelectedId(next);
    debouncedRefresh();

    try {
      const body = buildEditPayload(editFields, draftDefaults);
      await apiFetch(`/admin/inbox_responses/${capturedId}/approve.json`, csrfToken, {
        method: 'POST', body: JSON.stringify(body),
      });
      debouncedRefresh();
    } catch {
      updateConvStatus(convId, prevStatus);
      updateCounts('approved', prevStatus);
      showToast('Error approving');
    } finally {
      clearInFlight(capturedId);
    }
  }, [detail, canApprove, responseId, currentStatus, hasEdits, editFields, draftDefaults, csrfToken, findNextToReview, updateCounts, debouncedRefresh]);

  const handleSendSingle = useCallback(async () => {
    if (!detail || !canSendSingle || !responseId) return;
    if (isInFlight(responseId)) return;
    markInFlight(responseId);
    const capturedId = responseId;
    const convId = detail.conversation_id;
    const prevStatus = currentStatus || 'generated';

    updateConvStatus(convId, 'sending');
    updateCounts(prevStatus, 'sending');
    showToast('Approved & sending');
    debouncedRefresh();

    setLoadingAction('send');
    try {
      const body = buildEditPayload(editFields, draftDefaults);
      await apiFetch(`/admin/inbox_responses/${capturedId}/send_single.json`, csrfToken, {
        method: 'POST', body: JSON.stringify(body),
      });
      debouncedRefresh();
    } catch {
      updateConvStatus(convId, prevStatus);
      updateCounts('sending', prevStatus);
      showToast('Error sending');
    } finally {
      setLoadingAction(null);
      clearInFlight(capturedId);
    }
  }, [detail, canSendSingle, responseId, currentStatus, hasEdits, editFields, draftDefaults, csrfToken, updateCounts, debouncedRefresh]);

  const handleSkip = useCallback(async () => {
    if (!detail || !canSkip) return;
    const trackingId = responseId || replyId;
    if (trackingId && isInFlight(trackingId)) return;
    if (trackingId) markInFlight(trackingId);
    const capturedId = trackingId;
    const convId = detail.conversation_id;
    const prevStatus = currentStatus || 'generated';

    if (activeFilter === 'needs_review') {
      removeItem(convId, setListItems);
      updateCounts(prevStatus, 'skipped');
    } else {
      updateConvStatus(convId, 'skipped');
      updateCounts(prevStatus, 'skipped');
      const next = findNextToReview();
      if (next) setSelectedId(next);
    }
    showToast('Skipped');
    debouncedRefresh();

    try {
      if (responseId) {
        await apiFetch(`/admin/inbox_responses/${responseId}/skip.json`, csrfToken, { method: 'POST' });
      } else if (replyId) {
        await apiFetch(`/admin/inbox/skip_reply.json`, csrfToken, {
          method: 'POST', body: JSON.stringify({ reply_id: replyId }),
        });
      }
      debouncedRefresh();
    } catch {
      if (activeFilter === 'needs_review') {
        setRefreshKey(k => k + 1); // Trigger refetch to restore
      } else {
        updateConvStatus(convId, prevStatus);
        setSelectedId(convId);
      }
      updateCounts('skipped', prevStatus);
      showToast('Error skipping');
    } finally {
      if (capturedId) clearInFlight(capturedId);
    }
  }, [detail, canSkip, activeFilter, removeItem, responseId, replyId, currentStatus, csrfToken, findNextToReview, updateCounts, debouncedRefresh]);

  const handleUnskip = useCallback(async () => {
    if (!detail || !canUnskip) return;
    const trackingId = responseId || replyId;
    if (trackingId && isInFlight(trackingId)) return;
    if (trackingId) markInFlight(trackingId);
    const capturedId = trackingId;
    const convId = detail.conversation_id;

    updateConvStatus(convId, 'generated');
    updateCounts('skipped', 'generated');
    showToast('Unskipped');
    debouncedRefresh();

    try {
      if (responseId) {
        await apiFetch(`/admin/inbox_responses/${responseId}/unskip.json`, csrfToken, { method: 'POST' });
      } else if (replyId) {
        await apiFetch(`/admin/inbox/unskip_reply.json`, csrfToken, {
          method: 'POST', body: JSON.stringify({ reply_id: replyId }),
        });
      }
      debouncedRefresh();
    } catch {
      updateConvStatus(convId, 'skipped');
      updateCounts('generated', 'skipped');
      showToast('Error unskipping');
    } finally {
      if (capturedId) clearInFlight(capturedId);
    }
  }, [detail, canUnskip, responseId, replyId, csrfToken, updateCounts, debouncedRefresh]);

  const handleSkipOrUnskip = useCallback(() => {
    if (currentStatus === 'skipped') {
      handleUnskip();
    } else {
      handleSkip();
    }
  }, [currentStatus, handleSkip, handleUnskip]);

  const handleUnapprove = useCallback(async () => {
    if (!detail || !canUnapprove || !responseId) return;
    if (isInFlight(responseId)) return;
    markInFlight(responseId);
    const capturedId = responseId;
    const convId = detail.conversation_id;

    updateConvStatus(convId, 'generated');
    updateCounts('approved', 'generated');
    showToast('Unapproved');
    debouncedRefresh();

    try {
      await apiFetch(`/admin/inbox_responses/${capturedId}/unapprove.json`, csrfToken, { method: 'POST' });
      debouncedRefresh();
    } catch {
      updateConvStatus(convId, 'approved');
      updateCounts('generated', 'approved');
      showToast('Error unapproving');
    } finally {
      clearInFlight(capturedId);
    }
  }, [detail, canUnapprove, responseId, csrfToken, updateCounts, debouncedRefresh]);

  const handleApproveOrUnapprove = useCallback(() => {
    if (canUnapprove) {
      handleUnapprove();
    } else {
      handleApprove();
    }
  }, [canUnapprove, handleUnapprove, handleApprove]);

  const handleRegenerate = useCallback(async (instructions?: string) => {
    const targetId = isReminderMode ? reminderDraft?.response_id : responseId;
    if (!detail || !canRegen || !targetId) return;
    if (isInFlight(targetId)) return;
    markInFlight(targetId);
    const capturedId = targetId;
    setLoadingAction('regenerate');

    try {
      const body: Record<string, string> = {};
      if (instructions && !isReminderMode) body.instructions = instructions;
      await apiFetch(`/admin/inbox_responses/${capturedId}/regenerate.json`, csrfToken, {
        method: 'POST', body: JSON.stringify(body),
      });

      if (isReminderMode) {
        // Reminder ID changes on regenerate — re-fetch detail to pick up new reminder
        const url = `${detailUrl}${detailUrl.includes('?') ? '&' : '?'}id=${selectedId}`;
        const res = await apiFetch(url, csrfToken);
        const conv: Conversation = await res.json();
        setDetail({ ...conv, status: conv.status || deriveStatus(conv) });
        editMapRef.current.delete(detail.conversation_id);
        setEditFields(emptyEditFields);
        showToast('Regenerating reminder...');
      } else {
        // Optimistically update detail to show generating state
        setDetail(prev => {
          if (!prev || prev.conversation_id !== detail.conversation_id) return prev;
          return {
            ...prev,
            status: 'generating',
            messages: prev.messages.map(m =>
              m.direction === 'draft' ? { ...m, status: 'generating', body: null, generated_body: null, final_body: null } : m
            ),
          };
        });
        setListItems(prev => prev.map(i =>
          i.id === detail.conversation_id ? { ...i, status: 'generating' } : i
        ));
        setEditFields(emptyEditFields);
        editMapRef.current.delete(detail.conversation_id);
        showToast(instructions ? 'Rewriting...' : 'Regenerating...');
      }
    } catch {
      showToast('Error regenerating');
    } finally {
      setLoadingAction(null);
      clearInFlight(capturedId);
    }
  }, [detail, canRegen, responseId, isReminderMode, reminderDraft, csrfToken, detailUrl, selectedId]);

  const sendInFlightRef = useRef(false);

  const handleSendQueued = useCallback(async () => {
    if (sendInFlightRef.current) return;
    sendInFlightRef.current = true;

    const count = approvedCount;
    if (!count || !confirm(`Send ${count} queued responses?`)) {
      sendInFlightRef.current = false;
      return;
    }

    setListItems(prev => prev.map(i =>
      i.status === 'approved' ? { ...i, status: 'sending' } : i
    ));
    // Also update detail so polling kicks in for the selected item
    setDetail(prev => prev && prev.status === 'approved' ? { ...prev, status: 'sending' } : prev);
    showToast(`Sending ${count} responses...`);

    setLoadingAction('sendQueued');
    try {
      const res = await apiFetch(sendQueuedUrl, csrfToken, { method: 'POST' });
      if (!res.ok) throw new Error(`Server error: ${res.status}`);
      const data = await res.json();
      if (data.failed > 0) {
        showToast(`Sent ${data.sent}, ${data.failed} failed`);
      } else {
        showToast(`Sent ${data.sent} responses`);
      }
      refreshList();
    } catch {
      showToast('Error sending queued responses');
      refreshList();
    } finally {
      setLoadingAction(null);
      sendInFlightRef.current = false;
    }
  }, [approvedCount, sendQueuedUrl, csrfToken, refreshList]);

  const sendFailedCount = counts.send_failed || 0;

  const handleRetryFailed = useCallback(async () => {
    if (!sendFailedCount || !confirm(`This will SEND ${sendFailedCount} emails to real users.\n\nThese are emails that were generated successfully but failed during delivery.\n\nContinue?`)) return;
    setLoadingAction('retryFailed');
    showToast(`Resending ${sendFailedCount} failed responses...`);
    try {
      const res = await apiFetch(retryFailedUrl, csrfToken, { method: 'POST' });
      if (!res.ok) throw new Error(`Server error: ${res.status}`);
      const data = await res.json();
      showToast(`Sent ${data.sent}${data.failed ? `, ${data.failed} failed` : ''}`);
      refreshList();
    } catch {
      showToast('Error retrying failed responses');
      refreshList();
    } finally {
      setLoadingAction(null);
    }
  }, [sendFailedCount, retryFailedUrl, csrfToken, refreshList]);

  const handleGenerate = useCallback(async () => {
    if (!detail || !replyId) return;
    if (isInFlight(replyId)) return;
    // Don't generate if draft already exists (but allow follow-ups when sent)
    if (activeDraft && currentStatus !== 'sent') return;

    markInFlight(replyId);
    const capturedId = replyId;
    setLoadingAction('generate');
    updateConvStatus(detail.conversation_id, 'generating');
    showToast(currentStatus === 'sent' ? 'Generating reply...' : 'Generating AI reply...');

    try {
      await apiFetch(`/admin/inbox/generate_response.json`, csrfToken, {
        method: 'POST', body: JSON.stringify({ reply_id: capturedId }),
      });
    } catch {
      updateConvStatus(detail.conversation_id, currentStatus === 'sent' ? 'sent' : 'pending');
      showToast('Error generating');
    } finally {
      setLoadingAction(null);
      clearInFlight(capturedId);
    }
  }, [detail, replyId, activeDraft, currentStatus, csrfToken, updateConvStatus, isInFlight, markInFlight, clearInFlight]);

  // ─── Reminder Actions ──────────────────────────────────────

  /** Create a new AI-generated reminder for a sent conversation */
  const handleCreateReminder = useCallback(async () => {
    if (!detail || !sentResponseEmailId || reminderDraft) return;

    setLoadingAction('createReminder');
    showToast('Generating reminder...');

    try {
      await apiFetch(`/admin/inbox/create_reminder.json`, csrfToken, {
        method: 'POST',
        body: JSON.stringify({ response_email_id: sentResponseEmailId }),
      });
      // Re-fetch detail to pick up the new reminder_draft message
      const url = `${detailUrl}${detailUrl.includes('?') ? '&' : '?'}id=${selectedId}`;
      const res = await apiFetch(url, csrfToken);
      const conv: Conversation = await res.json();
      setDetail({ ...conv, status: conv.status || deriveStatus(conv) });
      editMapRef.current.delete(detail.conversation_id);
    } catch {
      showToast('Error creating reminder');
    } finally {
      setLoadingAction(null);
    }
  }, [detail, sentResponseEmailId, reminderDraft, csrfToken, detailUrl, selectedId]);

  /** Handle approve/send/skip/unskip for reminder drafts.
   *  Separate from regular handlers because reminders don't affect conversation status. */
  const handleReminderAction = useCallback(async (action: 'approve' | 'send' | 'skip' | 'unskip') => {
    if (!reminderDraft || !reminderDraft.response_id || !detail) return;
    const rid = reminderDraft.response_id;
    if (isInFlight(rid)) return;
    markInFlight(rid);

    const pathMap: Record<string, string> = {
      approve: 'approve', send: 'send_single', skip: 'skip', unskip: 'unskip',
    };
    const toastMap: Record<string, string> = {
      approve: 'Reminder approved', send: 'Sending reminder...', skip: 'Reminder skipped', unskip: 'Reminder unskipped',
    };

    if (action === 'send') setLoadingAction('sendReminder');
    showToast(toastMap[action]);

    try {
      const payload = (action === 'send' || action === 'approve')
        ? buildEditPayload(editFields, draftDefaults)
        : {};
      await apiFetch(`/admin/inbox_responses/${rid}/${pathMap[action]}.json`, csrfToken, {
        method: 'POST', body: JSON.stringify(payload),
      });
      // Re-fetch detail to get updated reminder state
      const url = `${detailUrl}${detailUrl.includes('?') ? '&' : '?'}id=${selectedId}`;
      const res = await apiFetch(url, csrfToken);
      const conv: Conversation = await res.json();
      setDetail({ ...conv, status: conv.status || deriveStatus(conv) });
      if (action === 'send' || action === 'skip') {
        editMapRef.current.delete(detail.conversation_id);
        setEditFields(emptyEditFields);
      }
      if (action === 'send') showToast('Reminder sent');
    } catch {
      showToast(`Error: ${action} reminder`);
    } finally {
      if (action === 'send') setLoadingAction(null);
      clearInFlight(rid);
    }
  }, [reminderDraft, detail, editFields, draftDefaults, csrfToken, detailUrl, selectedId, isInFlight, markInFlight, clearInFlight]);

  // ─── Article Idea Actions ──────────────────────────────────

  const handleIdeaSkip = useCallback(async () => {
    if (!ideaDetail) return;
    if (isInFlight(ideaDetail.id)) return;
    markInFlight(ideaDetail.id);
    const capturedId = ideaDetail.id;
    const ideaId = selectedId;
    const prevStatus = ideaDetail.status;

    if (activeFilter === 'needs_review') {
      removeItem(ideaId!, setListItems);
    } else {
      setListItems(prev => prev.map(i => i.id === ideaId ? { ...i, status: 'skipped' } : i));
      setIdeaDetail(prev => prev ? { ...prev, status: 'skipped' } : prev);
    }
    showToast('Idea skipped');
    debouncedRefresh();

    try {
      await apiFetch(skipArticleIdeaUrl, csrfToken, {
        method: 'POST',
        body: JSON.stringify({ id: capturedId }),
      });
    } catch {
      if (activeFilter === 'needs_review') {
        setRefreshKey(k => k + 1);
      } else {
        setListItems(prev => prev.map(i => i.id === ideaId ? { ...i, status: prevStatus } : i));
        setIdeaDetail(prev => prev ? { ...prev, status: prevStatus } : prev);
      }
      showToast('Error skipping idea');
    } finally {
      clearInFlight(capturedId);
    }
  }, [ideaDetail, selectedId, activeFilter, removeItem, skipArticleIdeaUrl, csrfToken, debouncedRefresh]);

  const handleIdeaUnskip = useCallback(async () => {
    if (!ideaDetail) return;
    if (isInFlight(ideaDetail.id)) return;
    markInFlight(ideaDetail.id);
    const capturedId = ideaDetail.id;

    setListItems(prev => prev.map(i => i.id === selectedId ? { ...i, status: 'enriched' } : i));
    setIdeaDetail(prev => prev ? { ...prev, status: 'enriched' } : prev);
    showToast('Idea unskipped');
    debouncedRefresh();

    try {
      await apiFetch(unskipArticleIdeaUrl, csrfToken, {
        method: 'POST',
        body: JSON.stringify({ id: capturedId }),
      });
    } catch {
      setListItems(prev => prev.map(i => i.id === selectedId ? { ...i, status: 'skipped' } : i));
      setIdeaDetail(prev => prev ? { ...prev, status: 'skipped' } : prev);
      showToast('Error unskipping idea');
    } finally {
      clearInFlight(capturedId);
    }
  }, [ideaDetail, selectedId, unskipArticleIdeaUrl, csrfToken, debouncedRefresh]);

  const handleIdeaSkipOrUnskip = useCallback(() => {
    if (ideaDetail?.status === 'skipped') {
      handleIdeaUnskip();
    } else {
      handleIdeaSkip();
    }
  }, [ideaDetail?.status, handleIdeaSkip, handleIdeaUnskip]);

  const handleGenerateFromIdea = useCallback(async () => {
    if (!ideaDetail) return;
    // Guard against double-generate
    if (ideaDetail.status === 'generating' || ideaDetail.status === 'generated') return;
    if (isInFlight(ideaDetail.id)) return;
    markInFlight(ideaDetail.id);
    const capturedId = ideaDetail.id;

    setLoadingAction('generateIdea');
    setListItems(prev => prev.map(i => i.id === selectedId ? { ...i, status: 'generating' } : i));
    setIdeaDetail(prev => prev ? { ...prev, status: 'generating' } : prev);
    showToast(`Generating post (${selectedTier})...`);

    try {
      await apiFetch(generateFromIdeaUrl, csrfToken, {
        method: 'POST',
        body: JSON.stringify({ id: capturedId, tier: selectedTier }),
      });
    } catch {
      setListItems(prev => prev.map(i => i.id === selectedId ? { ...i, status: 'enriched' } : i));
      setIdeaDetail(prev => prev ? { ...prev, status: 'enriched' } : prev);
      showToast('Error generating post');
    } finally {
      setLoadingAction(null);
      clearInFlight(capturedId);
    }
  }, [ideaDetail, selectedId, selectedTier, generateFromIdeaUrl, csrfToken]);

  // ─── Poll for article idea status transitions (enriching → enriched, generating → generated) ─
  const ideaNeedsPoll = ideaDetail && (ideaDetail.status === 'enriching' || ideaDetail.status === 'generating');
  useEffect(() => {
    if (!ideaNeedsPoll || !selectedIdeaNumericId) return;
    const interval = setInterval(() => {
      const url = `${articleIdeaDetailUrl}${articleIdeaDetailUrl.includes('?') ? '&' : '?'}id=${selectedIdeaNumericId}`;
      apiFetch(url, csrfToken)
        .then(r => r.json())
        .then((idea: ArticleIdeaDetail) => {
          if (idea.status !== ideaDetail?.status) {
            setIdeaDetail(idea);
            setListItems(prev => prev.map(i =>
              i.id === selectedId ? { ...i, status: idea.status } : i
            ));
            if (idea.status === 'generated') {
              debouncedRefresh();
            }
          }
        });
    }, 3000);
    return () => clearInterval(interval);
  }, [ideaNeedsPoll, selectedIdeaNumericId, articleIdeaDetailUrl, csrfToken, ideaDetail?.status, selectedId, debouncedRefresh]);

  // Auto-save edits to server (debounced 1500ms)
  // Works for both regular responses (responseId) and reminder drafts
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoSaveTargetId = isReminderMode ? reminderDraft?.response_id : responseId;
  useEffect(() => {
    if (!autoSaveTargetId) return;
    const payload = buildEditPayload(editFields, draftDefaults);
    if (Object.keys(payload).length === 0) return;

    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = setTimeout(async () => {
      try {
        await apiFetch(`/admin/inbox_responses/${autoSaveTargetId}`, csrfToken, {
          method: 'PATCH', body: JSON.stringify(payload),
        });
      } catch { /* silent — edits still in map, sent on approve */ }
    }, 1500);

    return () => { if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current); };
  }, [editFields, autoSaveTargetId, draftDefaults, csrfToken]);

  // Keyboard shortcuts — navigation keys (j/k/arrows) are never blocked;
  // action keys (a/x/r/g) are blocked only if the current item is in-flight
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const isNavKey = ['j', 'k', 'ArrowDown', 'ArrowUp', '1', '2'].includes(e.key);
      if (!isNavKey) {
        const currentActionId = isIdeaSelected ? selectedIdeaNumericId : responseId;
        if (currentActionId && isInFlight(currentActionId)) return;
      }

      // In textarea: only handle Cmd+Enter and Escape
      const target = e.target as HTMLElement;
      if (target.tagName === 'TEXTAREA') {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          if (isReminderMode) handleReminderAction('approve');
          else handleApprove();
        }
        return;
      }

      if (target.tagName === 'INPUT' || target.tagName === 'SELECT') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      switch (e.key) {
        case 'j':
        case 'ArrowDown':
          e.preventDefault();
          navigateNext();
          break;
        case 'k':
        case 'ArrowUp':
          e.preventDefault();
          navigatePrev();
          break;
        case 'a':
          e.preventDefault();
          if (!isIdeaSelected) {
            if (isReminderMode) {
              const rs = reminderDraft?.status;
              if (rs === 'approved') handleReminderAction('unskip'); // unapprove → back to generated
              else if (rs === 'generated' || rs === 'skipped') handleReminderAction('approve');
            } else {
              handleApproveOrUnapprove();
            }
          }
          break;
        case 'x':
          e.preventDefault();
          if (isIdeaSelected) {
            handleIdeaSkipOrUnskip();
          } else if (isReminderMode) {
            const rs = reminderDraft?.status;
            if (rs === 'skipped') handleReminderAction('unskip');
            else handleReminderAction('skip');
          } else {
            handleSkipOrUnskip();
          }
          break;
        case 'g':
          e.preventDefault();
          if (isIdeaSelected) handleGenerateFromIdea();
          break;
        case 'r':
          e.preventDefault();
          if (isIdeaSelected) break;
          if (isReminderMode) {
            handleRegenerate();
          } else if (currentStatus === 'sent') {
            handleGenerate();
          } else if (activeDraft) {
            handleRegenerate();
          } else {
            handleGenerate();
          }
          break;
        case 'm':
          e.preventDefault();
          if (!isIdeaSelected && canCreateReminder) handleCreateReminder();
          break;
        case '1':
          if (isIdeaSelected) { e.preventDefault(); setSelectedTier('quick'); }
          break;
        case '2':
          if (isIdeaSelected) { e.preventDefault(); setSelectedTier('lfg'); }
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [navigateNext, navigatePrev, detail, activeDraft, currentStatus, isIdeaSelected, isReminderMode, reminderDraft, canCreateReminder, handleApproveOrUnapprove, handleSkipOrUnskip, handleRegenerate, handleGenerate, handleIdeaSkipOrUnskip, handleGenerateFromIdea, handleCreateReminder, handleReminderAction]);

  // Must be before early returns to satisfy React hooks rules
  const handleSidebarSelect = useCallback((id: number | string) => {
    setSelectedId(id);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  // Preview HTML for mobile modal (must be before early returns for hooks rules)
  const mobilePreviewHtml = useMemo(() => {
    if (!editFields.body) return '';
    const raw = marked.parse(editFields.body, { async: false }) as string;
    return DOMPurify.sanitize(raw);
  }, [editFields.body]);

  if (loading) {
    return <div className="p-6 text-gray-400 text-center">Loading inbox...</div>;
  }

  // Full-screen empty state only when "all" filter is truly empty (no conversations at all).
  // For other filters, fall through to normal layout so user can switch filters.
  if (listItems.length === 0 && !loading && activeFilter === 'all') {
    return (
      <div className="flex flex-col h-full font-sans items-center justify-center">
        <div className="text-base text-gray-500 mb-2">Inbox zero!</div>
        <div className="text-[13px] text-gray-400">No conversations yet.</div>
      </div>
    );
  }

  // ─── Extracted content (rendered once, placed in desktop panel or mobile overlay) ───

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[var(--fog-light,#f9fafb)]">
      <div className="p-3 border-b border-[var(--fog-dark,#d1d5db)]">
        <FilterTabs
          active={activeFilter}
          onChange={setActiveFilter}
          tabs={[
            { key: 'needs_review', label: 'To Review' },
            { key: 'skipped', label: 'Skipped' },
            { key: 'sent', label: 'Sent' },
            { key: 'all', label: 'All' },
          ]}
        />
        <div className="text-[11px] text-gray-400 mt-1 mb-1.5">
          {approvedCount} queued | {skippedCount} skipped | {pendingCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{sentCount > 0 ? ` | ${sentCount} sent` : ''}
        </div>
        <SidebarSearch value={searchText} onChange={setSearchText} placeholder="Search by name or email..." />
      </div>
      <ItemList
        items={listItems.map(i => ({ id: i.id, type: i.type, label: i.label, subLabel: i.sub_label, status: i.status }))}
        selectedId={selectedId}
        onSelect={handleSidebarSelect}
        emptyMessage="Inbox zero!"
      />
      <LoadMoreButton hasMore={hasMore} loading={loadingMore} onClick={() => setPage(p => p + 1)} />
    </div>
  );

  // User context panel — works for both conversations and article ideas
  const contextUser = detail?.user || ideaDetail?.user || null;
  const contextContent = contextUser ? (
    <UserContextPanel
      name={contextUser.name}
      email={contextUser.email}
      userId={contextUser.id}
      affinityScore={contextUser.affinity_score}
      adminSummary={contextUser.admin_summary}
      membershipStatus={contextUser.membership_status}
      blocked={(detail?.user as any)?.blocked}
      location={contextUser.location}
      appliedAt={contextUser.applied_at}
      approvedAt={contextUser.approved_at}
      lifetime={contextUser.lifetime}
      recommendation={contextUser.recommendation}
      affinityReasoning={contextUser.affinity_reasoning}
      flags={contextUser.flags}
      essays={contextUser.essays}
      socialConnections={contextUser.social_connections}
      memories={contextUser.memories}
      csrfToken={csrfToken}
    />
  ) : (
    <div className="p-6 text-gray-400 text-[13px] text-center">
      Select a conversation
    </div>
  );

  return (
    <div className="flex flex-col h-full font-sans relative">
      <Toast message={actionToast} />

      {/* Mobile header bar */}
      {isMobile && (
        <MobileHeaderBar
          title={ideaDetail ? ideaDetail.user.name : detail ? conversationSender(detail) : 'Inbox'}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenInfo={() => setInfoOpen(true)}
        />
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* Left: Conversation list — desktop only */}
        {!isMobile && (
          <div className="w-60 border-r border-[var(--fog-dark,#d1d5db)] shrink-0">
            {sidebarContent}
          </div>
        )}

        {/* Center: Thread + editor/preview + action bar (conversations) OR Article Idea View */}
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
          {isIdeaSelected && ideaDetail ? (
            <>
              {/* Top bar with counters */}
              <div className={`px-3 py-2 border-b border-[var(--fog-dark,#d1d5db)] flex items-center justify-between bg-[#fafafa] shrink-0 flex-wrap gap-1`}>
                <div className={`${isMobile ? 'text-[11px]' : 'text-[13px]'} text-gray-500`}>
                  {approvedCount} queued | {skippedCount} skipped | {pendingCount} to review
                </div>
              </div>

              {/* Article Idea View — branches on status */}
              {ideaDetail.status === 'generating' ? (
                /* ─── Generating State ─── */
                <div className="flex-1 flex flex-col overflow-hidden">
                  <div className="px-5 py-3 border-b border-gray-200">
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className="text-[11px] font-bold tracking-wider px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 uppercase">Article Idea</span>
                      <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-purple-100 text-purple-700">Generating post...</span>
                    </div>
                    <div className="text-sm text-gray-700">
                      Submitted by <strong className="font-semibold text-gray-900">{ideaDetail.user.name}</strong>
                      <span className="mx-1.5 text-gray-400">&middot;</span>
                      <span className="text-xs text-gray-400">{formatDate(ideaDetail.created_at)}</span>
                    </div>
                  </div>
                  <div className="px-5 py-2.5 bg-[#fafafa] border-b border-gray-200">
                    <div className="text-[13px] text-gray-500 leading-relaxed" style={{ maxHeight: '40px', overflow: 'hidden' }}>
                      {ideaDetail.body.slice(0, 200)}...
                    </div>
                  </div>
                  <div className="flex-1 flex flex-col items-center justify-center p-10 text-center">
                    <span className="inline-flex px-2.5 py-1 text-[11px] font-bold rounded-full bg-purple-600 text-white mb-4 tracking-wide uppercase">
                      {selectedTier} Mode
                    </span>
                    <div className="w-8 h-8 border-[3px] border-gray-200 border-t-purple-600 rounded-full animate-spin mb-4" />
                    <div className="text-base font-semibold text-gray-800 mb-1.5">Generating article</div>
                    <div className="text-[13px] text-gray-500">This may take a few minutes</div>
                  </div>
                </div>
              ) : ideaDetail.status === 'generated' && ideaDetail.post_id ? (
                /* ─── Generated State ─── */
                <div className="flex-1 flex flex-col overflow-hidden">
                  <div className="px-5 py-3 border-b border-gray-200">
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className="text-[11px] font-bold tracking-wider px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 uppercase">Article Idea</span>
                      <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-blue-100 text-blue-700">Post generated</span>
                    </div>
                    <div className="text-sm text-gray-700">
                      Submitted by <strong className="font-semibold text-gray-900">{ideaDetail.user.name}</strong>
                      <span className="mx-1.5 text-gray-400">&middot;</span>
                      <span className="text-xs text-gray-400">{formatDate(ideaDetail.created_at)}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5 px-5 py-3 bg-emerald-50 border-b border-emerald-200">
                    <div className="w-6 h-6 bg-emerald-600 rounded-full flex items-center justify-center text-white text-sm shrink-0">&#10003;</div>
                    <div className="text-sm text-emerald-800 font-medium">
                      Post created and sent to{' '}
                      <a href={`/admin/posts/${ideaDetail.post_id}/edit`} className="text-blue-600 font-semibold no-underline hover:underline">
                        Pending Review &rarr;
                      </a>
                    </div>
                  </div>
                  <div className="flex-1 overflow-y-auto p-5">
                    {ideaDetail.post_title && (
                      <div className="text-lg font-semibold text-gray-900 mb-3">{ideaDetail.post_title}</div>
                    )}
                    <div className="text-sm text-gray-600 leading-relaxed whitespace-pre-wrap">{ideaDetail.body}</div>
                  </div>
                </div>
              ) : (
                /* ─── Enriched / Enriching / Default State ─── */
                <div className="flex-1 flex flex-col overflow-hidden">
                  <div className="px-5 py-3 border-b border-gray-200">
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className="text-[11px] font-bold tracking-wider px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 uppercase">Article Idea</span>
                      {ideaDetail.status === 'enriching' ? (
                        <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 flex items-center gap-1.5">
                          <span className="inline-block w-3 h-3 border-2 border-amber-300 border-t-amber-700 rounded-full animate-spin" />
                          Finding sources...
                        </span>
                      ) : ideaDetail.enrichment_data?.clusters ? (
                        <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">
                          {ideaDetail.enrichment_data.clusters.length} source cluster{ideaDetail.enrichment_data.clusters.length !== 1 ? 's' : ''} found
                        </span>
                      ) : ideaDetail.status === 'failed' ? (
                        <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-red-100 text-red-700">Enrichment failed</span>
                      ) : null}
                    </div>
                    <div className="text-sm text-gray-700">
                      Submitted by <strong className="font-semibold text-gray-900">{ideaDetail.user.name}</strong>
                      <span className="mx-1.5 text-gray-400">&middot;</span>
                      <span className="text-xs text-gray-400">{formatDate(ideaDetail.created_at)}</span>
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto">
                    <div className="px-5 py-4">
                      <div className="text-[15px] leading-relaxed text-gray-800 whitespace-pre-wrap">{ideaDetail.body}</div>
                    </div>

                    {/* Source clusters */}
                    {ideaDetail.enrichment_data?.clusters && ideaDetail.enrichment_data.clusters.length > 0 && (
                      <div className="px-5 pb-5">
                        <div className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2.5 flex items-center gap-2">
                          Pre-computed Sources
                          <span className="font-normal text-gray-400 normal-case tracking-normal">
                            {ideaDetail.enrichment_data.clusters.length} cluster{ideaDetail.enrichment_data.clusters.length !== 1 ? 's' : ''} from {ideaDetail.enrichment_data.article_count} articles
                          </span>
                        </div>
                        {ideaDetail.enrichment_data.clusters.map((cluster, i) => (
                          <div key={i} className="p-3 bg-[#f8f7f6] border border-[#e5e3df] rounded-md mb-2">
                            <div className="flex items-start justify-between gap-2 mb-1">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className={`shrink-0 px-1.5 py-0.5 text-[11px] font-bold rounded text-white ${scoreBadgeColor(cluster.worthiness_score)}`}>
                                  {cluster.worthiness_score}
                                </span>
                                <span className="text-[13px] font-semibold text-gray-800">{cluster.headline}</span>
                              </div>
                            </div>
                            {cluster.why_interesting && (
                              <p className="text-xs text-gray-500 mb-2 leading-relaxed">{cluster.why_interesting}</p>
                            )}
                            <div className="space-y-1">
                              {cluster.evidence_preview.map((ev, j) => (
                                <div key={j} className="flex items-center gap-2 text-xs">
                                  <a href={ev.url} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline truncate">
                                    {ev.title || ev.url}
                                  </a>
                                  <span className="shrink-0 text-gray-400 text-[11px]">
                                    {(() => { try { return new URL(ev.url).hostname.replace(/^www\./, ''); } catch { return ''; } })()}
                                  </span>
                                  {ev.date && <span className="shrink-0 text-gray-300 text-[11px]">{ev.date}</span>}
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Enriching spinner */}
                    {ideaDetail.status === 'enriching' && (
                      <div className="flex items-center justify-center py-8">
                        <div className="w-6 h-6 border-2 border-gray-200 border-t-amber-600 rounded-full animate-spin mr-3" />
                        <span className="text-sm text-gray-500">Finding relevant sources...</span>
                      </div>
                    )}
                  </div>

                  {/* Tier selector + generate controls — only show when enriched/pending/failed */}
                  {['enriched', 'pending', 'failed'].includes(ideaDetail.status) && (
                    <div className="px-5 py-3 border-t border-gray-200 bg-[#fafafa] shrink-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold text-gray-500 mr-1">Tier:</span>
                        <button
                          onClick={() => setSelectedTier('quick')}
                          className={`px-3 py-1 text-xs font-semibold rounded-full border-[1.5px] transition-colors ${
                            selectedTier === 'quick'
                              ? 'bg-sky-600 border-sky-600 text-white'
                              : 'border-gray-300 bg-white text-gray-500 cursor-pointer hover:border-gray-400'
                          }`}
                        >
                          Quick
                        </button>
                        <button
                          onClick={() => setSelectedTier('lfg')}
                          className={`px-3 py-1 text-xs font-semibold rounded-full border-[1.5px] transition-colors ${
                            selectedTier === 'lfg'
                              ? 'bg-purple-600 border-purple-600 text-white'
                              : 'border-gray-300 bg-white text-gray-500 cursor-pointer hover:border-gray-400'
                          }`}
                        >
                          LFG
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Article Idea Action Bar */}
              {(() => {
                const btnText = isMobile ? 'text-[11px]' : 'text-[13px]';
                const btnPad = isMobile ? 'px-2 py-1' : 'px-3 py-1.5';
                const ideaStatus = ideaDetail.status;
                const canIdeaSkip = !['generating', 'generated', 'skipped'].includes(ideaStatus);
                const canIdeaUnskip = ideaStatus === 'skipped';
                const canIdeaGenerate = ['enriched', 'pending', 'failed'].includes(ideaStatus);

                return (
                  <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
                    {/* [x] Skip / Unskip */}
                    <button
                      onClick={handleIdeaSkipOrUnskip}
                      disabled={(!canIdeaSkip && !canIdeaUnskip) || !!loadingAction}
                      className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
                      style={{
                        cursor: (!canIdeaSkip && !canIdeaUnskip) || loadingAction ? 'default' : 'pointer',
                        opacity: (!canIdeaSkip && !canIdeaUnskip) ? 0.4 : 1,
                      }}
                    >
                      {loadingAction === 'skip'
                        ? (ideaStatus === 'skipped' ? 'Unskipping...' : 'Skipping...')
                        : ideaStatus === 'skipped'
                          ? `${isMobile ? '' : '[x] '}Unskip`
                          : `${isMobile ? '' : '[x] '}Skip`}
                    </button>

                    {/* [g] Generate Post */}
                    {ideaStatus === 'generating' ? (
                      <button
                        disabled
                        className={`${btnPad} ${btnText} rounded border-0 font-medium text-white bg-purple-600`}
                        style={{ opacity: 0.7, cursor: 'default' }}
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <span className="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                          Generating...
                        </span>
                      </button>
                    ) : ideaStatus === 'generated' ? (
                      <a
                        href={ideaDetail.post_id ? `/admin/posts/${ideaDetail.post_id}/edit` : '#'}
                        className={`${btnPad} ${btnText} rounded border-0 font-medium text-white bg-blue-600 no-underline inline-flex items-center cursor-pointer hover:bg-blue-700`}
                      >
                        View in Pending &rarr;
                      </a>
                    ) : (
                      <button
                        onClick={handleGenerateFromIdea}
                        disabled={!canIdeaGenerate || !!loadingAction}
                        className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
                          canIdeaGenerate ? 'bg-emerald-600 cursor-pointer hover:bg-emerald-700' : 'bg-gray-300 cursor-default'
                        }`}
                        style={{ opacity: loadingAction === 'generateIdea' ? 0.6 : 1 }}
                      >
                        {loadingAction === 'generateIdea' ? 'Starting...' : `${isMobile ? '' : '[g] '}Generate Post`}
                      </button>
                    )}
                  </div>
                );
              })()}
            </>
          ) : detail ? (
            <>
              {/* Top bar with counters + Send All Queued */}
              <div className={`px-3 py-2 border-b border-[var(--fog-dark,#d1d5db)] flex items-center justify-between bg-[#fafafa] shrink-0 flex-wrap gap-1`}>
                <div className={`${isMobile ? 'text-[11px]' : 'text-[13px]'} text-gray-500`}>
                  {approvedCount} queued | {skippedCount} skipped | {pendingCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{sentCount > 0 ? ` | ${sentCount} sent` : ''}
                </div>
                <div className={`flex ${isMobile ? 'gap-1.5' : 'gap-2'}`}>
                  <button
                    onClick={handleSendQueued}
                    disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                    className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white ${
                      approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                    }`}
                    style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
                  >
                    {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
                  </button>
                  {sendFailedCount > 0 && (
                    <button
                      onClick={handleRetryFailed}
                      disabled={loadingAction === 'retryFailed'}
                      className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white bg-amber-600 cursor-pointer`}
                      style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
                    >
                      {loadingAction === 'retryFailed' ? 'Resending...' : `Resend ${sendFailedCount} Failed`}
                    </button>
                  )}
                </div>
              </div>

              {/* Thread + draft area — relative container for sending overlay */}
              {(() => {
                const showDraft = !!(activeDraft || isGenerating || (currentStatus != null && currentStatus !== 'sent'));
                const showSent = currentStatus === 'sent' && !isReminderMode;
                const showReminder = isReminderMode;
                const showSplitter = (showDraft || showReminder) && !showSent && !isMobile;

                return (
                  <div ref={splitContainerRef} className="flex-1 flex flex-col overflow-hidden relative">
                    {/* Thread messages (scrollable) */}
                    <div style={showSplitter ? { height: `${splitPct}%` } : { flex: 1 }} className="overflow-hidden flex flex-col">
                      <ThreadMessages conv={detail} />
                    </div>

                    {/* Draggable splitter handle — desktop only */}
                    {showSplitter && (
                      <div
                        onMouseDown={onSplitterMouseDown}
                        className="shrink-0 h-1.5 bg-gray-200 hover:bg-blue-300 cursor-row-resize transition-colors flex items-center justify-center"
                        title="Drag to resize"
                      >
                        <div className="w-8 h-0.5 bg-gray-400 rounded-full" />
                      </div>
                    )}

                    {/* Draft editor/preview */}
                    {showSent ? (
                      <div className="text-center py-6 border-t-2 border-dashed border-gray-300">
                        <div className="text-emerald-600 text-lg mb-2">&#10003; Sent</div>
                        <div className="flex items-center justify-center gap-3">
                          <button
                            onClick={handleGenerate}
                            disabled={!!loadingAction}
                            className="text-[13px] text-rose-700 hover:underline font-medium cursor-pointer bg-transparent border-0"
                          >
                            [r] Reply Again
                          </button>
                          {canCreateReminder && (
                            <button
                              onClick={handleCreateReminder}
                              disabled={!!loadingAction}
                              className="text-[13px] text-blue-600 hover:underline font-medium cursor-pointer bg-transparent border-0"
                            >
                              {loadingAction === 'createReminder' ? 'Creating...' : '[m] Send Reminder'}
                            </button>
                          )}
                        </div>
                      </div>
                    ) : showReminder ? (
                      <div style={!isMobile ? { height: `${100 - splitPct}%` } : undefined} className={`overflow-hidden flex flex-col${isMobile ? ' flex-1' : ''}`}>
                        <DraftEditor
                          draft={reminderDraft}
                          editFields={editFields}
                          onFieldChange={handleFieldChange}
                          isGenerating={isReminderGenerating || false}
                          textareaRef={textareaRef}
                          isMobile={isMobile}
                          onOpenPreview={() => setPreviewOpen(true)}
                          title="AI Reminder"
                        />
                      </div>
                    ) : showDraft ? (
                      <div style={!isMobile ? { height: `${100 - splitPct}%` } : undefined} className={`overflow-hidden flex flex-col${isMobile ? ' flex-1' : ''}`}>
                        <DraftEditor
                          draft={activeDraft}
                          editFields={editFields}
                          onFieldChange={handleFieldChange}
                          isGenerating={isGenerating}
                          onGenerate={!activeDraft && !isGenerating && replyId ? handleGenerate : undefined}
                          textareaRef={textareaRef}
                          isMobile={isMobile}
                          onOpenPreview={() => setPreviewOpen(true)}
                          onRewrite={canRegen && responseId ? (instructions) => handleRegenerate(instructions) : undefined}
                          isRegenerating={loadingAction === 'regenerate'}
                        />
                      </div>
                    ) : null}

                    {/* Sending overlay */}
                    {(currentStatus === 'sending' || loadingAction === 'sendReminder') && (
                      <div className="absolute inset-0 bg-white/70 flex items-center justify-center z-10">
                        <div className="text-center">
                          <div className="inline-block w-6 h-6 border-2 border-gray-300 border-t-emerald-600 rounded-full animate-spin mb-2" />
                          <div className="text-sm text-gray-600 font-medium">Sending...</div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Action bar */}
              {(() => {
                const btnText = isMobile ? 'text-[11px]' : 'text-[13px]';
                const btnPad = isMobile ? 'px-2 py-1' : 'px-3 py-1.5';

                // Reminder-specific action bar
                if (isReminderMode) {
                  const rs = reminderDraft?.status || 'generating';
                  const canReminderApprove = rs === 'generated' || rs === 'skipped';
                  const canReminderSend = rs === 'generated';
                  const canReminderSkip = !['sending', 'sent', 'skipped', 'generating'].includes(rs);
                  const canReminderUnskip = rs === 'skipped';
                  return (
                    <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
                      {/* [r] Regenerate reminder */}
                      {canRegen && (
                        <button
                          onClick={() => handleRegenerate()}
                          disabled={!!loadingAction}
                          className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
                          style={{ cursor: loadingAction ? 'default' : 'pointer' }}
                        >
                          {loadingAction === 'regenerate' ? 'Regenerating...' : `${isMobile ? 'Regen' : '[r] Regenerate'}`}
                        </button>
                      )}

                      {/* [x] Skip / Unskip reminder */}
                      <button
                        onClick={() => handleReminderAction(canReminderUnskip ? 'unskip' : 'skip')}
                        disabled={(!canReminderSkip && !canReminderUnskip) || !!loadingAction}
                        className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
                        style={{ cursor: (!canReminderSkip && !canReminderUnskip) || loadingAction ? 'default' : 'pointer', opacity: (!canReminderSkip && !canReminderUnskip) ? 0.4 : 1 }}
                      >
                        {canReminderUnskip ? `${isMobile ? '' : '[x] '}Unskip Reminder` : `${isMobile ? '' : '[x] '}Skip Reminder`}
                      </button>

                      {/* [a] Approve reminder (blue) */}
                      <button
                        onClick={() => handleReminderAction('approve')}
                        disabled={!canReminderApprove || !!loadingAction}
                        className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
                          canReminderApprove ? 'bg-blue-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                        }`}
                      >
                        {isMobile ? '' : '[a] '}Approve Reminder {hasEdits ? '(edited)' : ''} {'\u25B6'}
                      </button>

                      {/* Send reminder (green) */}
                      <button
                        onClick={() => handleReminderAction('send')}
                        disabled={!canReminderSend || !!loadingAction}
                        className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
                          canReminderSend ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                        }`}
                        style={{ opacity: loadingAction === 'sendReminder' ? 0.6 : 1 }}
                      >
                        {loadingAction === 'sendReminder' ? 'Sending...' : `Send Reminder${hasEdits ? ' (edited)' : ''}`}
                      </button>
                    </div>
                  );
                }

                return (
              <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
                {/* [x] Skip / Unskip */}
                <button
                  onClick={handleSkipOrUnskip}
                  disabled={(!canSkip && !canUnskip) || !!loadingAction}
                  className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
                  style={{ cursor: (!canSkip && !canUnskip) || loadingAction ? 'default' : 'pointer', opacity: (!canSkip && !canUnskip) ? 0.4 : 1 }}
                >
                  {loadingAction === 'skip'
                    ? (currentStatus === 'skipped' ? 'Unskipping...' : 'Skipping...')
                    : currentStatus === 'skipped' ? `${isMobile ? '' : '[x] '}Unskip` : `${isMobile ? '' : '[x] '}Skip`}
                </button>

                {/* [a] Approve & Queue / Unapprove toggle (blue) */}
                <button
                  onClick={handleApproveOrUnapprove}
                  disabled={(!canApprove && !canUnapprove) || !!loadingAction}
                  className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
                    canApprove || canUnapprove ? 'bg-blue-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                  }`}
                  style={{ opacity: loadingAction === 'approve' || loadingAction === 'unapprove' ? 0.6 : 1 }}
                >
                  {loadingAction === 'approve' ? 'Approving...'
                    : loadingAction === 'unapprove' ? 'Unapproving...'
                    : canUnapprove ? `${isMobile ? '' : '[a] '}Unapprove`
                    : <>{isMobile ? '' : '[a] '}Approve &amp; Queue {hasEdits ? '(edited)' : ''} {'\u25B6'}</>}
                </button>

                {/* Approve & Send (green, only for generated) */}
                <button
                  onClick={handleSendSingle}
                  disabled={!canSendSingle || !!loadingAction}
                  className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
                    canSendSingle ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                  }`}
                  style={{ opacity: loadingAction === 'send' ? 0.6 : 1 }}
                >
                  {isSent ? 'Sent' : loadingAction === 'send' ? 'Sending...' : `Approve & Send${hasEdits ? ' (edited)' : ''}`}
                </button>

                {/* [r] Regenerate */}
                {canRegen && (
                  <button
                    onClick={() => handleRegenerate()}
                    disabled={!!loadingAction}
                    className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
                    style={{ cursor: loadingAction ? 'default' : 'pointer' }}
                  >
                    {isMobile ? 'Regen' : '[r] Regenerate'}
                  </button>
                )}

                {!isMobile && (
                  <>
                    <div className="flex-1" />

                    {/* Send All Queued (green) */}
                    <button
                      onClick={handleSendQueued}
                      disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                      className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
                        approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                      }`}
                      style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
                    >
                      {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
                    </button>
                    {sendFailedCount > 0 && (
                      <button
                        onClick={handleRetryFailed}
                        disabled={loadingAction === 'retryFailed'}
                        className={`${btnPad} ${btnText} rounded border-0 text-white font-medium bg-amber-600 cursor-pointer`}
                        style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
                      >
                        {loadingAction === 'retryFailed' ? 'Resending...' : `Resend ${sendFailedCount} Failed`}
                      </button>
                    )}
                  </>
                )}
              </div>
                );
              })()}
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center p-6">
              <div className="text-base text-gray-500 mb-2">
                {listItems.length === 0 ? 'Inbox zero!' : searchText ? 'No matches' : 'Nothing here'}
              </div>
              <div className="text-[13px] text-gray-400">
                {searchText ? 'No matches for this search.' : listItems.length === 0 ? 'No replies need review.' : `No ${activeFilter === 'skipped' ? 'skipped' : activeFilter === 'sent' ? 'sent' : ''} conversations in this view.`}
              </div>
              {!searchText && activeFilter !== 'all' && (
                <button onClick={() => setActiveFilter('all')} className="mt-3 text-[13px] text-blue-600 underline cursor-pointer">
                  View all conversations
                </button>
              )}
            </div>
          )}
        </div>

        {/* Right: User context — desktop only */}
        {!isMobile && (
          <div className="w-[280px] border-l border-[var(--fog-dark,#d1d5db)] flex flex-col overflow-auto bg-[var(--fog-light,#f9fafb)] shrink-0">
            <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500">
              User Context
            </div>
            {contextContent}
          </div>
        )}
      </div>

      {/* Status bar — desktop only */}
      {!isMobile && (
        <div className="px-4 py-1 bg-[var(--earth-dark,#374151)] text-white/70 text-[11px] shrink-0 flex items-center gap-1">
          {isIdeaSelected
            ? `j/k nav \u00B7 x ${ideaDetail?.status === 'skipped' ? 'unskip' : 'skip'} \u00B7 g generate post \u00B7 1/2 tier select`
            : isReminderMode
              ? `j/k nav \u00B7 a approve reminder \u00B7 x skip reminder \u00B7 r regen \u00B7 \u2318\u23CE approve from editor`
              : `j/k nav \u00B7 a ${canUnapprove ? 'unapprove' : 'approve'} \u00B7 x ${currentStatus === 'skipped' ? 'unskip' : 'skip'} \u00B7 r ${currentStatus === 'sent' ? 'reply again' : activeDraft ? 'regen' : 'generate'}${canCreateReminder ? ' \u00B7 m reminder' : ''} \u00B7 \u2318\u23CE approve from editor`}
        </div>
      )}

      {/* Mobile overlays */}
      {isMobile && (
        <>
          <MobileOverlay open={sidebarOpen} onClose={() => setSidebarOpen(false)} mode="drawer" title="Inbox">
            {sidebarContent}
          </MobileOverlay>
          <MobileOverlay open={infoOpen} onClose={() => setInfoOpen(false)} mode="fullscreen" title="User Context">
            {contextContent}
          </MobileOverlay>
          <MobileOverlay open={previewOpen} onClose={() => setPreviewOpen(false)} mode="fullscreen" title="Preview">
            {mobilePreviewHtml ? (
              <div
                className="p-4 text-[13px] font-[Arial,Helvetica,sans-serif] leading-[1.5] text-[#222] [&_p]:mb-[1em] [&_p:last-child]:mb-0"
                dangerouslySetInnerHTML={{ __html: mobilePreviewHtml }}
              />
            ) : (
              <div className="p-4 text-gray-400 text-[13px]">(empty)</div>
            )}
          </MobileOverlay>
        </>
      )}
    </div>
  );
}

// ─── Mount ──────────────────────────────────────────────────────

function mountInboxQueue(el: Element) {
  if (el.hasAttribute('data-react-mounted')) return;
  el.setAttribute('data-react-mounted', 'true');

  const htmlEl = el as HTMLElement;
  const props: InboxQueueProps = {
    inboxUrl: htmlEl.dataset.inboxUrl || '',
    detailUrl: htmlEl.dataset.detailUrl || '',
    sendQueuedUrl: htmlEl.dataset.sendQueuedUrl || '',
    retryFailedUrl: htmlEl.dataset.retryFailedUrl || '',
    articleIdeaDetailUrl: htmlEl.dataset.articleIdeaDetailUrl || '',
    skipArticleIdeaUrl: htmlEl.dataset.skipArticleIdeaUrl || '',
    unskipArticleIdeaUrl: htmlEl.dataset.unskipArticleIdeaUrl || '',
    generateFromIdeaUrl: htmlEl.dataset.generateFromIdeaUrl || '',
    csrfToken: document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '',
    filter: htmlEl.dataset.filter || 'needs_review',
  };

  mountReactComponent(el as HTMLElement, <InboxQueue {...props} />, 'InboxQueue');
}

function initInboxQueue() {
  document.querySelectorAll('[data-react-component="InboxQueue"]').forEach(mountInboxQueue);
}

document.addEventListener('DOMContentLoaded', initInboxQueue);
document.addEventListener('turbo:load', initInboxQueue);

export { InboxQueue, mountInboxQueue };
export type { InboxQueueProps, Conversation, Message, UserContext };
