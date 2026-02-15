class UserMailer < ApplicationMailer
  layout false # Plain Gmail look, same as digest mailer

  helper UserEmailHelper
  include UserEmailHelper

  def welcome(user_email)
    @user_email = user_email
    @magic_link_urls = build_magic_link_urls(user_email.user)
    @body = user_email.body

    mail(
      to: user_email.user.email_address,
      from: "Garry Tan <garry@garryslist.org>",
      reply_to: user_email.reply_to_address,
      subject: user_email.subject
    ) do |format|
      format.html
      format.text
    end
  end

  def response(user_email)
    @user_email = user_email
    @magic_link_urls = build_magic_link_urls(user_email.user)
    @body = user_email.body

    # Build threading headers for correct Gmail conversation grouping
    headers = {}
    thread_root = UserEmail.find_by(id: user_email.conversation_id)
    if thread_root&.sent_message_id.present?
      headers["In-Reply-To"] = thread_root.sent_message_id
      headers["References"] = thread_root.sent_message_id
    end

    mail(
      to: user_email.user.email_address,
      from: "Garry Tan <garry@garryslist.org>",
      reply_to: (thread_root || user_email).reply_to_address,
      subject: "Re: #{thread_root&.subject || user_email.subject}",
      **headers
    ) do |format|
      format.html
      format.text
    end
  end
end
