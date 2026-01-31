# Formats markdown with numbered citations
# Handles [1], [2] style citations and renumbers them sequentially
class CitationFormatter
  attr_reader :used_citation_numbers, :citation_display_map, :display_to_original

  def initialize
    @used_citation_numbers = Set.new
    @citation_display_map = {}   # original_num => display_num
    @display_to_original = {}    # display_num => original_num (for footnotes)
  end

  # Render markdown and convert [1], [2] etc. to superscript citation links
  # Renumbers citations sequentially (e.g., if only [8] is used, it becomes [1])
  # Also tracks which citations are actually used for the footnotes
  def format(text, sources)
    return "" if text.blank?

    # Pre-process: move citations from before punctuation to after
    # Applies to: . : ; ? ! but NOT commas
    # "fact[1]." → "fact.[1]" and "fact[1][2]:" → "fact:[1][2]"
    processed_text = text.gsub(/((?:\[\d+\])+)([.:;?!])/, '\2\1')

    html = render_markdown(processed_text)

    # Convert [n] to superscript links pointing to footnotes
    # Only convert if we have sources and the number is valid
    if sources.present?
      html = process_citations(html, sources)
    end

    html.html_safe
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

  def render_markdown(text)
    return "" if text.blank?

    renderer = Redcarpet::Render::HTML.new(
      hard_wrap: true,
      link_attributes: { target: "_blank", rel: "noopener" }
    )

    markdown = Redcarpet::Markdown.new(renderer,
      autolink: true,
      tables: true,
      fenced_code_blocks: true,
      strikethrough: true,
      superscript: true,
      no_intra_emphasis: true,
      lax_spacing: true
    )

    html = markdown.render(text)
    # Apply SmartyPants for curly quotes
    Redcarpet::Render::SmartyPants.render(html)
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
