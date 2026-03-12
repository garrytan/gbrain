# Renders social media embeds for Instagram, TikTok, and Threads posts.
#
# All platforms use native embed blockquotes that get enhanced client-side
# by their respective embed.js scripts. Zero API keys needed.
#
# The embed scripts are loaded on-demand in layouts/views when blockquotes
# are detected on the page (see application_helper.rb needs_*_embed? helpers).
#
# oEmbed data (ContentSource) is still fetched during ingestion for RAG
# (captions, transcripts), but rendering is purely client-side.
#
class SocialMediaEmbedRenderer
  PLATFORM_CONFIG = {
    instagram: {
      name: "Instagram",
      color: "#E1306C",
      icon_svg: '<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zM12 0C8.741 0 8.333.014 7.053.072 2.695.272.273 2.69.073 7.052.014 8.333 0 8.741 0 12c0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98C8.333 23.986 8.741 24 12 24c3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98C15.668.014 15.259 0 12 0zm0 5.838a6.162 6.162 0 100 12.324 6.162 6.162 0 000-12.324zM12 16a4 4 0 110-8 4 4 0 010 8zm6.406-11.845a1.44 1.44 0 100 2.881 1.44 1.44 0 000-2.881z"/></svg>'
    },
    tiktok: {
      name: "TikTok",
      color: "#000000",
      icon_svg: '<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M19.59 6.69a4.83 4.83 0 01-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 01-2.88 2.5 2.89 2.89 0 01-2.89-2.89 2.89 2.89 0 012.89-2.89c.28 0 .54.04.79.1v-3.5a6.37 6.37 0 00-.79-.05A6.34 6.34 0 003.15 15.2a6.34 6.34 0 0010.86-4.43v-7a8.16 8.16 0 004.77 1.52v-3.4a4.85 4.85 0 01-.81.07l-.38-.27z"/></svg>'
    },
    threads: {
      name: "Threads",
      color: "#000000",
      icon_svg: '<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M12.186 24h-.007c-3.581-.024-6.334-1.205-8.184-3.509C2.35 18.44 1.5 15.586 1.472 12.01v-.017c.03-3.579.879-6.43 2.525-8.482C5.845 1.205 8.6.024 12.18 0h.014c2.746.02 5.043.725 6.826 2.098 1.677 1.29 2.858 3.13 3.509 5.467l-2.818.788c-1.009-3.612-3.676-5.423-7.924-5.385-.88.02-3.263.126-5.012 2.367-1.274 1.627-1.93 3.98-1.953 6.987.024 3.332.89 5.843 2.58 7.462 1.537 1.474 3.652 2.214 6.287 2.2 2.055-.013 3.612-.565 4.76-1.688.965-.947 1.477-2.186 1.524-3.68-.062-1.463-.633-2.632-1.698-3.473-.873-.688-2.035-1.079-3.369-1.138a7.2 7.2 0 00-.434-.013c-1.588 0-2.874.481-3.725 1.394-.634.68-.988 1.545-.997 2.433.022 1.194.646 2.31 1.668 2.982.952.626 2.11.861 3.27.661l.47 2.758c-1.735.296-3.455.06-4.982-.686-1.824-1.205-2.926-3.199-2.93-5.306.003-.002.003-.003.003-.003.017-1.603.6-3.08 1.688-4.247 1.377-1.474 3.35-2.253 5.716-2.253h.003c.186.003.37.01.553.023 2.094.09 3.898.7 5.362 1.816 1.589 1.212 2.49 2.963 2.606 5.063v.085c-.063 2.267-.825 4.12-2.265 5.508-1.59 1.532-3.758 2.334-6.45 2.383z"/></svg>'
    }
  }.freeze

  class << self
    # Render a native embed blockquote for the given URL and platform.
    # All platforms use client-side embed.js — no API keys needed for rendering.
    def render(url, platform:, preloaded_source: nil)
      config = PLATFORM_CONFIG[platform]
      return nil unless config

      render_native_embed(url, platform: platform)
    end

    # Native embed blockquote for Instagram/TikTok/Threads.
    # embed.js scripts loaded separately via needs_*_embed? helpers in ApplicationHelper.
    def render_native_embed(url, platform:)
      escaped_url = ERB::Util.html_escape(url)

      case platform
      when :instagram
        <<~HTML
          <div class="not-prose" style="max-width: 540px; margin: 32px 0;">
            <blockquote class="instagram-media" data-instgrm-captioned data-instgrm-permalink="#{escaped_url}" data-instgrm-version="14" style="background:#FFF; border:0; border-radius:3px; box-shadow:0 0 1px 0 rgba(0,0,0,0.5),0 1px 10px 0 rgba(0,0,0,0.15); margin: 0; max-width:540px; min-width:326px; padding:0; width:100%;">
              <div style="padding:16px;">
                <a href="#{escaped_url}" style="color:#000; font-family:Arial,sans-serif; font-size:14px; font-style:normal; font-weight:normal; line-height:17px; text-decoration:none;" target="_blank" rel="noopener">View this post on Instagram</a>
              </div>
            </blockquote>
          </div>
        HTML
      when :tiktok
        video_id = TiktokUrlDetector.extract_video_id(url)
        # Short-URL shortcodes are not numeric video IDs — omit data-video-id so embed.js uses cite
        video_id = nil if TiktokUrlDetector.short_url?(url)
        video_id_attr = video_id ? " data-video-id=\"#{ERB::Util.html_escape(video_id)}\"" : ""
        <<~HTML
          <div class="not-prose tiktok-embed-wrapper" style="max-width: 325px; margin: 32px 0;">
            <blockquote class="tiktok-embed" cite="#{escaped_url}"#{video_id_attr} style="max-width:325px; min-width:325px;">
              <section>
                <a target="_blank" href="#{escaped_url}" rel="noopener">View on TikTok</a>
              </section>
            </blockquote>
          </div>
        HTML
      when :threads
        # Clean permalink for embed.js: swap threads.com → threads.net, strip query params
        # embed.js needs /@user/post/ID format on threads.net domain, no tracking params
        threads_url = url.sub("threads.com", "threads.net").split("?").first
        escaped_threads = ERB::Util.html_escape(threads_url)
        <<~HTML
          <div class="not-prose" style="max-width: 540px; margin: 32px 0;">
            <blockquote class="text-post-media" data-text-post-permalink="#{escaped_threads}" data-text-post-version="0" style="background:#FFF; border-width:1px; border-style:solid; border-color:#00000026; border-radius:16px; max-width:540px; min-width:270px; padding:0; width:100%;">
              <div style="padding:16px;">
                <a href="#{escaped_threads}" style="color:#000; font-family:Arial,sans-serif; font-size:14px; text-decoration:none;" target="_blank" rel="noopener">View on Threads</a>
              </div>
            </blockquote>
          </div>
        HTML
      end
    end
  end
end
