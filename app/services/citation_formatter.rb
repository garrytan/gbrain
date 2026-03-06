# Formats markdown with citations.
#
# Two modes:
# 1. Legacy: [1], [2] bracket citations → superscript renumbering (current behavior)
# 2. API: Anthropic Citations API structured data → inline [N] markers from streaming
#    positions, rendered as superscripts with source_map for footnotes
#
#   Streaming position flow:
#   ─────────────────────────────────────────────
#   :text "Grass is green"  → current_iteration_text len=14
#   :citation               → citation_positions << 14
#   :text ". Sky is blue"   → current_iteration_text len=27
#   :citation               → citation_positions << 27
#   ─────────────────────────────────────────────
#   After save: inject [1] at pos 14, [2] at pos 27
#   Result: "Grass is green[1]. Sky is blue[2]"
class CitationFormatter
  include ApplicationHelper

  attr_reader :used_citation_numbers, :citation_display_map, :display_to_original, :source_map

  def initialize(citation_metadata: nil)
    @citation_metadata = citation_metadata  # Array of citation hashes from Anthropic API
    @used_citation_numbers = Set.new
    @citation_display_map = {}   # original_num => display_num
    @display_to_original = {}    # display_num => original_num (for footnotes)
    @source_map = {}             # display_num => {title:, cited_texts:[], context:}
  end

  # Render markdown and handle citations.
  # When citation_metadata is present, uses API citations path.
  # Otherwise falls back to legacy [N] bracket citations.
  def format(text, sources)
    return "" if text.blank?

    if @citation_metadata.present?
      format_with_api_citations(text)
    else
      format_with_bracket_citations(text, sources)
    end
  end

  # Get the sources that were cited, in display order with their display numbers.
  # Returns array of [display_num, source] pairs.
  # Only used for legacy (non-API) citations — API mode renders from source_map.
  def cited_sources_with_numbers(sources)
    return [] if sources.blank? || @display_to_original.blank?

    @display_to_original.sort_by { |display_num, _| display_num }.map do |display_num, original_num|
      [display_num, sources[original_num - 1]]
    end.select { |_, source| source.present? }
  end

  # Check if a citation number was actually used in the text (uses original numbering)
  def citation_used?(num)
    @used_citation_numbers.include?(num)
  end

  # Get only the sources that were actually cited (in original order)
  def used_citations(sources)
    return [] if sources.blank? || @used_citation_numbers.blank?
    sources.each_with_index.select { |_, i| @used_citation_numbers.include?(i + 1) }.map(&:first)
  end

  private

  # API citations path: build source_map and inject inline [N] markers at streaming positions.
  # Falls back to footnote-only when no position data is available (old messages).
  def format_with_api_citations(text)
    build_source_map

    # Check if any citation has position data before attempting injection
    has_positions = @citation_metadata.any? { |c| c["citation_position"] || c["end_char_index"] }

    if has_positions
      annotated_text = inject_citation_markers(text)
      html = markdown(annotated_text)
      convert_brackets_to_superscripts(html, @source_map.length).html_safe
    else
      # No position data — footnote-only (backward compat for old messages)
      markdown(text).html_safe
    end
  end

  # Build source_map from citation_metadata. Groups citations by document title,
  # assigns sequential display numbers, and packs context for view rendering.
  def build_source_map
    doc_titles_seen = []
    @citation_metadata.each do |cite|
      title = cite["document_title"]
      unless doc_titles_seen.include?(title)
        doc_titles_seen << title
        num = doc_titles_seen.length
        @source_map[num] = { title: title, cited_texts: [], context: cite["context"].to_s }
        @used_citation_numbers.add(num)
        @citation_display_map[num] = num
        @display_to_original[num] = num
      end
      num = doc_titles_seen.index(title) + 1
      @source_map[num][:cited_texts] << cite["cited_text"].to_s.truncate(200)

      # Warn if a later citation for the same document has a different context
      # (e.g., different source_id). The first context wins for footnote rendering.
      existing_context = @source_map[num][:context]
      new_context = cite["context"].to_s
      if new_context.present? && existing_context.present? && new_context != existing_context
        Rails.logger.warn("[CitationFormatter] Context mismatch for '#{title}': stored=#{existing_context.truncate(80)}, new=#{new_context.truncate(80)}")
      end
    end
  end

  # Inject [N] markers into text at positions recorded during streaming.
  # Each citation has a position (character offset in saved content) and maps to
  # a document by title → source_map number (from build_source_map, already called).
  #
  # Returns the annotated text, or the original text if no positions available.
  def inject_citation_markers(text)
    # Build title→number lookup from @source_map (populated by build_source_map).
    # This ensures marker numbers match footnote numbers even when some citations
    # lack position data and are skipped here.
    doc_title_to_num = @source_map.each_with_object({}) { |(num, entry), h| h[entry[:title]] = num }

    insertions = []
    @citation_metadata.each do |cite|
      pos = cite["citation_position"] || cite["end_char_index"]
      next unless pos

      num = doc_title_to_num[cite["document_title"]]
      next unless num

      insertions << { pos: pos.to_i, num: num }
    end

    return text if insertions.empty?

    # Deduplicate: only keep the first occurrence of each source number.
    # If source 1 is cited at positions 10, 50, and 90, only insert [1] at position 10.
    seen_nums = Set.new
    unique_insertions = []
    insertions.sort_by { |i| i[:pos] }.each do |insertion|
      next if seen_nums.include?(insertion[:num])
      seen_nums.add(insertion[:num])
      unique_insertions << insertion
    end

    # Group by position (multiple different citations at same point → [1][2])
    # Insert from end→start to preserve earlier positions
    result = text.dup
    unique_insertions.group_by { |i| i[:pos] }.sort_by { |pos, _| -pos }.each do |pos, group|
      markers = group.sort_by { |i| i[:num] }.map { |i| "[#{i[:num]}]" }.join
      insert_at = [pos, result.length].min
      result.insert(insert_at, markers)
    end

    result
  end

  # Legacy path: [1], [2] bracket citations → superscript conversion with renumbering
  def format_with_bracket_citations(text, sources)
    # Pre-process: move citations from before punctuation to after
    # Applies to: . : ; ? ! but NOT commas
    # "fact[1]." → "fact.[1]" and "fact[1][2]:" → "fact:[1][2]"
    processed_text = text.gsub(/((?:\[\d+\])+)([.:;?!])/, '\2\1')

    html = markdown(processed_text)

    # Convert [n] to superscript links pointing to footnotes
    # Only convert if we have sources and the number is valid
    if sources.present?
      html = process_citations(html, sources)
    end

    html.html_safe
  end

  def process_citations(html, sources)
    # First pass: find all used citations in order of appearance
    html.scan(/\[(\d+)\]/).flatten.map(&:to_i).each do |num|
      if num > 0 && num <= sources.length && !@used_citation_numbers.include?(num)
        @used_citation_numbers.add(num)
        display_num = @citation_display_map.length + 1
        @citation_display_map[num] = display_num
        @display_to_original[display_num] = num
      end
    end

    # Convert [N] to superscripts (shared logic), removing out-of-range citations
    convert_brackets_to_superscripts(html, sources.length)
  end

  # Convert [N] bracket citations to <sup> superscripts with comma-delimiting.
  # Shared by both API and legacy paths.
  #
  # @param html [String] HTML with [N] bracket citations
  # @param max_num [Integer] Maximum valid citation number (citations > max_num are removed)
  # @return [String] HTML with superscript citations
  def convert_brackets_to_superscripts(html, max_num)
    processed = html.gsub(/\[(\d+)\]/) do |_match|
      num = $1.to_i
      if num > 0 && num <= max_num
        display_num = @citation_display_map[num] || num
        "{{CITE_START}}<sup class=\"text-hills\">#{display_num}</sup>{{CITE_END}}"
      else
        "" # Remove invalid citations (out of range)
      end
    end

    # Comma-delimit adjacent citations
    processed = processed.gsub(/\{\{CITE_END\}\}\{\{CITE_START\}\}/, "<sup class=\"text-hills\">, </sup>")

    # Remove markers
    processed.gsub(/\{\{CITE_START\}\}/, "").gsub(/\{\{CITE_END\}\}/, "")
  end
end
