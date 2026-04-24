# Renders an EmailBlockable run's `blocks` to HTML and plain text.
# Substitutes the LLM-generated `ai_body` into the (optional) ai block and
# emits the rest of the blocks in declared order. When no ai block exists
# the run is a fully static send — we prepend the "Hi {first_name}," greeting
# as its own opening paragraph so the email still reads personally.
#
# Returns: { html:, text: }
#
# HTML output is fragment-only (no <html>/<body>) — the mailer layout owns those.
class EmailBlockRenderer
  def initialize(blocks:, ai_body:, first_name:, parent: nil)
    @blocks = Array(blocks)
    @ai_body = ai_body.to_s
    @first_name = first_name.to_s.presence || "there"
    @parent = parent
  end

  def render
    html_parts = []
    text_parts = []

    # Static runs (no AI block) still need the personalized greeting so the
    # email doesn't open abruptly with the first Text/CTA/Image block.
    unless @blocks.any? { |b| b["type"] == "ai" }
      html_parts << %(<p style="margin: 0 0 16px;">Hi #{ERB::Util.html_escape(@first_name)},</p>)
      text_parts << "Hi #{@first_name},\n"
    end

    @blocks.each do |block|
      rendered = render_block(block)
      html_parts << rendered[:html]
      text_parts << rendered[:text]
    end

    {
      html: html_parts.compact.join("\n"),
      text: text_parts.compact.join("\n")
    }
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

  # ── ai ───────────────────────────────────────────────────
  def render_ai_html(_block)
    greeting = %(<p style="margin: 0 0 16px;">Hi #{ERB::Util.html_escape(@first_name)},</p>)
    # Skip the body paragraph entirely when ai_body is blank — otherwise we'd
    # emit <p></p> in the sent email, which looks like a bug to recipients
    # and hides LLM-failure paths behind a silently half-empty layout.
    return greeting if @ai_body.blank?

    body_html = ERB::Util.html_escape(@ai_body).gsub("\n", "<br>\n")
    [greeting, %(<p style="margin: 0 0 16px;">#{body_html}</p>)].join("\n")
  end

  def render_ai_text(_block)
    return "Hi #{@first_name},\n" if @ai_body.blank?
    "Hi #{@first_name},\n\n#{@ai_body}\n"
  end

  # ── text ─────────────────────────────────────────────────
  def render_text_html(block)
    content = ERB::Util.html_escape(block["content"].to_s).gsub("\n", "<br>\n")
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
    "#{block['content']}\n"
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

  ALIGNS = %w[left center right].freeze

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
    # Log before swallowing — a silently broken image in sent email is
    # otherwise invisible in production.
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
end
