import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { ResearchData } from './types';

export function ResearchView({ research }: { research: ResearchData | null }) {
  if (!research) {
    return (
      <div className="p-5 text-sm text-hills">
        No research data available for this post.
      </div>
    );
  }

  return (
    <div className="p-5 space-y-5">
      {/* Briefing */}
      {research.briefing && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Research Briefing</h3>
          <div
            className="prose prose-sm max-w-none text-earth"
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(
              typeof research.briefing === 'string' ? research.briefing : JSON.stringify(research.briefing, null, 2)
            ) as string) }}
          />
        </div>
      )}

      {/* Key Facts */}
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
