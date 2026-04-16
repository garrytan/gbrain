class GenericEmailMailer < ApplicationMailer
  layout "mailer_minimal", only: [:ai_generic_email]

  helper UserEmailHelper
  include UserEmailHelper

  default from: -> { from_address(:events, display_name: "Garry Tan", local_part: "garry") }

  # AI-generated audience-filtered email. Body composition happens in the view
  # via EmailBlockRenderer — the mailer only wires up subject + unsubscribe.
  def ai_generic_email(user_email, body_override: nil)
    body = body_override || user_email.body
    raise ArgumentError, "user_email.body is blank" if body.blank?

    @user_email = user_email
    @user = user_email.user
    @run = user_email.generic_email_run
    @body = body
    @unsubscribe_token = generate_unsubscribe_token(@user, "generic")

    mail(
      to: @user.email_address,
      subject: user_email.subject.presence || @run.name
    )
  end
end
