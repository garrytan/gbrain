class Admin::InboxController < Admin::BaseController
  def index
    @replies = UserReply.where(inbox_status: "needs_review")
      .includes(user_email: :user, user: [:applicant_screening, :social_connections, :memories])
      .order(created_at: :desc)
      .limit(50)

    respond_to do |format|
      format.html
      format.json { render json: serialize_replies(@replies) }
    end
  end

  def show
    @user = User.find(params[:id])
    @emails = @user.user_emails.order(created_at: :desc).limit(20)
    @replies = @user.user_replies.order(created_at: :desc).limit(20)
    @thread = (@emails + @replies).sort_by(&:created_at)
  end

  def rewrites
    @rewrites = UserEmail.where(email_type: "response")
      .where.not(final_body: nil)
      .includes(:user, :in_response_to_reply)
      .order(updated_at: :desc)
      .limit(50)
  end

  private

  def serialize_replies(replies)
    replies.map do |reply|
      user = reply.user
      screening = user.applicant_screening
      response = reply.response_email

      {
        id: reply.id,
        user_id: user.id,
        user_name: user.name || user.email_address,
        user_email: user.email_address,
        subject: reply.subject,
        body: reply.extracted_body || reply.raw_body,
        received_at: reply.received_at&.iso8601,
        inbox_status: reply.inbox_status,
        affinity_score: screening&.affinity_score,
        admin_summary: screening&.admin_summary,
        social_connections: user.social_connections.map { |sc|
          { provider: sc.provider, username: sc.username, profile_url: sc.profile_url }
        },
        memories: user.memories.active.where(confidence: "high").order(created_at: :desc).limit(5).map { |m|
          { category: m.category, content: m.content }
        },
        membership_status: user.membership&.status,
        response: response ? {
          id: response.id,
          body: response.body,
          generated_body: response.generated_body,
          final_body: response.final_body,
          status: response.status
        } : nil
      }
    end
  end
end
