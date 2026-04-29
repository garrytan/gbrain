# Web-only rendering: tweet card styles depend on CSS classes defined in
# app/assets/tailwind/application.css. If tweet cards ever need to render
# in emails, inline styles must be added back (email clients ignore CSS classes).
#
# Renders tweet embeds with three-tier strategy based on tweet length:
#
#   Tier 1 (<=280 chars): Twitter widget embed (unchanged)
#   Tier 2 (281-3500 chars): X-style card showing ALL text
#   Tier 3 (>3500 chars): X-style card, truncated at sentence boundary + expand/collapse
#
# Card layout (Tier 2/3):
#   ┌──────────────────────────────────────────────┐
#   │ [avatar]  Author Name  ✓       [X logo]     │
#   │           @username                          │
#   │                                              │
#   │ Tweet text with @mentions and URLs linkified │
#   │                                              │
#   │ ┌────────────────────────────────────────┐   │
#   │ │ [avatar] Quoted Author ✓ @quoted_user │   │
#   │ │ Quoted tweet text...                  │   │
#   │ │ ┌──────────────────────────────┐      │   │
#   │ │ │ [avatar] Inner Quote Author  │      │   │
#   │ │ │ Inner quote text...          │      │   │
#   │ │ └──────────────────────────────┘       │   │
#   │ │ [photo grid / video]                   │   │
#   │ │ Jan 15, 2026                           │   │
#   │ └────────────────────────────────────────┘   │
#   │                                              │
#   │ [photo grid / video]                         │
#   │                                              │
#   │ Feb 2, 2026                                  │
#   │ 💬 12  🔁 45  ❤️ 1.2K  👁 50K               │
#   └──────────────────────────────────────────────┘
#
# Features:
#   - t.co → real URL expansion via entities.urls
#   - @mention → linked to x.com/username via entities.mentions
#   - Quote tweet URL hidden (the one rendered as a card below)
#   - Recursive quote nesting up to 3 levels (depth 0/1/2)
#   - Photo grids (1/2/3/4 images matching X layouts)
#   - Video embeds with poster thumbnails
#   - Verified badge (blue checkmark)
#   - Full engagement bar (reply/retweet/like/views)
#   - Image lightbox (Stimulus: tweet-lightbox controller)
#   - CDN avatars with initial-letter fallback
#
# Used by EmbedRegistry ({{tweet:URL}}) and ApplicationHelper
class TweetEmbedRenderer
  TWEET_TRUNCATION_THRESHOLD = 280
  TWEET_FULL_BLOCKQUOTE_THRESHOLD = 3500
  MAX_QUOTE_DEPTH = 2 # 0-indexed: depth 0 = parent, depth 2 = 3rd level

  # Quote tweet pattern: [Quoting @username]:\n...everything to end of string.
  # The quote block is always appended at the end of raw_content, so we greedily
  # capture everything after the marker — otherwise multi-paragraph quotes get
  # partially absorbed into the parent tweet body.
  QUOTE_TWEET_PATTERN = /\n*\[Quoting @(\w+)\]:\s*(.+)\z/m

  # X logo SVG (shared across all render paths)
  X_ICON_SVG = '<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>'.freeze
  X_ICON_SVG_SM = '<svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>'.freeze

  # X uses -apple-system stack. We match it for tweet cards.
  CARD_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'.freeze

  # Verified badge (gold checkmark matching X's style).
  # Uses unique gradient IDs per call to avoid SVG ID collisions when
  # multiple tweet cards render on the same page.
  def self.verified_badge_svg
    uid = SecureRandom.hex(4)
    %(<svg viewBox="0 0 22 22" style="width: 18px; height: 18px; flex-shrink: 0;"><g><linearGradient gradientUnits="userSpaceOnUse" id="vb_#{uid}" x1="4.411" x2="18.083" y1="2.495" y2="21.508"><stop offset="0" stop-color="#f4e72a"/><stop offset=".539" stop-color="#cd8105"/><stop offset=".68" stop-color="#cb7b00"/><stop offset="1" stop-color="#f4ec26"/><stop offset="1" stop-color="#f4e72a"/></linearGradient><linearGradient gradientUnits="userSpaceOnUse" id="vc_#{uid}" x1="5.355" x2="16.361" y1="3.395" y2="19.133"><stop offset="0" stop-color="#f9e87f"/><stop offset=".406" stop-color="#e2b719"/><stop offset=".989" stop-color="#e2b719"/></linearGradient><g clip-rule="evenodd" fill-rule="evenodd"><path d="M13.324 3.848L11 1.6 8.676 3.848l-3.201-.453-.559 3.184L2.06 8.095 3.48 11l-1.42 2.904 2.856 1.516.559 3.184 3.201-.452L11 20.4l2.324-2.248 3.201.452.559-3.184 2.856-1.516L18.52 11l1.42-2.905-2.856-1.516-.559-3.184zm-7.09 7.575l3.428 3.428 5.683-6.206-1.347-1.247-4.4 4.81-2.072-2.072z" fill="url(#vb_#{uid})"/><path d="M13.101 4.533L11 2.5 8.899 4.533l-2.895-.41-.505 2.88-2.583 1.37L4.2 11l-1.284 2.627 2.583 1.37.505 2.88 2.895-.41L11 19.5l2.101-2.033 2.895.41.505-2.88 2.583-1.37L17.8 11l1.284-2.627-2.583-1.37-.505-2.88zm-6.868 6.89l3.429 3.428 5.683-6.206-1.347-1.247-4.4 4.81-2.072-2.072z" fill="url(#vc_#{uid})"/><path d="M6.233 11.423l3.429 3.428 5.65-6.17.038-.033-.005 0 .006.006-1.347-1.247-4.4 4.81-2.072-2.072z" fill="#d18800"/></g></g></svg>)
  end

  # Engagement icons (16px, matching X's gray style)
  REPLY_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.13 0 2.96-1.607 5.68-4.196 7.11l-8.054 4.46v-3.69h-.067c-4.49.1-8.183-3.51-8.183-8.01zm8.005-6c-3.317 0-6.005 2.69-6.005 6 0 3.37 2.77 6.08 6.138 6.01l.351-.01h1.761v2.3l5.087-2.81c1.951-1.08 3.163-3.13 3.163-5.36 0-3.39-2.744-6.13-6.129-6.13H9.756z"/></svg>'.freeze
  RETWEET_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M4.5 3.88l4.432 4.14-1.364 1.46L5.5 7.55V16c0 1.1.896 2 2 2h3v2h-3c-2.209 0-4-1.79-4-4V7.55L1.432 9.48.068 8.02 4.5 3.88zM16.5 6H13V4h3.5c2.209 0 4 1.79 4 4v8.45l2.068-1.93 1.364 1.46-4.432 4.14-4.432-4.14 1.364-1.46 2.068 1.93V8c0-1.1-.896-2-2-2z"/></svg>'.freeze
  LIKE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z"/></svg>'.freeze
  VIEWS_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8.75 21V3h2v18h-2zM18.75 21V8.5h2V21h-2zM13.75 21v-9h2v9h-2zM3.75 21v-4h2v4h-2z"/></svg>'.freeze

  class << self
    # Render a tweet embed with fallback for deleted tweets
    # compact: true hides media cards (use when tweet's media is shown elsewhere in the post)
    # preloaded_source: optional ContentSource already fetched by EmbedRegistry preload
    # preloaded_media: optional ContentMedia array preloaded by EmbedRegistry
    def render(url, bundle: nil, compact: false, preloaded_source: nil, quoted_tweet_dates: nil,
               preloaded_media: nil, preloaded_quoted_sources: nil, preloaded_media_by_source: nil,
               preloaded_quoted_ids: nil)
      normalized_url = url.gsub("x.com", "twitter.com")
      escaped_url = ERB::Util.html_escape(normalized_url)
      tweet_id = url[/status\/(\d+)/, 1]

      # Build data attributes - compact mode hides media cards
      data_attrs = 'data-conversation="none"'
      data_attrs += ' data-cards="hidden"' if compact

      tweet_data = find_cached_tweet(tweet_id, bundle: bundle, url: url, preloaded_source: preloaded_source)
      if tweet_data
        tweet_data[:quoted_tweet_dates] = quoted_tweet_dates if quoted_tweet_dates
        tweet_data[:preloaded_media] = preloaded_media if preloaded_media
        tweet_data[:preloaded_quoted_sources] = preloaded_quoted_sources if preloaded_quoted_sources
        tweet_data[:preloaded_media_by_source] = preloaded_media_by_source if preloaded_media_by_source
        tweet_data[:preloaded_quoted_ids] = preloaded_quoted_ids if preloaded_quoted_ids
      end

      # For expanded tweets with multiple media (photos/videos), prefer native
      # Twitter widget — it handles carousels, video, and grids better than our
      # custom card. Skip this for compact mode (which intentionally hides media).
      if tweet_data && !compact && has_multiple_media?(tweet_data)
        render_with_fallback_content(tweet_data, escaped_url, data_attrs)
      elsif tweet_data && compact && is_quote_tweet?(tweet_data)
        # Compact quote tweets → custom card with truncated quoted content.
        # Native widget's data-cards="hidden" only hides media, not quoted text,
        # so we route through our custom card where we can truncate.
        render_full_blockquote(tweet_data, url, compact: true)
      elsif tweet_data && tweet_data[:text].to_s.length > TWEET_TRUNCATION_THRESHOLD
        # Tier 2 or 3: render as X-style card (not Twitter widget)
        render_full_blockquote(tweet_data, url)
      elsif tweet_data
        # Tier 1: short tweet — Twitter widget with fallback content
        render_with_fallback_content(tweet_data, escaped_url, data_attrs)
      else
        # No cached data — Twitter widget with URL only
        %(<p><blockquote class="twitter-tweet" #{data_attrs}><a href="#{escaped_url}" target="_blank" rel="noopener">#{escaped_url}</a></blockquote></p>)
      end
    end

    # Render tweet content as an X-style card. Used by both render_full_blockquote
    # (automatic for long tweets) and TweetBlockquoteRenderer (editorial excerpts).
    def render_tweet_aside(text, tweet_data, url, truncated: false, compact: false)
      # Split text into main body and optional quote tweet
      main_text, quote_html = extract_quote_tweet(text.to_s, tweet_data: tweet_data, compact: compact)

      # Unwrap empty quote tweets: if the wrapper text is just a t.co URL or blank,
      # re-render the inner quoted tweet as a full card (the wrapper adds no value).
      stripped_main = main_text.strip.gsub(%r{https?://t\.co/\S+}, "").strip
      if stripped_main.blank? && quote_html.present?
        refs = tweet_data[:referenced_tweets] || []
        quoted_ref = refs.find { |r| r["type"] == "quoted" }
        if quoted_ref
          quoted_username = text.to_s.match(QUOTE_TWEET_PATTERN)&.[](1)
          quoted_tweet_id = quoted_ref["id"]
          inner_data = find_cached_tweet(quoted_tweet_id)
          if inner_data
            inner_url = "https://x.com/#{inner_data[:author_username] || quoted_username}/status/#{quoted_tweet_id}"
            inner_text = inner_data[:text].to_s
            return render_tweet_aside(inner_text, inner_data, inner_url)
          end
        end
        return quote_html
      end

      # Linkify: expand t.co URLs and @mentions using entities data
      quote_tco = find_quote_tweet_tco(tweet_data)
      linkified_text = linkify_tweet_text(
        main_text,
        entities_urls: tweet_data[:entities_urls],
        entities_mentions: tweet_data[:entities_mentions],
        hide_quote_url: quote_tco
      )

      if truncated
        line_count = [((TWEET_FULL_BLOCKQUOTE_THRESHOLD / 80.0).ceil), 20].min
        body = <<~BODY.strip
          <p class="tweet-card-body" style="-webkit-line-clamp: #{line_count}; display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden;" data-text-clamp-target="text">#{linkified_text}</p>
          <button class="tweet-card-link hidden" style="margin-top: 4px;" data-text-clamp-target="toggle" data-action="text-clamp#toggle">Show more</button>
        BODY
        render_card_shell(tweet_data, url, body, quote_html: quote_html, truncated: true, line_count: line_count)
      else
        body = %(<p class="tweet-card-body">#{linkified_text}</p>)
        render_card_shell(tweet_data, url, body, quote_html: quote_html)
      end
    end

    # Find cached tweet content from ContentSource or referenced tweets
    # preloaded_source: optional ContentSource already fetched by EmbedRegistry preload (avoids N+1)
    def find_cached_tweet(tweet_id, bundle: nil, url: nil, preloaded_source: nil)
      return nil if tweet_id.blank?

      target_username = url&.match(%r{(?:twitter|x)\.com/(\w+)/status/})&.[](1)&.downcase

      return nil if preloaded_source == :not_found # EmbedRegistry already checked, skip redundant query
      # Newsroom-scoped when a bundle is in scope: same tweet has separate
      # ContentSource rows per newsroom post-PR-942, and we want this newsroom's
      # row (with its own affinity/worthiness metadata). When bundle is nil the
      # lookup stays global (back-compat for any caller without newsroom context).
      cs = preloaded_source || begin
        scope = ContentSource.where("metadata->>'tweet_id' = ?", tweet_id)
        scope = scope.where(newsroom_id: bundle.newsroom_id) if bundle&.newsroom_id
        scope.first
      end
      if cs
        return {
          text: extract_tweet_text(cs),
          author_name: cs.metadata&.dig("author_name"),
          author_username: cs.metadata&.dig("author_username"),
          author_avatar_cdn_url: cs.metadata&.dig("author_avatar_cdn_url"),
          author_verified: cs.metadata&.dig("author_verified"),
          tweeted_at: cs.published_at,
          likes: cs.metadata&.dig("public_metrics", "like_count"),
          public_metrics: cs.metadata&.dig("public_metrics"),
          referenced_tweets: cs.metadata&.dig("referenced_tweets"),
          entities_urls: cs.metadata&.dig("entities_urls"),
          entities_mentions: cs.metadata&.dig("entities_mentions"),
          content_source_id: cs.id
        }
      end

      # Check if this tweet is referenced (retweeted/quoted) in the bundle
      if bundle
        bundle.content_sources.each do |source|
          next unless source.source_type == "tweet"

          refs = source.metadata&.dig("referenced_tweets") || []
          ref = refs.find { |r| r["id"] == tweet_id }
          if ref
            if source.raw_content =~ /\[(?:Reposted from|Quoted) @(\w+)\]:\s*(.+?)(?:\n\n|\z)/m
              return {
                text: $2.strip,
                author_name: nil,
                author_username: $1,
                author_avatar_cdn_url: nil,
                author_verified: nil,
                tweeted_at: source.published_at,
                likes: nil,
                public_metrics: nil,
                referenced_tweets: nil,
                entities_urls: nil,
                entities_mentions: nil,
                content_source_id: nil
              }
            end
          end

          if target_username && source.raw_content =~ /\[(?:Reposted from|Quoted) @(#{Regexp.escape(target_username)})\]:\s*(.+?)(?:\n\n|\z)/mi
            return {
              text: $2.strip,
              author_name: nil,
              author_username: $1,
              author_avatar_cdn_url: nil,
              author_verified: nil,
              tweeted_at: source.published_at,
              likes: nil,
              public_metrics: nil,
              referenced_tweets: nil,
              entities_urls: nil,
              entities_mentions: nil,
              content_source_id: nil
            }
          end
        end
      end

      # Check XPost table as last resort
      xpost = XPost.find_by(tweet_id: tweet_id)
      if xpost
        return {
          text: xpost.text,
          author_name: nil,
          author_username: xpost.author_username,
          author_avatar_cdn_url: nil,
          author_verified: nil,
          tweeted_at: xpost.tweeted_at,
          likes: nil,
          public_metrics: nil,
          referenced_tweets: nil,
          entities_urls: nil,
          entities_mentions: nil,
          content_source_id: nil
        }
      end

      nil
    end

    # Extract clean tweet text from ContentSource
    def extract_tweet_text(cs)
      raw = cs.raw_content.to_s

      if raw =~ /\[Reposted from @\w+\]:\s*(.+?)(?:\n\n|\z)/m
        return $1.strip
      end

      raw.sub(/^RT @\w+:\s*/, "").strip
    end

    # Check if a tweet is a quote tweet (has a "quoted" referenced tweet)
    def is_quote_tweet?(tweet_data)
      refs = tweet_data[:referenced_tweets] || []
      refs.any? { |r| r["type"] == "quoted" }
    end

    # Render a static fallback card for deleted/unavailable tweets
    def render_fallback_card(tweet_data, url)
      text = ERB::Util.html_escape(CGI.unescapeHTML(tweet_data[:text] || "Tweet unavailable"))
      body = <<~BODY.strip
        <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 8px;">
          <span class="tweet-card-secondary" style="font-size: 13px;">Archived tweet</span>
        </div>
        <p class="tweet-card-body">#{text}</p>
      BODY
      render_card_shell(tweet_data, url, body)
    end

    # Truncate text at the last sentence boundary before max_chars.
    # Falls back to last space, then hard truncation.
    def truncate_at_sentence(text, max_chars = TWEET_FULL_BLOCKQUOTE_THRESHOLD)
      return text if text.length <= max_chars

      truncated = text[0...max_chars]

      # Find last sentence-ending punctuation
      last_sentence = truncated.rindex(/[.!?]/)
      if last_sentence && last_sentence > max_chars * 0.5
        return truncated[0..last_sentence]
      end

      # Fall back to last space
      last_space = truncated.rindex(" ")
      if last_space && last_space > max_chars * 0.5
        return truncated[0...last_space]
      end

      # Hard truncation as last resort
      truncated
    end

    private

    # Check if a tweet (or its quoted tweet) has multiple media items.
    # Used to decide whether to prefer native Twitter widget over custom card.
    def has_multiple_media?(tweet_data)
      # Check own media
      media = tweet_data[:preloaded_media]
      if media.nil? && tweet_data[:content_source_id]
        media = ContentMedia.where(content_source_id: tweet_data[:content_source_id]).to_a rescue []
      end
      media ||= []
      non_thumbnail = media.reject { |m| m.metadata&.dig("source") == "video_thumbnail" }
      return true if non_thumbnail.length > 1

      # Check quoted tweet media
      refs = tweet_data[:referenced_tweets] || []
      quoted_ref = refs.find { |r| r["type"] == "quoted" }
      if quoted_ref
        quoted_id = quoted_ref["id"]
        preloaded_quoted = tweet_data[:preloaded_quoted_sources]
        preloaded_media_by_source = tweet_data[:preloaded_media_by_source]

        quoted_cs = preloaded_quoted&.dig(quoted_id)
        quoted_cs ||= ContentSource.where("metadata->>'tweet_id' = ?", quoted_id).first unless preloaded_quoted

        if quoted_cs
          quoted_media = preloaded_media_by_source&.dig(quoted_cs.id)
          quoted_media ||= ContentMedia.where(content_source_id: quoted_cs.id).to_a rescue []
          quoted_non_thumbnail = (quoted_media || []).reject { |m| m.metadata&.dig("source") == "video_thumbnail" }
          return true if quoted_non_thumbnail.length > 1
        end
      end

      false
    end

    # Linkify tweet text: expand t.co URLs and @mentions using X API entities.
    # Uses content-based matching (not character positions) because positions
    # don't match our modified text (which has [Quoting] blocks stripped).
    #
    # Strategy: use placeholder tokens (alphanumeric, survive HTML escaping)
    # to inject raw HTML links into otherwise-escaped text.
    #
    # hide_quote_url: a t.co URL pointing to the rendered quote card — strip it entirely
    def linkify_tweet_text(text, entities_urls: nil, entities_mentions: nil, hide_quote_url: nil)
      # X API returns text with HTML entities pre-encoded (&gt;, &amp;, etc.)
      # Decode first so our html_escape doesn't double-encode them.
      text = CGI.unescapeHTML(text.to_s)
      return ERB::Util.html_escape(text) if entities_urls.blank? && entities_mentions.blank?

      working = text.dup
      placeholders = {}
      counter = 0

      # 1. Replace t.co URLs with placeholders
      (entities_urls || []).each do |entity|
        tco_url = entity["url"].to_s
        next if tco_url.blank?

        # If this t.co points to the quote card we're rendering, strip it
        if hide_quote_url && tco_url == hide_quote_url
          working.gsub!(tco_url, "")
          next
        end

        # If this t.co expands to a media URL (photo/video) already shown below, strip it
        if entity["expanded_url"].to_s.match?(%r{\Ahttps?://(?:mobile\.)?(?:x|twitter)\.com/.+/status/\d+/(?:photo|video)/\d+})
          working.gsub!(tco_url, "")
          next
        end

        expanded = entity["expanded_url"] || tco_url
        # X API's display_url is truncated to ~25-35 chars. Use expanded URL
        # with protocol stripped, truncated at 100 chars for better readability.
        display = (entity["expanded_url"].presence || entity["display_url"] || tco_url)
                    .sub(%r{\Ahttps?://}, "")
                    .sub(/\Awww\./, "")
                    .sub(%r{/\z}, "")
        display = display[0...100] + "\u2026" if display.length > 100
        escaped_expanded = ERB::Util.html_escape(expanded)
        escaped_display = ERB::Util.html_escape(display)

        placeholder = "TWEETLINK#{counter}PLACEHOLDER"
        counter += 1
        placeholders[placeholder] = %(<a href="#{escaped_expanded}" target="_blank" rel="noopener" class="tweet-link">#{escaped_display}</a>)
        working.gsub!(tco_url, placeholder)
      end

      # 2. Replace @mentions with placeholders
      (entities_mentions || []).each do |entity|
        username = entity["username"].to_s
        next if username.blank?

        # Match @username as a word boundary (avoid partial matches)
        mention_pattern = /(?<!\w)@#{Regexp.escape(username)}\b/i
        next unless working.match?(mention_pattern)

        placeholder = "TWEETMENTION#{counter}PLACEHOLDER"
        counter += 1
        escaped_username = ERB::Util.html_escape(username)
        placeholders[placeholder] = %(<a href="https://x.com/#{escaped_username}" target="_blank" rel="noopener" class="tweet-link">@#{escaped_username}</a>)
        working.gsub!(mention_pattern, placeholder)
      end

      # 3. HTML-escape (placeholders are alphanumeric, survive escaping)
      escaped = ERB::Util.html_escape(working)

      # 4. Replace placeholders with actual HTML links
      placeholders.each do |placeholder, html|
        escaped = escaped.gsub(placeholder, html)
      end

      # Clean up: collapse multiple newlines left after stripping quote URL
      escaped.gsub(/\n{3,}/, "\n\n").strip
    end

    # Find the t.co URL that points to the quoted tweet (so we can hide it from text).
    # Returns the t.co URL string, or nil if no quote tweet or no entities data.
    def find_quote_tweet_tco(tweet_data)
      refs = tweet_data[:referenced_tweets] || []
      quoted_ref = refs.find { |r| r["type"] == "quoted" }
      return nil unless quoted_ref

      quoted_tweet_id = quoted_ref["id"]
      entities_urls = tweet_data[:entities_urls] || []

      match = entities_urls.find { |entity| entity["expanded_url"].to_s.include?("/status/#{quoted_tweet_id}") }
      match&.dig("url")
    end

    # Extract [Quoting @username]: text from tweet body and render as nested card.
    # Returns [main_text_without_quote, quote_card_html_or_nil]
    # depth: current nesting depth (0 = parent tweet, capped at MAX_QUOTE_DEPTH)
    def extract_quote_tweet(text, tweet_data: {}, depth: 0, compact: false)
      match = text.match(QUOTE_TWEET_PATTERN)
      return [text, nil] unless match

      quoted_username = match[1]
      quoted_text = match[2].strip
      main_text = text.sub(QUOTE_TWEET_PATTERN, "").strip

      # At max depth, render the inner quote as plain text (no card)
      if depth >= MAX_QUOTE_DEPTH
        return [main_text, nil]
      end

      # Compact mode: truncate long quoted text to ~2 sentences + ellipsis
      if compact && quoted_text.length > TWEET_TRUNCATION_THRESHOLD
        truncated = quoted_text[0..TWEET_TRUNCATION_THRESHOLD]
        # Try to break at a sentence boundary
        last_sentence = truncated.rindex(/[.!?]/)
        if last_sentence && last_sentence > TWEET_TRUNCATION_THRESHOLD * 0.4
          truncated = truncated[0..last_sentence]
        else
          # Fall back to last space
          last_space = truncated.rindex(" ")
          truncated = truncated[0...last_space] if last_space && last_space > TWEET_TRUNCATION_THRESHOLD * 0.4
        end
        quoted_text = truncated.strip + " \u2026"
      end

      # Recursively extract nested quotes from the quoted text
      inner_main_text, inner_quote_html = extract_quote_tweet(quoted_text, tweet_data: {}, depth: depth + 1)

      # Try to find the quoted tweet's URL, date, and avatar from referenced_tweets metadata
      quoted_url, quoted_date, quoted_avatar_cdn_url, quoted_verified, quoted_media,
        quoted_entities_urls, quoted_entities_mentions, quoted_public_metrics,
        quoted_author_name = if depth == 0
        find_quoted_tweet_info(quoted_username, tweet_data)
                             else
        [nil, nil, nil, nil, nil, nil, nil, nil, nil]
                             end

      quote_card = render_quote_card(
        quoted_username, inner_main_text,
        url: quoted_url, date: quoted_date,
        avatar_cdn_url: quoted_avatar_cdn_url,
        verified: quoted_verified,
        inner_quote_html: inner_quote_html,
        media: quoted_media,
        entities_urls: quoted_entities_urls,
        entities_mentions: quoted_entities_mentions,
        public_metrics: quoted_public_metrics,
        name: quoted_author_name
      )
      [main_text, quote_card]
    end

    # Look up quoted tweet's URL, date, avatar, verified status, and media.
    # Uses preloaded data (from EmbedRegistry batch) when available to avoid N+1.
    def find_quoted_tweet_info(quoted_username, tweet_data)
      refs = tweet_data[:referenced_tweets] || []
      quoted_ref = refs.find { |r| r["type"] == "quoted" }
      return [nil, nil, nil, nil, nil, nil, nil, nil] unless quoted_ref

      quoted_tweet_id = quoted_ref["id"]
      quoted_url = "https://x.com/#{quoted_username}/status/#{quoted_tweet_id}"

      # Use preloaded ContentSource from EmbedRegistry; fall back to DB only if not already checked
      preloaded_quoted = tweet_data[:preloaded_quoted_sources]
      preloaded_ids = tweet_data[:preloaded_quoted_ids]
      quoted_cs = preloaded_quoted&.dig(quoted_tweet_id)
      quoted_cs ||= ContentSource.where("metadata->>'tweet_id' = ?", quoted_tweet_id).first \
        unless preloaded_ids&.include?(quoted_tweet_id)

      # Fall back to preloaded dates hash (from older callers that only pass dates)
      preloaded_dates = tweet_data[:quoted_tweet_dates]
      quoted_date = quoted_cs&.published_at || preloaded_dates&.dig(quoted_tweet_id)
      quoted_avatar_cdn_url = quoted_cs&.metadata&.dig("author_avatar_cdn_url")
      quoted_verified = quoted_cs&.metadata&.dig("author_verified")

      # Use preloaded media; fall back to DB lookup
      preloaded_media = tweet_data[:preloaded_media_by_source]
      quoted_media = if preloaded_media && quoted_cs
        preloaded_media[quoted_cs.id]
      elsif quoted_cs
        find_quoted_tweet_media(quoted_cs.id)
      end

      quoted_entities_urls = quoted_cs&.metadata&.dig("entities_urls")
      quoted_entities_mentions = quoted_cs&.metadata&.dig("entities_mentions")
      quoted_public_metrics = quoted_cs&.metadata&.dig("public_metrics")
      quoted_author_name = quoted_cs&.metadata&.dig("author_name")

      [quoted_url, quoted_date, quoted_avatar_cdn_url, quoted_verified, quoted_media,
       quoted_entities_urls, quoted_entities_mentions, quoted_public_metrics, quoted_author_name]
    end

    # Find media (photos/videos) for a quoted tweet's ContentSource
    # default_scope on ContentMedia already excludes deleted/taken_down
    def find_quoted_tweet_media(content_source_id)
      ContentMedia.where(content_source_id: content_source_id)
                  .to_a
    rescue => e
      Rails.logger.warn "[TweetEmbedRenderer] Error loading quoted tweet media: #{e.message}"
      nil
    end

    # Render a nested quote tweet card — matches parent card header layout
    # (avatar + name/handle stacked two-line) for visual consistency.
    def render_quote_card(username, text, url: nil, date: nil, avatar_cdn_url: nil, verified: nil, inner_quote_html: nil, media: nil, entities_urls: nil, entities_mentions: nil, public_metrics: nil, name: nil)
      escaped_username = ERB::Util.html_escape(username)
      escaped_text = linkify_tweet_text(text, entities_urls: entities_urls, entities_mentions: entities_mentions)

      avatar = render_avatar(size: 40, cdn_url: avatar_cdn_url, username: username, name: name.presence || username)

      verified_html = verified ? %( #{verified_badge_svg}) : ""

      # Display name (falls back to handle if no distinct name)
      display_name = if name.present? && name != username
        ERB::Util.html_escape(name)
      else
        ERB::Util.html_escape(username)
      end

      handle_html = %(<a href="https://x.com/#{escaped_username}" target="_blank" rel="noopener" class="tweet-quote-handle">@#{escaped_username}</a>)

      # Media for quote card (photos/videos)
      media_html = render_tweet_media(media, in_quote: true) if media&.any?

      # Footer: date + time (local via tweet-time) + engagement metrics
      escaped_url = url ? ERB::Util.html_escape(url) : nil
      footer_parts = []
      if date
        iso = date.utc.iso8601
        fallback = date.strftime("%b %-d, %Y")
        time_html = %(<time datetime="#{iso}" data-controller="tweet-time">#{fallback}</time>)
        footer_parts << if escaped_url
          %(<a href="#{escaped_url}" target="_blank" rel="noopener">#{time_html}</a>)
        else
          time_html
        end
      end
      footer_parts << render_engagement_bar(public_metrics, url: url) if public_metrics.present?
      footer_html = footer_parts.any? ? %(<div class="tweet-quote-footer">#{footer_parts.join}</div>) : ""

      # Wrap text in a link only when it has no inner <a> tags (from linkified
      # @mentions or URLs) — nesting <a> inside <a> is invalid HTML and browsers
      # will break the outer link at the first inner one.
      text_body = if escaped_url && entities_urls.blank? && entities_mentions.blank?
        %(<a href="#{escaped_url}" target="_blank" rel="noopener" class="tweet-quote-text-link">#{escaped_text}</a>)
      else
        escaped_text
      end

      <<~HTML
        <div class="tweet-quote-card">
          <div class="tweet-quote-content">
            <div class="tweet-quote-header">
              #{avatar}
              <div>
                <span>#{display_name}</span>
                #{verified_html}
                <div>#{handle_html}</div>
              </div>
            </div>
            <p>#{text_body}</p>
            #{inner_quote_html}
            #{media_html}
            #{footer_html}
          </div>
        </div>
      HTML
    end

    # Shared avatar helper — works for both 40px parent and 20px quote avatars.
    # Renders img with onerror fallback to initial-letter circle.
    def render_avatar(size:, cdn_url:, username:, name:)
      initial = ((name.presence || username)[0] || "X").upcase
      escaped_username = ERB::Util.html_escape(username.to_s)
      escaped_initial = ERB::Util.html_escape(initial)
      font_size = size <= 20 ? 11 : 16

      fallback_style = "display:#{cdn_url ? 'none' : 'flex'}"

      parts = []
      if cdn_url
        escaped_cdn = ERB::Util.html_escape(cdn_url)
        parts << %(<img src="#{escaped_cdn}" alt="@#{escaped_username}" style="width: #{size}px; height: #{size}px; border-radius: 50%; flex-shrink: 0;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" />)
      end
      parts << %(<div style="width: #{size}px; height: #{size}px; border-radius: 50%; background-color: #000; #{fallback_style}; align-items: center; justify-content: center; color: #fff; font-weight: 700; font-size: #{font_size}px; flex-shrink: 0;">#{escaped_initial}</div>)
      parts.join("\n")
    end

    # Shared card wrapper — header + body + media + quote + footer.
    # Rendering order matches X: text → media → quote tweet → date/engagement.
    # Used by render_tweet_aside and render_fallback_card for DRY card rendering.
    def render_card_shell(tweet_data, url, body_html, quote_html: nil, truncated: false, line_count: nil)
      username = ERB::Util.html_escape(tweet_data[:author_username] || "")
      author_name = ERB::Util.html_escape(tweet_data[:author_name].presence || username)
      date = tweet_data[:tweeted_at]&.strftime("%b %d, %Y") || ""
      escaped_url = ERB::Util.html_escape(url.to_s)

      avatar = render_avatar(
        size: 40,
        cdn_url: tweet_data[:author_avatar_cdn_url],
        username: tweet_data[:author_username] || "",
        name: tweet_data[:author_name].presence || tweet_data[:author_username] || ""
      )

      verified_html = tweet_data[:author_verified] ? %( #{verified_badge_svg}) : ""

      # Media rendering (photos/videos)
      media_html = render_tweet_media_for_card(tweet_data)

      # Footer: date + local time (via tweet-time controller) + engagement inline
      if tweet_data[:tweeted_at]
        iso = tweet_data[:tweeted_at].utc.iso8601
        fallback = tweet_data[:tweeted_at].strftime("%b %-d, %Y")
        date_html = %(<a href="#{escaped_url}" target="_blank" rel="noopener"><time datetime="#{iso}" data-controller="tweet-time">#{fallback}</time></a>)
      else
        date_html = ""
      end
      engagement_html = render_engagement_bar(tweet_data[:public_metrics], url: url)

      # Card wrapper — truncated cards get text-clamp controller
      clamp_attrs = if truncated && line_count
        %( data-text-clamp-lines-value="#{line_count}")
      else
        ""
      end

      controller_names = truncated ? "text-clamp tweet-lightbox" : "tweet-lightbox"
      lightbox_attr = %( data-controller="#{controller_names}")

      <<~HTML
        <div class="tweet-card not-prose"#{clamp_attrs}#{lightbox_attr}>
          <div class="tweet-card-header">
            <div>
              #{avatar}
              <div>
                <span>#{author_name}</span>
                #{verified_html}
                <div><a href="https://x.com/#{username}" target="_blank" rel="noopener" style="color: inherit; text-decoration: none;">@#{username}</a></div>
              </div>
            </div>
            <a href="#{escaped_url}" target="_blank" rel="noopener">
              #{X_ICON_SVG}
            </a>
          </div>
          <div>
            #{body_html}
          </div>
          #{media_html}
          #{quote_html ? %(<div style="padding: 0 16px;">#{quote_html}</div>) : ""}
          <div class="tweet-card-footer">
            #{date_html}
            #{engagement_html}
          </div>
        </div>
      HTML
    end

    # Render media (photos/videos) for the main tweet card.
    # Uses preloaded_media from EmbedRegistry or falls back to DB query.
    def render_tweet_media_for_card(tweet_data)
      media = tweet_data[:preloaded_media]

      if media.nil? && tweet_data[:content_source_id]
        # default_scope on ContentMedia already excludes deleted/taken_down
        media = ContentMedia.where(content_source_id: tweet_data[:content_source_id]).to_a
      end

      render_tweet_media(media)
    rescue => e
      Rails.logger.warn "[TweetEmbedRenderer] Error rendering tweet media: #{e.message}"
      ""
    end

    # Render photo grid and/or video for tweet media.
    # in_quote: true renders smaller (inside quote card)
    def render_tweet_media(media, in_quote: false)
      return "" if media.blank?

      photos = media.select(&:photo?).reject { |m| m.metadata&.dig("source") == "video_thumbnail" }
      videos = media.select { |m| m.media_type.in?(%w[video animated_gif]) }

      parts = []
      parts << render_photo_grid(photos, in_quote: in_quote) if photos.any?
      videos.each { |v| parts << render_tweet_video(v, in_quote: in_quote) }

      return "" if parts.all?(&:blank?)

      css_class = in_quote ? "tweet-quote-media" : "tweet-card-media"
      %(<div class="#{css_class}">#{parts.join}</div>)
    rescue => e
      Rails.logger.warn "[TweetEmbedRenderer] Error rendering media: #{e.message}"
      ""
    end

    # Render photo grid matching X's 4 layouts (1/2/3/4 photos)
    def render_photo_grid(photos, in_quote: false)
      return "" if photos.empty?
      photos = photos.first(4) # X shows max 4

      max_height = in_quote ? "300px" : "512px"
      border_radius = in_quote ? "12px" : "16px"
      img_style_base = "object-fit: cover; cursor: pointer; width: 100%; height: 100%;"

      case photos.length
      when 1
        img = photos[0]
        img_url = img.display_image_url
        full_url = img.public_url || img_url
        return "" unless img_url
        %(<div style="border-radius: #{border_radius}; overflow: hidden; max-height: #{max_height};">
          <img src="#{e(img_url)}" alt="" loading="lazy" style="#{img_style_base} max-height: #{max_height}; border-radius: #{border_radius};" data-action="click->tweet-lightbox#open" data-tweet-lightbox-src-param="#{e(full_url)}" onerror="this.parentElement.style.display='none'" />
        </div>)
      when 2
        items = photos.map { |img|
          img_url = img.display_image_url
          full_url = img.public_url || img_url
          next "" unless img_url
          %(<div style="flex: 1; overflow: hidden;"><img src="#{e(img_url)}" alt="" loading="lazy" style="#{img_style_base} height: 286px;" data-action="click->tweet-lightbox#open" data-tweet-lightbox-src-param="#{e(full_url)}" onerror="this.parentElement.style.display='none'" /></div>)
        }
        %(<div style="display: flex; gap: 2px; border-radius: #{border_radius}; overflow: hidden;">#{items.join}</div>)
      when 3
        left = photos[0]
        left_url = left.display_image_url
        left_full = left.public_url || left_url
        right = photos[1..2].map { |img|
          img_url = img.display_image_url
          full_url = img.public_url || img_url
          next "" unless img_url
          %(<div style="flex: 1; overflow: hidden;"><img src="#{e(img_url)}" alt="" loading="lazy" style="#{img_style_base}" data-action="click->tweet-lightbox#open" data-tweet-lightbox-src-param="#{e(full_url)}" onerror="this.parentElement.style.display='none'" /></div>)
        }
        return "" unless left_url
        %(<div style="display: flex; gap: 2px; border-radius: #{border_radius}; overflow: hidden; height: 286px;">
          <div style="flex: 2; overflow: hidden;"><img src="#{e(left_url)}" alt="" loading="lazy" style="#{img_style_base}" data-action="click->tweet-lightbox#open" data-tweet-lightbox-src-param="#{e(left_full)}" onerror="this.parentElement.style.display='none'" /></div>
          <div style="flex: 1; display: flex; flex-direction: column; gap: 2px;">#{right.join}</div>
        </div>)
      when 4
        grid_height = "480px"
        rows = photos.each_slice(2).map { |pair|
          cells = pair.map { |img|
            img_url = img.display_image_url
            full_url = img.public_url || img_url
            next "" unless img_url
            %(<div style="flex: 1; overflow: hidden;"><img src="#{e(img_url)}" alt="" loading="lazy" style="#{img_style_base}" data-action="click->tweet-lightbox#open" data-tweet-lightbox-src-param="#{e(full_url)}" onerror="this.parentElement.style.display='none'" /></div>)
          }
          %(<div style="display: flex; gap: 2px; flex: 1;">#{cells.join}</div>)
        }
        %(<div style="display: flex; flex-direction: column; gap: 2px; border-radius: #{border_radius}; overflow: hidden; height: #{grid_height};">#{rows.join}</div>)
      else
        ""
      end
    end

    # Render a video embed with poster thumbnail
    def render_tweet_video(video, in_quote: false)
      src = video.public_url
      return "" unless src

      poster = video.thumbnail&.display_image_url || video.metadata&.dig("preview_image_url")
      width = video.metadata&.dig("width")
      height = video.metadata&.dig("height")
      aspect = width && height && height > 0 ? "aspect-ratio: #{width}/#{height};" : ""
      max_height = in_quote ? "300px" : "512px"
      border_radius = in_quote ? "12px" : "16px"

      poster_attr = poster ? %( poster="#{e(poster)}") : ""

      %(<div style="border-radius: #{border_radius}; overflow: hidden; max-height: #{max_height};">
        <video controls playsinline preload="metadata"#{poster_attr} style="width: 100%; max-height: #{max_height}; #{aspect} border-radius: #{border_radius};">
          <source src="#{e(src)}" type="video/mp4" />
        </video>
      </div>)
    end

    # Render the engagement bar (reply, retweet, like, views)
    def render_engagement_bar(public_metrics, url: nil)
      return "" if public_metrics.blank?

      escaped_url = url ? ERB::Util.html_escape(url) : nil
      items = []
      [
        ["reply_count", REPLY_ICON],
        ["retweet_count", RETWEET_ICON],
        ["like_count", LIKE_ICON],
        ["impression_count", VIEWS_ICON]
      ].each do |key, icon|
        count = public_metrics[key].to_i
        next if count == 0
        formatted = format_count(count)
        item_html = %(<span>#{icon} #{formatted}</span>)
        items << if escaped_url
          %(<a href="#{escaped_url}" target="_blank" rel="noopener">#{item_html}</a>)
        else
          item_html
        end
      end

      return "" if items.empty?
      %(<div class="tweet-card-engagement">#{items.join}</div>)
    end

    # Tier 2/3: Render long tweet as X-style card (not Twitter widget)
    def render_full_blockquote(tweet_data, url, compact: false)
      text = tweet_data[:text].to_s

      if text.length > TWEET_FULL_BLOCKQUOTE_THRESHOLD
        # Tier 3: truncate at sentence boundary + expand/collapse
        render_tweet_aside(text, tweet_data, url, truncated: true, compact: compact)
      else
        # Tier 2: show full text
        render_tweet_aside(text, tweet_data, url, compact: compact)
      end
    end

    def render_with_fallback_content(tweet_data, escaped_url, data_attrs)
      text = ERB::Util.html_escape(CGI.unescapeHTML(tweet_data[:text] || ""))
      username = ERB::Util.html_escape(tweet_data[:author_username] || "")
      author_name = ERB::Util.html_escape(tweet_data[:author_name].presence || username)
      date = tweet_data[:tweeted_at]&.strftime("%B %d, %Y") || ""

      # Styled blockquote that looks nice as fallback but gets replaced by Twitter widget
      <<~HTML
        <p><blockquote class="twitter-tweet" #{data_attrs} style="border: 1px solid #cfd9de; border-radius: 16px; padding: 16px; background: white; max-width: 550px; font-family: #{CARD_FONT_FAMILY};">
          <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 12px;">
            <svg style="width: 20px; height: 20px; color: #536471;" fill="currentColor" viewBox="0 0 24 24"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
            <span style="font-size: 14px; color: #536471;">Archived tweet</span>
          </div>
          <p style="margin: 0 0 12px 0; font-size: 15px; line-height: 1.4; color: #0f1419;">#{text}</p>
          <div style="display: flex; align-items: center; justify-content: space-between; font-size: 14px; color: #536471;">
            <a href="#{escaped_url}" target="_blank" rel="noopener" style="text-decoration: none; color: inherit;">
              <span style="font-weight: 700; color: #0f1419;">#{author_name}</span>
              <span>@#{username}</span>
            </a>
            <span>#{date}</span>
          </div>
        </blockquote></p>
      HTML
    end

    # Format count: 1234 → "1.2K", 50000 → "50K", 1234567 → "1.2M"
    def format_count(count)
      count = count.to_i
      if count >= 1_000_000
        formatted = (count / 1_000_000.0).round(1)
        "#{formatted == formatted.to_i ? formatted.to_i : formatted}M"
      elsif count >= 1_000
        formatted = (count / 1_000.0).round(1)
        "#{formatted == formatted.to_i ? formatted.to_i : formatted}K"
      else
        count.to_s
      end
    end

    # Backward-compat alias
    alias_method :format_likes, :format_count

    # HTML-escape shorthand (used heavily in media rendering)
    def e(str)
      ERB::Util.html_escape(str.to_s)
    end
  end
end
