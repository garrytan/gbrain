import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { mountReactComponent } from './shared/reactMount';
import autosize from 'autosize';
import { apiFetch, escapeHtml, statusIcon, statusColor } from './shared/helpers';
import type { EmbeddableMedia } from './shared/helpers';
import { useToast, Toast } from './shared/useToast';
import { ItemList, FilterTabs, SidebarSearch } from './shared/ItemList';
import { UserContextPanel } from './shared/UserContextPanel';
import type { ScreeningFlag } from './shared/types';
import { useListNavigation } from './shared/useListNavigation';
import { useHashSelection } from './shared/useHashSelection';
import { useIsMobile } from './shared/useIsMobile';
import { useInFlightActions } from './shared/useInFlightActions';
import { MobileOverlay, MobileHeaderBar } from './shared/MobileLayout';
import DeliveryTimeline from './shared/DeliveryTimeline';
import type { DeliveryEvent } from './shared/DeliveryTimeline';
import SendingProgress from './shared/SendingProgress';

// ─── Types ──────────────────────────────────────────────────────

interface DigestRun {
  id: number;
  frequency: string;
  status: string;
  audience: string;
  special_instructions: string | null;
  total_count: number;
  generated_count: number;
  approved_count: number;
  sent_count: number;
  skipped_count: number;
  failed_count: number;
  triggered_by: string;
  created_at: string;
  generation_started_at: string | null;
  generation_completed_at: string | null;
  sent_at: string | null;
  last_email_completed_at?: string | null;
  writing_voice_name?: string | null;
}

interface EmailSummary {
  id: number;
  user_id: number;
  user_name: string;
  user_email: string;
  status: string;
  subject: string | null;
}

interface EmailDetail {
  id: number;
  user_id: number;
  user_name: string;
  user_email: string;
  status: string;
  generated_subject: string | null;
  generated_body: string | null;
  final_subject: string | null;
  final_body: string | null;
  subject: string | null;
  body: string | null;
  edited: boolean;
  diff: string | null;
  user_context: Record<string, unknown>;
  post_data: Record<string, unknown>;
  personal_references: Record<string, unknown> | null;
  membership_status: string | null;
  affinity_score: number | null;
  admin_summary: string | null;
  social_connections: { provider: string; username: string | null; profile_url: string | null; verified?: boolean }[];
  memories: { category: string; content: string }[];
  location?: string | null;
  applied_at?: string | null;
  approved_at?: string | null;
  lifetime?: boolean;
  recommendation?: string | null;
  affinity_reasoning?: string | null;
  flags?: ScreeningFlag[] | null;
  essays?: Record<string, string | null> | null;
  llm_prompt: string | null;
  llm_response: string | null;
  llm_model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  llm_duration_ms: number | null;
  error_message: string | null;
  generated_at: string | null;
  approved_at: string | null;
  sent_at: string | null;
  delivery_events?: DeliveryEvent[];
  rendered_preview_html?: string | null;
}

interface EmbeddablePost {
  id: number;
  title: string;
  url: string;
}

interface DigestReviewerProps {
  digestRun: DigestRun;
  emailsUrl: string;
  statusUrl: string;
  sendQueuedUrl: string;
  retryFailedUrl: string;
  regenerateUrl: string;
  approveAllUrl: string;
  togglePauseUrl: string;
  forceReadyUrl: string;
  embeddablePosts: EmbeddablePost[];
  embeddableMedia: EmbeddableMedia[];
  csrfToken: string;
}

// (statusIcon, statusColor imported from ./shared/helpers)

// ─── Sub-Components ─────────────────────────────────────────────

function CollapsibleSection({ title, defaultOpen = false, children }: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-t border-[var(--fog-light,#e5e7eb)] mt-3">
      <button
        onClick={() => setOpen(!open)}
        className="w-full text-left py-2 border-0 bg-transparent cursor-pointer text-[13px] font-semibold text-[var(--text-secondary,#6b7280)]"
      >
        {open ? '\u25BC' : '\u25B6'} {title}
      </button>
      {open && <div className="pb-2">{children}</div>}
    </div>
  );
}

function UserContextDebugPanel({ context }: { context: Record<string, unknown> }) {
  if (!context || Object.keys(context).length === 0) return null;

  const renderValue = (val: unknown): string => {
    if (val === null || val === undefined) return '-';
    if (typeof val === 'boolean') return val ? 'Yes' : 'No';
    const str = Array.isArray(val)
      ? val.map(v => typeof v === 'object' ? JSON.stringify(v) : String(v)).join(', ')
      : typeof val === 'object' ? JSON.stringify(val, null, 2)
      : String(val);
    return str.length > 200 ? str.slice(0, 200) + '\u2026' : str;
  };

  return (
    <CollapsibleSection title="User Context">
      <div className="text-xs font-mono break-all overflow-hidden">
        {Object.entries(context).map(([key, val]) => (
          <div key={key} className="mb-1">
            <span className="text-gray-500">{key}:</span>{' '}
            <span className="text-gray-800">{renderValue(val)}</span>
          </div>
        ))}
      </div>
    </CollapsibleSection>
  );
}

function DiffPanel({ diff }: { diff: string | null }) {
  if (!diff) return null;
  return (
    <CollapsibleSection title="Diff (edited)">
      <pre className="text-xs font-mono whitespace-pre-wrap bg-[#fafafa] p-2 rounded m-0">
        {diff.split('\n').map((line, i) => (
          <div key={i} style={{
            color: line.startsWith('+') ? '#059669' : line.startsWith('-') ? '#dc2626' : '#374151',
            background: line.startsWith('+') ? '#ecfdf5' : line.startsWith('-') ? '#fef2f2' : 'transparent',
          }}>
            {line}
          </div>
        ))}
      </pre>
    </CollapsibleSection>
  );
}

function AiLogsPanel({ detail }: { detail: EmailDetail }) {
  const [showPrompt, setShowPrompt] = useState(false);
  const [showResponse, setShowResponse] = useState(false);

  const cost = detail.input_tokens && detail.output_tokens
    ? ((detail.input_tokens * 0.0008 + detail.output_tokens * 0.004) / 1000).toFixed(4)
    : null;

  return (
    <CollapsibleSection title="AI Logs">
      <div className="text-xs">
        <div className="flex gap-4 mb-2 text-gray-500">
          <span>Model: {detail.llm_model || '-'}</span>
          <span>{detail.input_tokens || 0} in / {detail.output_tokens || 0} out</span>
          {detail.llm_duration_ms && <span>{(detail.llm_duration_ms / 1000).toFixed(1)}s</span>}
          {cost && <span>${cost}</span>}
        </div>
        {detail.llm_prompt && (
          <div>
            <button
              onClick={() => setShowPrompt(!showPrompt)}
              className="border-0 bg-transparent cursor-pointer text-xs text-blue-600 p-0"
            >
              {showPrompt ? '\u25BC' : '\u25B6'} Full Prompt
            </button>
            {showPrompt && (
              <div className="relative">
                <button
                  onClick={() => navigator.clipboard.writeText(detail.llm_prompt || '')}
                  className="absolute top-1 right-1 text-[11px] px-1.5 py-0.5 border border-gray-300 rounded-sm bg-white cursor-pointer"
                >
                  Copy
                </button>
                <pre className="text-[11px] font-mono whitespace-pre-wrap bg-gray-50 p-2 rounded max-h-[300px] overflow-y-auto my-1">
                  {detail.llm_prompt}
                </pre>
              </div>
            )}
          </div>
        )}
        {detail.llm_response && (
          <div className="mt-1">
            <button
              onClick={() => setShowResponse(!showResponse)}
              className="border-0 bg-transparent cursor-pointer text-xs text-blue-600 p-0"
            >
              {showResponse ? '\u25BC' : '\u25B6'} Full Response
            </button>
            {showResponse && (
              <div className="relative">
                <button
                  onClick={() => navigator.clipboard.writeText(detail.llm_response || '')}
                  className="absolute top-1 right-1 text-[11px] px-1.5 py-0.5 border border-gray-300 rounded-sm bg-white cursor-pointer"
                >
                  Copy
                </button>
                <pre className="text-[11px] font-mono whitespace-pre-wrap bg-gray-50 p-2 rounded max-h-[300px] overflow-y-auto my-1">
                  {detail.llm_response}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}

function EmbedsReference({ posts, media }: { posts: EmbeddablePost[]; media: EmbeddableMedia[] }) {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const copy = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  return (
    <CollapsibleSection title="Embeds Reference">
      <div className="text-xs">
        {posts.length > 0 && (
          <div className="mb-2">
            <div className="font-semibold mb-1 text-gray-500">Posts</div>
            {posts.slice(0, 10).map(p => (
              <div key={p.id} className="flex items-center gap-1 mb-0.5">
                <span className="text-gray-700 flex-1">{p.title}</span>
                <button
                  onClick={() => copy(`[${p.title}](${p.url})`, `post-${p.id}`)}
                  className="text-[11px] px-1 py-px border border-gray-300 rounded-sm bg-white cursor-pointer whitespace-nowrap"
                >
                  {copiedId === `post-${p.id}` ? 'Copied' : 'Copy link'}
                </button>
              </div>
            ))}
          </div>
        )}
        {media.length > 0 && (
          <div>
            <div className="font-semibold mb-1 text-gray-500">Media</div>
            {media.slice(0, 10).map(m => (
              <div key={m.id} className="flex items-center gap-1 mb-0.5">
                <span className="text-gray-700 flex-1">{`{{media:${m.id}}}`}</span>
                <button
                  onClick={() => copy(`{{media:${m.id}}}`, `media-${m.id}`)}
                  className="text-[11px] px-1 py-px border border-gray-300 rounded-sm bg-white cursor-pointer whitespace-nowrap"
                >
                  {copiedId === `media-${m.id}` ? 'Copied' : 'Copy'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}

function ArticleSelectionPanel({ postData, personalReferences }: {
  postData: Record<string, unknown>;
  personalReferences: Record<string, unknown> | null;
}) {
  const posts = (postData?.posts as Array<Record<string, unknown>>) || [];
  const articleSelections = (postData?.article_selections as Array<{ post_id: number; reason: string }>) || [];
  const refs = personalReferences || {};

  // Build a map of post_id -> reason from article_selections
  const selectionReasons = new Map(articleSelections.map(s => [s.post_id, s.reason]));

  const hasContent = articleSelections.length > 0 || posts.length > 0 || Object.keys(refs).length > 0;
  if (!hasContent) return null;

  const relevanceLabel = (score: number | null | undefined): string => {
    if (score == null) return '';
    if (score >= 0.5) return 'high';
    if (score >= 0.2) return 'medium';
    return 'low';
  };

  const relevanceColor = (label: string): string => {
    if (label === 'high') return '#059669';
    if (label === 'medium') return '#d97706';
    return '#9ca3af';
  };

  const essayRefs = (refs.essay_references as string[]) || [];
  const memoryRefs = (refs.memory_references as string[]) || [];
  const politicianRefs = (refs.politician_references as string[]) || [];
  const personalQuestion = (refs.personal_question as string) || '';

  const hasRefs = essayRefs.length > 0 || memoryRefs.length > 0 || politicianRefs.length > 0 || personalQuestion;

  return (
    <CollapsibleSection title="Article Selection" defaultOpen>
      <div className="text-xs">
        {articleSelections.length > 0 && (
          <div className="mb-2" data-testid="article-selections">
            <div className="font-semibold text-gray-500 mb-1">Top Picks</div>
            {articleSelections.map((sel, i) => {
              const matchedPost = posts.find(p => Number(p.id) === sel.post_id);
              return (
                <div key={sel.post_id} className="mb-1.5 pl-2 border-l-2 border-blue-400">
                  <div className="text-gray-800 font-medium">{matchedPost ? String(matchedPost.title) : `Post #${sel.post_id}`}</div>
                  <div className="text-gray-500 italic">{sel.reason}</div>
                </div>
              );
            })}
          </div>
        )}

        {hasRefs && (
          <div className="mb-2">
            <div className="font-semibold text-gray-500 mb-1">Personal References Used</div>
            {essayRefs.length > 0 && (
              <div className="mb-0.5"><span className="text-gray-400">Essays:</span> {essayRefs.join(', ')}</div>
            )}
            {memoryRefs.length > 0 && (
              <div className="mb-0.5"><span className="text-gray-400">Memories:</span> {memoryRefs.join(', ')}</div>
            )}
            {politicianRefs.length > 0 && (
              <div className="mb-0.5"><span className="text-gray-400">Politicians:</span> {politicianRefs.join(', ')}</div>
            )}
            {personalQuestion && (
              <div className="mb-0.5"><span className="text-gray-400">Question:</span> {personalQuestion}</div>
            )}
          </div>
        )}

        {posts.length > 0 && (
          <div>
            <div className="font-semibold text-gray-500 mb-1">Articles by Relevance</div>
            {[...posts]
              .sort((a, b) => ((b.relevance_score as number) || 0) - ((a.relevance_score as number) || 0))
              .map((post) => {
                const label = relevanceLabel(post.relevance_score as number);
                const channels = (post.channels as string[]) || [];
                const channelMatch = (post.user_channel_match as string[]) || [];
                const hasRead = post.user_has_read as boolean;
                return (
                  <div key={String(post.id)} className="mb-1.5 pl-2 border-l-2" style={{ borderColor: relevanceColor(label) }}>
                    <div className="text-gray-800 font-medium">{String(post.title || 'Untitled')}</div>
                    <div className="text-gray-400">
                      {label && <span style={{ color: relevanceColor(label) }}>{label} relevance</span>}
                      {channels.length > 0 && <span>{label ? ' · ' : ''}Channels: {channels.join(', ')}</span>}
                      {channelMatch.length > 0 && <span className="text-green-600"> (match)</span>}
                      {hasRead && <span className="text-amber-600"> · Already seen</span>}
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}

function BulkRegenerateModal({ open, onClose, regenerateUrl, csrfToken, onSuccess, failedCount }: {
  open: boolean;
  onClose: () => void;
  regenerateUrl: string;
  csrfToken: string;
  onSuccess: () => void;
  failedCount: number;
}) {
  const [scope, setScope] = useState<'all' | 'generated' | 'generated_plus_n' | 'failed'>('generated');
  const [additionalCount, setAdditionalCount] = useState(50);
  const [instructions, setInstructions] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open && textareaRef.current) autosize(textareaRef.current);
    return () => { if (textareaRef.current) autosize.destroy(textareaRef.current); };
  }, [open]);

  // Reset scope if 'failed' is selected but no failures remain
  useEffect(() => {
    if (scope === 'failed' && failedCount === 0) setScope('generated');
  }, [failedCount, scope]);

  if (!open) return null;

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const body: Record<string, string | number> = { scope };
      if (instructions.trim()) body.special_instructions = instructions;
      if (scope === 'generated_plus_n') body.additional_count = additionalCount;
      await apiFetch(regenerateUrl, csrfToken, { method: 'POST', body: JSON.stringify(body) });
      onSuccess();
      onClose();
    } catch {
      setError('Regeneration failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-white rounded-lg shadow-xl w-[460px] max-w-[90vw] p-5"
        onClick={e => e.stopPropagation()}
        data-testid="bulk-regenerate-modal"
      >
        <div className="text-base font-semibold mb-4">Regenerate Digest</div>

        <div className="mb-4">
          <div className="text-sm font-medium mb-2">Scope</div>
          <label className="flex items-center gap-2 mb-1.5 text-[13px] cursor-pointer">
            <input type="radio" name="regen-scope" checked={scope === 'all'} onChange={() => setScope('all')} />
            All — regenerate every email
          </label>
          <label className="flex items-center gap-2 mb-1.5 text-[13px] cursor-pointer">
            <input type="radio" name="regen-scope" checked={scope === 'generated'} onChange={() => setScope('generated')} />
            Already generated — only generated/approved/skipped/failed
          </label>
          {failedCount > 0 && (
            <label className="flex items-center gap-2 mb-1.5 text-[13px] cursor-pointer">
              <input type="radio" name="regen-scope" checked={scope === 'failed'} onChange={() => setScope('failed')} />
              Failed only — retry {failedCount.toLocaleString()} failed {failedCount === 1 ? 'email' : 'emails'}
            </label>
          )}
          <label className="flex items-center gap-2 text-[13px] cursor-pointer">
            <input type="radio" name="regen-scope" checked={scope === 'generated_plus_n'} onChange={() => setScope('generated_plus_n')} />
            Generated and
            <input
              type="number"
              value={additionalCount}
              onChange={e => setAdditionalCount(parseInt(e.target.value) || 0)}
              min={1}
              max={9999}
              disabled={scope !== 'generated_plus_n'}
              className="w-16 px-1.5 py-0.5 border border-gray-300 rounded text-center text-[13px]"
              style={{ opacity: scope !== 'generated_plus_n' ? 0.4 : 1 }}
              data-testid="additional-count-input"
            />
            more
          </label>
        </div>

        <div className="mb-4">
          <div className="text-sm font-medium mb-1">Revision Instructions</div>
          <textarea
            ref={textareaRef}
            value={instructions}
            onChange={e => setInstructions(e.target.value)}
            placeholder="Focus more on housing, less on climate. Make subject lines punchier."
            className="w-full p-2 border border-gray-300 rounded text-[13px] resize-none min-h-[60px] box-border"
          />
        </div>

        {error && <div className="text-[13px] text-red-600 mb-2">{error}</div>}

        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="px-3 py-1.5 text-[13px] border border-gray-300 rounded bg-white cursor-pointer">
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={submitting}
            className="px-3 py-1.5 text-[13px] border-0 rounded bg-blue-600 text-white cursor-pointer"
            style={{ opacity: submitting ? 0.6 : 1 }}
          >
            {submitting ? 'Regenerating...' : 'Regenerate'}
          </button>
        </div>
      </div>
    </div>
  );
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

const STUCK_THRESHOLD_MS = 3 * 60 * 1000; // 3 minutes with no email completions

function GenerationProgress({ run, statusUrl, togglePauseUrl, forceReadyUrl, csrfToken, onComplete }: {
  run: DigestRun;
  statusUrl: string;
  togglePauseUrl: string;
  forceReadyUrl: string;
  csrfToken: string;
  onComplete: (run: DigestRun) => void;
}) {
  const [status, setStatus] = useState(run);
  const intervalRef = useRef<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [errorCount, setErrorCount] = useState(0);
  const completionLog = useRef<{ completed: number; time: number }[]>([]);
  const prevCompletedRef = useRef(run.generated_count + run.skipped_count + (run.failed_count ?? 0));

  const [pausing, setPausing] = useState(false);
  const [forcingReady, setForcingReady] = useState(false);

  // Elapsed time ticker — uses server-provided generation_started_at so it survives page reloads
  const startedAt = useMemo(
    () => status.generation_started_at ? new Date(status.generation_started_at).getTime() : Date.now(),
    [status.generation_started_at]
  );
  useEffect(() => {
    if (!['generating', 'paused'].includes(status.status)) return;
    const tick = () => setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [status.status, startedAt]);

  // Poll for generation status (keep polling when paused to show progress)
  useEffect(() => {
    if (!['generating', 'paused'].includes(status.status)) return;
    intervalRef.current = window.setInterval(async () => {
      try {
        const res = await apiFetch(statusUrl, csrfToken);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const updated = { ...status, ...data };
        const newCompleted = (data.generated_count ?? 0) + (data.skipped_count ?? 0) + (data.failed_count ?? 0);
        if (newCompleted !== prevCompletedRef.current) {
          completionLog.current.push({ completed: newCompleted, time: Date.now() });
          if (completionLog.current.length > 10) completionLog.current.shift();
          prevCompletedRef.current = newCompleted;
        }
        setStatus(updated);
        setErrorCount(0);
        if (data.status !== 'generating') {
          if (intervalRef.current) clearInterval(intervalRef.current);
          onComplete(updated);
        }
      } catch (e) {
        console.error('[GenerationProgress] poll error:', e);
        setErrorCount(prev => prev + 1);
      }
    }, 2000);
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [status.status]);

  const completed = status.generated_count + status.skipped_count + (status.failed_count ?? 0);
  const pct = status.total_count > 0 ? Math.min(Math.round((completed / status.total_count) * 100), 100) : 0;

  // ETA: prefer rolling rate over last ~10 polls (handles queue starvation gracefully).
  // Falls back to global rate when < 3 data points.
  const remaining = status.total_count - completed;
  let etaText: string | null = null;
  if (completed > 10 && remaining > 0 && elapsed > 0) {
    const log = completionLog.current;
    let etaSecs: number;
    if (log.length >= 3) {
      const oldest = log[0];
      const newest = log[log.length - 1];
      const rollingRate = (newest.time - oldest.time) / 1000 / (newest.completed - oldest.completed);
      if (!isFinite(rollingRate) || rollingRate <= 0) {
        etaSecs = Math.round((elapsed / completed) * remaining);
      } else {
        etaSecs = Math.round(rollingRate * remaining);
      }
    } else {
      etaSecs = Math.round((elapsed / completed) * remaining);
    }
    etaText = `~${formatElapsed(etaSecs)} remaining`;
  }

  // "May be stuck" detection: if last completed email was > 3 min ago,
  // or if zero emails have completed and elapsed time exceeds threshold
  const lastCompletedAt = status.last_email_completed_at ? new Date(status.last_email_completed_at).getTime() : null;
  const mayBeStuck = completed < status.total_count && (
    lastCompletedAt != null
      ? (Date.now() - lastCompletedAt) > STUCK_THRESHOLD_MS
      : elapsed * 1000 > STUCK_THRESHOLD_MS
  );

  const handleTogglePause = async () => {
    setPausing(true);
    try {
      const res = await apiFetch(togglePauseUrl, csrfToken, { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        setStatus((prev: DigestRun) => ({ ...prev, status: data.status }));
      }
    } catch (e) {
      // ignore — next poll will catch up
    } finally {
      setPausing(false);
    }
  };

  const handleForceReady = async () => {
    const stranded = status.total_count - completed;
    const msg = stranded > 0
      ? `Force run to Ready for Review? ${stranded} email${stranded === 1 ? '' : 's'} still pending/generating will stay frozen and won't be sent.`
      : 'Force run to Ready for Review?';
    if (!window.confirm(msg)) return;
    setForcingReady(true);
    try {
      const res = await apiFetch(forceReadyUrl, csrfToken, { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        const updated = { ...status, ...data };
        setStatus(updated);
        if (intervalRef.current) clearInterval(intervalRef.current);
        onComplete(updated);
      }
    } catch (e) {
      // ignore — next poll/reload will catch up
    } finally {
      setForcingReady(false);
    }
  };

  const isPaused = status.status === 'paused';

  return (
    <div className={`p-4 rounded-md mb-4 ${isPaused ? 'bg-blue-50' : 'bg-amber-50'}`}>
      <div className="flex items-center justify-between mb-2">
        <div className="font-semibold">{isPaused ? 'Generation paused' : 'Generating emails...'}</div>
        <button
          onClick={handleTogglePause}
          disabled={pausing}
          className={`text-sm px-3 py-1 rounded border ${isPaused
            ? 'border-green-600 text-green-700 hover:bg-green-50'
            : 'border-amber-600 text-amber-700 hover:bg-amber-100'
          } ${pausing ? 'opacity-50' : ''}`}
        >
          {pausing ? '...' : isPaused ? 'Resume' : 'Pause'}
        </button>
      </div>
      <div className="bg-gray-200 rounded h-2 mb-2">
        <div className={`rounded h-2 transition-[width] duration-300 ${isPaused ? 'bg-blue-400' : 'bg-amber-600'}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="text-[13px] text-gray-500 flex flex-wrap items-center gap-x-3">
        <span>{completed} / {status.total_count} ({pct}%)</span>
        {elapsed > 0 && <span>Elapsed: {formatElapsed(elapsed)}</span>}
        {!isPaused && etaText && <span>{etaText}</span>}
        {isPaused && <span className="text-blue-600">Paused — jobs will resume when you click Resume</span>}
      </div>
      {mayBeStuck && (
        <div className="text-[13px] text-amber-800 bg-amber-100 rounded px-2 py-1 mt-2 flex items-center justify-between gap-2">
          <span>Run is stuck — move generated emails into ready-for-review state.</span>
          <button
            onClick={handleForceReady}
            disabled={forcingReady}
            data-testid="force-ready-button"
            className={`shrink-0 text-[12px] px-2 py-0.5 rounded border border-amber-700 text-amber-900 hover:bg-amber-200 ${forcingReady ? 'opacity-50' : ''}`}
            title="Skip stuck emails and move the run to Ready for Review"
          >
            {forcingReady ? 'Forcing...' : 'Force Ready for Review'}
          </button>
        </div>
      )}
      {errorCount >= 3 && (
        <div className="text-[13px] text-red-700 mt-1">
          Having trouble reaching the server. Polling will continue automatically.
        </div>
      )}
    </div>
  );
}

// ─── Main Component ─────────────────────────────────────────────

function DigestReviewer({
  digestRun: initialRun,
  emailsUrl,
  statusUrl,
  sendQueuedUrl,
  retryFailedUrl,
  regenerateUrl,
  approveAllUrl,
  togglePauseUrl,
  forceReadyUrl,
  embeddablePosts,
  embeddableMedia,
  csrfToken,
}: DigestReviewerProps) {
  const [run, setRun] = useState<DigestRun>(initialRun);
  const [emails, setEmails] = useState<EmailSummary[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<EmailDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const { isInFlight, markInFlight, clearInFlight } = useInFlightActions();
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const bodyFocusedRef = useRef(false);
  const [simulateReplyText, setSimulateReplyText] = useState('');
  const [simulateReplyStatus, setSimulateReplyStatus] = useState<string | null>(null);
  const [digestFilter, setDigestFilter] = useState<string>('to_review');
  const digestFilterRef = useRef(digestFilter);
  digestFilterRef.current = digestFilter;
  const [digestSearch, setDigestSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [counts, setCounts] = useState<Record<string, number>>({ to_review: 0, skipped: 0, sent: 0, all: 0, send_failed: 0, generation_failed: 0 });
  const [regenModalOpen, setRegenModalOpen] = useState(false);
  const { toast: actionToast, showToast: showActionToast } = useToast();

  // Debounced search (300ms) — triggers server re-fetch
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(digestSearch), 300);
    return () => clearTimeout(timer);
  }, [digestSearch]);

  // Server-rendered preview state
  const [previewHtml, setPreviewHtml] = useState('');
  const [previewStale, setPreviewStale] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);

  const previewRequestId = useRef(0);
  const refreshPreview = useCallback(async () => {
    if (!selectedId) return;
    const requestId = ++previewRequestId.current;
    setPreviewLoading(true);
    try {
      const url = emailsUrl.replace('.json', `/${selectedId}/preview.json`);
      const res = await apiFetch(url, csrfToken, {
        method: 'POST',
        body: JSON.stringify({ body: editBody }),
      });
      const data = await res.json();
      // Ignore stale response if user switched emails during fetch
      if (requestId !== previewRequestId.current) return;
      setPreviewHtml(data.html ?? '');
      setPreviewStale(false);
    } catch {
      if (requestId === previewRequestId.current) {
        showActionToast('Preview failed to render', 'error');
      }
    } finally {
      if (requestId === previewRequestId.current) {
        setPreviewLoading(false);
      }
    }
  }, [selectedId, editBody, emailsUrl, csrfToken, showActionToast]);

  // Sync selected email ↔ URL hash (e.g. #email-42)
  useHashSelection('email', selectedId, setSelectedId);

  // Build list URL with server-side filter/search params
  const listUrl = useMemo(() => {
    const url = new URL(emailsUrl, window.location.origin);
    url.searchParams.set('filter', digestFilter);
    if (debouncedSearch) url.searchParams.set('q', debouncedSearch);
    return url.pathname + url.search;
  }, [emailsUrl, digestFilter, debouncedSearch]);

  // Refetch counts from server (called after actions)
  const refetchCounts = useCallback(() => {
    const url = new URL(emailsUrl, window.location.origin);
    url.searchParams.set('filter', 'all');
    apiFetch(url.pathname + url.search, csrfToken).then(r => r.json()).then(data => {
      if (data.counts) setCounts(data.counts);
    }).catch(() => {});
  }, [emailsUrl, csrfToken]);

  // Load email list with server-side filtering (refetch on filter/search/run status change).
  // Skip refetch when entering 'sending' — SendingProgress handles list updates via its own polling,
  // and refetching here would clobber the optimistic approved→sending update.
  useEffect(() => {
    if (run.status === 'sending') return;
    apiFetch(listUrl, csrfToken).then(r => r.json()).then(data => {
      const items = data.items || data;
      setEmails(items);
      if (data.counts) setCounts(data.counts);
      if (items.length > 0) {
        // Only auto-select first email if no hash-based selection
        setSelectedId(prev => prev ?? items[0].id);
      }
    });
  }, [listUrl, run.status, refreshKey]);

  // Load detail when selection or run status changes
  useEffect(() => {
    if (!selectedId) return;
    setLoading(true);
    const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
    apiFetch(emailUrl, csrfToken).then(r => r.json()).then(data => {
      setDetail(data);
      setEditSubject(data.subject || '');
      setEditBody(data.body || '');
      setPreviewHtml(data.rendered_preview_html || '');
      setPreviewStale(false);
      setLoading(false);
      // Sync emails array if detail status differs (e.g. email generated
      // between initial list load and detail fetch during generation).
      // Never overwrite optimistic send states with stale backend responses.
      setEmails(prev => {
        const existing = prev.find(e => e.id === data.id);
        if (existing && existing.status !== data.status) {
          if (existing.status === 'sending' || existing.status === 'sent') return prev;
          return prev.map(e => e.id === data.id ? { ...e, status: data.status, subject: data.subject || e.subject } : e);
        }
        return prev;
      });
    }).catch(() => setLoading(false));
  }, [selectedId]);

  // Poll for status transitions (pending/generating → generated, sending → sent)
  useEffect(() => {
    if (!selectedId || !detail || !['generating', 'pending', 'sending'].includes(detail.status)) return;
    const interval = setInterval(() => {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
      apiFetch(emailUrl, csrfToken).then(r => r.json()).then(data => {
        if (!['generating', 'pending', 'sending'].includes(data.status)) {
          setDetail(data);
          setEditSubject(data.subject || '');
          setEditBody(data.body || '');
          setPreviewHtml(data.rendered_preview_html || '');
          setPreviewStale(false);
          updateEmailStatus(selectedId, data.status, data.subject);
          clearInterval(interval);
        }
      });
    }, 2000);
    return () => clearInterval(interval);
  }, [selectedId, detail?.status]);

  // Autosize textarea
  useEffect(() => {
    if (bodyRef.current) autosize(bodyRef.current);
    return () => { if (bodyRef.current) autosize.destroy(bodyRef.current); };
  }, [detail?.id]);

  // Update autosize when body changes
  useEffect(() => {
    if (bodyRef.current) autosize.update(bodyRef.current);
  }, [editBody]);

  const currentIndex = emails.findIndex(e => e.id === selectedId);
  const currentStatus = currentIndex >= 0 ? emails[currentIndex].status : null;
  const isSent = currentStatus === 'sent' || currentStatus === 'sending';

  const { navigateNext, navigatePrev, removeItem } = useListNavigation(emails, selectedId, setSelectedId);

  // ─── State Machine ──────────────────────────────────────────
  //
  //                        DIGEST EMAIL LIFECYCLE
  //
  //   pending ──→ generating ──→ generated ──┬──→ approved ──→ sending ──→ sent
  //                                ↑         │
  //                          [r] regen    [x] skip
  //                                ↑         │
  //                              skipped ←───┘
  //                            [x] unskip
  //
  // ┌─────────────┬────────────┬───────────┬────────────┬────────┐
  // │ State       │ [x]        │ [a]       │ Send       │ [r]    │
  // ├─────────────┼────────────┼───────────┼────────────┼────────┤
  // │ pending     │  -         │  -        │  -         │  -     │
  // │ generating  │  -         │  -        │  -         │  -     │
  // │ generated   │  Skip  ▶   │  Queue ▶  │  Send      │  ↻     │
  // │ approved    │  Skip  ▶   │  -        │  -         │  ↻     │
  // │ skipped     │  Unskip    │  Queue ▶  │  -         │  ↻     │
  // │ sending     │  -         │  -        │  -         │  -     │
  // │ sent        │  -         │  -        │  -         │  -     │
  // └─────────────┴────────────┴───────────┴────────────┴────────┘
  //
  // ▶ = auto-advance to next pending/generated item
  // Batch: "Send All Queued (N)" sends all approved emails
  //
  // Keys: j/k nav · a approve · x skip · e edit · r regen · ⌘⏎
  //
  const isActionable = ['generated', 'approved', 'skipped', 'failed'].includes(currentStatus || '');

  const findNextPending = () => {
    for (let i = currentIndex + 1; i < emails.length; i++) {
      if (emails[i].status === 'pending' || emails[i].status === 'generated') return emails[i].id;
    }
    for (let i = 0; i < currentIndex; i++) {
      if (emails[i].status === 'pending' || emails[i].status === 'generated') return emails[i].id;
    }
    return null;
  };

  const updateEmailStatus = (id: number, status: string, subject?: string, prevStatus?: string) => {
    setEmails(prev => prev.map(e => e.id === id ? { ...e, status, subject: subject || e.subject } : e));
    // Centralized approved_count tracking
    if (status === 'approved' && prevStatus !== 'approved') {
      setRun(prev => ({ ...prev, approved_count: prev.approved_count + 1 }));
    } else if (prevStatus === 'approved' && status !== 'approved') {
      setRun(prev => ({ ...prev, approved_count: Math.max(0, prev.approved_count - 1) }));
    }
    // Refetch server-side counts after status change
    refetchCounts();
  };

  const handleApprove = useCallback(async () => {
    if (!selectedId || !detail || !isActionable || currentStatus === 'approved' || currentStatus === 'failed') return;
    if (isInFlight(selectedId)) return;
    markInFlight(selectedId);
    const capturedId = selectedId;
    const prevSt = currentStatus || 'generated';
    // Optimistic advance
    updateEmailStatus(capturedId, 'approved', editSubject, prevSt);
    showActionToast('Approved');
    const next = findNextPending();
    if (next) setSelectedId(next);

    try {
      const emailUrl = emailsUrl.replace('.json', `/${capturedId}/approve.json`);
      const body: Record<string, string> = {};
      if (editSubject !== detail.generated_subject) body.final_subject = editSubject;
      if (editBody !== detail.generated_body) body.final_body = editBody;
      await apiFetch(emailUrl, csrfToken, { method: 'POST', body: JSON.stringify(body) });
      refetchCounts();
    } catch {
      // Rollback on failure
      updateEmailStatus(capturedId, detail.status);
      showActionToast('Error approving');
    } finally {
      clearInFlight(capturedId);
    }
  }, [selectedId, detail, isActionable, currentStatus, editSubject, editBody, csrfToken, emailsUrl, refetchCounts]);

  const handleSkip = useCallback(async () => {
    if (!selectedId || !isActionable) return;
    if (isInFlight(selectedId)) return;
    markInFlight(selectedId);
    const capturedId = selectedId;
    const prevSt = currentStatus || 'generated';
    const isUnskip = prevSt === 'skipped';

    if (isUnskip) {
      // Unskip: skipped → generated (keep content, stay on current email)
      updateEmailStatus(capturedId, 'generated', undefined, prevSt);
      showActionToast('Unskipped');
    } else {
      // Skip: generated/approved/failed → skipped (advance to next)
      if (digestFilter === 'to_review') {
        removeItem(capturedId, setEmails);
        refetchCounts();
      } else {
        updateEmailStatus(capturedId, 'skipped', undefined, prevSt);
        const next = findNextPending();
        if (next) setSelectedId(next);
      }
      // Clear stale error banner when skipping a failed email
      if (prevSt === 'failed') {
        setDetail(prev => prev ? { ...prev, error_message: null, status: 'skipped' } : prev);
      }
      showActionToast('Skipped');
    }

    try {
      const action = isUnskip ? 'unskip' : 'skip';
      const emailUrl = emailsUrl.replace('.json', `/${capturedId}/${action}.json`);
      await apiFetch(emailUrl, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      // Rollback on failure
      if (!isUnskip && digestFilter === 'to_review') {
        setRefreshKey(k => k + 1); // Trigger refetch to restore
      } else {
        updateEmailStatus(capturedId, prevSt);
      }
      showActionToast(isUnskip ? 'Error unskipping' : 'Error skipping');
    } finally {
      clearInFlight(capturedId);
    }
  }, [selectedId, isActionable, currentStatus, digestFilter, removeItem, emails, csrfToken, emailsUrl, refetchCounts]);

  const handleSendSingle = async () => {
    if (!selectedId || !detail || !isActionable || currentStatus !== 'generated') return;
    if (isInFlight(selectedId)) return;
    markInFlight(selectedId);
    const capturedId = selectedId;
    setLoadingAction('send');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${capturedId}/send_single.json`);
      const body: Record<string, string> = {};
      if (editSubject !== detail.generated_subject) body.final_subject = editSubject;
      if (editBody !== detail.generated_body) body.final_body = editBody;
      await apiFetch(emailUrl, csrfToken, { method: 'POST', body: JSON.stringify(body) });
      updateEmailStatus(capturedId, 'sending', editSubject);
      showActionToast('Sending');
    } finally {
      setLoadingAction(null);
      clearInFlight(capturedId);
    }
  };

  const handleRegenerate = useCallback(async () => {
    if (!selectedId || !isActionable) return;
    if (isInFlight(selectedId)) return;
    markInFlight(selectedId);
    const capturedId = selectedId;
    const prevSt = currentStatus || 'generated';
    setLoadingAction('regenerate');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${capturedId}/regenerate.json`);
      await apiFetch(emailUrl, csrfToken, { method: 'POST' });
      updateEmailStatus(capturedId, 'pending', undefined, prevSt);
      setEditSubject('');
      setEditBody('');
      setDetail(prev => prev ? { ...prev, generated_subject: null, generated_body: null, final_subject: null, final_body: null, subject: '', body: '', diff: null, error_message: null, status: 'pending' } : prev);
    } finally {
      setLoadingAction(null);
      clearInFlight(capturedId);
    }
  }, [selectedId, isActionable, currentStatus, csrfToken, emailsUrl]);

  const sendInFlightRef = useRef(false);

  const handleSendQueued = async () => {
    if (sendInFlightRef.current) return;
    sendInFlightRef.current = true;

    const count = approvedCount;
    if (!count || !confirm(`Send ${count} queued emails?`)) {
      sendInFlightRef.current = false;
      return;
    }
    // Optimistic update FIRST — before the await, so UI updates immediately
    // and no stale detail fetch can overwrite the state
    setEmails(prev => prev.map(e => e.status === 'approved' ? { ...e, status: 'sending' } : e));
    setRun(prev => ({ ...prev, approved_count: 0 }));
    showActionToast(`Sending ${count} emails...`);
    setLoadingAction('sendQueued');
    try {
      const res = await apiFetch(sendQueuedUrl, csrfToken, { method: 'POST' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Server error (${res.status})`);
      }
      setRun(prev => ({ ...prev, status: 'sending' }));
    } catch (e) {
      // Revert optimistic update
      setEmails(prev => prev.map(em => em.status === 'sending' ? { ...em, status: 'approved' } : em));
      setRun(prev => ({ ...prev, approved_count: count }));
      showActionToast(`Error: ${e instanceof Error ? e.message : 'Failed to send'}`);
    } finally {
      setLoadingAction(null);
      sendInFlightRef.current = false;
    }
  };

  const handleApproveAll = async () => {
    const count = generatedCount;
    if (!count) return;
    // Optimistic update
    setEmails(prev => prev.map(e => e.status === 'generated' ? { ...e, status: 'approved' } : e));
    setRun(prev => ({ ...prev, approved_count: prev.approved_count + count }));
    showActionToast(`Queued ${count} emails`);
    setLoadingAction('approveAll');
    try {
      await apiFetch(approveAllUrl, csrfToken, { method: 'POST' });
    } catch {
      // Rollback on failure
      setEmails(prev => prev.map(e => e.status === 'approved' ? { ...e, status: 'generated' } : e));
      setRun(prev => ({ ...prev, approved_count: Math.max(0, prev.approved_count - count) }));
      showActionToast('Error queueing all');
    } finally {
      setLoadingAction(null);
    }
  };

  const handleRetryFailed = async () => {
    const sendFailedCount = counts.send_failed || 0;
    if (!sendFailedCount || !confirm(`This will SEND ${sendFailedCount} emails to real users.\n\nThese are emails that were generated successfully but failed during delivery.\n\nContinue?`)) return;
    setLoadingAction('retryFailed');
    showActionToast(`Resending ${sendFailedCount} failed emails...`);
    try {
      const res = await apiFetch(retryFailedUrl, csrfToken, { method: 'POST' });
      const data = await res.json();
      showActionToast(`Sent ${data.sent}${data.failed ? `, ${data.failed} failed` : ''}`);
    } finally {
      setLoadingAction(null);
    }
  };

  const handleSimulateReply = async () => {
    if (!selectedId || !simulateReplyText.trim()) return;
    setSimulateReplyStatus('sending');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}/simulate_reply.json`);
      await apiFetch(emailUrl, csrfToken, { method: 'POST', body: JSON.stringify({ body: simulateReplyText }) });
      setSimulateReplyStatus('sent');
      setSimulateReplyText('');
      setTimeout(() => setSimulateReplyStatus(null), 3000);
    } catch {
      setSimulateReplyStatus('error');
      setTimeout(() => setSimulateReplyStatus(null), 3000);
    }
  };

  // ─── Keyboard shortcuts ─────────────────────────────────────
  //
  // ┌──────────────────┐
  // │   BROWSING       │ ← default state (no INPUT/TEXTAREA focused)
  // │                  │
  // │ j/k = navigate   │
  // │ a = approve      │
  // │ x = skip/unskip  │
  // │ e = focus editor │
  // │ r = regenerate   │
  // │ ←/→ = prev/next  │
  // └───────┬──────────┘
  //         │ press 'e' or click textarea/input
  //         ▼
  // ┌──────────────────┐
  // │   EDITING        │ ← activeElement is INPUT/TEXTAREA/SELECT
  // │                  │
  // │ Esc = blur       │
  // │ ⌘⏎ = approve    │
  // │ all other keys   │
  // │   = type normally│
  // │                  │
  // │ ⌘/ctrl/alt+key   │
  // │ = pass to browser│
  // └───────┬──────────┘
  //         │ Esc or blur
  //         ▼
  //      BROWSING
  //
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const isNavKey = ['j', 'k', 'ArrowDown', 'ArrowUp'].includes(e.key);
      if (!isNavKey && selectedId && isInFlight(selectedId)) return;

      const target = e.target as HTMLElement;
      const isEditing = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';

      if (isEditing) {
        if (e.key === 'Escape') {
          e.preventDefault();
          (target as HTMLElement).blur();
        }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          handleApprove();
        }
        return;
      }

      // Cmd+Enter / Ctrl+Enter: approve from anywhere
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handleApprove();
        return;
      }

      // Never intercept browser shortcuts (Cmd+R, Ctrl+R, etc.)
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
        case 'ArrowLeft':
          navigatePrev();
          break;
        case 'ArrowRight':
          navigateNext();
          break;
        case 'a':
          e.preventDefault();
          handleApprove();
          break;
        case 'x':
          e.preventDefault();
          handleSkip();
          break;
        case 'e':
          e.preventDefault();
          if (isActionable && currentStatus !== 'failed' && bodyRef.current) bodyRef.current.focus();
          break;
        case 'r':
          e.preventDefault();
          handleRegenerate();
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [emails, selectedId, editSubject, editBody, isActionable, handleApprove, handleSkip, handleRegenerate]);

  // Derive local counts for status-specific UI elements (approved queue, sending spinner)
  const approvedCount = emails.filter(e => e.status === 'approved').length;
  const pendingCount = emails.filter(e => ['pending', 'generated'].includes(e.status)).length;
  const generatedCount = emails.filter(e => e.status === 'generated').length;
  const sendingCount = emails.filter(e => e.status === 'sending').length;
  const failedCount = emails.filter(e => e.status === 'failed').length;

  // Poll email list while any are sending (to update left panel status dots).
  // Disabled when run.status === 'sending' — SendingProgress handles polling then.
  useEffect(() => {
    if (sendingCount === 0 || run.status === 'sending') return;
    const interval = setInterval(() => {
      apiFetch(listUrl, csrfToken).then(r => r.json()).then((resp) => {
        const data: EmailSummary[] = resp.items || resp;
        if (resp.counts) setCounts(resp.counts);
        // Selective merge: update sending/approved → terminal transitions
        if (digestFilterRef.current === 'to_review') {
          // Remove done items from to_review filter.
          // Note: sent emails are excluded by the to_review server filter,
          // so they'll be missing from `data` rather than having status 'sent'.
          setEmails(prev => {
            const toRemove = new Set<number>();
            prev.forEach(local => {
              if (local.status === 'sending' || local.status === 'approved') {
                const remote = data.find((d: EmailSummary) => d.id === local.id);
                if (!remote || remote.status === 'sent') {
                  toRemove.add(local.id);
                }
              }
            });
            if (toRemove.size > 0) {
              const filtered = prev.filter(e => !toRemove.has(e.id));
              if (filtered.length === 0) {
                setSelectedId(null);
              } else if (toRemove.has(selectedId!)) {
                setSelectedId(filtered[0].id);
              }
              return filtered;
            }
            return prev;
          });
        } else {
          setEmails(prev => prev.map(local => {
            const remote = data.find((d: EmailSummary) => d.id === local.id);
            if (local.status === 'sending' || local.status === 'approved') {
              if (!remote) return { ...local, status: 'sent' };
              if (remote.status === 'sent') return { ...local, status: 'sent' };
            }
            return local;
          }));
        }
        // If selected email just transitioned to sent, refetch detail
        const selectedRemote = data.find(d => d.id === selectedId);
        if (selectedRemote && selectedRemote.status === 'sent') {
          const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
          apiFetch(emailUrl, csrfToken).then(r => r.json()).then(setDetail);
        }
      });
    }, 3000);
    return () => clearInterval(interval);
  }, [sendingCount, run.status, selectedId, listUrl, csrfToken]);

  // Mobile layout state
  const isMobile = useIsMobile();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const handleSidebarSelect = useCallback((id: number) => {
    setSelectedId(id);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  // ─── Extracted content (rendered once, placed in desktop panel or mobile overlay) ───

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[var(--fog-light,#f9fafb)]">
      <div className="p-3 border-b border-[var(--fog-dark,#d1d5db)]">
        <div className="text-sm font-semibold">
          {run.frequency.charAt(0).toUpperCase() + run.frequency.slice(1)} Digest
        </div>
        <div className="text-xs text-gray-500 mt-0.5">
          {new Date(run.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
          {run.writing_voice_name && <span className="ml-2 text-gray-400">· {run.writing_voice_name}</span>}
        </div>
        <FilterTabs
          active={digestFilter}
          onChange={setDigestFilter}
          tabs={[
            { key: 'to_review', label: 'To Review' },
            { key: 'failed', label: 'Failed' },
            { key: 'skipped', label: 'Skipped' },
            { key: 'sent', label: 'Sent' },
            { key: 'all', label: 'All' },
          ]}
        />
        <div className="text-[11px] text-gray-400 mt-1 mb-1.5">
          {run.total_count} users | {approvedCount} queued | {counts.skipped || 0} skipped | {pendingCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{(counts.sent || 0) > 0 ? ` | ${counts.sent} sent` : ''}{(counts.send_failed || 0) > 0 ? ` | ${counts.send_failed} send failed` : ''}{(counts.generation_failed || 0) > 0 ? ` | ${counts.generation_failed} gen failed` : ''}
        </div>
        <SidebarSearch value={digestSearch} onChange={setDigestSearch} placeholder="Search by name or email..." />
      </div>
      <ItemList
        items={emails.map(e => ({ id: e.id, label: e.user_name, subLabel: e.user_email, status: e.status }))}
        selectedId={selectedId}
        onSelect={handleSidebarSelect}
      />
    </div>
  );

  const contextContent = detail ? (
    <div className="flex-1 overflow-y-auto">
      <UserContextPanel
        name={detail.user_name}
        email={detail.user_email}
        userId={detail.user_id}
        affinityScore={detail.affinity_score}
        adminSummary={detail.admin_summary}
        membershipStatus={detail.membership_status}
        location={detail.location}
        appliedAt={detail.applied_at}
        approvedAt={detail.approved_at}
        lifetime={detail.lifetime}
        recommendation={detail.recommendation}
        affinityReasoning={detail.affinity_reasoning}
        flags={detail.flags}
        essays={detail.essays}
        socialConnections={detail.social_connections || []}
        memories={detail.memories || []}
        csrfToken={csrfToken}
      >
        <div className="px-3">
          <ArticleSelectionPanel postData={detail.post_data} personalReferences={detail.personal_references} />
        </div>
      </UserContextPanel>
      <div className="px-3 pb-3">
        <EmbedsReference posts={embeddablePosts} media={embeddableMedia} />
        <DiffPanel diff={detail.diff} />
        <AiLogsPanel detail={detail} />
        <UserContextDebugPanel context={detail.user_context} />
      </div>
    </div>
  ) : (
    <div className="p-6 text-gray-400 text-[13px] text-center">Select a user</div>
  );

  return (
    <div className="flex flex-col h-full font-sans relative">
      <Toast message={actionToast} />
      <BulkRegenerateModal
        open={regenModalOpen}
        onClose={() => setRegenModalOpen(false)}
        regenerateUrl={regenerateUrl}
        csrfToken={csrfToken}
        failedCount={run.failed_count ?? 0}
        onSuccess={() => {
          setRun(prev => ({ ...prev, status: 'generating' }));
          setRefreshKey(k => k + 1);
        }}
      />

      {/* Mobile header bar */}
      {isMobile && (
        <MobileHeaderBar
          title={detail ? detail.user_name : 'Digest'}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenInfo={() => setInfoOpen(true)}
        />
      )}

      {/* Three-pane row */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left pane: user list (desktop only) */}
        {!isMobile && (
          <div className="w-60 border-r border-[var(--fog-dark,#d1d5db)] flex flex-col shrink-0">
            {sidebarContent}
          </div>
        )}

        {/* Center pane: email editor */}
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
          {/* Top bar */}
          <div className={`px-3 py-2 border-b border-[var(--fog-dark,#d1d5db)] flex items-center justify-between bg-[#fafafa] shrink-0 flex-wrap gap-1`}>
            <div className={`${isMobile ? 'text-[11px]' : 'text-[13px]'} text-gray-500`}>
              {approvedCount} queued | {counts.skipped || 0} skipped | {pendingCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{(counts.sent || 0) > 0 ? ` | ${counts.sent} sent` : ''}{(counts.send_failed || 0) > 0 ? ` | ${counts.send_failed} send failed` : ''}{(counts.generation_failed || 0) > 0 ? ` | ${counts.generation_failed} gen failed` : ''}
            </div>
            <div className={`flex ${isMobile ? 'gap-1.5' : 'gap-2'}`}>
              {generatedCount > 0 && (
                <button
                  onClick={handleApproveAll}
                  disabled={loadingAction === 'approveAll'}
                  className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white bg-blue-600 cursor-pointer`}
                  style={{ opacity: loadingAction === 'approveAll' ? 0.6 : 1 }}
                >
                  {loadingAction === 'approveAll' ? 'Queueing...' : `Queue All (${generatedCount})`}
                </button>
              )}
              <button
                onClick={() => setRegenModalOpen(true)}
                className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border border-gray-300 bg-white text-gray-700 cursor-pointer`}
                data-testid="bulk-regenerate-btn"
              >
                Regenerate...
              </button>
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
              {(counts.send_failed || 0) > 0 && (
                <button
                  onClick={handleRetryFailed}
                  disabled={loadingAction === 'retryFailed'}
                  className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white bg-amber-600 cursor-pointer`}
                  style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
                >
                  {loadingAction === 'retryFailed' ? 'Resending...' : `Resend ${counts.send_failed} Failed`}
                </button>
              )}
            </div>
          </div>

          {/* Generation progress */}
          {(run.status === 'generating' || run.status === 'paused') && (
            <div className="p-4">
              <GenerationProgress run={run} statusUrl={statusUrl} togglePauseUrl={togglePauseUrl} forceReadyUrl={forceReadyUrl} csrfToken={csrfToken} onComplete={setRun} />
            </div>
          )}

          {/* Sending progress */}
          {run.status === 'sending' && (
            <div className="p-4">
              <SendingProgress
                run={run}
                statusUrl={statusUrl}
                listUrl={listUrl}
                csrfToken={csrfToken}
                onComplete={setRun}
                onEmailsUpdate={(items, counts) => {
                  setEmails(items as EmailSummary[]);
                  if (counts) setCounts(counts);
                }}
              />
            </div>
          )}

          {/* Email detail */}
          {loading ? (
            <div className="p-6 text-gray-400">Loading...</div>
          ) : detail ? (
            <>
            <div className="flex-1 overflow-auto p-4 relative">
              {/* Sending overlay */}
              {currentStatus === 'sending' && (
                <div className="absolute inset-0 bg-white/70 flex items-center justify-center z-10">
                  <div className="text-center">
                    <div className="inline-block w-6 h-6 border-2 border-gray-300 border-t-emerald-600 rounded-full animate-spin mb-2" />
                    <div className="text-sm text-gray-600 font-medium">Sending...</div>
                  </div>
                </div>
              )}
              {/* Header */}
              <div className="text-[13px] text-gray-500 mb-3 flex justify-between items-start">
                <div>
                  <div>To: {detail.user_email} <a href={`/admin/users/${detail.user_id}`} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-500 no-underline ml-1.5">[View User]</a></div>
                  <div>From: garry@garryslist.org</div>
                </div>
                {isActionable && (
                  <button
                    onClick={handleRegenerate}
                    disabled={!isActionable || !!loadingAction}
                    className="px-2.5 py-1 text-xs border border-gray-300 rounded bg-white text-gray-500"
                    style={{
                      cursor: !isActionable || loadingAction ? 'default' : 'pointer',
                      opacity: loadingAction === 'regenerate' ? 0.6 : 1,
                    }}
                  >
                    {loadingAction === 'regenerate' ? 'Regenerating...' : '\u21BB Regenerate'}
                  </button>
                )}
              </div>

              {/* Delivery timeline for sent emails */}
              {detail.delivery_events && detail.delivery_events.length > 0 && (
                <div className="mb-3">
                  <DeliveryTimeline events={detail.delivery_events} />
                </div>
              )}

              {/* Generating indicator */}
              {(detail.status === 'pending' || detail.status === 'generating') && !editBody && (
                <div className="flex items-center gap-2 p-3 mb-3 bg-blue-50 border border-blue-200 rounded-md text-[13px] text-blue-700">
                  <span className="inline-block w-3.5 h-3.5 border-2 border-blue-300 border-t-blue-700 rounded-full animate-spin" />
                  Generating email...
                </div>
              )}

              {/* Subject */}
              <div className="mb-3">
                <label className="text-xs text-gray-500 block mb-0.5">Subject</label>
                <input
                  type="text"
                  value={editSubject}
                  onChange={e => setEditSubject(e.target.value)}
                  className="w-full p-2 border border-gray-300 rounded text-sm box-border bg-white"
                />
              </div>

              {/* Body: side-by-side editor + preview */}
              <div className={`flex gap-4 mb-3${isMobile ? ' flex-col' : ''}`}>
                {/* Markdown editor */}
                <div className="flex-1 min-w-0">
                  {!isMobile && <label className="text-xs text-gray-500 block mb-0.5">Markdown</label>}
                  <textarea
                    ref={bodyRef}
                    value={editBody}
                    onChange={e => { setEditBody(e.target.value); setPreviewStale(true); }}
                    onFocus={() => { bodyFocusedRef.current = true; }}
                    onBlur={() => { bodyFocusedRef.current = false; }}
                    className="w-full p-2 border border-gray-300 rounded text-sm font-[Arial,Helvetica,sans-serif] leading-normal resize-none min-h-[200px] box-border bg-white"
                  />
                  {isMobile && (
                    <button
                      onClick={() => setPreviewOpen(true)}
                      className="mt-2 px-3 py-1.5 text-[13px] border border-gray-300 rounded bg-white text-gray-600 cursor-pointer"
                      data-testid="mobile-preview-btn"
                    >
                      Preview
                    </button>
                  )}
                </div>
                {/* Server-rendered preview — desktop only */}
                {!isMobile && (
                  <div className="flex-1 min-w-0">
                    <label className="text-xs text-gray-500 block mb-0.5">Preview</label>
                    <div className="relative">
                      <div
                        className="p-2 border border-gray-300 rounded text-sm font-[Arial,Helvetica,sans-serif] leading-normal min-h-[200px] bg-white break-words text-[#222]"
                        dangerouslySetInnerHTML={{ __html: previewHtml }}
                      />
                      {previewStale && (
                        <div className="absolute inset-0 bg-white/60 flex items-center justify-center rounded">
                          <button
                            onClick={refreshPreview}
                            disabled={previewLoading}
                            className="px-4 py-2 bg-gray-700 text-white rounded text-sm hover:bg-gray-800 disabled:opacity-50"
                          >
                            {previewLoading ? 'Rendering...' : 'Refresh Preview'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Error */}
              {detail.error_message && (
                <div className="bg-red-50 border border-red-200 rounded p-2 text-[13px] text-red-600 mb-3">
                  {detail.error_message}
                </div>
              )}

              {/* Simulate Reply (dev-only, for sent/sending emails) */}
              {isSent && (
                <div className="mb-4 p-3 bg-green-50 border border-green-200 rounded-md">
                  <div className="text-xs font-semibold mb-1.5 text-green-800">Simulate Reply</div>
                  <textarea
                    value={simulateReplyText}
                    onChange={e => setSimulateReplyText(e.target.value)}
                    placeholder="Type a simulated reply from this user..."
                    className="w-full min-h-[60px] p-2 text-[13px] border border-gray-300 rounded resize-y font-[inherit]"
                  />
                  <div className="flex items-center gap-2 mt-1.5">
                    <button
                      onClick={handleSimulateReply}
                      disabled={!simulateReplyText.trim() || simulateReplyStatus === 'sending'}
                      className="px-3 py-1 text-xs border-0 rounded bg-green-800 text-white"
                      style={{
                        cursor: simulateReplyText.trim() && simulateReplyStatus !== 'sending' ? 'pointer' : 'default',
                        opacity: !simulateReplyText.trim() || simulateReplyStatus === 'sending' ? 0.5 : 1,
                      }}
                    >
                      {simulateReplyStatus === 'sending' ? 'Sending...' : 'Send Reply'}
                    </button>
                    {simulateReplyStatus === 'sent' && <span className="text-xs text-green-800">Reply created! Check user's Emails tab.</span>}
                    {simulateReplyStatus === 'error' && <span className="text-xs text-red-600">Failed to simulate reply</span>}
                  </div>
                </div>
              )}
            </div>

            {/* Actions - pinned at bottom of center pane */}
            {(() => {
              const btnText = isMobile ? 'text-[11px]' : 'text-[13px]';
              const btnPad = isMobile ? 'px-2 py-1' : 'px-3 py-1.5';
              return (
              <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
                <button
                  onClick={handleSkip}
                  disabled={!isActionable || !!loadingAction}
                  className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white`}
                  style={{
                    cursor: !isActionable || loadingAction ? 'default' : 'pointer',
                    opacity: !isActionable || loadingAction === 'skip' ? 0.6 : 1,
                  }}
                >
                  {loadingAction === 'skip' ? (currentStatus === 'skipped' ? 'Unskipping...' : 'Skipping...') : currentStatus === 'skipped' ? '[x] Unskip' : '[x] Skip'}
                </button>
                <button
                  onClick={handleApprove}
                  disabled={!isActionable || currentStatus === 'approved' || currentStatus === 'failed' || !!loadingAction}
                  className={`${btnPad} ${btnText} border-0 rounded text-white ${
                    isActionable && currentStatus !== 'approved' && currentStatus !== 'failed' ? 'bg-blue-600 cursor-pointer' : 'bg-gray-400 cursor-default'
                  }`}
                  style={{ opacity: loadingAction === 'approve' ? 0.6 : 1 }}
                >
                  {loadingAction === 'approve' ? 'Approving...' : <>{isMobile ? '' : '[a] '}Approve & Queue {'\u25B6'}</>}
                </button>
                <button
                  onClick={handleSendSingle}
                  disabled={!isActionable || currentStatus !== 'generated' || !!loadingAction}
                  className={`${btnPad} ${btnText} border-0 rounded text-white ${
                    isActionable && currentStatus === 'generated' ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-400 cursor-default'
                  }`}
                  style={{ opacity: loadingAction === 'send' ? 0.6 : 1 }}
                >
                  {isSent ? 'Sent' : loadingAction === 'send' ? 'Sending...' : 'Approve & Send'}
                </button>
                {!isMobile && (
                  <>
                    <div className="flex-1" />
                    {generatedCount > 0 && (
                      <button
                        onClick={handleApproveAll}
                        disabled={loadingAction === 'approveAll'}
                        className={`${btnPad} ${btnText} rounded border-0 text-white bg-blue-600 cursor-pointer`}
                        style={{ opacity: loadingAction === 'approveAll' ? 0.6 : 1 }}
                      >
                        {loadingAction === 'approveAll' ? 'Queueing...' : `Queue All (${generatedCount})`}
                      </button>
                    )}
                    <button
                      onClick={handleSendQueued}
                      disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                      className={`${btnPad} ${btnText} rounded border-0 text-white ${
                        approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                      }`}
                      style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
                    >
                      {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
                    </button>
                    {(counts.send_failed || 0) > 0 && (
                      <button
                        onClick={handleRetryFailed}
                        disabled={loadingAction === 'retryFailed'}
                        className={`${btnPad} ${btnText} rounded border-0 text-white bg-amber-600 cursor-pointer`}
                        style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
                      >
                        {loadingAction === 'retryFailed' ? 'Resending...' : `Resend ${counts.send_failed} Failed`}
                      </button>
                    )}
                  </>
                )}
              </div>
              );
            })()}
            </>
          ) : (
            <div className="p-6 text-gray-400">Select a user to review their email</div>
          )}
        </div>

        {/* Right pane: user context + panels (desktop only) */}
        {!isMobile && (
          <div className="w-[280px] border-l border-[var(--fog-dark,#d1d5db)] flex flex-col overflow-auto bg-[var(--fog-light,#f9fafb)] shrink-0">
            <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500">
              User Context
            </div>
            {contextContent}
          </div>
        )}
      </div>

      {/* Status bar (desktop only) */}
      {!isMobile && (
        <div className="px-4 py-1 bg-[var(--earth-dark,#374151)] text-white/70 text-[11px] shrink-0 flex items-center gap-1">
          {`j/k nav \u00B7 a approve \u00B7 x ${currentStatus === 'skipped' ? 'unskip' : 'skip'} \u00B7 e edit \u00B7 r regen \u00B7 \u2318\u23CE approve from editor`}
        </div>
      )}

      {/* Mobile overlays */}
      {isMobile && (
        <>
          <MobileOverlay open={sidebarOpen} onClose={() => setSidebarOpen(false)} mode="drawer" title="Digest">
            {sidebarContent}
          </MobileOverlay>
          <MobileOverlay open={infoOpen} onClose={() => setInfoOpen(false)} mode="fullscreen" title="User Context">
            {contextContent}
          </MobileOverlay>
          <MobileOverlay open={previewOpen} onClose={() => setPreviewOpen(false)} mode="fullscreen" title="Preview">
            {previewHtml ? (
              <div className="relative">
                <div
                  className="p-4 text-sm font-[Arial,Helvetica,sans-serif] leading-normal text-[#222] break-words"
                  dangerouslySetInnerHTML={{ __html: previewHtml }}
                />
                {previewStale && (
                  <div className="absolute inset-0 bg-white/60 flex items-center justify-center">
                    <button
                      onClick={refreshPreview}
                      disabled={previewLoading}
                      className="px-4 py-2 bg-gray-700 text-white rounded text-sm hover:bg-gray-800 disabled:opacity-50"
                    >
                      {previewLoading ? 'Rendering...' : 'Refresh Preview'}
                    </button>
                  </div>
                )}
              </div>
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

function mountDigestReviewer(elementId: string) {
  const el = document.getElementById(elementId);
  if (!el) return;

  const props: DigestReviewerProps = {
    digestRun: JSON.parse(el.dataset.digestRun || '{}'),
    emailsUrl: el.dataset.emailsUrl || '',
    statusUrl: el.dataset.statusUrl || '',
    sendQueuedUrl: el.dataset.sendQueuedUrl || '',
    retryFailedUrl: el.dataset.retryFailedUrl || '',
    regenerateUrl: el.dataset.regenerateUrl || '',
    approveAllUrl: el.dataset.approveAllUrl || '',
    togglePauseUrl: el.dataset.togglePauseUrl || '',
    forceReadyUrl: el.dataset.forceReadyUrl || '',
    embeddablePosts: JSON.parse(el.dataset.embeddablePosts || '[]'),
    embeddableMedia: JSON.parse(el.dataset.embeddableMedia || '[]'),
    csrfToken: el.dataset.csrfToken || '',
  };

  mountReactComponent(el, <DigestReviewer {...props} />, 'DigestReviewer');
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-react-component="DigestReviewer"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountDigestReviewer(el.id);
    }
  });
});

document.addEventListener('turbo:load', () => {
  document.querySelectorAll('[data-react-component="DigestReviewer"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountDigestReviewer(el.id);
    }
  });
});

export { DigestReviewer, mountDigestReviewer };
export type { DigestReviewerProps, DigestRun, EmailSummary, EmailDetail };
