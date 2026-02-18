# Dispatches inbound emails after UserReply creation.
#
#   INBOUND DISPATCH
#
#   blocked?       → :dropped
#   rejected?      → :dropped
#   replying to    → :ai_response  (always AI when replying to our email)
#     our email?
#   member?        → :ai_response  (applied/approved/active)
#   known user     → :cold_reply   (draft/expired/no membership, cold inbound)
#   unknown        → :cold_reply   (no user record)
#
class InboundEmailHandler
  include Rails.application.routes.url_helpers

  def initialize(reply)
    @reply = reply
    @user = reply.user
  end

  def handle!
    return :dropped if @user&.blocked?
    return :dropped if @user&.membership&.rejected?

    if should_ai_generate?
      ProcessUserReplyJob.perform_later(@reply.id)
      :ai_response
    else
      create_cold_reply_draft
      :cold_reply
    end
  end

  private

  def should_ai_generate?
    return false unless @user
    # Replying to an email we sent → always AI, regardless of membership
    return true if @reply.user_email.present?
    # Active/applied/approved membership → AI
    member_status?
  end

  def member_status?
    %w[applied approved active].include?(@user.membership&.status)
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

  def quote_original(reply)
    date = reply.received_at&.strftime("%b %d, %Y at %l:%M %p") || "recently"
    body = reply.extracted_body || reply.raw_body || ""
    quoted_lines = body.lines.map { |line| "> #{line}" }.join
    "On #{date}, #{reply.from_email} wrote:\n#{quoted_lines}"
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
