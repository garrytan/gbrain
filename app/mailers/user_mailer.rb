class UserMailer < ApplicationMailer
  layout "mailer_minimal" # Plain Gmail look with just the unsubscribe footer

  helper UserEmailHelper
  include UserEmailHelper

  def welcome(user_email)
    @user_email = user_email
    @magic_link_urls = build_magic_link_urls(user_email.user)
    @body = user_email.body
    raise ArgumentError, "user_email.body is blank" if @body.blank?

    # Dynamic from-address: use the admin who approved the membership
    admin = user_email.user&.membership&.approved_by
    from_addr = admin_from_address(admin, category: :transactional)

    mail(
      to: user_email.user.email_address,
      from: from_addr,
      reply_to: user_email.reply_to_address,
      subject: user_email.subject
    ) do |format|
      format.html
      format.text
    end
  end

  def outreach(user_email)
    @user_email = user_email
    @magic_link_urls = build_magic_link_urls(user_email.user)
    # Safety net: resolve any remaining {{signoff}} placeholder using the
    # sending admin's name. If the body was already resolved at approve/queue
    # time (final_body set by the controller), this is a no-op.
    sender_name = user_email.sent_by&.name.presence || "Garry Tan"
    @body = UserEmail.resolve_signoff_in(user_email.body, sender_name)
    raise ArgumentError, "user_email.body is blank" if @body.blank?

    # Build RFC 2822 threading headers for Gmail conversation grouping.
    # References: full chain starting from thread root.
    # In-Reply-To: most recent message in thread (email or reply), not the root.
    headers = {}
    thread_root = UserEmail.find_by(id: user_email.conversation_id)
    root_msg_id = thread_root&.sent_message_id

    # Find the most recent message in the conversation for In-Reply-To
    last_sent = UserEmail.where(conversation_id: user_email.conversation_id, status: "sent")
      .where.not(id: user_email.id)
      .order(created_at: :desc).first
    last_reply = UserReply.where(conversation_id: user_email.conversation_id)
      .order(created_at: :desc).first
    most_recent = [last_sent, last_reply].compact.max_by(&:created_at)
    parent_msg_id = most_recent&.try(:sent_message_id) || most_recent&.try(:message_id) || root_msg_id

    if parent_msg_id.present?
      headers["In-Reply-To"] = parent_msg_id
      refs = [root_msg_id, parent_msg_id].compact.uniq.join(" ")
      headers["References"] = refs
    end

    # From display name attributes the actual human sender (sent_by). local_part
    # stays "garry" so deliverability/SPF/DKIM/DMARC ride the existing warmed
    # mailbox. Replies route via Reply-To (reply-token address) — unified inbox
    # is unaffected.
    sender_name = user_email.sent_by&.name.presence || "Garry Tan"
    mail(
      to: user_email.user.email_address,
      from: from_address(:transactional, display_name: sender_name, local_part: "garry"),
      reply_to: user_email.reply_to_address,
      subject: user_email.subject,
      **headers
    ) do |format|
      format.html
      format.text
    end
  end

  # Notify the target (surviving) user that accounts were merged
  def account_merged(target_user, source_email)
    @target_user = target_user
    @source_email = source_email
    @login_email = target_user.email_address

    mail(
      to: target_user.email_address,
      from: from_address(:transactional),
      subject: "Your Garry's List accounts have been merged"
    )
  end

  # Notify the source (absorbed) email that their account was merged
  def account_merged_source(source_email, target_email)
    @source_email = source_email
    @target_email = target_email

    mail(
      to: source_email,
      from: from_address(:transactional),
      subject: "Your Garry's List account has been merged"
    )
  end

  def response(user_email)
    @user_email = user_email
    @magic_link_urls = user_email.user ? build_magic_link_urls(user_email.user) : {}
    admin = user_email.edited_by

    # Safety net: resolve any remaining {{signoff}} placeholder
    @body = UserEmail.resolve_signoff_in(user_email.body, admin&.name || "Garry")
    raise ArgumentError, "user_email.body is blank" if @body.blank?

    # Build quoted original for Gmail-style reply threading
    @reply = user_email.in_response_to_reply
    @quoted_html = quoted_reply_html(@reply)
    @quoted_text = quote_original(@reply)

    # Recipient: admin-edited final_to, or derive from user/reply
    default_recipient = [user_email.user&.email_address ||
                          user_email.in_response_to_reply&.from_email].compact
    recipient = user_email.final_to.presence || default_recipient

    cc_list = user_email.final_cc.presence
    bcc_list = user_email.final_bcc.presence

    # Build threading headers for correct Gmail conversation grouping
    headers = {}
    thread_root = UserEmail.find_by(id: user_email.conversation_id)
    inbound_reply = user_email.in_response_to_reply

    # Threading: prefer thread_root, fall back to inbound reply message_id
    if thread_root&.sent_message_id.present?
      headers["In-Reply-To"] = thread_root.sent_message_id
      headers["References"] = thread_root.sent_message_id
    elsif inbound_reply&.message_id.present?
      headers["In-Reply-To"] = inbound_reply.message_id
      headers["References"] = inbound_reply.message_id
    end

    subj = user_email.final_subject.presence ||
           "Re: #{thread_root&.subject || inbound_reply&.subject || user_email.subject}"

    from_addr = admin_from_address(admin, category: :transactional)

    mail(
      to: recipient,
      cc: cc_list,
      bcc: bcc_list,
      from: from_addr,
      reply_to: (thread_root || user_email).reply_to_address,
      subject: subj,
      **headers
    ) do |format|
      format.html
      format.text
    end
  end
end
