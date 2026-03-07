# Renders article excerpt cutouts/pullquotes with attribution
# Used by ApplicationHelper#render_excerpt_cutout
class ExcerptRenderer
  class << self
    include ApplicationHelper

    # Render an article excerpt as a styled cutout/pullquote with highlighter effect
    # post: - preferred, iterates through all bundles (main + associated) to match article IDs
    # bundle: - legacy, only searches single bundle
    def render(text, article_id: nil, speaker: nil, post: nil, bundle: nil)
      # Strip leading/trailing quotes - LLM sometimes includes them but we add our own
      cleaned_text = text.to_s.gsub(/\A["'""]+|["'""]+\z/, "").strip
      rendered_text = inline_markdown(cleaned_text)

      # Get all bundles to search (same as PostPromptBuilder.all_bundles)
      all_bundles = collect_bundles(post: post, bundle: bundle)

      # Try to get source attribution from the bundle's linked articles
      source_info = find_source_info(all_bundles, article_id)

      # Speaker override: when a specific person is quoted (not the article writer)
      if speaker.present?
        source_info ||= {}
        source_info[:author] = speaker
      end

      # Build attribution line with graceful degradation
      attribution = build_attribution(source_info)

      # Highlighter-style cutout: yellow/amber background, slight indent, nice typography
      <<~HTML
        <aside class="my-6 px-4 py-3 bg-amber-50 border-l-4 border-amber-300 rounded-r-lg">
          <p class="text-gray-800 text-lg leading-relaxed font-serif italic m-0">
            "#{rendered_text}"
          </p>
          #{attribution}
        </aside>
      HTML
    end

    # Build attribution for excerpt cutouts with graceful degradation
    # Returns HTML string or empty string if no attribution info
    def build_attribution(source_info)
      return "" unless source_info

      parts = []

      # Author name (regular weight, not linked)
      author = normalize_author(source_info[:author])
      if author.present?
        parts << ERB::Util.html_escape(author)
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

    private

    def collect_bundles(post:, bundle:)
      if post
        [post.content_bundle, *post.associated_bundles].compact
      elsif bundle
        [bundle]
      else
        []
      end
    end

    def find_source_info(all_bundles, article_id)
      return nil unless all_bundles.any? && article_id

      # Find the article by index across all bundles (1-indexed in prompt)
      # Must match the iteration order in PostPromptBuilder.format_linked_articles_json
      # which includes both linked_article and rag_discovered roles
      idx = 0
      seen_urls = Set.new

      all_bundles.each do |b|
        # Filter and sort in memory to avoid N+1 queries when items are preloaded
        items = b.content_bundle_items
          .select { |item| %w[linked_article rag_discovered].include?(item.role) }
          .sort_by { |item| [item.role == "linked_article" ? 0 : 1, item.position || 0] }
        items.each do |item|
          article = item.content_source
          next unless article
          next if seen_urls.include?(article.source_url)
          seen_urls.add(article.source_url)

          idx += 1
          if idx == article_id
            domain = begin
              URI.parse(article.source_url).host&.sub(/^www\./, "")
            rescue StandardError
              nil
            end
            return {
              author: article.author,
              title: article.title,
              url: article.source_url,
              domain: domain
            }
          end
        end
      end

      nil
    end

    # Some crawled authors are stored as JSON arrays like '["Susan Dyer Reynolds", "adminnewspack"]'
    # Extract the first meaningful name
    def normalize_author(author)
      return nil if author.blank?
      return author unless author.start_with?("[")

      names = JSON.parse(author)
      names.find { |n| n.present? && !n.match?(/\A(admin|Substack)\w*\z/i) } || names.first.presence
    rescue JSON::ParserError
      author
    end
  end
end
