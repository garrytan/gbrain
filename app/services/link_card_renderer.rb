# Renders link preview cards with og:image metadata
# Used by ApplicationHelper#render_link_card
class LinkCardRenderer
  class << self
    # Render a link card for a URL
    # Looks up ContentSource for og:image metadata
    def render(url, title: nil)
      # Try to find the ContentSource for this URL (preload content_media to avoid N+1 in find_og_image)
      canonical = ContentSource.canonicalize_url(url)
      source = ContentSource.includes(:content_media).find_by(source_url: canonical)

      # Get og:image from ContentMedia or metadata
      og_image_url = find_og_image(source)

      raw_title = title || source&.title || extract_title_from_url(url)
      domain = extract_domain(url)
      title = clean_title_for_display(raw_title, domain)

      # Use the _link_card partial
      ApplicationController.render(
        partial: "shared/link_card",
        locals: { url: url, title: title, domain: domain, og_image_url: og_image_url }
      )
    rescue => e
      Rails.logger.error("LinkCardRenderer error for #{url}: #{e.message}")
      # Fallback to simple link
      %(<a href="#{ERB::Util.html_escape(url)}" target="_blank" rel="noopener" class="text-water hover:underline">#{ERB::Util.html_escape(url)}</a>)
    end

    def extract_title_from_url(url)
      uri = URI.parse(url)
      # Extract last path segment and humanize
      path = uri.path.to_s.split("/").last
      return uri.host if path.blank?
      path.gsub(/[-_]/, " ").gsub(/\.\w+$/, "").titleize.truncate(60)
    rescue StandardError
      url.truncate(60)
    end

    def extract_domain(url)
      URI.parse(url).host&.sub(/^www\./, "") || url
    rescue StandardError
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

    def default_url_host
      AppConstants.site_host
    end

    private

    def find_og_image(source)
      return nil unless source

      # For blog posts, get featured image from the actual Post object
      # RAG stores just a pointer (post_id), we render from the real object
      if source.source_type == "blog_post" && source.metadata&.dig("post_id")
        post = Post.find_by(id: source.metadata["post_id"])
        return post.og_image_url if post
      end

      # For other content types (articles, tweets), use ContentSource.content_media
      media = source.content_media.find_by("metadata->>'og_image' = ?", "true") ||
              source.content_media.find_by("metadata->>'featured_image' = ?", "true") ||
              source.content_media.photos.first

      if media&.file&.attached?
        Rails.application.routes.url_helpers.rails_blob_url(media.file, host: default_url_host)
      elsif source.metadata
        source.metadata["ogImage"] || source.metadata["og:image"]
      end
    end
  end
end
