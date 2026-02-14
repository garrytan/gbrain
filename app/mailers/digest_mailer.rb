class DigestMailer < ApplicationMailer
  layout false # No standard mailer layout — digest looks like plain Gmail

  helper DigestMailerHelper

  def digest(digest_email)
    @digest_email = digest_email
    @body = digest_email.body

    mail(
      to: digest_email.user.email_address,
      from: "Garry Tan <garry@garryslist.org>",
      reply_to: "digest-#{digest_email.id}@reply.garryslist.org",
      subject: digest_email.subject
    ) do |format|
      format.html
      format.text
    end
  end
end
