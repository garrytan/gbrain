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

  # Render markdown with tweet embeds
  # Converts {{tweet:URL}} to Twitter/X embed blockquotes
  def markdown_with_embeds(text)
    return "" if text.blank?

    # Extract tweet placeholders before markdown processing (autolink mangles them)
    tweet_urls = []
    protected = text.gsub(/\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+[^}]*)\}\}/) do |_match|
      tweet_urls << $1
      "TWEET_EMBED_PLACEHOLDER_#{tweet_urls.length - 1}"
    end

    # Render markdown
    html = markdown(protected)

    # Replace placeholders with actual Twitter embeds
    tweet_urls.each_with_index do |url, idx|
      # Normalize x.com to twitter.com for embeds (widgets.js may expect twitter.com)
      normalized_url = url.gsub("x.com", "twitter.com")
      escaped_url = ERB::Util.html_escape(normalized_url)
      # Wrap in p tag so it gets natural paragraph spacing from prose styles
      embed_html = %(<p><blockquote class="twitter-tweet" data-conversation="none"><a href="#{escaped_url}">#{escaped_url}</a></blockquote></p>)
      placeholder = "TWEET_EMBED_PLACEHOLDER_#{idx}"
      # Remove surrounding <p> tags if the placeholder is alone in a paragraph (we add our own)
      html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, embed_html)
      # Also handle inline placeholder (shouldn't happen but just in case)
      html = html.gsub(placeholder, embed_html)
    end

    # Mark that we need Twitter widgets script
    @needs_twitter_widgets = tweet_urls.any?

    html.html_safe
  end

  def needs_twitter_widgets?
    @needs_twitter_widgets == true
  end

  # Render markdown with embedded tweets, link cards, and citations for chat
  # Handles:
  #   {{tweet:URL}} → Twitter embed blockquote
  #   {{card:URL}} → Link preview card with og:image
  #   Plain Twitter URLs on their own line → Auto-embedded
  #   [n] → Superscript citation links
  def markdown_with_chat_embeds(text, sources)
    return "" if text.blank?

    # First, convert plain Twitter/X URLs on their own line to embed syntax
    # This catches cases where LLM outputs raw URLs instead of {{tweet:URL}}
    # Add blank lines around to ensure proper paragraph breaks in markdown
    processed = text.gsub(/^(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+\S*)\s*$/m) do |_match|
      "\n{{tweet:#{$1}}}\n"
    end

    # Extract tweet placeholders before markdown processing (autolink mangles them)
    tweet_urls = []
    protected = processed.gsub(/\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+[^}]*)\}\}/) do |_match|
      tweet_urls << $1
      "TWEET_EMBED_PLACEHOLDER_#{tweet_urls.length - 1}"
    end

    # Extract card placeholders
    card_urls = []
    protected = protected.gsub(/\{\{card:(https?:\/\/[^}]+)\}\}/) do |_match|
      card_urls << $1
      "CARD_EMBED_PLACEHOLDER_#{card_urls.length - 1}"
    end

    # Process citations using the existing helper (which renders markdown internally)
    html = markdown_with_citations(protected, sources)

    # Replace tweet placeholders with actual Twitter embeds
    tweet_urls.each_with_index do |url, idx|
      normalized_url = url.gsub("x.com", "twitter.com")
      escaped_url = ERB::Util.html_escape(normalized_url)
      # Twitter widget will replace this blockquote with the embed
      # data-width makes it smaller, data-conversation="none" hides thread, data-cards="hidden" hides media
      embed_html = %(<div class="tweet-embed-wrapper my-2"><blockquote class="twitter-tweet" data-width="500" data-conversation="none" data-cards="hidden"><a href="#{escaped_url}">#{escaped_url}</a></blockquote></div>)
      placeholder = "TWEET_EMBED_PLACEHOLDER_#{idx}"
      # Remove surrounding <p> tags if the placeholder is alone in a paragraph
      html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, embed_html)
      html = html.gsub(placeholder, embed_html)
    end

    # Replace card placeholders with link cards
    card_urls.each_with_index do |url, idx|
      card_html = render_link_card(url)
      placeholder = "CARD_EMBED_PLACEHOLDER_#{idx}"
      # Remove surrounding <p> tags if the placeholder is alone in a paragraph
      html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, card_html)
      html = html.gsub(placeholder, card_html)
    end

    # Mark that we need Twitter widgets script if we have tweets
    @needs_twitter_widgets = tweet_urls.any?

    html.html_safe
  end

  # Render a link card for a URL
  # Looks up ContentSource for og:image metadata
  def render_link_card(url)
    # Try to find the ContentSource for this URL
    source = ContentSource.find_by_url(url)

    # Get og:image from ContentMedia or metadata
    og_image_url = nil
    if source
      # Check for ContentMedia with og_image or featured_image
      media = source.content_media.find_by("metadata->>'og_image' = ?", "true") ||
              source.content_media.find_by("metadata->>'featured_image' = ?", "true") ||
              source.content_media.photos.first

      if media&.file&.attached?
        og_image_url = Rails.application.routes.url_helpers.rails_blob_url(media.file, host: default_url_host)
      elsif source.metadata
        og_image_url = source.metadata["ogImage"] || source.metadata["og:image"]
      end
    end

    raw_title = source&.title || extract_title_from_url(url)
    domain = extract_domain(url)
    title = clean_title_for_display(raw_title, domain)

    # Use the _link_card partial
    ApplicationController.render(
      partial: "shared/link_card",
      locals: { url: url, title: title, domain: domain, og_image_url: og_image_url }
    )
  rescue => e
    Rails.logger.error("render_link_card error for #{url}: #{e.message}")
    # Fallback to simple link
    %(<a href="#{ERB::Util.html_escape(url)}" target="_blank" rel="noopener" class="text-water hover:underline">#{ERB::Util.html_escape(url)}</a>)
  end

  def default_url_host
    Rails.env.production? ? "garryslist.org" : "localhost:3000"
  end

  def extract_title_from_url(url)
    uri = URI.parse(url)
    # Extract last path segment and humanize
    path = uri.path.to_s.split("/").last
    return uri.host if path.blank?
    path.gsub(/[-_]/, " ").gsub(/\.\w+$/, "").titleize.truncate(60)
  rescue
    url.truncate(60)
  end

  def extract_domain(url)
    URI.parse(url).host&.sub(/^www\./, "") || url
  rescue
    url
  end

  # Clean title by removing site attribution (e.g., "Title | GrowSF.org" → "Title")
  def clean_title_for_display(raw_title, domain = nil)
    return raw_title if raw_title.blank?

    # Get domain base for matching (e.g., "growsf" from "growsf.org")
    domain_base = domain&.sub(/\.(com|org|net|io|co|news)$/, "")

    # Remove trailing site attribution that matches domain or contains TLDs
    # Matches: " | GrowSF.org", " - SF Chronicle", " — Example.com"
    clean = raw_title
    if domain_base && raw_title =~ /[\|\-–—]\s*[^|\-–—]*#{Regexp.escape(domain_base)}/i
      clean = raw_title.sub(/\s*[\|\-–—]\s*[^|\-–—]*$/i, "")
    elsif raw_title =~ /[\|\-–—]\s*[^|\-–—]*\.(com|org|net|io|news)\b/i
      clean = raw_title.sub(/\s*[\|\-–—]\s*[^|\-–—]*$/i, "")
    end

    # Clean up any trailing separators
    clean.sub(/\s*[\|\-–—]\s*$/, "").strip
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
      # Style: subtle gray, no links - just plain text superscript
      # Invalid citations (out of range) are removed entirely
      html = html.gsub(/\[(\d+)\]/) do |match|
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
      html = html.gsub(/\{\{CITE_END\}\}\{\{CITE_START\}\}/, "<sup class=\"text-hills\">, </sup>")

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
