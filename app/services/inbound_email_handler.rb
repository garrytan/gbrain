# Dispatches inbound emails after UserReply creation.
#
#   INBOUND DISPATCH
#
#   blocked?       → :skipped  (auto-skip to inbox)
#   apply_inbound? → :apply_inbound (rejected → skipped inside handler)
#   rejected?      → :dropped
#   known user     → :ai_response  (any membership status, cold or reply)
#   unknown        → :cold_reply   (no user record)
#
#   When has_attachments is true, chains through ProcessEmailAttachmentsJob
#   first (download → S3 → OCR) before AI response generation.
#
class InboundEmailHandler
  include Rails.application.routes.url_helpers
  include UserEmailHelper

  def initialize(reply, has_attachments: false)
    @reply = reply
    @user = reply.user
    @has_attachments = has_attachments
  end

  def handle!
    if @user&.blocked?
      @reply.update!(inbox_status: "skipped")
      return :skipped
    end

    # For apply@ inbound: link to outreach conversation, auto-unskip
    if apply_inbound?
      handle_apply_inbound!
      return :apply_inbound
    end

    return :dropped if @user&.membership&.rejected?

    if should_ai_generate?
      if @has_attachments
        # Chain: attachments first → then AI response
        ProcessEmailAttachmentsJob.perform_later(@reply.id)
      else
        ProcessUserReplyJob.perform_later(@reply.id)
      end
      :ai_response
    else
      create_cold_reply_draft
      :cold_reply
    end
  end

  private

  def apply_inbound?
    Array(@reply.to_addresses).any? { |addr| addr.to_s.match?(/\bapply@reply\.garryslist\.org\b/i) }
  end

  def handle_apply_inbound!
    membership = @user&.membership

    # Don't re-trigger pipeline for rejected or blocked applicants
    if membership&.rejected? || membership&.blocked?
      @reply.update!(inbox_status: "skipped")
      Rails.logger.info("[InboundEmailHandler] apply@ from #{membership.status} applicant #{@reply.from_email}, dropping")
      return
    end

    if membership
      # Link to existing outreach conversation or create one
      if membership.outreach_conversation_id.present?
        @reply.update!(conversation_id: membership.outreach_conversation_id)
      else
        # First apply@ inbound — reply becomes the conversation root.
        # Self-referential conversation_id (@reply.id = conversation_id) because
        # there's no prior outbound email to reference as thread root. All future
        # emails/replies in this conversation will share this conversation_id.
        @reply.update!(conversation_id: @reply.id) if @reply.conversation_id.blank?
        membership.update!(outreach_conversation_id: @reply.conversation_id || @reply.id)
        @reply.reload # pick up conversation_id if set via callback
      end

      # Auto-unskip: applicant proactively emailing in is a strong signal
      membership.update!(skipped_at: nil) if membership.skipped_at.present?

      # Queue processing (routes through outreach branch in ProcessUserReplyJob)
      ProcessUserReplyJob.perform_later(@reply.id)
    elsif @user
      # User exists but no membership — standard processing
      ProcessUserReplyJob.perform_later(@reply.id)
    else
      # Unknown sender to apply@ — create cold reply draft
      create_cold_reply_draft
    end

    Rails.logger.info("[InboundEmailHandler] apply@ inbound from #{@reply.from_email}: user=#{@user&.id}, membership=#{membership&.id}")
  end

  def should_ai_generate?
    @user.present?
  end

  def create_cold_reply_draft
    body = build_cold_reply_body
    subject = @reply.subject

    # Create email without conversation_id — after_create callback self-assigns.
    # Then link the reply to the same conversation.
    email = UserEmail.create!(
      user: @user, # nil for unknown senders
      email_type: "response",
      status: "generated",
      in_response_to_reply: @reply,
      generated_body: body,
      generated_subject: subject,
      generated_at: Time.current
    )

    # Group reply and draft into the same conversation
    @reply.update!(conversation_id: email.conversation_id, inbox_status: "needs_review")
  end

  def build_cold_reply_body
    quoted = quote_original(@reply)

    if @user
      cta_url = magic_link_url_for_user
      name = @user.first_name.presence || @user.name&.split&.first || "there"

      if @user.membership&.status == "expired"
        <<~BODY
          Hey #{name} — thanks for reaching out! Looks like your membership has expired.

          Renew here: #{cta_url}

          -Garry

          #{quoted}
        BODY
      else
        <<~BODY
          Hey #{name} — thanks for reaching out!

          Continue your application here: #{cta_url}

          -Garry

          #{quoted}
        BODY
      end
    else
      cta_url = apply_url_with_email(@reply.from_email)
      <<~BODY
        Hey — thanks for reaching out! Garry's List is a members-only community for Bay Area civic engagement.

        To get started, apply here: #{cta_url}

        -Garry

        #{quoted}
      BODY
    end
  end

  def magic_link_url_for_user
    token = @user.generate_token_for(:magic_link)
    magic_link_token_url(token: token, host: default_url_host)
  end

  def apply_url_with_email(email)
    apply_url(email: email, host: default_url_host)
  end

  def default_url_host
    AppConstants.site_host || "garryslist.org"
  end
end
