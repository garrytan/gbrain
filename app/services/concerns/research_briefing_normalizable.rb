# Shared normalization for research briefing JSONB output.
# Ensures consistent hash structure from LLM tool_use responses.
#
# Used by: ResearchBriefingService (initial generation), ResearchBriefingReviserService (revision)
module ResearchBriefingNormalizable
  extend ActiveSupport::Concern

  private

  def normalize_briefing_output(input)
    {
      "topic_summary" => input[:topic_summary].to_s,
      "sections" => normalize_sections(input[:sections] || []),
      "key_figures" => normalize_key_figures(input[:key_figures] || []),
      "open_questions" => normalize_open_questions(input[:open_questions] || []),
      "narrative_threads" => normalize_narrative_threads(input[:narrative_threads] || [])
    }
  end

  def normalize_sections(sections)
    sections.map do |section|
      section = section.is_a?(Hash) ? section.with_indifferent_access : {}
      {
        "title" => section[:title].to_s,
        "summary" => section[:summary].to_s,
        "items" => (section[:items] || []).map { |item|
          item = item.is_a?(Hash) ? item.with_indifferent_access : {}
          {
            "type" => item[:type].to_s,
            "content" => item[:content].to_s,
            "source_url" => item[:source_url].to_s,
            "source_label" => item[:source_label].to_s,
            "speaker" => item[:speaker].to_s.presence,
            "context" => item[:context].to_s.presence
          }.compact
        },
        "media" => (section[:media] || []).map { |m|
          m = m.is_a?(Hash) ? m.with_indifferent_access : {}
          { "media_id" => m[:media_id].to_i, "description" => m[:description].to_s }
        },
        "sources" => (section[:sources] || []).map { |s|
          s = s.is_a?(Hash) ? s.with_indifferent_access : {}
          { "url" => s[:url].to_s, "title" => s[:title].to_s.presence, "domain" => s[:domain].to_s }.compact
        }
      }
    end
  end

  def normalize_key_figures(figures)
    figures.map do |fig|
      fig = fig.is_a?(Hash) ? fig.with_indifferent_access : {}
      {
        "name" => fig[:name].to_s,
        "role" => fig[:role].to_s,
        "key_facts" => (fig[:key_facts] || []).map(&:to_s),
        "key_quotes" => (fig[:key_quotes] || []).map(&:to_s),
        "source_urls" => (fig[:source_urls] || []).map(&:to_s)
      }
    end
  end

  def normalize_open_questions(questions)
    questions.map do |q|
      q = q.is_a?(Hash) ? q.with_indifferent_access : {}
      { "question" => q[:question].to_s, "context" => q[:context].to_s }
    end
  end

  def normalize_narrative_threads(threads)
    threads.map do |t|
      t = t.is_a?(Hash) ? t.with_indifferent_access : {}
      {
        "angle" => t[:angle].to_s,
        "supporting_evidence" => (t[:supporting_evidence] || []).map(&:to_s),
        "potential_strength" => t[:potential_strength].to_s
      }
    end
  end
end
