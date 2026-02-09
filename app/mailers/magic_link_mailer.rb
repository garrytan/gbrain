class MagicLinkMailer < ApplicationMailer
  def login_link(user, token)
    @user = user
    @token = token
    @login_url = magic_link_token_url(token: @token)

    mail(to: @user.email_address, subject: "Sign in to Garry's List")
  end
end
