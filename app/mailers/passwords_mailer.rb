class PasswordsMailer < ApplicationMailer
  default from: -> { from_address(:notifications) }

  def reset(user)
    @user = user
    mail subject: "Reset your password", to: user.email_address
  end
end
