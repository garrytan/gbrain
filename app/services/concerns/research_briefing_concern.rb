# Formats structured research briefings (from Phase 1b) into Phase 2 prompt context.
#
# Replaces the flat format_research_context when a structured briefing is available.
# Falls back gracefully to flat format when briefing is nil/invalid.
#
#   ┌────────────────────────────────────────────────────────────────────────┐
#   │  DATA FLOW                                                            │
#   │                                                                       │
#   │  Phase 1b (ResearchBriefingService)                                   │
#   │    → post.research_briefing (JSONB)                                   │
#   │      ├── topic_summary          → Topic overview section              │
#   │      ├── sections[]             → Evidence mapped to outline sections │
#   │      │   └── items[]            → [type] content (source_url)         │
#   │      ├── key_figures[]          → Attribution-ready profiles          │
#   │      ├── open_questions[]       → Gap guards ("DO NOT overstate")     │
#   │      └── narrative_threads[]    → Strength-rated story angles         │
#   │                                                                       │
#   │  PostPromptBuilder#format_research_context                            │
#   │    → briefing present? → format_research_briefing (this concern)      │
#   │    → briefing nil?     → flat format (existing code)                  │
#   └────────────────────────────────────────────────────────────────────────┘
#
# Used by: PostPromptBuilder (included concern)
module ResearchBriefingConcern
  extend ActiveSupport::Concern

  # Main entry point. Returns formatted markdown string, or nil if briefing unavailable.
  # When nil is returned, caller falls back to flat format.
  def format_research_briefing
    return nil unless @research_briefing.is_a?(Hash)
    return nil if @research_briefing.empty?

    briefing = @research_briefing.deep_symbolize_keys

    parts = ["## Research Briefing (Structured Evidence from Phase 1b)", ""]

    # 1. Topic overview
    if briefing[:topic_summary].present?
      parts << "### Topic Overview"
      parts << briefing[:topic_summary]
      parts << ""
    end

    # 2. Evidence mapped to outline sections
    evidence_output = map_evidence_to_outline_sections(briefing[:sections])
    parts << evidence_output if evidence_output.present?

    # 3. Key figure profiles
    figures_output = format_figure_profiles(briefing[:key_figures])
    parts << figures_output if figures_output.present?

    # 4. Gap guards
    gaps_output = format_gap_guards(briefing[:open_questions])
    parts << gaps_output if gaps_output.present?

    # 5. Narrative threads
    threads_output = format_narrative_threads(briefing[:narrative_threads])
    parts << threads_output if threads_output.present?

    # Only emit output if there's actual content (topic summary or any content section)
    has_content = briefing[:topic_summary].present? ||
      [evidence_output, figures_output, gaps_output, threads_output].any?(&:present?)
    return nil unless has_content

    # 6. Briefing usage instructions (only when content sections exist)
    if [evidence_output, figures_output, gaps_output, threads_output].any?(&:present?)
      parts << "---"
      parts << ""
      parts << "### How to Use This Briefing"
      parts << "- **Every statistic or factual claim MUST be cited using `{{cite:N|text}}` from the Source Index. If no matching source exists, mention the source by name without a link.**"
      parts << "- **Every quote MUST name the speaker with their full role on first mention**#{figures_output.present? ? ' (see Key Figures above)' : ''}."
      parts << "- **Research Gaps listed above are claims where our research is incomplete.** DO NOT assert these as fact — use hedging language ('reports suggest', 'according to limited data') or acknowledge the gap explicitly." if gaps_output.present?
      parts << "- **Narrative threads marked [STRONG] can be asserted with confidence.** Threads marked [SPECULATIVE] must be hedged or presented as open questions." if threads_output.present?
      parts << "- **Use ALL matched evidence** — don't cherry-pick. If a section has 5 sourced items, weave all 5 into the prose."
      parts << ""
    end

    parts.join("\n")
  end

  private

  # Map briefing sections to outline sections by title word overlap.
  # Returns markdown string with evidence organized per outline section.
  def map_evidence_to_outline_sections(sections)
    return nil if sections.blank?

    evidence_lines = []
    outline_sections = @outline&.dig(:sections) || []

    if outline_sections.any?
      matched_section_indices = Set.new
      mapped_count = 0

      outline_sections.each_with_index do |os, idx|
        header_words = normalize_words(os[:header].to_s)
        next if header_words.empty?

        matching = sections.each_with_index.select do |bs, _|
          title_words = normalize_words(bs[:title].to_s)
          (header_words & title_words).length >= 2
        end

        next if matching.empty?

        item_lines = []
        matching.each do |bs, bs_idx|
          matched_section_indices << bs_idx
          format_briefing_section_items(bs, item_lines)
        end

        if item_lines.any?
          evidence_lines << "#### Evidence for Section #{idx + 1}: #{os[:header]}"
          evidence_lines.concat(item_lines)
          mapped_count += 1
          evidence_lines << ""
        end
      end

      # Unmatched briefing sections go in "Additional Evidence"
      unmatched = sections.each_with_index.reject { |_, idx| matched_section_indices.include?(idx) }
      if unmatched.any?
        unmatched_lines = []
        unmatched.each do |bs, _|
          unmatched_lines << "**#{bs[:title]}**"
          unmatched_lines << bs[:summary] if bs[:summary].present?
          format_briefing_section_items(bs, unmatched_lines)
        end
        if unmatched_lines.any? { |l| l.start_with?("- [") }
          evidence_lines << "#### Additional Evidence (not matched to outline sections)"
          evidence_lines.concat(unmatched_lines)
          evidence_lines << ""
        end
      end

      Rails.logger.info "[ResearchBriefingConcern] Briefing mapping: #{mapped_count}/#{outline_sections.length} outline sections matched, #{unmatched.length} briefing sections unmatched"
    else
      # No outline — just format all sections
      sections.each do |bs|
        item_lines = []
        format_briefing_section_items(bs, item_lines)
        if item_lines.any?
          evidence_lines << "**#{bs[:title]}**"
          evidence_lines << bs[:summary] if bs[:summary].present?
          evidence_lines.concat(item_lines)
          evidence_lines << ""
        end
      end
    end

    return nil if evidence_lines.empty?

    (["### Evidence by Theme", ""] + evidence_lines).join("\n")
  end

  # Format items from a single briefing section into the parts array.
  def format_briefing_section_items(section, parts)
    return unless section[:items].is_a?(Array)

    section[:items].each do |item|
      next unless item[:content].present?
      type_tag = item[:type] ? "[#{item[:type]}]" : "[evidence]"
      source_display = item[:source_label].presence || item[:source_url].presence
      source = source_display ? " (Source: #{source_display})" : ""
      speaker = item[:speaker].present? ? " — #{item[:speaker]}" : ""
      advocacy_flag = detect_advocacy_flag(item[:source_url])
      parts << "- #{type_tag} #{item[:content]}#{speaker}#{source}#{advocacy_flag}"
    end
  end

  # Returns advocacy warning string if URL belongs to a known advocacy org, or "".
  def detect_advocacy_flag(url)
    org = AppConstants.advocacy_org_for_url(url)
    return "" unless org
    " ⚠ ADVOCACY: #{org[:name]} (#{org[:lean]})"
  end

  # Format key figures as attribution-ready profiles.
  def format_figure_profiles(figures)
    return nil if figures.blank?

    rendered = []
    figures.each do |fig|
      next unless fig[:name].present?

      role = fig[:role].present? ? " — #{fig[:role]}" : ""
      lines = ["- **#{fig[:name]}**#{role}"]
      lines << "  Facts: #{fig[:key_facts].join('; ')}" if fig[:key_facts].present?
      fig[:key_quotes]&.each { |q| lines << "  Quote: \"#{q}\"" } if fig[:key_quotes].present?
      lines << "  Sources: #{fig[:source_urls].join(', ')}" if fig[:source_urls].present?
      rendered << lines
    end

    return nil if rendered.empty?

    parts = ["### Key Figures (use these attributions on first mention)", ""]
    rendered.each { |lines| parts.concat(lines) }
    parts << ""
    parts.join("\n")
  end

  # Format open questions as explicit gap guards — writing constraints.
  def format_gap_guards(questions)
    return nil if questions.blank?

    rendered = questions.filter_map do |q|
      next unless q[:question].present?
      context_hint = q[:context].present? ? " → #{q[:context]}" : ""
      "- #{q[:question]}#{context_hint}"
    end

    return nil if rendered.empty?

    (["### Research Gaps (DO NOT overstate these areas)", ""] + rendered + [""]).join("\n")
  end

  # Format narrative threads with strength-guided confidence levels.
  def format_narrative_threads(threads)
    return nil if threads.blank?

    rendered = []
    threads.each do |t|
      next if t[:angle].blank?
      strength = t[:potential_strength]&.upcase || "MODERATE"
      guidance = case strength
                 when "STRONG" then "assert confidently"
                 when "SPECULATIVE" then "hedge: 'early data suggests...', 'some evidence points to...'"
                 else "develop with available evidence"
      end
      lines = ["- [#{strength}] #{t[:angle]} → #{guidance}"]
      if t[:supporting_evidence].present?
        t[:supporting_evidence].each { |ev| lines << "  - #{ev}" }
      end
      rendered << lines
    end

    return nil if rendered.empty?

    parts = ["### Narrative Threads (strength-rated story angles)", ""]
    rendered.each { |lines| parts.concat(lines) }
    parts << ""
    parts.join("\n")
  end

  # Normalize a string into lowercase word tokens for fuzzy matching.
  STOP_WORDS = Set.new(%w[the a an and or but in on at to for of is it that this with from by as]).freeze

  def normalize_words(text)
    text.downcase.scan(/[a-z0-9]+/).reject { |w| STOP_WORDS.include?(w) || w.length < 3 }.to_set
  end
end
