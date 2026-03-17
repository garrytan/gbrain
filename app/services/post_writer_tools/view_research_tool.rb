module PostWriterTools
  class ViewResearchTool < BaseTool
    def self.name = "view_research"

    def self.description
      "View the post's research context — briefing, key facts, and source list. " \
      "Use this to understand what evidence and sources back the draft."
    end

    def self.input_schema
      { type: "object", properties: {}, required: [] }
    end

    def call(_input)
      parts = []

      # Research briefing (Phase 1 synthesis)
      briefing = post.research_briefing
      if briefing.present?
        parts << "## Research Briefing\n#{briefing}"
      end

      # Key facts
      facts = post.research_context&.dig("key_facts") || []
      if facts.any?
        facts_text = facts.first(20).map.with_index { |f, i| "  #{i + 1}. #{f}" }.join("\n")
        parts << "## Key Facts (#{facts.length} total)\n#{facts_text}"
      end

      # Sources from content bundle
      bundle = post.content_bundle
      if bundle
        sources = bundle.content_bundle_items.includes(:content_source).map do |item|
          src = item.content_source
          "  · #{src.title} (#{src.source_type}) — #{src.source_url}"
        end
        parts << "## Sources (#{sources.length})\n#{sources.join("\n")}" if sources.any?
      end

      parts.any? ? parts.join("\n\n") : "No research data available for this post."
    end
  end
end
