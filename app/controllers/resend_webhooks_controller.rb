class ResendWebhooksController < ApplicationController
  skip_before_action :require_authentication
  skip_before_action :require_invite_or_login
  skip_forgery_protection

  def create
    payload = request.body.read
    webhook_secret = if Rails.env.staging?
      Rails.application.credentials.dig(:resend, :staging_webhook_secret)
    else
      Rails.application.credentials.dig(:resend, :webhook_secret)
    end

    if webhook_secret.present?
      begin
        Resend::Webhooks.verify(
          payload: payload,
          headers: {
            svix_id: request.headers["svix-id"],
            svix_timestamp: request.headers["svix-timestamp"],
            svix_signature: request.headers["svix-signature"]
          },
          webhook_secret: webhook_secret
        )
      rescue => e
        Rails.logger.warn("[ResendWebhook] Signature verification failed: #{e.message}")
        Sentry.capture_message("Resend webhook signature failed", level: :warning, extra: { ip: request.remote_ip }) if defined?(Sentry)
        head :bad_request and return
      end
    end

    event = begin
      JSON.parse(payload, symbolize_names: true)
    rescue JSON::ParserError
      head :bad_request and return
    end

    handle_event(event)
    head :ok
  end

  private

  def handle_event(event)
    event_type = event[:type]
    data = event[:data] || {}
    webhook_id = request.headers["svix-id"]

    # Handle inbound email replies (digest reply processing)
    if event_type == "email.received"
      handle_inbound_email(data)
      return
    end

    short_type = event_type&.sub("email.", "")
    return unless EmailEvent::EVENT_TYPES.include?(short_type)

    recipients = extract_recipients(data)
    return if recipients.empty?

    resend_email_id = data[:email_id]
    subject = data[:subject]
    mailer_class = extract_mailer_tag(data)
    clicked_url = data.dig(:click, :link) if short_type == "clicked"

    recipients.each do |email|
      user = User.find_by_any_email(email.strip.downcase)

      EmailEvent.create!(
        email_address: email,
        event_type: short_type,
        resend_email_id: resend_email_id,
        mailer_class: mailer_class,
        subject: subject,
        clicked_url: clicked_url,
        webhook_id: webhook_id,
        payload: data,
        user_id: user&.id
      )

      # Mark UserEmail as sent when we get the delivery confirmation
      if short_type == "sent" && user && mailer_class&.start_with?("UserMailer_")
        mark_user_email_sent(user, mailer_class)
      end

      Rails.logger.info("[ResendWebhook] #{short_type} for #{email}#{user ? " (user ##{user.id})" : ""}")
    end
  rescue ActiveRecord::RecordNotUnique
    # Duplicate webhook delivery (same svix_id) — already processed, safe to ignore
    Rails.logger.info("[ResendWebhook] Duplicate webhook skipped: #{webhook_id}")
  rescue ActiveRecord::RecordInvalid, ArgumentError, TypeError, NoMethodError => e
    # Data/code errors — our problem, not Resend's. Log but don't retry.
    Rails.logger.warn("[ResendWebhook] Data error: #{e.class}: #{e.message}")
  rescue => e
    # Infrastructure errors (PG::ConnectionBad, etc.) — report to monitoring
    Rails.logger.error("[ResendWebhook] Unexpected error: #{e.class}: #{e.message}")
    Sentry.capture_exception(e, extra: { event_type: event_type, webhook_id: webhook_id }) if defined?(Sentry)
  end

  def handle_inbound_email(data)
    to_addresses = Array(data[:to])

    # Only process inbound emails addressed to this environment's reply domain
    # or apply@reply.garryslist.org. Resend sends all inbound events to all webhook
    # endpoints, so production must ignore replies to reply.garryslist.dev and vice versa.
    expected_domain = AppConstants.reply_domain
    is_apply_email = to_addresses.any? { |addr| addr.to_s.match?(/\bapply@reply\.garryslist\.org\b/i) }
    unless is_apply_email || to_addresses.any? { |addr| addr.to_s.include?("@#{expected_domain}") }
      Rails.logger.info("[ResendWebhook] Ignoring inbound email — to #{to_addresses.join(", ")} doesn't match #{expected_domain}")
      return
    end

    # Webhook payload only contains metadata — fetch full email content from Resend API
    email_id = data[:email_id]
    full_email = fetch_received_email(email_id) if email_id.present?

    from_email = data[:from]
    subject = data[:subject]
    text_body = full_email&.dig(:text).presence || data[:text].presence
    html_content = full_email&.dig(:html).presence || data[:html].presence
    body = text_body || strip_html_to_text(html_content) || ""
    message_id = data[:message_id]
    in_reply_to = data[:in_reply_to]

    Rails.logger.info("[ResendWebhook] Inbound email from #{from_email} to #{to_addresses.join(", ")} subject=#{subject.inspect}")

    # Handle missing body (Resend replay/some webhooks omit text/html)
    body = "(no body)" if body.blank?

    # Extract token from reply-to address.
    # Supports: email-{token}@, digest-{token}@, event-email-{token}@ (backward compat).
    # Token is alphanumeric (new) or numeric-only (old sequential IDs).
    reply_token = nil
    to_addresses.each do |addr|
      if (match = addr.to_s.match(/(?:email|digest|event-email)-([a-z0-9]+)@/))
        reply_token = match[1]
        break
      end
    end

    # Look up UserEmail: try reply_token first, fall back to ID for old numeric tokens
    user_email = if reply_token
      UserEmail.find_by(reply_token: reply_token) ||
        (reply_token.match?(/\A\d+\z/) ? UserEmail.find_by(id: reply_token.to_i) : nil)
    end

    # Resolve the sender.
    #
    #   SENDER RESOLUTION (v2)
    #
    #   user_email found via reply-to?
    #     ├─ NO  → fall back to sender lookup by from_email
    #     └─ YES → ALWAYS attribute to original recipient (user_email.user).
    #              The reply-to address is the authoritative signal — people
    #              reply from different email addresses (personal, work, etc.).
    #              If sender differs, drop a UserMemory noting the alternate email.
    #
    sender_email = from_email&.strip&.downcase
    sender_mismatch = false
    user = nil
    if user_email.nil?
      # No reply-to match: fall back to sender lookup (checks primary + linked emails)
      user = User.find_by_any_email(sender_email)
      user_email = user&.user_emails&.where(status: %w[sent sending])&.order(created_at: :desc)&.first
    else
      # Reply-to matched → attribute to original recipient
      user = user_email.user
      # Sender mismatch: only flag if the sender isn't a known linked email
      sender_mismatch = sender_email.present? &&
        user&.email_address&.downcase != sender_email &&
        !user&.linked_emails&.verified&.exists?(email: sender_email)
    end

    # Strip quoted reply text (lines starting with >) for extracted_body
    extracted_body = body.lines.reject { |line| line.start_with?(">") || line.strip == "--" }.join.strip

    # Blocked users: create the UserReply for audit trail + idempotency, but skip all processing.
    # The record is created with inbox_status "skipped" so it appears in the skipped filter
    # but never enters "needs_review". No jobs are queued. Duplicate webhooks are caught by
    # the message_id unique constraint (RecordNotUnique rescue below).
    if user&.blocked?
      UserReply.create!(
        user_email: user_email,
        user: user,
        raw_body: body,
        extracted_body: extracted_body.presence || body,
        from_email: from_email,
        subject: subject,
        message_id: message_id,
        in_reply_to: in_reply_to,
        resend_email_id: email_id,
        to_addresses: to_addresses,
        cc_addresses: Array(data[:cc]).presence || Array(full_email&.dig(:cc)),
        html_body: full_email&.dig(:html),
        processing_status: "processed",
        inbox_status: "skipped",
        received_at: Time.current
      )
      Rails.logger.info("[ResendWebhook] Blocked user #{user.id} (#{from_email}) — reply saved as skipped, no processing")
      return
    end

    reply = UserReply.create!(
      user_email: user_email,
      user: user,
      raw_body: body,
      extracted_body: extracted_body.presence || body,
      from_email: from_email,
      subject: subject,
      message_id: message_id,
      in_reply_to: in_reply_to,
      resend_email_id: email_id,
      to_addresses: to_addresses,
      cc_addresses: Array(data[:cc]).presence || Array(full_email&.dig(:cc)),
      html_body: full_email&.dig(:html),
      processing_status: "pending",
      inbox_status: "needs_review",
      received_at: Time.current
    )

    # Create attachment records from Resend payload (fault-tolerant, no-bang)
    attachments_data = Array(full_email&.dig(:attachments))
    attachments_data.each do |att|
      reply.email_attachments.create(
        resend_attachment_id: att[:id] || att["id"],
        filename: att[:filename] || att["filename"] || "attachment",
        content_type: att[:content_type] || att["content_type"] || "application/octet-stream"
      )
    end

    # Record alternate email as a UserMemory when sender differs from recipient.
    # No bang — memory is supplementary, must not break inbound handling.
    if sender_mismatch && user&.respond_to?(:memories)
      begin
        user.memories.create(
          memory_type: "fact",
          category: "personal",
          content: "Also uses email address: #{sender_email}",
          confidence: 90,
          source_context: "reply_sender_mismatch:#{reply.id}"
        )
        Rails.logger.info("[ResendWebhook] Created alt-email memory for user #{user.id}: #{sender_email}")
      rescue => e
        Rails.logger.warn("[ResendWebhook] Failed to create alt-email memory: #{e.class}: #{e.message}")
      end
    end

    discover_conversation_participants(reply)

    result = InboundEmailHandler.new(reply, has_attachments: attachments_data.any?).handle!

    Rails.logger.info("[ResendWebhook] Inbound reply created: UserReply ##{reply.id} (#{result}) for UserEmail ##{user_email&.id || 'cold'} from #{from_email}")
  rescue ActiveRecord::RecordNotUnique
    Rails.logger.info("[ResendWebhook] Duplicate inbound email skipped: #{message_id}")
  rescue => e
    Rails.logger.error("[ResendWebhook] Inbound email error: #{e.class}: #{e.message}")
    Rails.logger.error(e.backtrace.first(3).join("\n")) if e.backtrace
    Sentry.capture_exception(e, extra: { from: data[:from], email_id: data[:email_id] }) if defined?(Sentry)
  end

  def mark_user_email_sent(user, mailer_class)
    email_type = case mailer_class
    when "UserMailer_welcome" then "welcome"
    when "UserMailer_response" then "response"
    when "UserMailer_outreach" then "outreach"
    end
    return unless email_type

    sending_email = user.user_emails
      .where(email_type: email_type, status: "sending")
      .order(created_at: :desc)
      .first
    return unless sending_email

    sending_email.mark_sent!
    Rails.logger.info("[ResendWebhook] Marked UserEmail ##{sending_email.id} (#{email_type}) as sent for user ##{user.id}")
  rescue => e
    Rails.logger.warn("[ResendWebhook] Failed to mark UserEmail sent: #{e.message}")
  end

  def extract_recipients(data)
    if data[:to].is_a?(Array)
      data[:to]
    elsif data[:to].is_a?(String)
      [data[:to]]
    else
      []
    end
  end

  def fetch_received_email(email_id)
    response = Resend::Emails::Receiving.get(email_id)
    # Response may be a Hash with string or symbol keys depending on gem version
    response = response.deep_symbolize_keys if response.is_a?(Hash)
    response
  rescue => e
    Rails.logger.warn("[ResendWebhook] Failed to fetch received email #{email_id}: #{e.class}: #{e.message}")
    nil
  end

  def discover_conversation_participants(reply)
    reply.other_recipients.each do |email|
      ContactDiscoveryService.find_or_discover(email, source: "inbox_cc")
    end
  rescue => e
    Rails.logger.warn("[ResendWebhook] Contact discovery error: #{e.class}: #{e.message}")
  end

  def strip_html_to_text(html)
    return nil if html.blank?
    doc = Nokogiri::HTML.fragment(html)

    # Convert <br> to newlines
    doc.css("br").each { |br| br.replace("\n") }

    # Convert block elements to newline-separated
    doc.css("p, div, h1, h2, h3, h4, h5, h6, li, tr").each do |el|
      el.add_previous_sibling("\n") unless el == doc.children.first
      el.add_next_sibling("\n")
    end

    # Convert <blockquote> content to > prefixed lines (preserves quote stripping)
    doc.css("blockquote").reverse_each do |bq|
      quoted = bq.text.strip.lines.map { |l| "> #{l.rstrip}" }.join("\n")
      bq.replace(quoted)
    end

    doc.text
      .gsub(/[ \t]+/, " ")       # collapse horizontal whitespace
      .gsub(/\n{3,}/, "\n\n")    # collapse excessive newlines
      .strip
      .presence
  end

  def extract_mailer_tag(data)
    tags = data[:tags]
    return nil unless tags.is_a?(Hash)
    tags[:mailer] || tags["mailer"]
  end
end
