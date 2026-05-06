module ApplicationHelper
  # The active outlet (host-resolved). Always use `outlet.foo` — the
  # outlet config is NOT a "site." A "site" is a Sitepress::Site, and
  # each outlet exposes its own at `outlet.site` (rooted under
  # app/outlets/<outlet>/pages/).
  def outlet = Current.outlet
  def newsroom = Current.newsroom



  def newsroom_feature?(name)
    features = Current.newsroom&.outlet&.features
    return true unless features # no newsroom selected → show everything
    features.include?(name.to_s)
  end

  # URL for the "Voter Guide" link in the GL header. Points at the live
  # garrysguide.org site. If the user is logged in and has an address,
  # appends a short-lived signed token (?u=...) so the voter guide can
  # prefill the lookup form without putting PII in the URL.
  def voter_guide_link_url(user = current_user)
    base = "#{AppConstants.garrys_guide_base_url}/elections"
    return base unless user&.address_1.present?

    token = VoterGuideHandoff.encode(user)
    token.present? ? "#{base}?u=#{CGI.escape(token)}" : base
  end

  # Allowlist for sanitizing Redcarpet-rendered markdown.
  # Sanitize BEFORE embed replacement — embeds are trusted HTML, markdown body is not.
  MARKDOWN_SANITIZE_TAGS = %w[
    p h1 h2 h3 h4 h5 h6 a em strong b i u ul ol li
    blockquote code pre br hr img table thead tbody tfoot tr th td
    sup sub del div span dd dl dt caption colgroup col
  ].freeze
  MARKDOWN_SANITIZE_ATTRS = %w[
    href src alt title target rel class width height style
  ].freeze

  # Restricted allowlist for user comments — no images, headings, code, tables, etc.
  COMMENT_SANITIZE_TAGS = %w[p a em strong b i br ul ol li].freeze
  COMMENT_SANITIZE_ATTRS = %w[href target rel].freeze

  # Sentry JS meta tags — only rendered when SENTRY_DSN is set (production/staging)
  def sentry_meta_tags
    dsn = ENV["SENTRY_DSN"]
    return unless dsn.present?

    env = case ENV["FLY_APP_NAME"]
          when "garryslist" then "production"
          when "garryslist-staging" then "staging"
          else return # Don't init Sentry in dev
    end

    safe_join([
      tag.meta(name: "sentry-dsn", content: dsn),
      tag.meta(name: "sentry-environment", content: env),
    ], "\n")
  end

  # Validate that a URL is safe for use in link_to href (prevents javascript: XSS)
  # Returns the URL if it's HTTP(S), nil otherwise
  def safe_external_url(url)
    return nil if url.blank?
    uri = URI.parse(url.to_s)
    uri.scheme&.downcase&.in?(%w[http https]) ? url : nil
  rescue URI::InvalidURIError
    nil
  end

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

  # Render user text with paragraphs, bold (**text**), and italic (*text*).
  # Escapes all HTML first — no images, links, or other markup allowed.
  def safe_simple_format(text)
    return "Not provided" if text.blank?
    escaped = ERB::Util.html_escape(text)
    # Bold: **text**  (process before italic)
    escaped = escaped.gsub(/\*\*(.+?)\*\*/m, '<strong>\1</strong>')
    # Italic: *text*  (single *, not adjacent to another *)
    escaped = escaped.gsub(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/m, '<em>\1</em>')
    simple_format(escaped, {}, sanitize: false)
  end

  # Render user-submitted comment text with limited markdown.
  # escape_html: true prevents raw HTML passthrough — only Redcarpet-generated
  # markup appears in output, guaranteeing nofollow on every link.
  def comment_markdown(text)
    return "" if text.blank?

    renderer = Redcarpet::Render::HTML.new(
      escape_html: true,
      hard_wrap: true,
      link_attributes: { target: "_blank", rel: "nofollow noopener" }
    )

    md = Redcarpet::Markdown.new(renderer,
      autolink: true,
      no_intra_emphasis: true
    )

    html = md.render(text)
    html = Redcarpet::Render::SmartyPants.render(html)
    sanitize_comment_markdown(html).html_safe
  end

  def sanitize_comment_markdown(html)
    @_comment_sanitizer ||= Rails::Html::SafeListSanitizer.new
    @_comment_sanitizer.sanitize(html, tags: COMMENT_SANITIZE_TAGS, attributes: COMMENT_SANITIZE_ATTRS)
  end

  def markdown(text)
    return "" if text.blank?

    text = normalize_html_blockquotes(text)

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
    html = Redcarpet::Render::SmartyPants.render(html)
    sanitize_markdown(html).html_safe
  end

  # Render markdown for inline contexts (captions, labels).
  # Reuses the full markdown() pipeline but strips the outer <p> wrapper
  # and converts inner paragraph breaks to <br> for inline use.
  def inline_markdown(text)
    return "" if text.blank?
    html = markdown(text).strip
    # Strip outermost <p>...</p>, convert inner </p>\n<p> to <br>
    html = html.sub(/\A<p[^>]*>/, "").sub(/<\/p>\z/, "")
    html = html.gsub(/<\/p>\s*<p[^>]*>/, "<br>")
    html.html_safe
  end

  # Convert HTML <blockquote> tags to markdown > syntax so Redcarpet
  # processes inline markdown (links, bold, italic) inside them.
  def normalize_html_blockquotes(text)
    text.gsub(/<blockquote[^>]*>(.*?)<\/blockquote>/mi) do
      content = $1.strip
      content = content.gsub(/<\/?p[^>]*>/, "\n").strip
      content.lines.map { |line| "> #{line.rstrip}" }.join("\n") + "\n"
    end
  end

  # Sanitize HTML produced by Redcarpet. Uses Rails::Html::SafeListSanitizer directly
  # so it works both in views and in plain Ruby classes (e.g. CitationFormatter).
  def sanitize_markdown(html)
    @_markdown_sanitizer ||= Rails::Html::SafeListSanitizer.new
    @_markdown_sanitizer.sanitize(html, tags: MARKDOWN_SANITIZE_TAGS, attributes: MARKDOWN_SANITIZE_ATTRS)
  end

  # Render markdown with embed templates: {{tweet:URL}}, {{media:ID}}, {{excerpt:ID|text}},
  # {{youtube:URL}}, {{pdf:URL}}. Uses EmbedRegistry to DRY the extract-placeholder-replace pipeline.
  #
  #   text → EmbedRegistry.extract_all → [protected_text, extractions]
  #        → markdown(protected_text)
  #        → EmbedRegistry.render_all(html, extractions) → final HTML
  #
  def markdown_with_embeds(text, post: nil, bundle: nil)
    return "" if text.blank?

    # Auto-expand bare URLs on their own line to embed syntax (YouTube, tweets, Instagram, etc.)
    text = EmbedRegistry.auto_expand_urls(text)

    protected, extractions = EmbedRegistry.extract_all(text)
    EmbedRegistry.preload(extractions, bundle: bundle)
    html = markdown(protected)
    html = EmbedRegistry.render_all(html, extractions, bundle: bundle, post: post, context: self)
    @needs_twitter_widgets = extractions.any? { |e| e[:handler][:needs_twitter_widgets] }
    @needs_instagram_embed = extractions.any? { |e| e[:handler][:name] == :instagram }
    @needs_tiktok_embed = extractions.any? { |e| e[:handler][:name] == :tiktok }
    @needs_threads_embed = extractions.any? { |e| e[:handler][:name] == :threads }
    html.html_safe
  end

  # Render a YouTube embed from an EmbedRegistry extraction entry.
  # Delegates to existing YouTube helper methods.
  def render_youtube_embed(entry, bundle: nil)
    video_id = extract_youtube_video_id(entry[:url_or_id])
    return nil unless video_id

    youtube_content = find_youtube_content(video_id, bundle: bundle)
    if youtube_content
      if youtube_content[:type] == :content_source
        render_youtube_from_source(youtube_content[:record], caption: entry[:caption])
      else
        InlineMediaRenderer.render(youtube_content[:record], caption: entry[:caption])
      end
    else
      render_youtube_fallback(video_id, caption: entry[:caption])
    end
  end

  # Extract video ID from URL or return as-is if already an ID
  def extract_youtube_video_id(url_or_id)
    return nil if url_or_id.blank?

    # If it looks like a URL, extract the ID
    if url_or_id.include?("youtube") || url_or_id.include?("youtu.be")
      YoutubeUrlDetector.extract_video_id(url_or_id)
    elsif url_or_id.match?(/\A[a-zA-Z0-9_-]{11}\z/)
      # It's already a video ID
      url_or_id
    else
      nil
    end
  end

  # Find YouTube content by video ID - returns ContentSource (new) or ContentMedia (old)
  # Returns a hash with :type and :record for unified handling
  def find_youtube_content(video_id, bundle: nil)
    return nil if video_id.blank?

    # Try ContentSource.youtube_video first (new data model)
    if bundle
      youtube_source = bundle.content_bundle_items
        .joins(:content_source)
        .where("content_sources.source_type = ? AND content_sources.metadata->>'video_id' = ?", "youtube_video", video_id)
        .first&.content_source

      return { type: :content_source, record: youtube_source } if youtube_source
    end

    youtube_source = ContentSource.youtube_videos.find_by("metadata->>'video_id' = ?", video_id)
    return { type: :content_source, record: youtube_source } if youtube_source

    # Fall back to ContentMedia.youtube (old data model)
    if bundle
      media = bundle.content_bundle_items
        .joins(:content_source)
        .joins("JOIN content_media ON content_media.content_source_id = content_sources.id")
        .where("content_media.media_type = ? AND content_media.source_id = ?", "youtube", video_id)
        .select("content_media.*")
        .first

      return { type: :content_media, record: ContentMedia.find(media.id) } if media
    end

    media = ContentMedia.youtube.find_by(source_id: video_id)
    return { type: :content_media, record: media } if media

    nil
  end

  # Legacy method for backwards compatibility
  def find_youtube_media(video_id, bundle: nil)
    result = find_youtube_content(video_id, bundle: bundle)
    return nil unless result

    # Return ContentMedia for InlineMediaRenderer compatibility
    result[:type] == :content_media ? result[:record] : nil
  end

  # Render YouTube embed from ContentSource (new data model)
  def render_youtube_from_source(source, caption: nil)
    return "" unless source&.youtube?

    video_id = source.youtube_video_id
    return "" unless video_id.present?

    title = source.title || "YouTube Video"
    youtube_url = source.source_url || "https://www.youtube.com/watch?v=#{video_id}"

    # Build caption HTML
    caption_html = if caption.present?
      escaped_caption = ERB::Util.html_escape(caption)
      %(<figcaption class="text-sm mt-2"><span class="italic text-gray-600">#{escaped_caption}</span> <span class="text-gray-300 mx-2">·</span> <span class="text-gray-400">Source: <a href="#{ERB::Util.html_escape(youtube_url)}" target="_blank" rel="noopener" class="hover:underline">youtube.com</a></span></figcaption>)
    else
      escaped_title = ERB::Util.html_escape(title)
      %(<figcaption class="text-sm mt-2"><span class="text-gray-600">#{escaped_title}</span> <span class="text-gray-300 mx-2">·</span> <span class="text-gray-400">Source: <a href="#{ERB::Util.html_escape(youtube_url)}" target="_blank" rel="noopener" class="hover:underline">youtube.com</a></span></figcaption>)
    end

    <<~HTML
      <figure class="my-6">
        <div class="relative w-full" style="padding-bottom: 56.25%;">
          <iframe
            class="absolute top-0 left-0 w-full h-full rounded-lg"
            src="https://www.youtube.com/embed/#{ERB::Util.html_escape(video_id)}"
            title="#{ERB::Util.html_escape(title)}"
            frameborder="0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowfullscreen
          ></iframe>
        </div>
        #{caption_html}
      </figure>
    HTML
  end

  # Fallback YouTube render when no ContentMedia exists
  def render_youtube_fallback(video_id, caption: nil)
    return "" if video_id.blank?

    url = "https://www.youtube.com/watch?v=#{video_id}"
    caption_html = ""
    if caption.present?
      escaped_caption = ERB::Util.html_escape(caption)
      caption_html = %(<figcaption class="text-sm mt-2"><span class="italic text-gray-600">#{escaped_caption}</span></figcaption>)
    end

    <<~HTML
      <figure class="my-6">
        <div class="relative w-full" style="padding-bottom: 56.25%;">
          <iframe
            class="absolute top-0 left-0 w-full h-full rounded-lg"
            src="https://www.youtube.com/embed/#{ERB::Util.html_escape(video_id)}"
            title="YouTube Video"
            frameborder="0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowfullscreen
          ></iframe>
        </div>
        #{caption_html}
      </figure>
    HTML
  end

  # Render a PDF card from URL
  def render_pdf_card(url, caption: nil)
    return "" if url.blank?

    # Try to find ContentSource for this PDF (scoped to Current.newsroom)
    source = ContentSource.find_by_url(url)
    if source
      PdfCardRenderer.render(source)
    else
      PdfCardRenderer.render_from_url(url)
    end
  end

  # Delegations to extracted services
  def render_excerpt_cutout(text, article_id: nil, speaker: nil, post: nil, bundle: nil)
    ExcerptRenderer.render(text, article_id: article_id, speaker: speaker, post: post, bundle: bundle)
  end

  def build_excerpt_attribution(source_info)
    ExcerptRenderer.build_attribution(source_info)
  end

  def render_tweet_embed_with_fallback(url, bundle: nil, compact: false)
    TweetEmbedRenderer.render(url, bundle: bundle, compact: compact)
  end

  def find_cached_tweet(tweet_id, bundle: nil, url: nil)
    TweetEmbedRenderer.find_cached_tweet(tweet_id, bundle: bundle, url: url)
  end

  def extract_tweet_text(cs)
    TweetEmbedRenderer.extract_tweet_text(cs)
  end

  def render_tweet_fallback_card(tweet_data, url)
    TweetEmbedRenderer.render_fallback_card(tweet_data, url)
  end

  def render_inline_media_embed(media, caption: nil)
    InlineMediaRenderer.render(media, caption: caption)
  end

  def build_media_caption(caption:, stored_caption:, photo_credit:, source_url:, source_domain:)
    InlineMediaRenderer.build_caption(
      caption: caption,
      stored_caption: stored_caption,
      photo_credit: photo_credit,
      source_url: source_url,
      source_domain: source_domain
    )
  end

  def render_video_embed(media, caption_html)
    InlineMediaRenderer.render_video(media, caption_html)
  end

  def render_image_embed(media, caption_html)
    InlineMediaRenderer.render_image(media, caption_html)
  end

  def needs_twitter_widgets?
    @needs_twitter_widgets == true
  end

  def needs_instagram_embed?
    @needs_instagram_embed == true
  end

  def needs_tiktok_embed?
    @needs_tiktok_embed == true
  end

  def needs_threads_embed?
    @needs_threads_embed == true
  end

  # Render markdown with embedded tweets, link cards, and citations for chat
  def markdown_with_chat_embeds(text, sources, citation_metadata: nil)
    return "" if text.blank?

    # Normalize malformed tweet embeds
    processed = text.gsub(/\{\{tweet[\s:]*\s*(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+\S*)\s*\}\}/mi) do
      "{{tweet:#{$1}}}"
    end

    # Convert plain Twitter/X URLs on their own line to embed syntax
    processed = processed.gsub(/^(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+\S*)\s*$/m) do
      "\n{{tweet:#{$1}}}\n"
    end

    # Extract tweet placeholders
    tweet_urls = []
    protected = processed.gsub(/\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+[^}]*)\}\}/) do |_match|
      tweet_urls << $1
      "TWEET_EMBED_PLACEHOLDER_#{tweet_urls.length - 1}"
    end

    # Clean up orphaned markers
    protected = protected.gsub(/\{\{tweet\s*/, "").gsub(/^\s*\}\}\s*$/m, "")

    # Extract card placeholders (supports optional title: {{card:URL|Title}})
    card_entries = []
    protected = protected.gsub(/\{\{card:(https?:\/\/[^}|]+)(?:\|([^}]+))?\}\}/) do |_match|
      card_entries << { url: $1.strip, title: $2 }
      "CARD_EMBED_PLACEHOLDER_#{card_entries.length - 1}"
    end

    # Extract YouTube placeholders
    youtube_entries = []
    protected = protected.gsub(/\{\{youtube:([^}|]+)(?:\|([^}]+))?\}\}/) do |_match|
      youtube_entries << { url_or_id: $1.strip, caption: $2 }
      "YOUTUBE_CHAT_PLACEHOLDER_#{youtube_entries.length - 1}"
    end

    # Extract PDF placeholders
    pdf_entries = []
    protected = protected.gsub(/\{\{pdf:(https?:\/\/[^}|]+)(?:\|([^}]+))?\}\}/) do |_match|
      pdf_entries << { url: $1.strip, caption: $2 }
      "PDF_CHAT_PLACEHOLDER_#{pdf_entries.length - 1}"
    end

    # Process citations
    @citation_formatter = CitationFormatter.new(citation_metadata: citation_metadata)
    html = @citation_formatter.format(protected, sources)

    # Replace tweet placeholders
    tweet_urls.each_with_index do |url, idx|
      normalized_url = url.gsub("x.com", "twitter.com")
      escaped_url = ERB::Util.html_escape(normalized_url)
      embed_html = %(<p class="tweet-embed-wrapper my-2"><blockquote class="twitter-tweet" data-width="500" data-conversation="none" data-cards="hidden"><a href="#{escaped_url}" target="_blank" rel="noopener">#{escaped_url}</a></blockquote></p>)
      placeholder = "TWEET_EMBED_PLACEHOLDER_#{idx}"
      html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, embed_html)
      html = html.gsub(placeholder, embed_html)
    end

    # Replace card placeholders (also strip blockquote wrappers from > {{card:URL}} markdown)
    card_entries.each_with_index do |entry, idx|
      card_html = LinkCardRenderer.render(entry[:url], title: entry[:title])
      placeholder = "CARD_EMBED_PLACEHOLDER_#{idx}"
      html = html.gsub(/<blockquote>\s*(?:<p>)?\s*(?:<br\s*\/?>)?\s*#{placeholder}\s*(?:<br\s*\/?>)?\s*(?:<\/p>)?\s*<\/blockquote>/, card_html)
      html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, card_html)
      html = html.gsub(placeholder, card_html)
    end

    # Replace YouTube placeholders
    youtube_entries.each_with_index do |entry, idx|
      video_id = extract_youtube_video_id(entry[:url_or_id])
      if video_id
        youtube_content = find_youtube_content(video_id)
        embed_html = if youtube_content&.dig(:type) == :content_source
          render_youtube_from_source(youtube_content[:record], caption: entry[:caption])
        else
          render_youtube_fallback(video_id, caption: entry[:caption])
        end
        placeholder = "YOUTUBE_CHAT_PLACEHOLDER_#{idx}"
        html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, embed_html)
        html = html.gsub(placeholder, embed_html)
      end
    end

    # Replace PDF placeholders
    pdf_entries.each_with_index do |entry, idx|
      embed_html = render_pdf_card(entry[:url], caption: entry[:caption])
      placeholder = "PDF_CHAT_PLACEHOLDER_#{idx}"
      html = html.gsub(/<p>\s*#{placeholder}\s*<\/p>/, embed_html)
      html = html.gsub(placeholder, embed_html)
    end

    # Strip empty blockquotes left behind when LLM wraps embeds in > markers
    html = html.gsub(/<blockquote>\s*<\/blockquote>/, "")

    @needs_twitter_widgets = tweet_urls.any?
    html.html_safe
  end

  # Delegations to LinkCardRenderer
  def render_link_card(url)
    LinkCardRenderer.render(url)
  end

  def default_url_host
    LinkCardRenderer.default_url_host
  end

  def extract_title_from_url(url)
    LinkCardRenderer.extract_title_from_url(url)
  end

  def extract_domain(url)
    LinkCardRenderer.extract_domain(url)
  end

  def clean_title_for_display(raw_title, domain = nil)
    LinkCardRenderer.clean_title_for_display(raw_title, domain)
  end

  # Delegations to CitationFormatter (uses instance for state tracking)
  def markdown_with_citations(text, sources)
    @citation_formatter = CitationFormatter.new
    @citation_formatter.format(text, sources)
  end

  def cited_sources_with_numbers(sources)
    @citation_formatter&.cited_sources_with_numbers(sources) || []
  end

  def citation_used?(num)
    @citation_formatter&.citation_used?(num) || false
  end

  def used_citations(sources)
    @citation_formatter&.used_citations(sources) || []
  end

  # Delegations to PdfCardRenderer
  def render_pdf_document_card(source)
    PdfCardRenderer.render(source)
  end

  def render_pdf_fallback_card(url)
    PdfCardRenderer.render_from_url(url)
  end

  # Delegations to YouTubeUrlDetector
  def youtube_video_id(url)
    YoutubeUrlDetector.extract_video_id(url)
  end

  def youtube_embed_url(video_id)
    YoutubeUrlDetector.embed_url(video_id)
  end

  def youtube_thumbnail_url(video_id, quality: :hqdefault)
    YoutubeUrlDetector.thumbnail_url(video_id, quality: quality)
  end

  # Friendly display names for chat tools (used in SSE streaming + saved message cards)
  def tool_display_name(name)
    {
      "search_knowledge" => "Searching knowledge base",
      "browse_news" => "Browsing news",
      "lookup_candidate" => "Looking up candidate",
      "lookup_measure" => "Looking up ballot measure",
      "get_my_ballot" => "Loading your ballot",
      "set_address" => "Setting address",
      "set_user_name" => "Setting name",
      "set_user_district" => "Setting district",
      "save_memory" => "Saving to memory",
      "recall_memories" => "Recalling memories",
      "update_user_profile" => "Updating profile",
      "get_profile_context" => "Loading profile",
      "get_organization_recommendations" => "Finding organizations",
      "lookup_election_results" => "Checking election results",
      "export_csv" => "Exporting CSV"
    }[name] || name.humanize
  end

  # Homepage helpers
  def post_category_link(post, class_name: "")
    return nil unless post.channels.any?
    channel = post.channels.first
    link_to channel.display_name, posts_path(channel: channel.name), class: class_name
  end

  # Yields the card-variant (400px JPEG) image URL if the post has a featured image.
  # Use in templates to conditionally render image HTML without assign+check boilerplate.
  def with_post_card_image(post, &block)
    url = post_featured_image_url(post, variant: :card)
    capture(url, &block) if url
  end

  # Yields the hero-variant (1200px) image URL if the post has a featured image.
  def with_post_hero_image(post, &block)
    url = post_featured_image_url(post, variant: :hero)
    capture(url, &block) if url
  end

  # Yields the image URL for a story's representative post at the appropriate size.
  def with_story_image(story, size: :small, &block)
    return nil unless story.representative_post
    variant = (size == :large) ? :hero : :card
    url = post_featured_image_url(story.representative_post, variant: variant)
    capture(url, &block) if url
  end

  def post_featured_image_srcset(post)
    media = post.featured_content_media
    return nil unless media

    card = media.card_url
    web = media.web_url
    return nil unless card && web

    "#{card} 400w, #{web} 1200w"
  end

  # Lightweight user agent parser — extracts browser + OS without a gem dependency.
  # Order matters: Edge contains "Chrome", so check Edge first.
  # Format seconds into human-readable duration (e.g. "1h 23m" or "5m 30s")
  def format_duration(seconds)
    return nil unless seconds
    seconds = seconds.to_i
    hours = seconds / 3600
    minutes = (seconds % 3600) / 60
    secs = seconds % 60
    if hours > 0
      "#{hours}h #{minutes}m"
    else
      "#{minutes}m #{secs}s"
    end
  end

  def parse_user_agent(ua)
    return content_tag(:span, "\u2014", class: "text-light") if ua.blank?

    browser = case ua
      when /Edg\// then "Edge"
      when /Chrome\// then "Chrome"
      when /Firefox\// then "Firefox"
      when /Safari\// then "Safari"
      when /MSIE|Trident/ then "IE"
      else "Other"
    end

    os = case ua
      when /iPhone/ then "iPhone"
      when /iPad/ then "iPad"
      when /Android/ then "Android"
      when /Macintosh|Mac OS/ then "Mac"
      when /Windows/ then "Windows"
      when /Linux/ then "Linux"
      else "Unknown"
    end

    "#{browser} / #{os}"
  end

  # Timezone-aware admin timestamp helpers (uses local_time gem).
  # All return "—" for nil timestamps.
  def admin_datetime(t)
    return "—" if t.nil?
    local_time(t, format: "%b %-d, %Y %-l:%M%P")
  end

  def admin_date(t)
    return "—" if t.nil?
    local_time(t, format: "%b %-d, %Y")
  end

  def admin_short_datetime(t)
    return "—" if t.nil?
    local_time(t, format: "%b %-d %-l:%M%P")
  end

  def admin_time(t)
    return "—" if t.nil?
    local_time(t, format: "%-l:%M%P")
  end

  def admin_event_datetime(event)
    return "—" if event.event_date.nil?
    if event.time_tbd
      admin_date(event.event_date) + " (time TBD)"
    else
      admin_datetime(event.event_date)
    end
  end

  # Generation status helpers for newsrooms/posts editing
  GENERATION_STATUS_LABELS = {
    "generating" => "Generating",
    "reingesting" => "Reingesting",
    "comparing_versions" => "Comparing Versions",
    "step_1_urls" => "Step 1: URLs",
    "step_2_discovery" => "Step 2: Discovery",
    "step_3_parallel_io" => "Step 3: Loading",
    "step_4_generation" => "Step 4: Generating",
    "phase_1_research" => "Phase 1: Research",
    "phase_2_write" => "Phase 2: Writing",
    "phase_3_source_audit" => "Phase 3: Source Audit",
    "phase_3_fact_check" => "Phase 3: Fact Check",
    "fact_checking" => "Fact Checking",
    "generated" => "Generated",
    "edited" => "Edited",
    "manual" => "Manual",
    "failed" => "Failed"
  }.freeze

  GENERATION_STATUS_MESSAGES = {
    "generating" => "Generating your post...",
    "reingesting" => "Re-processing source content...",
    "comparing_versions" => "Comparing versions...",
    "step_1_urls" => "Collecting URLs from sources...",
    "step_2_discovery" => "Discovering related content...",
    "step_3_parallel_io" => "Loading source materials...",
    "step_4_generation" => "Writing the post...",
    "phase_1_research" => "Researching the topic...",
    "phase_2_write" => "Writing the article...",
    "phase_3_source_audit" => "Verifying sources...",
    "phase_3_fact_check" => "Checking facts...",
    "failed" => "Generation failed"
  }.freeze

  def generation_status_label(status)
    GENERATION_STATUS_LABELS[status] || status.to_s.titleize
  end

  def generation_status_message(status)
    GENERATION_STATUS_MESSAGES[status] || "Processing..."
  end

  private

  def post_featured_image_url(post, variant: :card)
    media = post.featured_content_media
    return nil unless media

    url = case variant
          when :hero  then media.web_url
          when :card, :thumb then media.card_url
          else media.display_image_url
    end
    url || media.display_image_url
  end
end
