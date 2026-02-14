module DigestMailerHelper
  # Converts digest body (plain text with {{media:ID}}, [text](url), and **bold** notation)
  # into email-safe HTML that looks like a plain Gmail message.
  #
  # Pipeline:
  # 1. Sanitize — strip all HTML except <img> tags
  # 2. Resolve {{media:ID}} → <img src="email_url" width="350">
  # 3. Strip [text](url) → just "text" (bare URL on next line is the link)
  # 4. Convert bare URLs (lines that are just a URL) → <a> tags (same font size)
  # 5. Convert inline URLs (URLs embedded in text) → <a> tags
  # 6. Convert **text** → <b>text</b>
  # 7. Strip blank lines around <img> tags
  # 8. Convert \n\n → <br><br> (paragraph breaks)
  # 9. Convert \n → <br> (line breaks)
  def digest_body_to_html(body)
    return "" if body.blank?

    html = body.dup

    # 0. Strip em dashes — LLMs love them, real people don't use them in casual emails
    html = html.gsub(/\s*—\s*/, ", ")

    # 1. Sanitize — allow only <img> tags (in case any HTML slipped in)
    html = sanitize(html, tags: %w[img], attributes: %w[src width alt])

    # 2. Resolve {{media:ID}} → <img> tags
    html = resolve_media_embeds(html)

    # 3. Strip [text](url) → plain text (the bare URL on next line is the clickable link)
    html = strip_markdown_links(html)

    # 4. Convert bare URLs (entire line is just a URL) → clickable <a> tags
    html = convert_bare_urls(html)

    # 5. Convert inline URLs (URLs embedded in text) → clickable <a> tags
    html = convert_inline_urls(html)

    # 6. Convert **text** → <b>text</b>
    html = convert_bold(html)

    # 7. Strip blank lines around <img> tags (image margins handle spacing)
    html = html.gsub(/\n+(<img )/, "\n\\1")
    html = html.gsub(/(margin: 4px 0 2px 0;">)\n+/, "\\1\n")

    # 8-9. Convert newlines to <br> tags
    # Double newlines first (paragraph breaks), then single
    html = html.gsub("\n\n", "<br><br>")
    html = html.gsub("\n", "<br>")

    html.html_safe
  end

  # Plain text version: strips {{media:ID}} tags, **bold** markers, and em dashes.
  # Keeps [text](url) as-is since text clients can't render HTML.
  def digest_body_to_text(body)
    return "" if body.blank?

    text = body.dup
    text = text.gsub(/\s*—\s*/, ", ")
    text = text.gsub(/\{\{media:\d+\}\}\n?/, "")
    text = text.gsub(/\*\*([^*]+)\*\*/, '\1')
    text.strip
  end

  private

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
