import React from 'react';
import { ResearchData } from './types';

function ItemTypeBadge({ type }: { type: string }) {
  return (
    <span className="text-[10px] font-medium text-hills bg-fog px-1.5 py-0.5 rounded shrink-0 uppercase">
      {type}
    </span>
  );
}

function StrengthBadge({ strength }: { strength: string }) {
  const colors = strength === 'strong' ? 'text-green-700 bg-green-50'
    : strength === 'speculative' ? 'text-hills bg-fog'
    : 'text-amber-700 bg-amber-50';
  return (
    <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded uppercase ${colors}`}>
      {strength}
    </span>
  );
}

export function ResearchView({ research }: { research: ResearchData | null }) {
  if (!research) {
    return (
      <div className="p-5 text-sm text-hills">
        No research data available for this post.
      </div>
    );
  }

  const { briefing } = research;

  return (
    <div className="p-5 space-y-5">
      {/* Topic Summary */}
      {briefing?.topic_summary && (
        <div className="bg-fog/60 rounded px-3 py-2 border-l-2 border-bridge/30">
          <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-0.5">Topic Overview</p>
          <p className="text-sm text-earth leading-relaxed">{briefing.topic_summary}</p>
        </div>
      )}

      {/* Sections */}
      {briefing?.sections && briefing.sections.length > 0 && (
        <div className="space-y-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills">Evidence by Theme</h3>
          {briefing.sections.map((section, i) => (
            <div key={i} className="border border-fog-dark/40 rounded-lg overflow-hidden">
              <div className="px-3 py-2 bg-fog/40">
                <h4 className="text-xs font-semibold text-earth-dark">{section.title}</h4>
                {section.summary && (
                  <p className="text-xs text-hills mt-0.5 leading-relaxed">{section.summary}</p>
                )}
              </div>
              <div className="px-3 py-2 space-y-2">
                {section.items.map((item, j) => (
                  <div key={j} className="flex gap-2 text-xs">
                    <ItemTypeBadge type={item.type} />
                    <div className="min-w-0 flex-1">
                      <p className="text-earth leading-relaxed">
                        {item.speaker && <span className="font-medium">{item.speaker}: </span>}
                        {item.content}
                      </p>
                      {item.source_label && (
                        <p className="text-hills/60 mt-0.5">
                          {item.source_url ? (
                            <a href={item.source_url} target="_blank" rel="noopener noreferrer"
                               className="hover:text-bridge transition-colors">{item.source_label}</a>
                          ) : item.source_label}
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Key Figures */}
      {briefing?.key_figures && briefing.key_figures.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Key Figures</h3>
          <div className="space-y-2">
            {briefing.key_figures.map((fig, i) => (
              <div key={i} className="text-xs">
                <p>
                  <span className="font-semibold text-earth-dark">{fig.name}</span>
                  {fig.role && <span className="text-hills"> — {fig.role}</span>}
                </p>
                {fig.key_facts.length > 0 && (
                  <ul className="mt-0.5 space-y-0.5 pl-3">
                    {fig.key_facts.map((fact, j) => (
                      <li key={j} className="text-earth leading-relaxed list-disc">{fact}</li>
                    ))}
                  </ul>
                )}
                {fig.key_quotes && fig.key_quotes.length > 0 && (
                  <div className="mt-0.5 pl-3">
                    {fig.key_quotes.map((quote, j) => (
                      <p key={j} className="text-earth/80 italic">"{quote}"</p>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Open Questions */}
      {briefing?.open_questions && briefing.open_questions.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Open Questions</h3>
          <div className="space-y-2">
            {briefing.open_questions.map((q, i) => (
              <div key={i} className="bg-fog/40 rounded px-3 py-2">
                <p className="text-xs font-medium text-earth-dark">{q.question}</p>
                {q.context && <p className="text-xs text-hills mt-0.5">{q.context}</p>}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Narrative Threads */}
      {briefing?.narrative_threads && briefing.narrative_threads.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Narrative Threads</h3>
          <div className="space-y-2">
            {briefing.narrative_threads.map((thread, i) => (
              <div key={i} className="border border-fog-dark/30 rounded-lg px-3 py-2">
                <div className="flex items-start gap-2">
                  <StrengthBadge strength={thread.potential_strength} />
                  <p className="text-xs font-medium text-earth-dark flex-1">{thread.angle}</p>
                </div>
                {thread.supporting_evidence.length > 0 && (
                  <ul className="mt-1.5 pl-3 space-y-0.5">
                    {thread.supporting_evidence.map((ev, j) => (
                      <li key={j} className="text-xs text-earth/80 list-disc">{ev}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Key Facts (from research_context, not briefing) */}
      {research.key_facts.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Key Facts</h3>
          <ul className="space-y-1.5">
            {research.key_facts.map((fact, i) => (
              <li key={i} className="flex gap-2 text-sm text-earth">
                <span className="text-hills/50 text-xs mt-0.5 shrink-0">{i + 1}.</span>
                <span className="leading-relaxed">{fact}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Sources */}
      {research.sources.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Sources ({research.sources.length})</h3>
          <div className="space-y-2">
            {research.sources.map((src, i) => (
              <div key={i} className="flex items-start gap-2 text-sm">
                <span className="text-[10px] font-medium text-hills bg-fog px-1.5 py-0.5 rounded shrink-0 mt-0.5">
                  {src.source_type}
                </span>
                <div className="min-w-0">
                  <a
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-earth hover:text-bridge transition-colors font-medium truncate block"
                  >
                    {src.title}
                  </a>
                  <p className="text-xs text-hills truncate">{src.url}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
