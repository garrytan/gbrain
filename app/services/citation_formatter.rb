# Formats markdown with citations.
#
# Two modes:
# 1. Legacy: [1], [2] bracket citations → superscript renumbering (current behavior)
# 2. API: Anthropic Citations API structured data → footnote-only rendering with source_map for hover previews
class CitationFormatter
  include ApplicationHelper

  attr_reader :used_citation_numbers, :citation_display_map, :display_to_original, :source_map

  def initialize(citation_metadata: nil)
    @citation_metadata = citation_metadata  # Array of citation hashes from Anthropic API
    @used_citation_numbers = Set.new
    @citation_display_map = {}   # original_num => display_num
    @display_to_original = {}    # display_num => original_num (for footnotes)
    @source_map = {}             # display_num => {title:, cited_texts:[], url:, source_type:}
  end

  # Render markdown and handle citations.
  # When citation_metadata is present, uses API citations path (footnote-only).
  # Otherwise falls back to legacy [N] bracket citations.
  def format(text, sources)
    return "" if text.blank?

    if @citation_metadata.present?
      format_with_api_citations(text)
    else
      format_with_bracket_citations(text, sources)
    end
  end

  # Get the sources that were cited, in display order with their display numbers
  # Returns array of [display_num, source] pairs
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

  # API citations path: build source_map from structured citation data, render markdown only.
  # The view renders footnotes using source_map — no inline [N] injection needed because
  # the API response text paraphrases cited content (string matching is unreliable).
  def format_with_api_citations(text)
    doc_titles_seen = []
    @citation_metadata.each do |cite|
      title = cite["document_title"]
      unless doc_titles_seen.include?(title)
        doc_titles_seen << title
        num = doc_titles_seen.length
        @source_map[num] = { title: title, cited_texts: [] }
      end
      num = doc_titles_seen.index(title) + 1
      @source_map[num][:cited_texts] << cite["cited_text"].to_s.truncate(200)
    end

    markdown(text).html_safe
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

    # Second pass: convert [n] to superscript with renumbered citations
    # Style: subtle gray, no links - just plain text superscript
    # Invalid citations (out of range) are removed entirely
    processed = html.gsub(/\[(\d+)\]/) do |match|
      num = $1.to_i
      if num > 0 && num <= sources.length && @citation_display_map[num]
        display_num = @citation_display_map[num]
        "{{CITE_START}}<sup class=\"text-hills\">#{display_num}</sup>{{CITE_END}}"
      else
        "" # Remove invalid citations (out of range)
      end
    end

    # Third pass: comma-delimit adjacent citations (comma in its own sup, not nested)
    # Each citation already has <sup>...</sup>, so just insert comma between them
    processed = processed.gsub(/\{\{CITE_END\}\}\{\{CITE_START\}\}/, "<sup class=\"text-hills\">, </sup>")

    # Remove markers
    processed.gsub(/\{\{CITE_START\}\}/, "").gsub(/\{\{CITE_END\}\}/, "")
  end
end
