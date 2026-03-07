class DigestMailer < ApplicationMailer
  layout false # No standard mailer layout — digest looks like plain Gmail

  helper DigestMailerHelper
  include UserEmailHelper

  def digest(digest_email)
    @digest_email = digest_email
    @magic_link_urls = {} # No magic links in digests — digests get forwarded
    @body = digest_email.body
    @unsubscribe_token = generate_unsubscribe_token(digest_email.user, "digest")

    mail(
      to: digest_email.user.email_address,
      from: "Garry Tan <garry@garryslist.org>",
      reply_to: "digest-#{digest_email.id}@#{AppConstants.reply_domain}",
      subject: digest_email.subject
    ) do |format|
      format.html
      format.text
    end
  end
end
