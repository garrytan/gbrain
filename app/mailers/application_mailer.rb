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

  private

  def tag_for_resend
    # Resend tags only allow ASCII letters, numbers, underscores, and dashes
    headers["tags"] = [{ name: "mailer", value: "#{self.class.name}_#{action_name}" }]
  end
end
