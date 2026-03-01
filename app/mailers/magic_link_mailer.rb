class MagicLinkMailer < ApplicationMailer
  def login_link(user, token, redirect_to: nil)
    @user = user
    @token = token
    @login_url = magic_link_token_url(token: @token)
    # TODO: consider URI.parse + query param builder if this URL gets more complex
    @login_url += "?redirect_to=#{CGI.escape(redirect_to)}" if redirect_to.present?

    mail(to: @user.email_address, subject: "Sign in to Garry's List")
  end
end
