class DigestMailer < ApplicationMailer
  layout false # No standard mailer layout — digest looks like plain Gmail

  helper DigestMailerHelper

  def digest(digest_email)
    @digest_email = digest_email
    @magic_link_urls = build_magic_link_urls(digest_email.user)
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

  private

  def build_magic_link_urls(user)
    token = user.generate_token_for(:digest_auth)
    base_url = magic_link_token_url(token: token)

    {
      apply: "#{base_url}?redirect_to=%2Fapply",
      membership: "#{base_url}?redirect_to=%2Fmembership",
      account: "#{base_url}?redirect_to=%2Faccount"
    }
  end
end
