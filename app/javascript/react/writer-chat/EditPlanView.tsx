import React from 'react';
import { Spinner } from './shared';
import { EditNote, EditPlan } from './types';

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
  const typeLabel = edit.type === 'revise' ? 'Revise'
    : edit.type === 'revise_section' ? 'Revise Section'
    : edit.type === 'revise_full' ? 'Full Rewrite'
    : edit.type === 'enhance_outline' ? 'Outline'
    : edit.type === 'source_audit' ? 'Source Audit'
    : edit.type === 'revise_research' ? 'Research'
    : edit.type === 'generate_body' ? 'Generate Body'
    : edit.type === 'set_featured_image' ? 'Featured Image'
    : edit.type === 'synthesize_versions' ? 'Synthesize Versions'
    : edit.type === 'apply_fact_check' ? 'Apply Fact-Check'
    : edit.type;

  return (
    <div className={`${status.bg} rounded-lg border border-fog-dark/50 overflow-hidden`}>
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-fog-dark/30">
        {status.icon}
        <span className="text-xs font-semibold text-earth-dark">
          {index + 1}. {typeLabel}
        </span>
        {(edit.description || edit.section_header) && (
          <span className="text-xs text-hills">— {edit.description || edit.section_header}</span>
        )}
        <span className={`
          ml-auto text-[10px] font-medium uppercase tracking-wider
          ${edit.status === 'done' ? 'text-green-700' : edit.status === 'failed' ? 'text-red-700' : 'text-hills'}
        `}>
          {status.label}
        </span>
      </div>
      {/* Body */}
      {edit.editorial_notes && (
        <div className="px-3 py-2">
          <p className="text-xs text-earth leading-relaxed">{edit.editorial_notes}</p>
        </div>
      )}
      {/* New sources */}
      {edit.new_sources && edit.new_sources.length > 0 && (
        <div className="px-3 py-2 border-t border-fog-dark/20">
          <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">New Sources</p>
          {edit.new_sources.map((src, i) => (
            <p key={i} className="text-xs text-earth/80">{src}</p>
          ))}
        </div>
      )}
      {/* Error */}
      {edit.error && (
        <div className="px-3 py-2 bg-red-50 border-t border-red-200">
          <p className="text-xs text-red-700">{edit.error}</p>
        </div>
      )}
    </div>
  );
}

export function EditNotesView({ plan }: { plan: EditPlan | null }) {
  if (!plan) {
    return (
      <div className="p-5 flex flex-col items-center justify-center text-center h-full min-h-[200px]">
        <svg className="w-10 h-10 text-hills/30 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"
            d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
        </svg>
        <p className="text-sm text-hills font-medium mb-1">No edit plan yet</p>
        <p className="text-xs text-hills/60 max-w-[240px]">
          Discuss the post in Writer Chat. When you're ready, the agent will create an edit plan here.
        </p>
      </div>
    );
  }

  const doneCount = plan.edits.filter(e => e.status === 'done').length;
  const totalCount = plan.edits.length;

  return (
    <div className="p-4 space-y-3">
      {/* Plan header */}
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold text-earth-dark">{plan.notes_summary}</p>
          <p className="text-[10px] text-hills mt-0.5">
            Strategy: {plan.strategy} · {doneCount}/{totalCount} complete
          </p>
        </div>
      </div>

      {/* Progress bar */}
      {totalCount > 0 && (
        <div className="flex gap-0.5 h-1.5 rounded-full overflow-hidden bg-fog-dark/30">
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

      {/* Edit cards */}
      <div className="space-y-2">
        {plan.edits.map((edit, i) => (
          <EditNoteCard key={i} edit={edit} index={i} />
        ))}
      </div>
    </div>
  );
}
