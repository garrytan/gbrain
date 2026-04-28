# Central registry for {{type:content}} template embeds.
# DRYs up the extract-placeholder-replace pattern in ApplicationHelper#markdown_with_embeds.
#
# Each handler defines:
#   name:     Symbol identifier
#   pattern:  Regex with capture groups
#   extract:  Lambda(match_data) → entry hash
#   preload:  Optional lambda(entries, bundle:) → batch-loads data into entries
#   render:   Lambda(entry, bundle:, post:, context:) → HTML string or nil
#   needs_twitter_widgets: Bool (for Twitter widget.js loading)
#
# Pipeline:
#   text → extract_all() → [protected_text, extractions]
#        → markdown(protected_text)
#        → render_all(html, extractions) → final HTML
#
class EmbedRegistry
  class << self
    def handlers
      @handlers ||= default_handlers
    end

    # Reset handlers (for testing)
    def reset!
      @handlers = nil
    end

    # Add a handler to the registry
    def register(handler)
      handlers << handler
    end

    # Extract all embed patterns from text, replacing with numbered placeholders.
    # Returns [protected_text, extractions_array]
    def extract_all(text)
      extractions = []
      protected = text.dup

      handlers.each do |handler|
        protected = protected.gsub(handler[:pattern]) do
          entry = handler[:extract].call(Regexp.last_match)
          extractions << {
            handler: handler,
            entry: entry,
            placeholder: "EMBED_PLACEHOLDER_#{extractions.length}"
          }
          extractions.last[:placeholder]
        end
      end

      [protected, extractions]
    end

    # Batch-preload data for handlers that support it.
    # Stores preloaded data in extraction entries (no global state).
    def preload(extractions, bundle:)
      by_handler = extractions.group_by { |e| e[:handler][:name] }

      by_handler.each do |name, handler_extractions|
        handler = handler_extractions.first[:handler]
        next unless handler[:preload]

        begin
          handler[:preload].call(handler_extractions, bundle: bundle)
        rescue => e
          Rails.logger.warn "[EmbedRegistry] Preload failed for #{name}: #{e.class}: #{e.message}"
        end
      end
    end

    # Replace all placeholders with rendered HTML.
    # Per-handler rescue: on failure, removes placeholder (shows nothing, not raw placeholder text).
    def render_all(html, extractions, bundle:, post:, context: nil)
      extractions.each do |ext|
        placeholder = ext[:placeholder]
        begin
          embed_html = ext[:handler][:render].call(
            ext[:entry],
            bundle: bundle,
            post: post,
            context: context
          )

          if embed_html.present?
            html = html.gsub(/<p>\s*#{Regexp.escape(placeholder)}\s*<\/p>/, embed_html)
            html = html.gsub(placeholder, embed_html)
          else
            html = html.gsub(/<p>\s*#{Regexp.escape(placeholder)}\s*<\/p>/, "")
            html = html.gsub(placeholder, "")
          end
        rescue => e
          Rails.logger.error "[EmbedRegistry] Render failed for #{ext[:handler][:name]}: #{e.class}: #{e.message}"
          html = html.gsub(/<p>\s*#{Regexp.escape(placeholder)}\s*<\/p>/, "")
          html = html.gsub(placeholder, "")
        end
      end

      html
    end

    # Auto-wrap bare social media/YouTube/tweet URLs on their own line with embed syntax.
    # Runs BEFORE extract_all so all existing handler/renderer logic is reused.
    #
    # Pipeline:
    #   text → auto_expand_urls → extract_all → markdown → render_all → HTML
    #
    # Skips:
    #   - Lines inside fenced code blocks (``` ... ```)
    #   - Lines already wrapped in {{type:...}} syntax
    #   - URLs that aren't alone on their line
    #
    def auto_expand_urls(text)
      return text if text.blank?

      in_code_block = false
      text.lines.map do |line|
        trimmed = line.strip
        if trimmed.start_with?("```")
          in_code_block = !in_code_block
          line
        elsif in_code_block
          line
        elsif trimmed.match?(/^\{\{(youtube|tweet|media|card|pdf|excerpt|blockquote|instagram|tiktok|threads):/)
          line  # Already wrapped
        elsif trimmed.match?(/^https?:\/\/\S+$/)
          url = trimmed
          expanded = if YoutubeUrlDetector.youtube_url?(url)
            "{{youtube:#{url}}}"
          elsif url.match?(%r{(?:twitter|x)\.com/\w+/status/\d+})
            "{{tweet:#{url}}}"
          elsif InstagramUrlDetector.instagram_url?(url)
            "{{instagram:#{url}}}"
          elsif TiktokUrlDetector.tiktok_url?(url)
            "{{tiktok:#{url}}}"
          elsif ThreadsUrlDetector.threads_url?(url)
            "{{threads:#{url}}}"
          end
          expanded ? "#{expanded}\n" : line
        else
          line
        end
      end.join
    end

    private

    def default_handlers
      [
        tweet_handler,
        blockquote_handler,
        media_handler,
        excerpt_handler,
        youtube_handler,
        pdf_handler,
        social_media_handler(:instagram, InstagramUrlDetector, :instagram_posts),
        social_media_handler(:tiktok, TiktokUrlDetector, :tiktok_videos),
        social_media_handler(:threads, ThreadsUrlDetector, :threads_posts)
      ]
    end

    def tweet_handler
      {
        name: :tweet,
        pattern: /\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+)(?:\|(\w+))?\}\}/,
        extract: ->(md) { { url: md[1], mode: md[2] } },
        preload: ->(entries, bundle:) {
          tweet_ids = entries.filter_map { |e| e[:entry][:url][/status\/(\d+)/, 1] }
          return if tweet_ids.empty?

          # Newsroom-scoped when a bundle is in scope: same tweet has separate
          # ContentSource rows per newsroom post-PR-942, and the rendering
          # pipeline should pick THIS newsroom's row (preserving its metadata).
          tweet_scope = ContentSource.where("metadata->>'tweet_id' IN (?)", tweet_ids)
          tweet_scope = tweet_scope.where(newsroom_id: bundle.newsroom_id) if bundle&.newsroom_id
          preloaded = tweet_scope.index_by { |cs| cs.metadata&.dig("tweet_id") }

          # Batch-preload quoted tweet data to avoid N+1 in find_quoted_tweet_info.
          # Fetch full ContentSource objects for quoted tweets (for date, avatar, verified, media).
          quoted_ids = preloaded.values.flat_map { |cs|
            (cs.metadata&.dig("referenced_tweets") || []).filter_map { |r| r["id"] if r["type"] == "quoted" }
          }.uniq - tweet_ids # skip IDs we already have
          quoted_sources = if quoted_ids.any?
            quoted_scope = ContentSource.where("metadata->>'tweet_id' IN (?)", quoted_ids)
            quoted_scope = quoted_scope.where(newsroom_id: bundle.newsroom_id) if bundle&.newsroom_id
            quoted_scope.index_by { |cs| cs.metadata&.dig("tweet_id") }
          else
            {}
          end
          # Build dates hash for backward compat with quoted_tweet_dates interface
          quoted_dates = quoted_sources.transform_values(&:published_at)

          # Batch-preload ContentMedia for all tweet + quoted ContentSources (avoids N+1)
          # default_scope on ContentMedia already excludes deleted/taken_down records
          all_source_ids = preloaded.values.map(&:id) + quoted_sources.values.map(&:id)
          media_by_source = if all_source_ids.any?
            ContentMedia.where(content_source_id: all_source_ids)
                        .includes(:thumbnail)
                        .group_by(&:content_source_id)
          else
            {}
          end

          quoted_id_set = quoted_ids.to_set

          entries.each do |ext|
            tweet_id = ext[:entry][:url][/status\/(\d+)/, 1]
            cs = preloaded[tweet_id]
            ext[:entry][:preloaded_source] = cs || :not_found
            ext[:entry][:quoted_tweet_dates] = quoted_dates
            ext[:entry][:preloaded_media] = cs ? (media_by_source[cs.id] || []) : []
            ext[:entry][:preloaded_quoted_sources] = quoted_sources
            ext[:entry][:preloaded_media_by_source] = media_by_source
            ext[:entry][:preloaded_quoted_ids] = quoted_id_set
          end
        },
        render: ->(entry, bundle:, post:, context:) {
          TweetEmbedRenderer.render(
            entry[:url], bundle: bundle, compact: entry[:mode] == "compact",
            preloaded_source: entry[:preloaded_source],
            quoted_tweet_dates: entry[:quoted_tweet_dates],
            preloaded_media: entry[:preloaded_media],
            preloaded_quoted_sources: entry[:preloaded_quoted_sources],
            preloaded_media_by_source: entry[:preloaded_media_by_source],
            preloaded_quoted_ids: entry[:preloaded_quoted_ids]
          )
        },
        needs_twitter_widgets: true
      }
    end

    def blockquote_handler
      {
        name: :blockquote,
        pattern: /\{\{blockquote:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+)\|([^}]+)\}\}/,
        extract: ->(md) { { url: md[1], text: md[2] } },
        preload: ->(entries, bundle:) {
          tweet_ids = entries.filter_map { |e| e[:entry][:url][/status\/(\d+)/, 1] }
          return if tweet_ids.empty?

          # Newsroom-scoped when a bundle is in scope (see tweet_handler).
          scope = ContentSource.where("metadata->>'tweet_id' IN (?)", tweet_ids)
          scope = scope.where(newsroom_id: bundle.newsroom_id) if bundle&.newsroom_id
          preloaded = scope.index_by { |cs| cs.metadata&.dig("tweet_id") }
          entries.each do |ext|
            tweet_id = ext[:entry][:url][/status\/(\d+)/, 1]
            ext[:entry][:preloaded_source] = preloaded[tweet_id]
          end
        },
        render: ->(entry, bundle:, post:, context:) {
          TweetBlockquoteRenderer.render(
            entry[:text], url: entry[:url], post: post, bundle: bundle,
            preloaded_source: entry[:preloaded_source]
          )
        },
        needs_twitter_widgets: false
      }
    end

    def media_handler
      {
        name: :media,
        pattern: /\{\{media:(\d+)(?:\|([^}]+))?\}\}/,
        extract: ->(md) { { id: md[1].to_i, caption: md[2] } },
        preload: ->(entries, bundle:) {
          ids = entries.map { |e| e[:entry][:id] }
          preloaded = ContentMedia.includes(:content_source).where(id: ids).index_by(&:id)
          entries.each { |ext| ext[:entry][:media] = preloaded[ext[:entry][:id]] }
        },
        render: ->(entry, bundle:, post:, context:) {
          entry[:media] ? InlineMediaRenderer.render(entry[:media], caption: entry[:caption]) : nil
        },
        needs_twitter_widgets: false
      }
    end

    def excerpt_handler
      {
        name: :excerpt,
        pattern: /\{\{excerpt:(\d+)\|(.+?)(?:\|([^}]+))?\}\}/,
        extract: ->(md) { { article_id: md[1].to_i, text: md[2], speaker: md[3]&.strip } },
        preload: nil,
        render: ->(entry, bundle:, post:, context:) {
          ExcerptRenderer.render(
            entry[:text], article_id: entry[:article_id],
            speaker: entry[:speaker], post: post, bundle: bundle
          )
        },
        needs_twitter_widgets: false
      }
    end

    def youtube_handler
      {
        name: :youtube,
        pattern: /\{\{youtube:([^}|]+)(?:\|([^}]+))?\}\}/,
        extract: ->(md) { { url_or_id: md[1].strip, caption: md[2] } },
        preload: nil,
        render: ->(entry, bundle:, post:, context:) {
          context&.render_youtube_embed(entry, bundle: bundle)
        },
        needs_twitter_widgets: false
      }
    end

    def pdf_handler
      {
        name: :pdf,
        pattern: /\{\{pdf:(https?:\/\/[^}|]+)(?:\|([^}]+))?\}\}/,
        extract: ->(md) { { url: md[1].strip, caption: md[2] } },
        preload: nil,
        render: ->(entry, bundle:, post:, context:) {
          context&.render_pdf_card(entry[:url], caption: entry[:caption])
        },
        needs_twitter_widgets: false
      }
    end

    # Factory: DRY handler for any social media platform.
    # Adding a future platform (Reddit, BlueSky) is a one-liner in default_handlers.
    def social_media_handler(platform, detector_class, scope_name)
      {
        name: platform,
        pattern: /\{\{#{platform}:([^}|]+)(?:\|([^}]+))?\}\}/,
        extract: ->(md) { { url: md[1].strip, caption: md[2] } },
        preload: ->(entries, bundle:) {
          urls = entries.filter_map { |e| detector_class.normalize_url(e[:entry][:url]) }
          return if urls.empty?

          # Scope by the bundle's newsroom: each newsroom has its own copy of
          # any embedded source (per-newsroom independent ingestion).
          preloaded = ContentSource
            .public_send(scope_name)
            .where(source_url: urls, newsroom_id: bundle.newsroom_id)
            .index_by(&:source_url)
          entries.each do |ext|
            canonical = detector_class.normalize_url(ext[:entry][:url])
            ext[:entry][:preloaded_source] = preloaded[canonical]
          end
        },
        render: ->(entry, bundle:, post:, context:) {
          SocialMediaEmbedRenderer.render(
            entry[:url],
            platform: platform,
            preloaded_source: entry[:preloaded_source]
          )
        },
        needs_twitter_widgets: false
      }
    end
  end
end
