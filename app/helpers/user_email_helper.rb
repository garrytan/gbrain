module UserEmailHelper
  # Converts email body (plain text with {{media:ID}}, [text](url), **bold**, and __underline__ notation)
  # into email-safe HTML that looks like a plain Gmail message.
  #
  # Pipeline:
  # 1. Sanitize — strip all HTML except <img> tags
  # 2. Resolve {{media:ID}} → <img src="email_url" width="350">
  # 3. Convert article [title](url) → <a href="url">title</a> (non-article links stripped to plain text)
  #    Also removes redundant bare URL lines that follow converted article links
  # 4. Convert bare URLs (lines that are just a URL) → <a> tags (same font size)
  # 5. Convert inline URLs (URLs embedded in text) → <a> tags
  # 6. Convert **text** → <b>text</b>
  # 6b. Convert __text__ → <u>text</u> (section headers)
  # 7. Strip blank lines around <img> tags
  # 8. Convert to Gmail compose format: <div> per line, <div><br></div> for blanks
  # 9. (Optional) Shorten garryslist.org links to gli.st with click attribution
  def body_to_html(body, magic_link_urls: {}, shorten_links: false, link_user: nil, link_context: {})
    return "" if body.blank?

    html = body.dup

    # 0. Strip em dashes — LLMs love them, real people don't use them in casual emails
    html = html.gsub(/\s*—\s*/, ", ")

    # 0b. Normalize bare garryslist.org URLs — LLM often outputs "garryslist.org/chat"
    #     without https:// protocol, but downstream regexes require it
    html = normalize_bare_domain_urls(html)

    # 1. Sanitize HTML — allow <img> only when images are enabled
    # 2. Resolve {{media:ID}} → <img> tags (or strip if disabled)
    if FeatureFlag.enabled?(:email_images)
      html = sanitize(html, tags: %w[img], attributes: %w[src width alt])
      html = resolve_media_embeds(html)
    else
      html = sanitize(html, tags: %w[], attributes: %w[])
      html = html.gsub(/\{\{media:\d+(?:\|[^}]*)?\}\}\n?/, "")
    end

    # 3. Convert article [title](url) → titled <a> tags; strip non-article markdown links
    html = convert_markdown_links(html)

    # 4. Replace garryslist.org/apply and /account URLs with magic link <a> tags
    #    that show pretty display text (garryslist.org/path) but link to magic URL.
    #    Must happen BEFORE generic URL conversion so they don't get double-wrapped.
    html = inject_magic_link_tags(html, magic_link_urls)

    # 5. Convert bare URLs (entire line is just a URL) → clickable <a> tags
    html = convert_bare_urls(html)

    # 6. Convert inline URLs (URLs embedded in text) → clickable <a> tags
    html = convert_inline_urls(html)

    # 7. Convert **text** → <b>text</b>
    html = convert_bold(html)

    # 7b. Convert __text__ → <u>text</u> (section headers)
    html = convert_underline(html)

    # 8. Strip blank lines around <img> tags (image margins handle spacing)
    html = html.gsub(/\n+(<img )/, "\n\\1")
    html = html.gsub(/(margin: 4px 0 2px 0;">)\n+/, "\\1\n")

    # 9. Convert to Gmail compose format (<div> per line, not <br>)
    #
    # Gmail's compose editor uses this structure:
    #   <div dir="ltr">First line (no wrapper)
    #     <div>Second line</div>
    #     <div><br></div>           ← blank line
    #     <div>Fourth line</div>
    #   </div>
    lines = html.split("\n")
    first_line = lines.shift || ""
    divs = lines.map do |line|
      line.strip.empty? ? "<div><br></div>" : "<div>#{line}</div>"
    end
    html = ([first_line] + divs).join("\n")

    # 10. Shorten garryslist.org links to gli.st with per-email attribution
    if shorten_links && link_user && AppConstants.short_url_host.present? && FeatureFlag.enabled?(:email_link_shortening)
      html = shorten_email_urls(html, link_user, link_context)
    end

    html.html_safe
  end

  # Plain text version: strips {{media:ID}} tags, **bold** markers, and em dashes.
  # Replaces garryslist.org URLs with magic link URLs for click-to-login.
  def body_to_text(body, magic_link_urls: {})
    return "" if body.blank?

    text = body.dup
    text = text.gsub(/\s*—\s*/, ", ")
    text = normalize_bare_domain_urls(text)
    text = text.gsub(/\{\{media:\d+(?:\|[^}]*)?\}\}\n?/, "")
    text = text.gsub(/\*\*([^*]+)\*\*/, '\1')
    text = text.gsub(/__([^_]+)__/, '\1')
    if magic_link_urls[:apply].present?
      text = text.gsub(%r{https?://garryslist\.org/apply\b}, magic_link_urls[:apply])
    end
    if magic_link_urls[:membership].present?
      text = text.gsub(%r{https?://garryslist\.org/membership\b}, magic_link_urls[:membership])
    end
    if magic_link_urls[:account].present?
      text = text.gsub(%r{https?://garryslist\.org/account\b}, magic_link_urls[:account])
    end
    if magic_link_urls[:chat].present?
      text = text.gsub(%r{https?://garryslist\.org/chat\b}, magic_link_urls[:chat])
    end
    text.strip
  end

  # Backward compat aliases (digest views still call these)
  alias_method :digest_body_to_html, :body_to_html
  alias_method :digest_body_to_text, :body_to_text

  # Builds Gmail-style HTML blockquote for quoting the original message
  # in response emails. Returns nil if reply is nil.
  #
  #   <div class="gmail_quote">
  #     <div class="gmail_attr">On Feb 10, 2026, sender@example.com wrote:<br></div>
  #     <blockquote style="margin:0 0 0 0.8ex;border-left:1px solid #ccc;padding-left:1ex">
  #       [original message]
  #     </blockquote>
  #   </div>
  def quoted_reply_html(reply)
    return nil if reply.nil?

    date = reply.received_at&.strftime("%a, %b %-d, %Y at %-l:%M %p") || "recently"
    sender = reply.from_email || "unknown sender"
    attribution = "On #{date}, #{sender} wrote:"

    content = if reply.html_body.present?
      sanitize_quoted_html(reply.html_body)
    else
      plain = reply.extracted_body || reply.raw_body || ""
      ERB::Util.html_escape(plain).gsub("\n", "<br>")
    end

    <<~HTML.html_safe
      <div><br></div>
      <div class="gmail_quote">
        <div dir="ltr" class="gmail_attr">#{ERB::Util.html_escape(attribution)}<br></div>
        <blockquote class="gmail_quote" style="margin:0 0 0 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">
          #{content}
        </blockquote>
      </div>
    HTML
  end

  # Builds plain-text quoted reply with > prefix for text email part.
  # Shared by InboundEmailHandler (cold reply drafts) and UserMailer (sent emails).
  # Returns nil if reply is nil.
  def quote_original(reply)
    return nil if reply.nil?

    date = reply.received_at&.strftime("%b %d, %Y at %l:%M %p") || "recently"
    body = reply.extracted_body || reply.raw_body || ""
    quoted_lines = body.lines.map { |line| "> #{line.rstrip}" }.join("\n")
    "On #{date}, #{reply.from_email} wrote:\n#{quoted_lines}"
  end

  # Build magic link URLs for click-to-login authentication.
  # Shared by DigestMailer and UserMailer.
  def build_magic_link_urls(user)
    token = user.generate_token_for(:digest_auth)
    base_url = magic_link_token_url(token: token)

    {
      apply: "#{base_url}?redirect_to=%2Fapply",
      membership: "#{base_url}?redirect_to=%2Fmembership",
      account: "#{base_url}?redirect_to=%2Faccount",
      chat: "#{base_url}?redirect_to=%2Fchat"
    }
  end

  private

  # Strips dangerous elements from HTML before quoting in a blockquote.
  # Removes <style>/<script>/<link> elements and HTML comments entirely
  # (Rails sanitize strips the tag but keeps inner text, leaking CSS rules).
  def sanitize_quoted_html(html)
    doc = Nokogiri::HTML.fragment(html)
    doc.css("style, script, link").remove
    doc.xpath("//comment()").remove

    ActionController::Base.helpers.sanitize(doc.to_html,
      tags: %w[p br div span a b i em strong ul ol li blockquote pre code h1 h2 h3 h4 h5 h6 img hr table tr td th thead tbody],
      attributes: %w[href src alt style target rel])
  end

  # Add https:// to bare garryslist.org URLs that lack a protocol prefix.
  # LLMs often output "garryslist.org/chat" instead of "https://garryslist.org/chat".
  def normalize_bare_domain_urls(text)
    text.gsub(/(?<!\/)(?<!:\/\/)(?<!\w)garryslist\.org(\/\S*)?/) do |match|
      "https://#{match}"
    end
  end

  def resolve_media_embeds(html)
    html.gsub(/\{\{media:(\d+)(?:\|[^}]*)?\}\}/) do
      media_id = $1.to_i
      media = ContentMedia.find_by(id: media_id)
      if media
        url = media.email_url
        %(<img src="#{ERB::Util.html_escape(url)}" width="350" style="max-width: 100%; height: auto; display: block; margin: 4px 0 2px 0;">)
      else
        "" # silently drop missing media
      end
    end
  end

  # Convert internal markdown links [title](url) → <a href="url">title</a>.
  # Matches garryslist.org links for /posts/, /action_groups/, and /membership.
  # Non-matching links (external URLs) are stripped to plain text
  # so downstream steps (inject_magic_link_tags, convert_inline_urls) handle them.
  # Also removes redundant bare URL lines that follow converted article links.
  def convert_markdown_links(html)
    linked_urls = []

    html = html.gsub(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/) do
      title, url = $1, $2
      if url.match?(%r{https?://(garryslist\.(org|dev)|#{Regexp.escape(AppConstants.site_host)})(:\d+)?/(posts/|action_groups/|membership\b)})
        linked_urls << url
        tracked_url = append_utm_params(url)
        %(<a href="#{ERB::Util.html_escape(tracked_url)}" style="color: #1a73e8; text-decoration: underline;">#{ERB::Util.html_escape(title)}</a>)
      else
        ERB::Util.html_escape(title)
      end
    end

    # Remove bare URL lines that duplicate a markdown-linked article
    linked_urls.each do |url|
      html = html.gsub(/^#{Regexp.escape(url)}\s*$/m, "")
    end

    # Clean up triple+ newlines left by removed bare URLs
    html.gsub(/\n{3,}/, "\n\n")
  end

  # Replace garryslist.org/apply and /account URLs with <a> tags that show
  # pretty display text (garryslist.org/path) but link to the magic link URL.
  def inject_magic_link_tags(html, magic_link_urls)
    return html if magic_link_urls.blank?

    if magic_link_urls[:apply].present?
      tracked = append_utm_params(magic_link_urls[:apply])
      html = html.gsub(%r{https?://garryslist\.org/apply\b}) do
        %(<a href="#{ERB::Util.html_escape(tracked)}" style="color: #1a73e8;">garryslist.org/apply</a>)
      end
    end

    if magic_link_urls[:membership].present?
      tracked = append_utm_params(magic_link_urls[:membership])
      html = html.gsub(%r{https?://garryslist\.org/membership\b}) do
        %(<a href="#{ERB::Util.html_escape(tracked)}" style="color: #1a73e8;">garryslist.org/membership</a>)
      end
    end

    if magic_link_urls[:account].present?
      tracked = append_utm_params(magic_link_urls[:account])
      html = html.gsub(%r{https?://garryslist\.org/account\b}) do
        %(<a href="#{ERB::Util.html_escape(tracked)}" style="color: #1a73e8;">garryslist.org/account</a>)
      end
    end

    if magic_link_urls[:chat].present?
      tracked = append_utm_params(magic_link_urls[:chat])
      html = html.gsub(%r{https?://garryslist\.org/chat\b}) do
        %(<a href="#{ERB::Util.html_escape(tracked)}" style="color: #1a73e8;">garryslist.org/chat</a>)
      end
    end

    html
  end

  def convert_bare_urls(html)
    html.gsub(/^(https?:\/\/\S+)$/m) do
      url = $1
      tracked_url = append_utm_params(url)
      %(<a href="#{ERB::Util.html_escape(tracked_url)}" style="color: #1a73e8;">#{ERB::Util.html_escape(url)}</a>)
    end
  end

  def convert_inline_urls(html)
    # Match URLs that are NOT already inside an HTML attribute (href=" or src=")
    html.gsub(/(?<!href=")(?<!src=")(https?:\/\/[^\s<]+)/) do
      url = $1
      # Strip trailing punctuation that's part of the sentence, not the URL
      trailing = ""
      while url.match?(/[.,;:)\]!?]$/) && url.length > 10
        trailing = url[-1] + trailing
        url = url[0..-2]
      end
      # Skip if this URL is already the display text of an <a> tag (e.g., >https://...)
      next url + trailing if html.include?(%(>#{url}</a>)) || html.include?(%(>#{url + trailing}</a>))
      tracked_url = append_utm_params(url)
      %(<a href="#{ERB::Util.html_escape(tracked_url)}" style="color: #1a73e8;">#{ERB::Util.html_escape(url)}</a>#{ERB::Util.html_escape(trailing)})
    end
  end

  def convert_bold(html)
    html.gsub(/\*\*([^*]+)\*\*/) do
      %(<b>#{$1}</b>)
    end
  end

  def convert_underline(html)
    html.gsub(/__([^_]+)__/) do
      %(<u>#{$1}</u>)
    end
  end

  # Replace href= URLs with gli.st short URLs + attribution token.
  # Skips magic link URLs, unsubscribe URLs, and non-garryslist.org URLs.
  # Gracefully falls back to the original URL if shortening fails.
  def shorten_email_urls(html, user, context)
    user_email_id = context[:user_email_id].to_i

    html.gsub(/href="(https?:\/\/[^"]+)"/) do |match|
      url = $1

      # Never shorten magic links, unsubscribe links, or external URLs
      next match if url.include?("auth/magic_link/")
      next match if url.include?("unsubscribe")
      next match unless url.match?(/\Ahttps?:\/\/(garryslist\.org|garryslist\.dev|garryslist-staging\.fly\.dev|localhost)/)

      begin
        short_link = ShortLink.for_url(url)
        short_url = short_link.short_url_with_attribution(
          user_id: user.id,
          user_email_id: user_email_id
        )
        %(href="#{ERB::Util.html_escape(short_url)}")
      rescue => e
        Rails.logger.error("[ShortLink] Failed to shorten #{url}: #{e.class} #{e.message}")
        match # fall back to original URL
      end
    end
  end

  def append_utm_params(url)
    uri = URI.parse(url)
    params = URI.decode_www_form(uri.query || "")
    params << ["utm_source", "digest"]
    params << ["utm_medium", "email"]
    uri.query = URI.encode_www_form(params)
    uri.to_s
  rescue URI::InvalidURIError
    url
  end
end
