import React, { useState } from 'react';
import { Spinner } from './shared';
import { EditNote, EditPlan, VersionEntry, PostOrigin } from './types';

// ─── Reused EditNoteCard from EditPlanView ────────────────────

function EditNoteCard({ edit, index }: { edit: EditNote; index: number }) {
  const statusConfig: Record<string, { bg: string; label: string; icon: React.ReactNode }> = {
    pending: {
      bg: 'bg-fog',
      label: 'Pending',
      icon: <span className="w-2 h-2 rounded-full bg-hills/40" />,
    },
    executing: {
      bg: 'bg-blue-50',
      label: 'Executing...',
      icon: <Spinner className="h-3 w-3 text-blue-500" />,
    },
    done: {
      bg: 'bg-green-50',
      label: 'Done',
      icon: (
        <svg className="h-3.5 w-3.5 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
        </svg>
      ),
    },
    failed: {
      bg: 'bg-red-50',
      label: 'Failed',
      icon: (
        <svg className="h-3.5 w-3.5 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
        </svg>
      ),
    },
  };

  const status = statusConfig[edit.status] || statusConfig.pending;
  const typeLabel = edit.type === 'revise_section' ? 'Revise'
    : edit.type === 'revise_full' ? 'Full Rewrite'
    : edit.type === 'enhance_outline' ? 'Outline'
    : edit.type === 'source_audit' ? 'Source Audit'
    : edit.type === 'revise_research' ? 'Research'
    : edit.type === 'generate_body' ? 'Generate Body'
    : edit.type;

  return (
    <div className={`${status.bg} rounded-lg border border-fog-dark/50 overflow-hidden`}>
      <div className="flex items-center gap-2 px-3 py-2 border-b border-fog-dark/30">
        {status.icon}
        <span className="text-xs font-semibold text-earth-dark">
          {index + 1}. {typeLabel}
        </span>
        {edit.section_header && (
          <span className="text-xs text-hills">— {edit.section_header}</span>
        )}
        <span className={`ml-auto text-[10px] font-medium uppercase tracking-wider ${
          edit.status === 'done' ? 'text-green-700' : edit.status === 'failed' ? 'text-red-700' : 'text-hills'
        }`}>
          {status.label}
        </span>
      </div>
      {edit.editorial_notes && (
        <div className="px-3 py-2">
          <p className="text-xs text-earth leading-relaxed">{edit.editorial_notes}</p>
        </div>
      )}
      {edit.new_sources && edit.new_sources.length > 0 && (
        <div className="px-3 py-2 border-t border-fog-dark/20">
          <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">New Sources</p>
          {edit.new_sources.map((src, i) => (
            <p key={i} className="text-xs text-earth/80">{src}</p>
          ))}
        </div>
      )}
      {edit.error && (
        <div className="px-3 py-2 bg-red-50 border-t border-red-200">
          <p className="text-xs text-red-700">{edit.error}</p>
        </div>
      )}
    </div>
  );
}

// ─── Trigger badge colors ─────────────────────────────────────

const TRIGGER_COLORS: Record<string, { bg: string; text: string; label: string }> = {
  regeneration: { bg: 'bg-blue-100', text: 'text-blue-700', label: 'Regenerated' },
  reingest: { bg: 'bg-blue-100', text: 'text-blue-700', label: 'Reingested' },
  writer_chat: { bg: 'bg-bridge/10', text: 'text-bridge-dark', label: 'Writer Chat' },
  manual: { bg: 'bg-fog-dark/30', text: 'text-earth', label: 'Manual Edit' },
  fact_check: { bg: 'bg-yellow-100', text: 'text-yellow-800', label: 'Fact Check' },
  restore: { bg: 'bg-purple-100', text: 'text-purple-700', label: 'Restored' },
};

function TriggerBadge({ trigger }: { trigger: string }) {
  const config = TRIGGER_COLORS[trigger] || { bg: 'bg-fog', text: 'text-hills', label: trigger };
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ${config.bg} ${config.text}`}>
      {config.label}
    </span>
  );
}

// ─── Relative time helper ─────────────────────────────────────

function relativeTime(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diffMs = now - then;
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
}

// ─── X icon ───────────────────────────────────────────────────

function XIcon({ className }: { className?: string }) {
  return (
    <svg className={className || "w-3.5 h-3.5"} viewBox="0 0 24 24" fill="currentColor">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/>
    </svg>
  );
}

// ─── Source Card (single source within origin) ────────────────

function SourceCard({ source }: { source: import('./types').OriginSource }) {
  const isTweet = source.source_type === 'tweet';
  const roleLabel = source.role === 'root' ? 'Primary'
    : source.role === 'quoted' ? 'Quoted'
    : source.role === 'reply' ? 'Reply'
    : source.role === 'related' ? 'Related'
    : source.role;

  return (
    <div className="border border-fog-dark/30 rounded-lg p-3 space-y-1.5">
      {/* Header: role badge + author + date */}
      <div className="flex items-center gap-2">
        <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${
          source.role === 'root' ? 'bg-bridge/10 text-bridge-dark' : 'bg-fog text-hills'
        }`}>
          {roleLabel}
        </span>
        {isTweet && <XIcon className="w-3 h-3 text-hills/60" />}
        <span className="text-xs font-medium text-earth-dark">
          {source.author || 'Unknown'}
        </span>
        {source.handle && (
          <span className="text-[11px] text-hills">{source.handle}</span>
        )}
        {source.published_at && (
          <span className="text-[10px] text-hills/60 ml-auto">
            {relativeTime(source.published_at)}
          </span>
        )}
      </div>

      {/* Tweet/content text */}
      {source.text && (
        <p className="text-xs text-earth leading-relaxed">{source.text}</p>
      )}

      {/* Link to source */}
      {source.source_url && (
        <a
          href={source.source_url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[10px] font-medium text-bridge hover:text-bridge-dark transition-colors"
        >
          {isTweet ? 'View on X' : 'View source'}
          <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
          </svg>
        </a>
      )}
    </div>
  );
}

// ─── Origin Card ──────────────────────────────────────────────

function OriginCard({ origin }: { origin: PostOrigin }) {
  const hasTweets = origin.sources.some(s => s.source_type === 'tweet');
  const rootSource = origin.sources.find(s => s.role === 'root');

  const sourceLabel = origin.is_admin_created ? 'Admin Created'
    : hasTweets ? 'From X'
    : origin.bundle_type === 'single' ? 'Single Source'
    : origin.bundle_type.replace(/_/g, ' ');

  const headerIcon = hasTweets ? (
    <XIcon className="w-3.5 h-3.5" />
  ) : origin.is_admin_created ? (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 4v16m8-8H4" />
    </svg>
  ) : (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
    </svg>
  );

  // Always show expanded — origin is the context an editor needs
  return (
    <div className="space-y-2">
      {/* Header */}
      <div className="flex items-center gap-2">
        <span className="text-hills">{headerIcon}</span>
        <span className="text-xs font-semibold text-earth-dark">Origin</span>
        <span className="text-[10px] text-hills">{sourceLabel}</span>
        <span className="text-[10px] text-hills/60">{origin.source_count} source{origin.source_count !== 1 ? 's' : ''}</span>
      </div>

      {/* Root source — always show prominently */}
      {rootSource && rootSource.text && (
        <div className="bg-fog/40 rounded-lg p-3 space-y-1.5">
          <div className="flex items-center gap-2">
            {hasTweets && <XIcon className="w-3 h-3 text-hills/60" />}
            <span className="text-xs font-medium text-earth-dark">{rootSource.author}</span>
            {rootSource.handle && (
              <span className="text-[11px] text-hills">{rootSource.handle}</span>
            )}
            {rootSource.published_at && (
              <span className="text-[10px] text-hills/60 ml-auto">{relativeTime(rootSource.published_at)}</span>
            )}
          </div>
          <p className="text-xs text-earth leading-relaxed">{rootSource.text}</p>
          {rootSource.source_url && (
            <a
              href={rootSource.source_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[10px] font-medium text-bridge hover:text-bridge-dark transition-colors"
            >
              {rootSource.source_type === 'tweet' ? 'View on X' : 'View source'}
              <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
              </svg>
            </a>
          )}
        </div>
      )}

      {/* Additional sources */}
      {origin.sources.filter(s => s.role !== 'root').map((source, i) => (
        <SourceCard key={i} source={source} />
      ))}

      {/* Merge history */}
      {origin.merges.length > 0 && (
        <div className="space-y-1">
          <p className="text-[10px] font-medium text-hills uppercase tracking-wide">Merged Sources</p>
          {origin.merges.map((merge, i) => (
            <p key={i} className="text-[10px] text-hills">
              +{merge.source_count} sources merged {merge.merged_at ? relativeTime(merge.merged_at) : ''}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Plan Transition (connector between versions) ─────────────

function PlanTransition({ version, nextLabel, postId, csrfToken }: {
  version: VersionEntry;
  nextLabel: string;
  postId: number;
  csrfToken: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [planDetail, setPlanDetail] = useState<EditPlan | null>(null);
  const [loading, setLoading] = useState(false);

  const handleToggle = async () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    if (planDetail) {
      setExpanded(true);
      return;
    }
    // Fetch full plan from version detail endpoint
    setLoading(true);
    try {
      const res = await fetch(`/admin/posts/${postId}/post_versions/${version.id}.json`, {
        headers: { 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
      });
      if (res.ok) {
        const data = await res.json();
        if (data.edit_plan) {
          const plan = {
            strategy: data.edit_plan.strategy || '',
            notes_summary: data.edit_plan.notes_summary || '',
            edits: (data.edit_plan.edits || []).map((e: Record<string, unknown>) => ({
              ...e,
              status: 'done',
            })),
          };
          setPlanDetail(plan);
          setLoading(false);
          setExpanded(true);
          return;
        }
      }
    } catch { /* ignore */ }
    setLoading(false);
    // Don't expand if fetch failed or plan was empty
  };

  return (
    <div className="relative pl-5 py-1">
      {/* Vertical connector line */}
      <div className="absolute left-[9px] top-0 bottom-0 w-px bg-bridge/30" />
      {/* Arrow dot */}
      <div className="absolute left-[5px] top-[18px] w-[9px] h-[9px] rounded-full bg-bridge/60 border-2 border-white" />

      <div className="bg-bridge/5 border border-bridge/20 rounded-lg overflow-hidden">
        <div className="px-3 py-2 space-y-1">
          <div className="flex items-center gap-2">
            <svg className="w-3 h-3 text-green-600 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
            </svg>
            <span className="text-[10px] font-semibold text-bridge-dark uppercase tracking-wide">
              Plan executed
            </span>
            {version.initiated_by && (
              <span className="text-[10px] text-hills">by {version.initiated_by}</span>
            )}
            {version.duration_ms && (
              <span className="text-[10px] text-hills/60">{formatDuration(version.duration_ms)}</span>
            )}
          </div>
          <p className="text-xs text-earth leading-relaxed">{version.plan_summary}</p>
          <div className="flex items-center gap-2">
            {version.plan_edits_count > 0 && (
              <span className="text-[10px] text-hills">
                {version.plan_edits_count} edit{version.plan_edits_count > 1 ? 's' : ''} applied → {nextLabel}
              </span>
            )}
            <button
              onClick={handleToggle}
              className="text-[10px] font-medium text-bridge hover:text-bridge-dark transition-colors flex items-center gap-0.5"
            >
              {loading ? (
                <Spinner className="h-3 w-3 text-bridge" />
              ) : (
                <>
                  {expanded ? 'Hide details' : 'View details'}
                  <svg className={`w-2.5 h-2.5 transition-transform ${expanded ? 'rotate-180' : ''}`}
                    fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
                  </svg>
                </>
              )}
            </button>
          </div>
        </div>

        {expanded && planDetail && (
          <div className="border-t border-bridge/20 px-3 py-2 space-y-2">
            <p className="text-[10px] text-hills">
              Strategy: {planDetail.strategy}
            </p>
            {planDetail.edits.map((edit, i) => (
              <EditNoteCard key={i} edit={edit} index={i} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Version Node (checkpoint in timeline) ────────────────────

function VersionNode({
  version,
  label,
  onView,
  onCompare,
}: {
  version: VersionEntry;
  label?: string;
  onView: () => void;
  onCompare: () => void;
}) {
  const triggerDescription = version.trigger === 'regeneration' ? 'AI generated'
    : version.trigger === 'reingest' ? 'Re-ingested from source'
    : version.trigger === 'writer_chat' ? 'Before Writer Chat edit'
    : version.trigger === 'manual' ? 'Manual admin edit'
    : version.trigger === 'fact_check' ? 'Before fact-check corrections'
    : version.trigger === 'restore' ? 'Before restore'
    : version.trigger;

  return (
    <div className="relative pl-5">
      {/* Timeline dot */}
      <div className="absolute left-[5px] top-3 w-[9px] h-[9px] rounded-full bg-earth-dark border-2 border-white" />

      <div className="border border-fog-dark/30 rounded-lg px-3 py-2.5 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold text-earth-dark">{version.display_version}</span>
          <span className="text-xs text-hills">{triggerDescription}</span>
          <span className="text-[10px] text-hills/60 ml-auto" title={version.created_at}>
            {relativeTime(version.created_at)}
          </span>
        </div>

        {version.title && (
          <p className="text-xs text-earth">{version.title}</p>
        )}

        {version.edit_log && version.edit_log.length > 0 && (
          <p className="text-[10px] text-hills">
            {version.edit_log.length} manual edit{version.edit_log.length > 1 ? 's' : ''}
          </p>
        )}

        <div className="flex gap-2 pt-0.5">
          <button
            onClick={onView}
            className="text-[10px] font-medium text-bridge hover:text-bridge-dark transition-colors"
          >
            View
          </button>
          <button
            onClick={onCompare}
            className="text-[10px] font-medium text-hills hover:text-earth transition-colors"
          >
            Compare
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Main PlanHistoryView ─────────────────────────────────────

interface PlanHistoryViewProps {
  plan: EditPlan | null;
  versions: VersionEntry[];
  origin: PostOrigin | null;
  postId: number;
  csrfToken: string;
  onViewVersion: (id: number) => void;
  onCompareVersion: (id: number) => void;
}

export function PlanHistoryView({
  plan,
  versions,
  origin,
  postId,
  csrfToken,
  onViewVersion,
  onCompareVersion,
}: PlanHistoryViewProps) {
  const hasContent = plan || versions.length > 0 || origin;

  if (!hasContent) {
    return (
      <div className="p-5 flex flex-col items-center justify-center text-center h-full min-h-[200px]">
        <svg className="w-10 h-10 text-hills/30 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"
            d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <p className="text-sm text-hills font-medium mb-1">No history yet</p>
        <p className="text-xs text-hills/60 max-w-[240px]">
          Discuss the post in Writer Chat. Plans and generations will appear here.
        </p>
      </div>
    );
  }

  const doneCount = plan ? plan.edits.filter(e => e.status === 'done').length : 0;
  const totalCount = plan ? plan.edits.length : 0;

  return (
    <div className="p-4 space-y-3 overflow-y-auto">
      {/* Origin card */}
      {origin && <OriginCard origin={origin} />}

      {/* Active plan */}
      {plan && (
        <div className="border-2 border-bridge/30 rounded-lg overflow-hidden">
          <div className="bg-bridge/5 px-3 py-2 border-b border-bridge/20">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-semibold text-earth-dark">{plan.notes_summary}</p>
                <p className="text-[10px] text-hills mt-0.5">
                  Active plan · {plan.strategy} · {doneCount}/{totalCount} complete
                </p>
              </div>
            </div>

            {totalCount > 0 && (
              <div className="flex gap-0.5 h-1.5 rounded-full overflow-hidden bg-fog-dark/30 mt-2">
                {plan.edits.map((edit, i) => (
                  <div
                    key={i}
                    className={`flex-1 transition-all duration-500 ${
                      edit.status === 'done' ? 'bg-green-500'
                      : edit.status === 'executing' ? 'bg-blue-500 animate-pulse'
                      : edit.status === 'failed' ? 'bg-red-500'
                      : 'bg-fog-dark/40'
                    }`}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="p-3 space-y-2">
            {plan.edits.map((edit, i) => (
              <EditNoteCard key={i} edit={edit} index={i} />
            ))}
          </div>
        </div>
      )}

      {/* Version timeline — chronological with plan transitions between */}
      {versions.length > 0 && (
        <div>
          <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-2">
            Version History ({versions.length})
          </p>
          <div className="relative">
            {/* Vertical line running down the left side */}
            <div className="absolute left-[9px] top-3 bottom-3 w-px bg-fog-dark/40" />

            <div className="space-y-0">
              {versions.map((version, i) => {
                const nextVersion = versions[i + 1];
                // If this version has a plan, show the plan transition AFTER this version node
                // (the plan on v1 is what transforms v1 → v2)
                const nextLabel = nextVersion ? nextVersion.display_version : 'Current';

                return (
                  <div key={version.id}>
                    <VersionNode
                      version={version}
                      onView={() => onViewVersion(version.id)}
                      onCompare={() => onCompareVersion(version.id)}
                    />
                    {version.plan_summary && (
                      <PlanTransition version={version} nextLabel={nextLabel} postId={postId} csrfToken={csrfToken} />
                    )}
                  </div>
                );
              })}

              {/* Current state marker at bottom */}
              <div className="relative pl-5 pt-1">
                <div className="absolute left-[5px] top-4 w-[9px] h-[9px] rounded-full bg-green-600 border-2 border-white" />
                <div className="px-3 py-2">
                  <span className="text-xs font-bold text-green-700">Current</span>
                  <span className="text-[10px] text-hills ml-2">Live version</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
