module ApplicationHelper
  # Format district type into a human-readable label
  def format_district_label(district_type)
    return "Unknown" if district_type.blank?

    case district_type.to_s
    when "sf_supervisor" then "SF Supervisor"
    when "oakland_city_council" then "Oakland City Council"
    when "us_congress" then "US Congress"
    when "us_senate" then "US Senate"
    when /^(\w+)_assembly$/ then "#{$1.upcase} Assembly"
    when /^(\w+)_senate$/ then "#{$1.upcase} Senate"
    when /^(\w+)_county$/ then "#{$1.upcase} County"
    when "local" then "Local District"
    when "local_exec" then "Local Executive"
    when "school_board" then "School Board"
    when "dccc" then "DCCC"
    when "bart" then "BART"
    else district_type.to_s.titleize
    end
  end

  def markdown(text)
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
      no_intra_emphasis: true
    )

    markdown.render(text).html_safe
  end

  # Render markdown and convert [1], [2] etc. to superscript citation links
  # Renumbers citations sequentially (e.g., if only [8] is used, it becomes [1])
  # Also tracks which citations are actually used for the footnotes
  def markdown_with_citations(text, sources)
    return "" if text.blank?

    # Pre-process: move citations from before punctuation to after
    # Applies to: . : ; ? ! but NOT commas
    # "fact[1]." → "fact.[1]" and "fact[1][2]:" → "fact:[1][2]"
    processed_text = text.gsub(/((?:\[\d+\])+)([.:;?!])/, '\2\1')

    html = markdown(processed_text)

    # Track original citation numbers and map to sequential display numbers
    # e.g., if text uses [3] and [8], they become [1] and [2] in display
    @used_citation_numbers = Set.new
    @citation_display_map = {}  # original_num => display_num
    @display_to_original = {}   # display_num => original_num (for footnotes)

    # Convert [n] to superscript links pointing to footnotes
    # Only convert if we have sources and the number is valid
    if sources.present?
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
      # Style: light gray, unobtrusive
      # Invalid citations (out of range) are removed entirely
      html = html.gsub(/\[(\d+)\]/) do |match|
        num = $1.to_i
        if num > 0 && num <= sources.length && @citation_display_map[num]
          display_num = @citation_display_map[num]
          title = ERB::Util.html_escape(sources[num - 1]&.title)
          "{{CITE_START}}<sup class=\"text-gray-400\"><a href=\"#\" class=\"hover:text-gray-600\" title=\"#{title}\">#{display_num}</a></sup>{{CITE_END}}"
        else
          "" # Remove invalid citations (out of range)
        end
      end

      # Third pass: comma-delimit adjacent citations (comma in its own sup, not nested)
      # Each citation already has <sup>...</sup>, so just insert comma between them
      html = html.gsub(/\{\{CITE_END\}\}\{\{CITE_START\}\}/, "<sup class=\"text-gray-400\">, </sup>")

      # Remove markers
      html = html.gsub(/\{\{CITE_START\}\}/, "").gsub(/\{\{CITE_END\}\}/, "")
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
    @used_citation_numbers&.include?(num)
  end

  # Get only the sources that were actually cited (in original order)
  def used_citations(sources)
    return [] if sources.blank? || @used_citation_numbers.blank?
    sources.each_with_index.select { |_, i| @used_citation_numbers.include?(i + 1) }.map(&:first)
  end
end
