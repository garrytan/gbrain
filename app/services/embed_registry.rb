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

    private

    def default_handlers
      [
        tweet_handler,
        blockquote_handler,
        media_handler,
        excerpt_handler,
        youtube_handler,
        pdf_handler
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

          preloaded = ContentSource.where("metadata->>'tweet_id' IN (?)", tweet_ids)
                                    .index_by { |cs| cs.metadata&.dig("tweet_id") }

          # Batch-preload quoted tweet dates to avoid N+1 in find_quoted_tweet_info.
          # Collect referenced_tweets IDs from all preloaded sources, fetch their
          # published_at in one query, and store as a lookup hash on each entry.
          quoted_ids = preloaded.values.flat_map { |cs|
            (cs.metadata&.dig("referenced_tweets") || []).filter_map { |r| r["id"] if r["type"] == "quoted" }
          }.uniq - tweet_ids # skip IDs we already have
          quoted_dates = if quoted_ids.any?
            ContentSource.where("metadata->>'tweet_id' IN (?)", quoted_ids)
                         .pluck(Arel.sql("metadata->>'tweet_id'"), :published_at)
                         .to_h
          else
            {}
          end

          entries.each do |ext|
            tweet_id = ext[:entry][:url][/status\/(\d+)/, 1]
            ext[:entry][:preloaded_source] = preloaded[tweet_id]
            ext[:entry][:quoted_tweet_dates] = quoted_dates
          end
        },
        render: ->(entry, bundle:, post:, context:) {
          TweetEmbedRenderer.render(
            entry[:url], bundle: bundle, compact: entry[:mode] == "compact",
            preloaded_source: entry[:preloaded_source],
            quoted_tweet_dates: entry[:quoted_tweet_dates]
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

          preloaded = ContentSource.where("metadata->>'tweet_id' IN (?)", tweet_ids)
                                    .index_by { |cs| cs.metadata&.dig("tweet_id") }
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
  end
end
