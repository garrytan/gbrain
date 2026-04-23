class ApplicationMailer < ActionMailer::Base
  default from: -> { "Garry's List <hello@#{AppConstants.email_domain(:notifications)}>" }
  layout "mailer"

  # Read protocol from immutable Rails config, not ActionMailer::Base.default_url_options
  # which can be mutated by parallel tests. Falls back to https if not configured.
  # Dev: http, Production/Test: https.
  def default_url_options
    configured = Rails.application.config.action_mailer.default_url_options || {}
    super.merge(protocol: configured[:protocol] || "https")
  end

  after_action :tag_for_resend
  after_action :set_unsubscribe_headers

  private

  def tag_for_resend
    # Resend tags only allow ASCII letters, numbers, underscores, and dashes
    headers["tags"] = [{ name: "mailer", value: "#{self.class.name}_#{action_name}" }]
  end

  # RFC 8058: adds List-Unsubscribe headers for bulk mailers.
  # Mailers opt in by setting @unsubscribe_token in their action methods.
  # Transactional mailers (magic link, password, admin) never set it.
  def set_unsubscribe_headers
    return unless @unsubscribe_token.present?

    headers["List-Unsubscribe"] = "<#{one_click_unsubscribe_url(token: @unsubscribe_token)}>"
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
  end

  # Preferred: encode a UserEmail reference so the unsubscribe controller
  # can resolve the category dynamically (e.g. a generic email with an
  # attached event routes to the Events toggle). user_id is included as
  # a fallback for the rare case the UserEmail is destroyed before the
  # link is clicked.
  def generate_unsubscribe_token_for(user_email)
    Rails.application.message_verifier("email_unsubscribe").generate(
      { user_email_id: user_email.id, user_id: user_email.user_id },
      expires_in: 90.days
    )
  end

  # Legacy shape used by mailers that don't have a UserEmail record
  # (comment replies, transactional confirmation emails). Still supported
  # by UnsubscribesController for backward compatibility with links
  # already in inboxes.
  def generate_unsubscribe_token(user, email_type)
    Rails.application.message_verifier("email_unsubscribe").generate(
      { user_id: user.id, email_type: email_type },
      expires_in: 90.days
    )
  end

  # Build from address for a specific email category subdomain
  def from_address(category, display_name: "Garry's List", local_part: "hello")
    "#{display_name} <#{local_part}@#{AppConstants.email_domain(category)}>"
  end

  # Build from address using admin's local part on category subdomain.
  # Falls back to garry@ if admin email isn't @garryslist.org.
  def admin_from_address(admin, category:)
    domain = AppConstants.email_domain(category)
    if admin&.email_address&.ends_with?("@garryslist.org")
      local = admin.email_address.split("@").first
      "#{admin.name} <#{local}@#{domain}>"
    else
      "Garry Tan <garry@#{domain}>"
    end
  end
end
