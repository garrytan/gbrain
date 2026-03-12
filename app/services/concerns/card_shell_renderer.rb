# Shared card rendering for social media embeds (tweets, Instagram, TikTok, Threads).
#
# Provides the common card wrapper structure:
#   ┌──────────────────────────────────────────┐
#   │ [avatar]  Author Name    [platform icon] │
#   │           @username                      │
#   │                                          │
#   │ Body content (text, media, etc.)         │
#   │                                          │
#   │ Date · Engagement · "View on Platform"   │
#   └──────────────────────────────────────────┘
#
# Including classes provide platform-specific icon SVGs and body rendering.
#
# Usage:
#   class MyRenderer
#     include CardShellRenderer
#     def render
#       render_card_shell(
#         author_name: "John", username: "john", url: "...",
#         icon_svg: MY_ICON_SVG, body_html: "<p>...</p>",
#         footer_html: "Feb 2, 2026", css_class: "tweet-card"
#       )
#     end
#   end
#
module CardShellRenderer
  extend ActiveSupport::Concern

  CARD_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'.freeze
  CARD_BORDER = "1px solid #cfd9de".freeze
  CARD_BORDER_RADIUS = "16px".freeze

  # Render a platform-agnostic card shell
  def self.render_card(
    author_name:,
    username:,
    url:,
    icon_svg:,
    body_html:,
    footer_html:,
    css_class:,
    avatar_url: nil,
    clamp_attrs: ""
  )
    escaped_name = ERB::Util.html_escape(author_name.presence || username)
    escaped_username = ERB::Util.html_escape(username || "")
    escaped_url = ERB::Util.html_escape(url.to_s)
    avatar = avatar_html(cdn_url: avatar_url, username: username, author_name: author_name)

    <<~HTML
      <div class="#{css_class} not-prose" style="font-family: #{CARD_FONT_FAMILY}; max-width: 48rem; margin: 32px 0; border: #{CARD_BORDER}; border-radius: #{CARD_BORDER_RADIUS}; background: #fff; overflow: hidden;"#{clamp_attrs}>
        <div style="display: flex; align-items: start; justify-content: space-between; padding: 12px 16px 0 16px;">
          <div style="display: flex; align-items: center; gap: 12px;">
            #{avatar}
            <div>
              <span style="font-weight: 700; font-size: 15px; color: #0f1419; line-height: 20px;">#{escaped_name}</span>
              <div style="font-size: 15px; color: #536471; line-height: 20px;">@#{escaped_username}</div>
            </div>
          </div>
          <a href="#{escaped_url}" target="_blank" rel="noopener" style="color: #536471; flex-shrink: 0; text-decoration: none;">
            #{icon_svg}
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

  # Render avatar — CDN image with onerror fallback to initial-letter circle.
  def self.avatar_html(cdn_url: nil, username: "", author_name: nil, size: 40)
    display_name = author_name.presence || username
    initial = (display_name.to_s[0] || "X").upcase
    escaped_initial = ERB::Util.html_escape(initial)

    fallback_style = "display:#{cdn_url ? 'none' : 'flex'}"

    parts = []
    if cdn_url
      escaped_cdn = ERB::Util.html_escape(cdn_url)
      escaped_username = ERB::Util.html_escape(username)
      parts << %(<img src="#{escaped_cdn}" alt="@#{escaped_username}" style="width: #{size}px; height: #{size}px; border-radius: 50%; flex-shrink: 0;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" />)
    end
    parts << %(<div style="width: #{size}px; height: #{size}px; border-radius: 50%; background-color: #000; #{fallback_style}; align-items: center; justify-content: center; color: #fff; font-weight: 700; font-size: #{(size * 0.4).round}px; flex-shrink: 0;">#{escaped_initial}</div>)
    parts.join("\n")
  end

  # Format engagement count: 1234 → "1.2K", 1234567 → "1.2M"
  def self.format_count(count)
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
