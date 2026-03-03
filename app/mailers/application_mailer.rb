class ApplicationMailer < ActionMailer::Base
  default from: "Garry's List <noreply@garryslist.org>"
  layout "mailer"

  # Read protocol from immutable Rails config, not ActionMailer::Base.default_url_options
  # which can be mutated by parallel tests. Falls back to https if not configured.
  # Dev: http (for letter_opener), Production/Test: https.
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

  def generate_unsubscribe_token(user, email_type)
    Rails.application.message_verifier("email_unsubscribe").generate(
      { user_id: user.id, email_type: email_type },
      expires_in: 90.days
    )
  end
end
