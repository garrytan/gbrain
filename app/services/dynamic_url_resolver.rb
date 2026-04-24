# Resolves CTA blocks with `dynamic_url` to concrete per-recipient URLs
# at SEND time (not approval time).
#
# Rationale: signed tokens (RSVP, apply, waitlist) expire. RSVP tokens
# expire after 30 days. Freezing them at approval means any delayed send
# (queue backlog, retries, a batch that sat in ready_for_review for a
# week) ships dead links. Resolving here — in the mailer, right before
# the SMTP handoff — guarantees a fresh token every time.
#
# Supported `dynamic_url` values:
#   "rsvp" — signed token for user + event; recipient lands logged in
#            and one-click RSVPs.
#
# Unknown values are logged and passed through untouched (the email still
# sends; the CTA just won't work for that block — visible and reversible).
class DynamicUrlResolver
  include Rails.application.routes.url_helpers

  def initialize(user_email)
    @user_email = user_email
    @user = user_email.user
    @run = user_email.generic_email_run
  end

  # Takes an array of blocks (frozen or live) and returns a new array with
  # any CTA `dynamic_url` resolved to a concrete `url`. Non-CTA blocks and
  # CTAs with static URLs pass through unchanged.
  def resolve(blocks)
    Array(blocks).map { |b| resolve_block(b) }
  end

  private

  def resolve_block(block)
    return block unless block.is_a?(Hash)
    return block unless block["type"] == "cta"
    dynamic = block["dynamic_url"].to_s
    return block if dynamic.blank?

    case dynamic
    when "rsvp"
      resolve_rsvp(block)
    else
      Rails.logger.warn("[DynamicUrlResolver] unknown dynamic_url #{dynamic.inspect} on CTA #{block['id']}")
      block
    end
  end

  def resolve_rsvp(block)
    event = @run&.event
    return block if event.nil? || @user.nil?

    token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: event.id)
    url = event_rsvp_url(
      token: token,
      host: mailer_host, protocol: mailer_protocol, port: mailer_port
    )
    block.except("dynamic_url").merge("url" => url)
  end

  def mailer_defaults
    @mailer_defaults ||= (Rails.application.config.action_mailer.default_url_options || {})
  end

  def mailer_host; mailer_defaults[:host] || "localhost"; end
  def mailer_protocol; mailer_defaults[:protocol]; end
  def mailer_port; mailer_defaults[:port]; end
end
