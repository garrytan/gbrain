import { Outline } from './types';

export function OutlineView({ outline }: { outline: Outline | null }) {
  if (!outline) {
    return (
      <div className="p-5 text-sm text-hills">
        No outline available for this post.
      </div>
    );
  }

  return (
    <div className="p-5 space-y-4">
      {/* Meta */}
      <div className="flex items-center gap-3">
        <span className="text-[10px] font-medium uppercase tracking-wider text-hills bg-fog px-2 py-0.5 rounded">
          {outline.article_type}
        </span>
        <span className="text-xs text-hills">{outline.sections.length} sections</span>
      </div>

      {/* Hook */}
      <div className="bg-fog/60 rounded px-3 py-2 border-l-2 border-bridge/30">
        <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-0.5">Hook</p>
        <p className="text-sm text-earth">{outline.hook}</p>
      </div>

      {/* Sections */}
      <div className="space-y-3">
        {outline.sections.map((section, i) => (
          <div key={i} className="border border-fog-dark/40 rounded-lg overflow-hidden">
            <div className="flex items-center gap-2 px-3 py-2 bg-fog/40">
              <span className="text-[10px] font-bold text-hills/60 w-5 text-center">{i}</span>
              <h4 className="text-xs font-semibold text-earth-dark">{section.header || section.theme}</h4>
            </div>
            {section.key_points.length > 0 && (
              <div className="px-3 py-2 space-y-1">
                {section.key_points.map((point, j) => (
                  <p key={j} className="text-xs text-earth leading-relaxed flex gap-1.5">
                    <span className="text-hills/40 shrink-0">·</span>
                    {point}
                  </p>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Closing */}
      <div className="bg-fog/60 rounded px-3 py-2 border-l-2 border-hills/30">
        <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-0.5">Closing</p>
        <p className="text-sm text-earth">{outline.closing}</p>
      </div>
    </div>
  );
}
