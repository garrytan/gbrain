# Renders tweet embeds with three-tier strategy based on tweet length:
#
#   Tier 1 (<=280 chars): Twitter widget embed (unchanged)
#   Tier 2 (281-3500 chars): X-style card showing ALL text
#   Tier 3 (>3500 chars): X-style card, truncated at sentence boundary + expand/collapse
#
# Card layout (Tier 2/3):
#   ┌──────────────────────────────────────────┐
#   │ [avatar]  Author Name        [X logo]    │
#   │           @username                      │
#   │                                          │
#   │ Tweet text content here...               │
#   │                                          │
#   │ ┌────────────────────────────────────┐   │
#   │ │ [avatar] Quoted Author   [X logo]  │   │
#   │ │          @quoted_user              │   │
#   │ │ Quoted tweet text...               │   │
#   │ └────────────────────────────────────┘   │
#   │                                          │
#   │ Feb 2, 2026 · 12.5K likes               │
#   └──────────────────────────────────────────┘
#
# Used by EmbedRegistry ({{tweet:URL}}) and ApplicationHelper
class TweetEmbedRenderer
  TWEET_TRUNCATION_THRESHOLD = 280
  TWEET_FULL_BLOCKQUOTE_THRESHOLD = 3500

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

  class << self
    # Render a tweet embed with fallback for deleted tweets
    # compact: true hides media cards (use when tweet's media is shown elsewhere in the post)
    # preloaded_source: optional ContentSource already fetched by EmbedRegistry preload
    def render(url, bundle: nil, compact: false, preloaded_source: nil, quoted_tweet_dates: nil)
      normalized_url = url.gsub("x.com", "twitter.com")
      escaped_url = ERB::Util.html_escape(normalized_url)
      tweet_id = url[/status\/(\d+)/, 1]

      # Build data attributes - compact mode hides media cards
      data_attrs = 'data-conversation="none"'
      data_attrs += ' data-cards="hidden"' if compact

      tweet_data = find_cached_tweet(tweet_id, bundle: bundle, url: url, preloaded_source: preloaded_source)
      tweet_data[:quoted_tweet_dates] = quoted_tweet_dates if tweet_data && quoted_tweet_dates

      if tweet_data && tweet_data[:text].to_s.length > TWEET_TRUNCATION_THRESHOLD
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
    def render_tweet_aside(text, tweet_data, url, truncated: false)
      # Split text into main body and optional quote tweet
      main_text, quote_html = extract_quote_tweet(text.to_s, tweet_data: tweet_data)
      # Explicit html_safe? check: TweetBlockquoteRenderer passes pre-rendered
      # markdown (SafeBuffer), while render_full_blockquote passes raw text.
      escaped_text = main_text.html_safe? ? main_text : ERB::Util.html_escape(main_text)

      if truncated
        line_count = [((TWEET_FULL_BLOCKQUOTE_THRESHOLD / 80.0).ceil), 20].min
        body = <<~BODY
          <p class="tweet-card-body" style="white-space: pre-wrap; -webkit-line-clamp: #{line_count}; display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden;" data-text-clamp-target="text">#{escaped_text}</p>
          #{quote_html}
          <button class="tweet-card-link hidden" style="margin-top: 4px;" data-text-clamp-target="toggle" data-action="text-clamp#toggle">Show more</button>
        BODY
        render_card_shell(tweet_data, url, body.strip, truncated: true, line_count: line_count)
      else
        body = %(<p class="tweet-card-body" style="white-space: pre-wrap;">#{escaped_text}</p>)
        body += "\n#{quote_html}" if quote_html
        render_card_shell(tweet_data, url, body)
      end
    end

    # Find cached tweet content from ContentSource or referenced tweets
    # preloaded_source: optional ContentSource already fetched by EmbedRegistry preload (avoids N+1)
    def find_cached_tweet(tweet_id, bundle: nil, url: nil, preloaded_source: nil)
      return nil if tweet_id.blank?

      target_username = url&.match(%r{(?:twitter|x)\.com/(\w+)/status/})&.[](1)&.downcase

      cs = preloaded_source || ContentSource.where("metadata->>'tweet_id' = ?", tweet_id).first
      if cs
        return {
          text: extract_tweet_text(cs),
          author_name: cs.metadata&.dig("author_name"),
          author_username: cs.metadata&.dig("author_username"),
          author_avatar_cdn_url: cs.metadata&.dig("author_avatar_cdn_url"),
          tweeted_at: cs.published_at,
          likes: cs.metadata&.dig("public_metrics", "like_count"),
          referenced_tweets: cs.metadata&.dig("referenced_tweets")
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
                tweeted_at: source.published_at,
                likes: nil
              }
            end
          end

          if target_username && source.raw_content =~ /\[(?:Reposted from|Quoted) @(#{Regexp.escape(target_username)})\]:\s*(.+?)(?:\n\n|\z)/mi
            return {
              text: $2.strip,
              author_name: nil,
              author_username: $1,
              author_avatar_cdn_url: nil,
              tweeted_at: source.published_at,
              likes: nil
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
          tweeted_at: xpost.tweeted_at,
          likes: nil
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

    # Render a static fallback card for deleted/unavailable tweets
    def render_fallback_card(tweet_data, url)
      text = ERB::Util.html_escape(tweet_data[:text] || "Tweet unavailable")
      body = <<~BODY.strip
        <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 8px;">
          <span class="tweet-card-secondary" style="font-size: 13px;">Archived tweet</span>
        </div>
        <p class="tweet-card-body" style="white-space: pre-wrap;">#{text}</p>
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

    # Extract [Quoting @username]: text from tweet body and render as nested card.
    # Returns [main_text_without_quote, quote_card_html_or_nil]
    def extract_quote_tweet(text, tweet_data: {})
      match = text.match(QUOTE_TWEET_PATTERN)
      return [text, nil] unless match

      quoted_username = match[1]
      quoted_text = match[2].strip
      main_text = text.sub(QUOTE_TWEET_PATTERN, "").strip

      # Try to find the quoted tweet's URL and date from referenced_tweets metadata
      quoted_url, quoted_date = find_quoted_tweet_info(quoted_username, tweet_data)

      quote_card = render_quote_card(quoted_username, quoted_text, url: quoted_url, date: quoted_date)
      [main_text, quote_card]
    end

    # Look up quoted tweet's URL and date from parent tweet's referenced_tweets metadata.
    # Uses preloaded quoted_tweet_dates (from EmbedRegistry) when available to avoid N+1.
    def find_quoted_tweet_info(quoted_username, tweet_data)
      refs = tweet_data[:referenced_tweets] || []
      quoted_ref = refs.find { |r| r["type"] == "quoted" }
      return [nil, nil] unless quoted_ref

      quoted_tweet_id = quoted_ref["id"]
      quoted_url = "https://x.com/#{quoted_username}/status/#{quoted_tweet_id}"

      # Use preloaded dates from EmbedRegistry batch query; fall back to DB lookup
      preloaded_dates = tweet_data[:quoted_tweet_dates]
      quoted_date = if preloaded_dates&.key?(quoted_tweet_id)
        preloaded_dates[quoted_tweet_id]
      else
        Rails.logger.debug { "[TweetEmbedRenderer] N+1 fallback: querying ContentSource for quoted tweet #{quoted_tweet_id}" }
        ContentSource.where("metadata->>'tweet_id' = ?", quoted_tweet_id).pick(:published_at)
      end

      [quoted_url, quoted_date]
    end

    # Render a nested quote tweet card (smaller, inside the parent card).
    def render_quote_card(username, text, url: nil, date: nil)
      escaped_username = ERB::Util.html_escape(username)
      escaped_text = ERB::Util.html_escape(text)
      initial = (username[0] || "X").upcase

      date_html = if date
        formatted = date.strftime("%b %d, %Y")
        if url
          %(<div style="margin-top: 8px; font-size: 12px; color: #536471;"><a href="#{ERB::Util.html_escape(url)}" target="_blank" rel="noopener" style="color: #536471; text-decoration: none;">#{formatted}</a></div>)
        else
          %(<div style="margin-top: 8px; font-size: 12px; color: #536471;">#{formatted}</div>)
        end
      else
        ""
      end

      link_wrapper_open = url ? %(<a href="#{ERB::Util.html_escape(url)}" target="_blank" rel="noopener" style="text-decoration: none; color: inherit; display: block;">) : ""
      link_wrapper_close = url ? "</a>" : ""

      <<~HTML
        <div class="tweet-quote-card" style="border: 1px solid #cfd9de; border-radius: 16px; margin-top: 12px; overflow: hidden;">
          #{link_wrapper_open}<div style="padding: 12px 16px;">
            <div style="display: flex; align-items: center; gap: 4px; margin-bottom: 4px;">
              <div style="width: 20px; height: 20px; border-radius: 50%; background-color: #000; display: flex; align-items: center; justify-content: center; color: #fff; font-size: 11px; font-weight: 700; flex-shrink: 0;">#{ERB::Util.html_escape(initial)}</div>
              <span style="font-weight: 700; font-size: 13px; color: #0f1419;">@#{escaped_username}</span>
            </div>
            <p style="margin: 0; font-size: 15px; line-height: 20px; color: #0f1419; white-space: pre-wrap;">#{escaped_text}</p>
            #{date_html}
          </div>#{link_wrapper_close}
        </div>
      HTML
    end

    # Shared card wrapper — header (avatar, name, X logo) + body + footer (date, likes).
    # Used by render_tweet_aside and render_fallback_card for DRY card rendering.
    def render_card_shell(tweet_data, url, body_html, truncated: false, line_count: nil)
      username = ERB::Util.html_escape(tweet_data[:author_username] || "")
      author_name = ERB::Util.html_escape(tweet_data[:author_name].presence || username)
      date = tweet_data[:tweeted_at]&.strftime("%b %d, %Y") || ""
      escaped_url = ERB::Util.html_escape(url.to_s)
      likes = tweet_data[:likes]

      avatar = avatar_html(tweet_data)

      # Footer: date + engagement
      engagement = if likes.to_i > 0
        formatted = format_likes(likes)
        %( <span style="color: #536471;">&middot;</span> <span>#{formatted} likes</span>)
      else
        ""
      end

      footer_parts = []
      footer_parts << %(<a href="#{escaped_url}" target="_blank" rel="noopener" style="color: #536471; text-decoration: none;">#{date}</a>) if date.present?
      footer_parts << engagement if engagement.present?
      footer_html = footer_parts.join

      # Card wrapper — truncated cards get text-clamp controller
      clamp_attrs = if truncated && line_count
        %( data-controller="text-clamp" data-text-clamp-lines-value="#{line_count}")
      else
        ""
      end

      <<~HTML
        <div class="tweet-card not-prose" style="font-family: #{CARD_FONT_FAMILY}; max-width: 48rem; margin: 32px 0; border: 1px solid #cfd9de; border-radius: 16px; background: #fff; overflow: hidden;"#{clamp_attrs}>
          <div style="display: flex; align-items: start; justify-content: space-between; padding: 12px 16px 0 16px;">
            <div style="display: flex; align-items: center; gap: 12px;">
              #{avatar}
              <div>
                <span style="font-weight: 700; font-size: 15px; color: #0f1419; line-height: 20px;">#{author_name}</span>
                <div style="font-size: 15px; color: #536471; line-height: 20px;">@#{username}</div>
              </div>
            </div>
            <a href="#{escaped_url}" target="_blank" rel="noopener" style="color: #536471; flex-shrink: 0; text-decoration: none;">
              #{X_ICON_SVG}
            </a>
          </div>
          <div style="padding: 12px 16px;">
            #{body_html}
          </div>
          <div style="padding: 0 16px 12px 16px; font-size: 13px; color: #536471;">
            #{footer_html}
          </div>
        </div>
      HTML
    end

    # Render avatar — real image with onerror fallback, or black initial-letter circle.
    def avatar_html(tweet_data)
      username = tweet_data[:author_username] || ""
      author_name = tweet_data[:author_name].presence || username
      initial = (author_name[0] || "X").upcase
      cdn_url = tweet_data[:author_avatar_cdn_url]

      fallback_style = "display:#{cdn_url ? 'none' : 'flex'}"

      parts = []
      if cdn_url
        escaped_cdn = ERB::Util.html_escape(cdn_url)
        parts << %(<img src="#{escaped_cdn}" alt="@#{ERB::Util.html_escape(username)}" style="width: 40px; height: 40px; border-radius: 50%; flex-shrink: 0;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" />)
      end
      parts << %(<div style="width: 40px; height: 40px; border-radius: 50%; background-color: #000; #{fallback_style}; align-items: center; justify-content: center; color: #fff; font-weight: 700; font-size: 16px; flex-shrink: 0;">#{ERB::Util.html_escape(initial)}</div>)
      parts.join("\n")
    end

    # Tier 2/3: Render long tweet as X-style card (not Twitter widget)
    def render_full_blockquote(tweet_data, url)
      text = tweet_data[:text].to_s

      if text.length > TWEET_FULL_BLOCKQUOTE_THRESHOLD
        # Tier 3: truncate at sentence boundary + expand/collapse
        render_tweet_aside(text, tweet_data, url, truncated: true)
      else
        # Tier 2: show full text
        render_tweet_aside(text, tweet_data, url)
      end
    end

    def render_with_fallback_content(tweet_data, escaped_url, data_attrs)
      text = ERB::Util.html_escape(tweet_data[:text] || "")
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

    # Format like count: 1234 → "1.2K", 1234567 → "1.2M"
    def format_likes(count)
      count = count.to_i
      if count >= 1_000_000
        "#{(count / 1_000_000.0).round(1)}M"
      elsif count >= 1_000
        "#{(count / 1_000.0).round(1)}K"
      else
        count.to_s
      end
    end
  end
end
