module UserEmailHelper
  # Converts email body (plain text with {{media:ID}}, [text](url), **bold**, and __underline__ notation)
  # into email-safe HTML that looks like a plain Gmail message.
  #
  # Pipeline:
  # 1. Sanitize — strip all HTML except <img> tags
  # 2. Resolve {{media:ID}} → <img src="email_url" width="350">
  # 3. Strip [text](url) → just "text" (bare URL on next line is the link)
  # 4. Convert bare URLs (lines that are just a URL) → <a> tags (same font size)
  # 5. Convert inline URLs (URLs embedded in text) → <a> tags
  # 6. Convert **text** → <b>text</b>
  # 6b. Convert __text__ → <u>text</u> (section headers)
  # 7. Strip blank lines around <img> tags
  # 8. Convert to Gmail compose format: <div> per line, <div><br></div> for blanks
  def body_to_html(body, magic_link_urls: {})
    return "" if body.blank?

    html = body.dup

    # 0. Strip em dashes — LLMs love them, real people don't use them in casual emails
    html = html.gsub(/\s*—\s*/, ", ")

    # 0b. Normalize bare garryslist.org URLs — LLM often outputs "garryslist.org/chat"
    #     without https:// protocol, but downstream regexes require it
    html = normalize_bare_domain_urls(html)

    # 1. Sanitize — allow only <img> tags (in case any HTML slipped in)
    html = sanitize(html, tags: %w[img], attributes: %w[src width alt])

    # 2. Resolve {{media:ID}} → <img> tags
    html = resolve_media_embeds(html)

    # 3. Strip [text](url) → plain text (the bare URL on next line is the clickable link)
    html = strip_markdown_links(html)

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

    html.html_safe
  end

  # Plain text version: strips {{media:ID}} tags, **bold** markers, and em dashes.
  # Replaces garryslist.org URLs with magic link URLs for click-to-login.
  def body_to_text(body, magic_link_urls: {})
    return "" if body.blank?

    text = body.dup
    text = text.gsub(/\s*—\s*/, ", ")
    text = normalize_bare_domain_urls(text)
    text = text.gsub(/\{\{media:\d+\}\}\n?/, "")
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

  # Add https:// to bare garryslist.org URLs that lack a protocol prefix.
  # LLMs often output "garryslist.org/chat" instead of "https://garryslist.org/chat".
  def normalize_bare_domain_urls(text)
    text.gsub(/(?<!\/)(?<!:\/\/)(?<!\w)garryslist\.org(\/\S*)?/) do |match|
      "https://#{match}"
    end
  end

  def resolve_media_embeds(html)
    html.gsub(/\{\{media:(\d+)\}\}/) do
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

  def strip_markdown_links(html)
    html.gsub(/\[([^\]]+)\]\(([^)]+)\)/) do
      ERB::Util.html_escape($1)
    end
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
      # Skip if this URL is already the display text of an <a> tag (e.g., >https://...)
      next url if html.include?(%(>#{url}</a>))
      tracked_url = append_utm_params(url)
      %(<a href="#{ERB::Util.html_escape(tracked_url)}" style="color: #1a73e8;">#{ERB::Util.html_escape(url)}</a>)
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
