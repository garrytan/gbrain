# Renders an EmailBlockable run's `blocks` to HTML and plain text.
#
# Blocks are rendered in declared order. The `greeting` and `unsubscribe`
# blocks are pinned system blocks seeded at run creation (see
# EmailBlockable#seed_system_blocks) — they render the personalized "Hi
# {first_name}," opener and the unsubscribe footer.
#
# Text bodies support inline markdown: **bold**, *italic*, and
# [label](https://...) links. Everything else is HTML-escaped.
#
# Returns: { html:, text: }
# HTML output is fragment-only (no <html>/<body>) — the mailer layout owns those.
class EmailBlockRenderer
  ALIGNS = %w[left center right].freeze

  def initialize(blocks:, ai_body: "", first_name: nil, unsubscribe_url: nil, parent: nil)
    @blocks = Array(blocks)
    @ai_body = ai_body.to_s
    @first_name = first_name.to_s.presence || "there"
    @unsubscribe_url = unsubscribe_url.to_s
    @parent = parent
  end

  def render
    blocks = normalize_system_blocks(@blocks)

    html_parts = []
    text_parts = []

    blocks.each do |block|
      rendered = render_block(block)
      html_parts << rendered[:html]
      text_parts << rendered[:text]
    end

    {
      html: html_parts.compact.reject(&:empty?).join("\n"),
      text: text_parts.compact.reject(&:empty?).join("\n")
    }
  end

  # Auto-prepends a greeting block and auto-appends an unsubscribe block
  # when the caller didn't supply them. This preserves rendering for
  # pre-existing runs (whose blocks predate the system-block design) while
  # letting new runs include explicit greeting/unsubscribe blocks wherever
  # the approval snapshot puts them.
  def normalize_system_blocks(blocks)
    result = blocks.dup
    unless result.any? { |b| b["type"] == "greeting" }
      result.unshift({ "type" => "greeting", "role" => "system", "locked" => true })
    end
    unless result.any? { |b| b["type"] == "unsubscribe" }
      result.push({ "type" => "unsubscribe", "role" => "system", "locked" => true })
    end
    result
  end

  # Renders a single block in isolation. Used by the live builder preview so
  # it can interleave blocks with the "AI personalizes here" placeholder
  # without having to post-process the combined output of `render`.
  def render_block(block)
    type = block["type"]
    {
      html: send("render_#{type}_html", block),
      text: send("render_#{type}_text", block)
    }
  end

  private

  # ── greeting (system block) ──────────────────────────────
  def render_greeting_html(_block)
    %(<p style="margin: 0 0 16px;">Hi #{ERB::Util.html_escape(@first_name)},</p>)
  end

  def render_greeting_text(_block)
    "Hi #{@first_name},\n"
  end

  # ── unsubscribe (system block) ───────────────────────────
  def render_unsubscribe_html(_block)
    return "" if @unsubscribe_url.blank?
    url = ERB::Util.html_escape(@unsubscribe_url)
    %(<p style="font-size: 11px; color: #a0a0a0; margin-top: 24px;"><a href="#{url}" style="color: #4A90D9; text-decoration: underline;">Unsubscribe from this email</a></p>)
  end

  def render_unsubscribe_text(_block)
    return "" if @unsubscribe_url.blank?
    "\nTo unsubscribe: #{@unsubscribe_url}\n"
  end

  # ── ai ───────────────────────────────────────────────────
  # AI blocks only render when the renderer was given a non-blank ai_body.
  # Post-approval snapshots never contain AI blocks — the approval service
  # replaces them with a text block containing the LLM output.
  def render_ai_html(_block)
    return "" if @ai_body.blank?
    body_html = apply_inline_markdown(ERB::Util.html_escape(@ai_body)).gsub("\n", "<br>\n")
    %(<p style="margin: 0 0 16px;">#{body_html}</p>)
  end

  def render_ai_text(_block)
    return "" if @ai_body.blank?
    "#{@ai_body}\n"
  end

  # ── text ─────────────────────────────────────────────────
  def render_text_html(block)
    content = apply_inline_markdown(ERB::Util.html_escape(block["content"].to_s)).gsub("\n", "<br>\n")
    style = block["style"].presence || "body"
    case style
    when "disclaimer"
      %(<p style="color: #6B6355; font-size: 12px; font-style: italic; margin: 16px 0;">#{content}</p>)
    when "signature"
      %(<p style="margin: 16px 0; white-space: pre-line;">#{content}</p>)
    when "caption"
      %(<p style="color: #6B6355; font-size: 12px; margin: 8px 0;">#{content}</p>)
    else
      %(<p style="margin: 0 0 16px;">#{content}</p>)
    end
  end

  def render_text_text(block)
    "#{strip_inline_markdown(block['content'].to_s)}\n"
  end

  # ── image ────────────────────────────────────────────────
  def render_image_html(block)
    src = resolve_image_src(block)
    alt = ERB::Util.html_escape(block["alt"].to_s)
    if src.nil?
      return %(<p style="margin: 16px 0;">#{alt}</p>)
    end
    align = ALIGNS.include?(block["align"]) ? block["align"] : "left"
    max_width = block["max_width"].is_a?(Integer) ? block["max_width"] : 600
    %(<div style="text-align: #{align}; margin: 16px 0;"><img src="#{src}" alt="#{alt}" style="max-width: #{max_width}px; height: auto;"></div>)
  end

  def render_image_text(block)
    "[#{block['alt']}]\n"
  end

  def resolve_image_src(block)
    return block["image_url"] if block["image_url"].present?
    return nil if block["blob_id"].blank?

    blob = ActiveStorage::Blob.find_by(id: block["blob_id"])
    return nil if blob.nil?

    # Honor host + port + protocol from action_mailer.default_url_options so
    # dev links include :3000. Previously only :host was forwarded, which made
    # the builder preview and admin reviewer render broken-image icons because
    # the URL resolved to port 80.
    opts = Rails.application.config.action_mailer.default_url_options || {}
    url_opts = { host: opts[:host] || "localhost" }
    url_opts[:port] = opts[:port] if opts[:port]
    url_opts[:protocol] = opts[:protocol] if opts[:protocol]
    Rails.application.routes.url_helpers.rails_blob_url(blob, **url_opts)
  rescue StandardError => e
    Rails.logger.warn("[EmailBlockRenderer] image resolve failed for block #{block['id']}: #{e.class}: #{e.message}")
    nil
  end

  # ── cta ──────────────────────────────────────────────────
  def render_cta_html(block)
    label = ERB::Util.html_escape(block["label"].to_s)
    url = ERB::Util.html_escape(block["url"].to_s)
    style = block["style"].presence || "link"
    if style == "button"
      %(<div style="margin-top: 24px; margin-bottom: 16px;"><a href="#{url}" style="display: inline-block; background-color: #b45309; color: white; padding: 10px 28px; border-radius: 6px; text-decoration: none; font-weight: 500; font-size: 14px;">#{label}</a></div>)
    else
      %(<p style="margin: 24px 0 16px; color: #2F2C27;">#{label}: <a href="#{url}" style="color: #b45309; text-decoration: underline; word-break: break-all;">#{url}</a></p>)
    end
  end

  def render_cta_text(block)
    "#{block['label']}: #{block['url']}\n"
  end

  # ── divider ──────────────────────────────────────────────
  def render_divider_html(block)
    if block["weight"] == "thick"
      %(<hr style="border: none; border-top: 2px solid #6B6355; margin: 24px 0;">)
    else
      %(<hr style="border: none; border-top: 1px solid #E2DFDA; margin: 24px 0;">)
    end
  end

  def render_divider_text(_block)
    "\n---\n"
  end

  # ── inline markdown ──────────────────────────────────────
  # Input is already HTML-escaped (so no XSS risk from user content).
  # The escaping turns `<` into `&lt;` which won't match our pattern
  # characters, so we can safely regex-substitute **bold** / *italic* /
  # [label](https://…) without re-parsing the escaped HTML.
  #
  # Links are restricted to http(s) URIs to prevent `javascript:` smuggling.
  # Link URL pattern: allows ONE level of balanced parens in the URL so
  # that wikipedia-style links like https://en.wikipedia.org/wiki/Foo_(bar)
  # round-trip correctly. Disallows whitespace. http(s) only — `javascript:`
  # and other schemes are not matched and therefore won't be linkified.
  LINK_URL_PATTERN = %r{https?://(?:[^\s()]+|\([^\s()]*\))+}.freeze
  LINK_PATTERN = /\[([^\]]+)\]\((#{LINK_URL_PATTERN.source})\)/.freeze

  def apply_inline_markdown(escaped_text)
    escaped_text
      .gsub(/\*\*(.+?)\*\*/m, '<strong>\1</strong>')
      .gsub(/(?<![\*\w])\*(?!\*)([^\*\n]+?)\*(?!\*)/, '<em>\1</em>')
      .gsub(LINK_PATTERN,
            '<a href="\2" style="color: #b45309; text-decoration: underline;">\1</a>')
  end

  # Strips inline markdown for plain-text output. Bold/italic markers
  # are dropped; links become "label (url)".
  def strip_inline_markdown(text)
    text
      .gsub(/\*\*(.+?)\*\*/m, '\1')
      .gsub(/(?<![\*\w])\*(?!\*)([^\*\n]+?)\*(?!\*)/, '\1')
      .gsub(LINK_PATTERN, '\1 (\2)')
  end
end
