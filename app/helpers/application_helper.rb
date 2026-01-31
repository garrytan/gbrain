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

  # Convert straight quotes to curly/smart quotes
  def smart_quotes(text)
    return "" if text.blank?
    Redcarpet::Render::SmartyPants.render(ERB::Util.html_escape(text.to_s)).html_safe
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
      no_intra_emphasis: true,
      lax_spacing: true  # Allow lists without blank line before them
    )

    html = markdown.render(text)
    # Apply SmartyPants for curly quotes
    Redcarpet::Render::SmartyPants.render(html).html_safe
  end

  # Render markdown with tweet embeds and inline media
  # Converts {{tweet:URL}} or {{tweet:URL|compact}} to Twitter/X embed blockquotes
  # compact mode hides media cards (use when tweet's media is shown elsewhere)
  # Converts {{media:ID}} to inline images or videos
  # post: - for excerpt attribution, passes Post to access all bundles (main + associated)
  # bundle: - legacy single bundle support
  def markdown_with_embeds(text, post: nil, bundle: nil)
    return "" if text.blank?

    # Extract tweet placeholders before markdown processing (autolink mangles them)
    # Supports {{tweet:URL}} or {{tweet:URL|compact}}
    tweet_entries = []
    protected = text.gsub(/\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+)(?:\|(\w+))?\}\}/) do |_match|
      tweet_entries << { url: $1, mode: $2 }
      "TWEET_EMBED_PLACEHOLDER_#{tweet_entries.length - 1}"
    end

    # Extract media placeholders: {{media:ID}} or {{media:ID|caption}}
    media_entries = []
    protected = protected.gsub(/\{\{media:(\d+)(?:\|([^}]+))?\}\}/) do |_match|
      media_entries << { id: $1.to_i, caption: $2 }
      "MEDIA_EMBED_PLACEHOLDER_#{media_entries.length - 1}"
    end

    # Extract excerpt placeholders: {{excerpt:ID|text}}
    excerpt_entries = []
    protected = protected.gsub(/\{\{excerpt:(\d+)\|([^}]+)\}\}/) do |_match|
      excerpt_entries << { article_id: $1.to_i, text: $2 }
      "EXCERPT_EMBED_PLACEHOLDER_#{excerpt_entries.length - 1}"
    end

    # Render markdown
    html = markdown(protected)

    # Replace tweet placeholders with actual Twitter embeds
    tweet_entries.each_with_index do |entry, idx|
      compact = entry[:mode] == "compact"
      embed_html = render_tweet_embed_with_fallback(entry[:url], bundle: bundle, compact: compact)
      placeholder = "TWEET_EMBED_PLACEHOLDER_#{idx}"
      # Remove surrounding <p> tags if the placeholder is alone in a paragraph (we add our own)
      html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, embed_html)
      # Also handle inline placeholder (shouldn't happen but just in case)
      html = html.gsub(placeholder, embed_html)
    end

    # Replace media placeholders with actual embeds
    media_entries.each_with_index do |entry, idx|
      media = ContentMedia.find_by(id: entry[:id])
      if media
        embed_html = render_inline_media_embed(media, caption: entry[:caption])
        placeholder = "MEDIA_EMBED_PLACEHOLDER_#{idx}"
        # Remove surrounding <p> tags if placeholder is alone in paragraph
        html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, embed_html)
        html = html.gsub(placeholder, embed_html)
      end
    end

    # Replace excerpt placeholders with styled cutout blocks
    excerpt_entries.each_with_index do |entry, idx|
      embed_html = render_excerpt_cutout(entry[:text], article_id: entry[:article_id], post: post, bundle: bundle)
      placeholder = "EXCERPT_EMBED_PLACEHOLDER_#{idx}"
      # Remove surrounding <p> tags if placeholder is alone in paragraph
      html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, embed_html)
      html = html.gsub(placeholder, embed_html)
    end

    # Mark that we need Twitter widgets script
    @needs_twitter_widgets = tweet_entries.any?

    html.html_safe
  end

  # Render an article excerpt as a styled cutout/pullquote with highlighter effect
  # post: - preferred, iterates through all bundles (main + associated) to match article IDs
  # bundle: - legacy, only searches single bundle
  def render_excerpt_cutout(text, article_id: nil, post: nil, bundle: nil)
    # Strip leading/trailing quotes - LLM sometimes includes them but we add our own
    cleaned_text = text.to_s.gsub(/\A["'""]+|["'""]+\z/, "").strip
    escaped_text = ERB::Util.html_escape(cleaned_text)

    # Get all bundles to search (same as PostPromptBuilder.all_bundles)
    # This ensures article IDs match what was assigned during generation
    all_bundles = if post
      [post.content_bundle, *post.associated_bundles].compact
    elsif bundle
      [bundle]
    else
      []
    end

    # Try to get source attribution from the bundle's linked articles
    # Articles are stored as ContentBundleItems with role 'linked_article'
    source_info = nil
    if all_bundles.any? && article_id
      # Find the article by index across all bundles (1-indexed in prompt)
      # Must match the iteration order in PostPromptBuilder.format_linked_articles_json
      idx = 0
      seen_urls = Set.new
      all_bundles.each do |b|
        b.content_bundle_items.where(role: "linked_article").includes(:content_source).each do |item|
          article = item.content_source
          next unless article
          next if seen_urls.include?(article.source_url)
          seen_urls.add(article.source_url)

          idx += 1
          if idx == article_id
            domain = begin
              URI.parse(article.source_url).host&.sub(/^www\./, "")
            rescue
              nil
            end
            source_info = {
              author: article.author,
              title: article.title,
              url: article.source_url,
              domain: domain
            }
            break
          end
        end
        break if source_info
      end
    end

    # Build attribution line with graceful degradation:
    # Full: —Paul Graham, How to Do Great Work (paulgraham.com)
    # No author: —How to Do Great Work (paulgraham.com)
    # No title: —Paul Graham (paulgraham.com)
    # Minimum: —paulgraham.com (linked)
    attribution = build_excerpt_attribution(source_info)

    # Highlighter-style cutout: yellow/amber background, slight indent, nice typography
    <<~HTML
      <aside class="my-6 px-4 py-3 bg-amber-50 border-l-4 border-amber-300 rounded-r-lg">
        <p class="text-gray-800 text-lg leading-relaxed font-serif italic m-0">
          "#{escaped_text}"
        </p>
        #{attribution}
      </aside>
    HTML
  end

  # Build attribution for excerpt cutouts with graceful degradation
  # Returns HTML string or empty string if no attribution info
  def build_excerpt_attribution(source_info)
    return "" unless source_info

    parts = []

    # Author name (regular weight, not linked)
    if source_info[:author].present?
      parts << ERB::Util.html_escape(source_info[:author])
    end

    # Article title (linked to URL if available)
    if source_info[:title].present? && source_info[:url].present?
      parts << "<a href=\"#{ERB::Util.html_escape(source_info[:url])}\" target=\"_blank\" rel=\"noopener\" class=\"hover:underline\">#{ERB::Util.html_escape(source_info[:title])}</a>"
    elsif source_info[:title].present?
      parts << ERB::Util.html_escape(source_info[:title])
    end

    # Domain in parentheses (linked if we have URL but no title link yet)
    if source_info[:domain].present?
      if source_info[:url].present? && source_info[:title].blank?
        # Link the domain if title isn't linked
        parts << "(<a href=\"#{ERB::Util.html_escape(source_info[:url])}\" target=\"_blank\" rel=\"noopener\" class=\"hover:underline\">#{ERB::Util.html_escape(source_info[:domain])}</a>)"
      else
        parts << "(#{ERB::Util.html_escape(source_info[:domain])})"
      end
    end

    return "" if parts.empty?

    # Join with comma-space, render in gray text
    content = parts.join(", ").gsub(", (", " (") # Clean up spacing before parenthetical domain
    %(<span class="text-gray-600 text-sm mt-2 block not-italic">— #{content}</span>)
  end

  # Render a tweet embed with fallback for deleted tweets
  # compact: true hides media cards (use when tweet's media is shown elsewhere in the post)
  def render_tweet_embed_with_fallback(url, bundle: nil, compact: false)
    # Normalize x.com to twitter.com for embeds
    normalized_url = url.gsub("x.com", "twitter.com")
    escaped_url = ERB::Util.html_escape(normalized_url)

    # Extract tweet_id from URL
    tweet_id = url[/status\/(\d+)/, 1]

    # Build data attributes - compact mode hides media cards
    data_attrs = 'data-conversation="none"'
    data_attrs += ' data-cards="hidden"' if compact

    # Try to find cached tweet content
    tweet_data = find_cached_tweet(tweet_id, bundle: bundle, url: url)

    if tweet_data
      # Render with content inside blockquote - Twitter's standard format
      # Widget replaces entire blockquote, but content shows as fallback if widget fails
      text = ERB::Util.html_escape(tweet_data[:text] || "")
      username = ERB::Util.html_escape(tweet_data[:author_username] || "")
      author_name = ERB::Util.html_escape(tweet_data[:author_name].presence || username)
      date = tweet_data[:tweeted_at]&.strftime("%B %d, %Y") || ""

      # Styled blockquote that looks nice as fallback but gets replaced by Twitter widget
      # Wrapped in <p> for consistent block-level spacing in article body
      <<~HTML
        <p><blockquote class="twitter-tweet" #{data_attrs} style="border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; background: white; max-width: 550px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
          <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 12px;">
            <svg style="width: 20px; height: 20px; color: #536471;" fill="currentColor" viewBox="0 0 24 24"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
            <span style="font-size: 14px; color: #536471;">Archived tweet</span>
          </div>
          <p style="margin: 0 0 12px 0; font-size: 15px; line-height: 1.4; color: #0f1019;">#{text}</p>
          <div style="display: flex; align-items: center; justify-content: space-between; font-size: 14px; color: #536471;">
            <a href="#{escaped_url}" target="_blank" rel="noopener" style="text-decoration: none; color: inherit;">
              <span style="font-weight: 600; color: #0f1419;">#{author_name}</span>
              <span>@#{username}</span>
            </a>
            <span>#{date}</span>
          </div>
        </blockquote></p>
      HTML
    else
      # No cached data, just render URL
      %(<p><blockquote class="twitter-tweet" #{data_attrs}><a href="#{escaped_url}" target="_blank" rel="noopener">#{escaped_url}</a></blockquote></p>)
    end
  end

  # Find cached tweet content from ContentSource or referenced tweets
  def find_cached_tweet(tweet_id, bundle: nil, url: nil)
    return nil if tweet_id.blank?

    # Extract username from URL if provided (e.g., x.com/thecsguy/status/123)
    target_username = url&.match(%r{(?:twitter|x)\.com/(\w+)/status/})&.[](1)&.downcase

    # First, check if we have a ContentSource with this tweet_id directly
    cs = ContentSource.where("metadata->>'tweet_id' = ?", tweet_id).first
    if cs
      return {
        text: extract_tweet_text(cs),
        author_name: cs.metadata&.dig("author_name"),
        author_username: cs.metadata&.dig("author_username"),
        tweeted_at: cs.published_at
      }
    end

    # Check if this tweet is referenced (retweeted/quoted) in the bundle
    if bundle
      bundle.content_sources.each do |source|
        next unless source.source_type == "tweet"

        # Check if this source references our target tweet by ID
        refs = source.metadata&.dig("referenced_tweets") || []
        ref = refs.find { |r| r["id"] == tweet_id }
        if ref
          # Extract the referenced tweet content from raw_content
          if source.raw_content =~ /\[(?:Reposted from|Quoted) @(\w+)\]:\s*(.+?)(?:\n\n|\z)/m
            return {
              text: $2.strip,
              author_name: nil,
              author_username: $1,
              tweeted_at: source.published_at
            }
          end
        end

        # Also try matching by username if we have it (fallback for ID mismatches)
        if target_username && source.raw_content =~ /\[(?:Reposted from|Quoted) @(#{Regexp.escape(target_username)})\]:\s*(.+?)(?:\n\n|\z)/mi
          return {
            text: $2.strip,
            author_name: nil,
            author_username: $1,
            tweeted_at: source.published_at
          }
        end
      end
    end

    # Check XPost table as last resort
    xpost = XPost.find_by(tweet_id: tweet_id)
    if xpost
      return {
        text: xpost.text,
        author_name: xpost.author_name,
        author_username: xpost.author_username,
        tweeted_at: xpost.tweeted_at
      }
    end

    nil
  end

  # Extract clean tweet text from ContentSource
  def extract_tweet_text(cs)
    raw = cs.raw_content.to_s

    # If it contains "[Reposted from" section, extract that
    if raw =~ /\[Reposted from @\w+\]:\s*(.+?)(?:\n\n|\z)/m
      return $1.strip
    end

    # Otherwise use the raw content, removing RT prefix
    raw.sub(/^RT @\w+:\s*/, "").strip
  end

  # Render a static fallback card for deleted/unavailable tweets
  def render_tweet_fallback_card(tweet_data, url)
    text = ERB::Util.html_escape(tweet_data[:text] || "Tweet unavailable")
    author_name = ERB::Util.html_escape(tweet_data[:author_name] || "")
    username = ERB::Util.html_escape(tweet_data[:author_username] || "")
    date = tweet_data[:tweeted_at]&.strftime("%b %d, %Y") || ""

    author_display = author_name.present? ? author_name : "@#{username}"

    <<~HTML
      <div class="border border-gray-200 rounded-xl p-4 bg-white max-w-xl">
        <div class="flex items-center gap-2 mb-2">
          <svg class="w-5 h-5 text-gray-400" fill="currentColor" viewBox="0 0 24 24"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
          <span class="text-sm text-gray-500">Archived tweet</span>
        </div>
        <p class="text-gray-900 mb-3" style="white-space: pre-wrap;">#{text}</p>
        <div class="flex items-center justify-between text-sm text-gray-500">
          <a href="#{url}" target="_blank" rel="noopener" class="hover:underline">
            <span class="font-medium text-gray-900">#{author_display}</span>
            <span>@#{username}</span>
          </a>
          <span>#{date}</span>
        </div>
      </div>
    HTML
  end

  # Render an inline media embed (image or video)
  def render_inline_media_embed(media, caption: nil)
    source_url = media.content_source&.source_url
    source_domain = begin
      URI.parse(source_url).host&.sub(/^www\./, "")
    rescue
      nil
    end
    meta = media.metadata || {}

    # Build caption HTML - user-provided caption takes precedence
    caption_html = build_media_caption(
      caption: caption,
      stored_caption: meta["caption"],
      photo_credit: meta["photo_credit"],
      source_url: source_url,
      source_domain: source_domain
    )

    if media.video?
      render_video_embed(media, caption_html)
    else
      render_image_embed(media, caption_html)
    end
  end

  # Build the caption/attribution HTML for media embeds
  def build_media_caption(caption:, stored_caption:, photo_credit:, source_url:, source_domain:)
    parts = []

    # Caption text (user-provided or stored from ingestion)
    caption_text = caption.presence || stored_caption.presence
    if caption_text.present?
      escaped_caption = ERB::Util.html_escape(caption_text)
      parts << %(<span class="italic text-gray-600">#{escaped_caption}</span>)
    end

    # Photo credit
    if photo_credit.present?
      escaped_credit = ERB::Util.html_escape(photo_credit)
      parts << %(<span class="text-gray-400">#{escaped_credit}</span>)
    end

    # Source link (always show unless no domain)
    if source_domain.present? && source_url.present?
      parts << %(<span class="text-gray-400">Source: <a href="#{ERB::Util.html_escape(source_url)}" target="_blank" rel="noopener" class="hover:underline">#{ERB::Util.html_escape(source_domain)}</a></span>)
    end

    return "" if parts.empty?

    # Join with separator
    content = parts.join(%(<span class="text-gray-300 mx-2">·</span>))
    %(<figcaption class="text-sm mt-2">#{content}</figcaption>)
  end

  # Render an inline video embed with HTML5 video tag
  def render_video_embed(media, caption_html)
    video_url = media.public_url
    return "" unless video_url

    # Get thumbnail URL if available
    poster_attr = ""
    if media.thumbnail&.public_url
      poster_attr = %( poster="#{ERB::Util.html_escape(media.thumbnail.public_url)}")
    end

    <<~HTML
      <figure class="my-6">
        <video controls playsinline preload="metadata"#{poster_attr} class="w-full rounded-lg" style="max-height: 75vh;">
          <source src="#{ERB::Util.html_escape(video_url)}" type="video/mp4">
          Your browser does not support the video tag.
        </video>
        #{caption_html}
      </figure>
    HTML
  end

  # Render an inline image embed
  def render_image_embed(media, caption_html)
    image_url = media.public_url
    return "" unless image_url

    # Build alt text - prefer extracted text (transcription/OCR) for accessibility,
    # fall back to visual description. Use 500 chars for screenshots with lots of text.
    alt_text = media.extracted_text.to_s.truncate(500)
    alt_text = media.visual_description.to_s.truncate(500) if alt_text.blank?
    alt_text = "Image" if alt_text.blank?
    alt_attr = ERB::Util.html_escape(alt_text).gsub('"', '&quot;')

    # Use inline style for max-height to guarantee it works (Tailwind arbitrary values can be flaky)
    # 80vh keeps images from being taller than 80% of the viewport
    <<~HTML
      <figure class="my-6">
        <img src="#{ERB::Util.html_escape(image_url)}" alt="#{alt_attr}" class="max-w-full h-auto rounded-lg" style="max-height: 80vh;" loading="lazy">
        #{caption_html}
      </figure>
    HTML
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

    # First, normalize malformed tweet embeds that LLMs sometimes produce:
    # - {{tweet: URL}} (space after colon)
    # - {{tweet:\nURL\n}} (newlines)
    # - {{tweet URL}} (missing colon)
    # Normalize to standard {{tweet:URL}} format
    processed = text.gsub(/\{\{tweet[\s:]*\s*(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+\S*)\s*\}\}/mi) do
      "{{tweet:#{$1}}}"
    end

    # Second, convert plain Twitter/X URLs on their own line to embed syntax
    # This catches cases where LLM outputs raw URLs instead of {{tweet:URL}}
    # Only matches URLs at line start (not after colons - that caused issues)
    processed = processed.gsub(/^(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+\S*)\s*$/m) do
      "\n{{tweet:#{$1}}}\n"
    end

    # Extract tweet placeholders before markdown processing (autolink mangles them)
    tweet_urls = []
    protected = processed.gsub(/\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+[^}]*)\}\}/) do |_match|
      tweet_urls << $1
      "TWEET_EMBED_PLACEHOLDER_#{tweet_urls.length - 1}"
    end

    # Clean up any orphaned {{tweet or }} markers that didn't match the pattern
    protected = protected.gsub(/\{\{tweet\s*/, "").gsub(/^\s*\}\}\s*$/m, "")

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
      embed_html = %(<p class="tweet-embed-wrapper my-2"><blockquote class="twitter-tweet" data-width="500" data-conversation="none" data-cards="hidden"><a href="#{escaped_url}" target="_blank" rel="noopener">#{escaped_url}</a></blockquote></p>)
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
