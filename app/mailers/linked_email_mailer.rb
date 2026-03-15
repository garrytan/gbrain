class LinkedEmailMailer < ApplicationMailer
  def verification(linked_email, token)
    @linked_email = linked_email
    @verify_url = verify_linked_email_url(token: token)

    mail(to: linked_email.email, subject: "Verify your email address for Garry's List")
  end

  def primary_changed(user, old_email, new_email)
    @user = user
    @old_email = old_email
    @new_email = new_email

    mail(to: old_email, subject: "Your Garry's List primary email has been changed")
  end
end
