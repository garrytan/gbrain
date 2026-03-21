class MagicLinkMailer < ApplicationMailer
  default from: -> { from_address(:notifications) }

  def login_link(user, token, redirect_to: nil, to_email: nil)
    @user = user
    @token = token
    @login_url = magic_link_token_url(token: @token)
    # TODO: consider URI.parse + query param builder if this URL gets more complex
    @login_url += "?redirect_to=#{CGI.escape(redirect_to)}" if redirect_to.present?

    # Send to the specific email the user entered (may be a linked email),
    # falling back to their primary email address
    recipient = to_email.presence || @user.email_address
    mail(to: recipient, subject: "Sign in to Garry's List")
  end
end
