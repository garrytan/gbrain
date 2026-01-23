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
  def markdown_with_citations(text, sources)
    return "" if text.blank?

    html = markdown(text)

    # Convert [n] to superscript links pointing to footnotes
    # Only convert if we have sources and the number is valid
    if sources.present?
      html = html.gsub(/\[(\d+)\]/) do |match|
        num = $1.to_i
        if num > 0 && num <= sources.length
          "<sup><a href=\"#\" class=\"text-water hover:underline\" title=\"#{h(sources[num - 1]&.title)}\">#{num}</a></sup>"
        else
          match # Leave as-is if number out of range
        end
      end
    end

    html.html_safe
  end
end
