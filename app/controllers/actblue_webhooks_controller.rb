class ActblueWebhooksController < ApplicationController
  # ApplicationController runs before_actions that can raise (e.g.
  # set_current_outlet → Newsroom.find_by!). On webhook requests we cannot
  # let any request-scoped setup raise before the durable audit log is
  # written, so skip every before_action that could blow up. The only ones
  # kept are ensure_device_id (safe, cookie write only).
  skip_before_action :require_authentication
  skip_before_action :require_invite_or_login
  skip_before_action :set_current_outlet, raise: false
  skip_before_action :set_mailer_host, raise: false
  skip_before_action :capture_external_referrer, raise: false
  skip_forgery_protection

  MAX_BODY_BYTES = 1_048_576 # 1 MB — ActBlue payloads are a few KB in practice

  # Receives a single ActBlue contribution webhook. See docs/ACTBLUE_EVENT_TICKETING_PLAN.md
  # for the end-to-end design. Every request — success, auth fail, unmatched,
  # crashed processor — is recorded as an ActblueWebhookEvent so no payload is
  # ever lost to bugs.
  #
  # Responses:
  #   200 — processed, skipped, or admin-reviewable (unmatched/multi/custom)
  #   400 — body was not valid JSON
  #   401 — HTTP Basic Auth failed
  def create
    body = request.body.read(MAX_BODY_BYTES)

    # Auth check FIRST — don't persist unauthorized requests. Any attacker
    # sending POST /webhooks/actblue with wrong creds would otherwise fill
    # actblue_webhook_events indefinitely (trivial DoS / DB-fill). Log to
    # Rails.logger and return 401 without touching the DB.
    unless valid_basic_auth?
      Rails.logger.warn "[ActblueWebhook] Unauthorized request from #{request.remote_ip} (ua=#{request.user_agent.to_s.first(80)})"
      head :unauthorized
      return
    end

    @webhook_event = ActblueWebhookEvent.new(
      received_at: Time.current,
      request_headers: captured_headers,
      auth_ok: true,
      match_status: "processed"
    )

    payload = JSON.parse(body)
    @webhook_event.raw_payload = payload

    contribution = payload["contribution"] || {}
    donor        = payload["donor"] || {}
    form         = payload["form"] || {}
    lineitems    = Array(payload["lineitems"])

    @webhook_event.receipt_id   = contribution["orderNumber"]
    @webhook_event.donor_email  = donor["email"]
    @webhook_event.donor_name   = [donor["firstname"], donor["lastname"]].compact.map(&:to_s).reject(&:blank?).join(" ").presence
    @webhook_event.amount_cents = extract_amount_cents(lineitems)

    # Ignore non-approved contributions (refunds, cancelled, failed, test).
    unless contribution["status"] == "approved"
      finalize!("skipped_non_approved")
      head :ok
      return
    end

    form_slug = contribution["contributionForm"].presence || form["name"].to_s.presence
    event     = form_slug.present? ? Event.matching_actblue_slug(form_slug).first : nil

    unless event
      finalize!("unmatched_form")
      head :ok
      return
    end

    @webhook_event.event = event

    # Multi-ticket transactions need manual reconciliation until we support
    # looping over lineitems. Flag + log + move on.
    if lineitems.length > 1
      finalize!("multi_lineitem")
      head :ok
      return
    end

    parsed = ActbluePaymentProcessor::ParsedPayment.new(
      receipt_id:   contribution["orderNumber"],
      amount_cents: @webhook_event.amount_cents,
      donor_email:  donor["email"],
      donor_name:   @webhook_event.donor_name
    )

    result = ActbluePaymentProcessor.new(event: event).process(parsed)
    @webhook_event.event_invitation = result.invitation
    finalize!(result.status, error_message: result.error)
    head :ok
  rescue JSON::ParserError
    @webhook_event.raw_payload = { "_body_preview" => safe_preview(body) }
    finalize!("invalid_payload")
    head :bad_request
  rescue => e
    # Report to error tracking so unknown failures page the on-call instead
    # of sitting silently in the admin inbox. We still return 200 so ActBlue
    # doesn't retry the same crash forever — the raw payload is in the audit
    # log and can be reprocessed manually.
    Rails.logger.error "[ActblueWebhook] Unhandled error: #{e.class}: #{e.message}\n#{e.backtrace&.first(20)&.join("\n")}"
    Rails.error.report(e, context: { receipt_id: @webhook_event&.receipt_id, donor_email: @webhook_event&.donor_email }, source: "actblue_webhook") rescue nil
    finalize!("failed", error_message: "#{e.class}: #{e.message}")
    head :ok
  end

  private

  def finalize!(status, error_message: nil)
    @webhook_event.match_status  = status
    @webhook_event.processed_at  = Time.current
    @webhook_event.error_message = error_message if error_message
    @webhook_event.save!
  end

  def captured_headers
    {
      "content_type"    => request.headers["Content-Type"].to_s,
      "user_agent"      => request.headers["User-Agent"].to_s,
      "x_forwarded_for" => request.headers["X-Forwarded-For"].to_s,
      "authorization"   => request.headers["Authorization"].present? ? "Basic <redacted>" : nil
    }.compact
  end

  def safe_preview(body)
    return "" if body.blank?
    body.byteslice(0, 2000).to_s.dup.force_encoding("UTF-8").scrub
  end

  # lineitems[0].amount is a dollar string like "50.0". Multiply by 100 and
  # round to avoid floating-point drift.
  def extract_amount_cents(lineitems)
    first = lineitems.first
    return nil unless first && first["amount"].present?
    (first["amount"].to_f * 100).round
  end

  def valid_basic_auth?
    expected_username = Rails.application.credentials.dig(:actblue, :webhook_username)
    expected_password = Rails.application.credentials.dig(:actblue, :webhook_password)

    # Dev/test fallback: if no creds are configured locally, skip auth.
    return true if expected_username.blank? && expected_password.blank? && Rails.env.local?

    if expected_username.blank? || expected_password.blank?
      Rails.logger.error "[ActblueWebhook] webhook_username/webhook_password credentials are not configured — rejecting request"
      return false
    end

    authenticate_with_http_basic do |username, password|
      # secure_compare raises ArgumentError if strings differ in length.
      # Normalize by hashing to fixed length, then compare. Use `&` (not
      # `&&`) so both comparisons evaluate regardless of the first result —
      # preserves constant-time semantics across the username and password.
      safe_compare(expected_username, username) & safe_compare(expected_password, password)
    end
  end

  def safe_compare(expected, actual)
    return false if expected.blank? || actual.blank?
    ActiveSupport::SecurityUtils.fixed_length_secure_compare(
      ::Digest::SHA256.digest(expected.to_s),
      ::Digest::SHA256.digest(actual.to_s)
    ) && expected.to_s == actual.to_s
  end
end
