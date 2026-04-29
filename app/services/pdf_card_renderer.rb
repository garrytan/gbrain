# Renders PDF document cards with title, page count, and source link
# Used for embedding PDF references in posts
class PdfCardRenderer
  class << self
    # Render a PDF card from a ContentSource
    def render(source)
      return "" unless source

      title = source.title.presence || "PDF Document"
      url = source.source_url
      page_count = source.pdf_page_count
      word_count = source.word_count

      # Try to get hosted URL if available
      hosted_url = source.pdf_hosted_file&.public_url || url

      # Extract domain for attribution
      source_domain = begin
        URI.parse(url).host&.sub(/^www\./, "")
      rescue StandardError
        nil
      end

      render_card(
        title: title,
        url: hosted_url,
        original_url: url,
        page_count: page_count,
        word_count: word_count,
        source_domain: source_domain
      )
    end

    # Render a PDF card from URL. Looks up ContentSource scoped to
    # Current.newsroom (set in HTTP context); falls back to Newsroom.default
    # so the renderer can serve from rake tasks / non-web contexts without
    # raising the per-newsroom find_by_url ArgumentError.
    def render_from_url(url)
      lookup_newsroom = Current.newsroom || Newsroom.default
      source = ContentSource.find_by_url(url, newsroom: lookup_newsroom)
      return render_fallback_card(url) unless source

      render(source)
    end

    private

    def render_card(title:, url:, original_url:, page_count:, word_count:, source_domain:)
      escaped_title = ERB::Util.html_escape(title)
      escaped_url = ERB::Util.html_escape(url)

      # Build metadata line
      meta_parts = []
      meta_parts << "#{page_count} pages" if page_count.present? && page_count > 0
      meta_parts << "#{(word_count / 1000.0).round(1)}k words" if word_count.present? && word_count > 1000
      meta_parts << source_domain if source_domain.present?
      meta_line = meta_parts.join(" · ")

      # Show inline iframe viewer for CDN-hosted PDFs
      is_hosted = url.present? && (url.include?("cloudfront.net") || url.include?("amazonaws.com"))
      iframe_html = if is_hosted
        <<~IFRAME
          <div class="mt-3">
            <iframe src="#{escaped_url}" sandbox="allow-same-origin allow-scripts" style="width: 100%; height: 600px; border: 1px solid #e5e7eb; border-radius: 6px;"></iframe>
          </div>
        IFRAME
      else
        ""
      end

      <<~HTML
        <figure class="my-6">
          <a href="#{escaped_url}" target="_blank" rel="noopener" class="block border border-gray-200 rounded-lg p-4 hover:bg-gray-50 transition-colors no-underline">
            <div class="flex items-start gap-4">
              <div class="flex-shrink-0 w-12 h-12 bg-red-100 rounded-lg flex items-center justify-center">
                <svg class="w-6 h-6 text-red-600" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zm-1 2l5 5h-5V4zm-3 9h4v2h-4v-2zm0 4h4v2h-4v-2zm-2-8v2H7v-2h1zm0 4v2H7v-2h1zm0 4v2H7v-2h1z"/>
                </svg>
              </div>
              <div class="flex-1 min-w-0">
                <p class="font-medium text-earth-dark mb-1 line-clamp-2">#{escaped_title}</p>
                <p class="text-sm text-gray-500">#{ERB::Util.html_escape(meta_line)}</p>
              </div>
            </div>
          </a>
          #{iframe_html}
        </figure>
      HTML
    end

    def render_fallback_card(url)
      escaped_url = ERB::Util.html_escape(url)
      domain = begin
        URI.parse(url).host&.sub(/^www\./, "")
      rescue StandardError
        "PDF"
      end

      <<~HTML
        <figure class="my-6">
          <a href="#{escaped_url}" target="_blank" rel="noopener" class="block border border-gray-200 rounded-lg p-4 hover:bg-gray-50 transition-colors no-underline">
            <div class="flex items-start gap-4">
              <div class="flex-shrink-0 w-12 h-12 bg-red-100 rounded-lg flex items-center justify-center">
                <svg class="w-6 h-6 text-red-600" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zm-1 2l5 5h-5V4z"/>
                </svg>
              </div>
              <div class="flex-1 min-w-0">
                <p class="font-medium text-earth-dark mb-1">PDF Document</p>
                <p class="text-sm text-gray-500">#{ERB::Util.html_escape(domain)}</p>
              </div>
            </div>
          </a>
        </figure>
      HTML
    end
  end
end
