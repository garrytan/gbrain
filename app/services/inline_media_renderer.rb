# Renders inline media embeds (images and videos) with captions
# Used by ApplicationHelper#render_inline_media_embed
class InlineMediaRenderer
  class << self
    # Render an inline media embed (image, video, or YouTube)
    def render(media, caption: nil)
      # Skip taken-down media (DMCA, copyright, etc.)
      return "" if media.taken_down?
      # Skip media that failed to download (no file, in error state)
      return "" if media.status_error? && !media.attached_file.attached?

      source_url = media.content_source&.source_url
      # Only show source attribution for real web URLs (not upload://, ai-generated, etc.)
      source_domain = if source_url&.match?(%r{\Ahttps?://})
        begin
          URI.parse(source_url).host&.sub(/^www\./, "")
        rescue StandardError
          nil
        end
      end
      meta = media.metadata || {}

      # Build caption HTML - user-provided caption takes precedence
      caption_html = build_caption(
        caption: caption,
        stored_caption: meta["caption"],
        photo_credit: meta["photo_credit"],
        source_url: source_url,
        source_domain: source_domain
      )

      if media.youtube?
        render_youtube(media, caption_html)
      elsif media.video?
        render_video(media, caption_html)
      else
        render_image(media, caption_html)
      end
    end

    # Build the caption/attribution HTML for media embeds
    def build_caption(caption:, stored_caption:, photo_credit:, source_url:, source_domain:)
      parts = []

      # Caption text (user-provided or stored from ingestion)
      caption_text = caption.presence || stored_caption.presence
      if caption_text.present?
        rendered_caption = ApplicationController.helpers.inline_markdown(caption_text)
        parts << %(<span class="italic text-gray-600">#{rendered_caption}</span>)
      end

      # Photo credit
      if photo_credit.present?
        escaped_credit = ERB::Util.html_escape(photo_credit)
        parts << %(<span class="text-gray-400">#{escaped_credit}</span>)
      end

      # Source link (always show unless no domain)
      if source_domain.present? && source_url.present?
        parts << %(<span class="text-gray-400">Source: <a href="#{ERB::Util.html_escape(source_url)}" target="_blank" rel="noopener" class="hover:underline">#{ERB::Util.html_escape(source_domain)}</a></span>)
      end

      return "" if parts.empty?

      # Join with separator
      content = parts.join(%(<span class="text-gray-300 mx-2">·</span>))
      %(<figcaption class="text-sm mt-2">#{content}</figcaption>)
    end

    # Render a YouTube embed with iframe
    def render_youtube(media, caption_html)
      video_id = media.source_id
      return "" unless video_id.present?

      # Get video metadata
      meta = media.metadata || {}
      title = meta["title"] || "YouTube Video"

      # Build a custom caption with video info if no caption provided
      if caption_html.blank? && (title.present? || media.original_url.present?)
        escaped_title = ERB::Util.html_escape(title)
        youtube_url = media.original_url || "https://www.youtube.com/watch?v=#{video_id}"
        caption_html = %(<figcaption class="text-sm mt-2"><span class="text-gray-600">#{escaped_title}</span> <span class="text-gray-300 mx-2">·</span> <span class="text-gray-400">Source: <a href="#{ERB::Util.html_escape(youtube_url)}" target="_blank" rel="noopener" class="hover:underline">youtube.com</a></span></figcaption>)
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

    # Render an inline video embed with HTML5 video tag
    def render_video(media, caption_html)
      video_url = media.public_url
      return "" unless video_url

      # Get thumbnail URL if available
      poster_attr = ""
      if media.thumbnail&.public_url
        poster_attr = %( poster="#{ERB::Util.html_escape(media.thumbnail.public_url)}")
      end

      # Get aspect ratio from metadata to prevent layout shift before video loads
      width = media.metadata&.dig("width")
      height = media.metadata&.dig("height")
      aspect_style = if width && height && width > 0 && height > 0
        "aspect-ratio: #{width} / #{height}; max-height: 70vh;"
      else
        "aspect-ratio: 16 / 9; max-height: 70vh;"  # Default to 16:9
      end

      <<~HTML
        <figure class="my-6">
          <video controls playsinline preload="metadata"#{poster_attr} class="w-full rounded-lg bg-black" style="#{aspect_style}">
            <source src="#{ERB::Util.html_escape(video_url)}" type="video/mp4">
            Your browser does not support the video tag.
          </video>
          #{caption_html}
        </figure>
      HTML
    end

    # Render an inline image embed
    def render_image(media, caption_html)
      image_url = media.display_image_url
      return "" unless image_url

      # Build alt text - prefer extracted text (transcription/OCR) for accessibility,
      # fall back to visual description. Use 500 chars for screenshots with lots of text.
      alt_text = media.extracted_text.to_s.truncate(500)
      alt_text = media.visual_description.to_s.truncate(500) if alt_text.blank?
      alt_text = "Image" if alt_text.blank?
      alt_attr = ERB::Util.html_escape(alt_text).gsub('"', '&quot;')

      # Use inline style for max-height to guarantee it works (Tailwind arbitrary values can be flaky)
      # 80vh keeps images from being taller than 80% of the viewport
      <<~HTML
        <figure class="my-6">
          <img src="#{ERB::Util.html_escape(image_url)}" alt="#{alt_attr}" class="max-w-full h-auto rounded-lg" style="max-height: 80vh;" loading="lazy">
          #{caption_html}
        </figure>
      HTML
    end
  end
end
