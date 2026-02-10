# Renders tweet embeds with fallback for deleted/archived tweets
# Used by ApplicationHelper#render_tweet_embed_with_fallback
class TweetEmbedRenderer
  class << self
    # Render a tweet embed with fallback for deleted tweets
    # compact: true hides media cards (use when tweet's media is shown elsewhere in the post)
    def render(url, bundle: nil, compact: false)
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
        render_with_fallback_content(tweet_data, escaped_url, data_attrs)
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

      # First, check if we have a ContentSource with this tweet_id (use preloaded cache if available)
      preloaded = instance_variable_get(:@preloaded_tweets)
      cs = if preloaded
        preloaded[tweet_id]
      else
        ContentSource.where("metadata->>'tweet_id' = ?", tweet_id).first
      end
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
          author_name: nil, # XPost doesn't store author display name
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
    def render_fallback_card(tweet_data, url)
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

    private

    def render_with_fallback_content(tweet_data, escaped_url, data_attrs)
      text = ERB::Util.html_escape(tweet_data[:text] || "")
      username = ERB::Util.html_escape(tweet_data[:author_username] || "")
      author_name = ERB::Util.html_escape(tweet_data[:author_name].presence || username)
      date = tweet_data[:tweeted_at]&.strftime("%B %d, %Y") || ""

      # Styled blockquote that looks nice as fallback but gets replaced by Twitter widget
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
    end
  end
end
