class DigestMailer < ApplicationMailer
  layout false # No standard mailer layout — digest looks like plain Gmail

  helper DigestMailerHelper

  def digest(digest_email)
    @digest_email = digest_email
    @body = inject_magic_links(digest_email.body, digest_email.user)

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

  def inject_magic_links(body, user)
    return body if body.blank?

    token = user.generate_token_for(:digest_auth)
    base_url = magic_link_token_url(token: token)

    body
      .gsub(%r{https?://garryslist\.org/account\b}, "#{base_url}?redirect_to=%2Faccount")
      .gsub(%r{https?://garryslist\.org/apply\b}, "#{base_url}?redirect_to=%2Fapply")
  end
end
