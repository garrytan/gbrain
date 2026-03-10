# Extracts URLs from a post body (markdown links) and related_links array.
#
# Extracted from PostGenerationCore for reuse across:
# - PostGenerationCore (Phase 3 source audit)
# - FactCheckJob (async fact-check)
# - Chat tools (fact-check + analyze article)
#
# Usage:
#   UrlExtractor.extract(body, related_links) # => ["https://...", ...]
#
class UrlExtractor
  # Matches {{tweet:URL}} and {{tweet:URL|compact}} embeds in post bodies.
  # Captures: [0] = full URL, [1] = tweet ID
  TWEET_EMBED_PATTERN = /\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/(\d+))[^}]*\}\}/

  # Matches {{blockquote:URL|text}} embeds in post bodies.
  # Captures: [0] = full URL
  BLOCKQUOTE_EMBED_PATTERN = /\{\{blockquote:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+)\|[^}]+\}\}/

  def self.extract(body, related_links = nil)
    urls = Set.new

    # Extract markdown links from body: [text](url)
    body&.scan(/\[.*?\]\((https?:\/\/[^\)]+)\)/)&.each { |m| urls << m[0] }

    # Extract blockquote embed URLs: {{blockquote:URL|text}}
    body&.scan(BLOCKQUOTE_EMBED_PATTERN)&.each { |m| urls << m[0] }

    # Extract from related_links array
    Array(related_links).each do |link|
      url = link.is_a?(Hash) ? (link[:url] || link["url"]) : link.to_s
      urls << url if url.present?
    end

    urls.to_a
  end
end
