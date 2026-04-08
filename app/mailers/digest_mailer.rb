class DigestMailer < ApplicationMailer
  layout "mailer_minimal" # Plain Gmail look with just the unsubscribe footer

  helper DigestMailerHelper
  include UserEmailHelper

  def digest(digest_email)
    @digest_email = digest_email
    @magic_link_urls = {} # No magic links in digests — digests get forwarded
    @body = digest_email.body
    raise ArgumentError, "digest_email.body is blank" if @body.blank?
    @unsubscribe_token = generate_unsubscribe_token(digest_email.user, "digest")

    mail(
      to: digest_email.user.email_address,
      from: from_address(:marketing, display_name: "Garry Tan", local_part: "garry"),
      reply_to: digest_email.reply_to_address,
      subject: digest_email.subject
    ) do |format|
      format.html
      format.text
    end
  end
end
