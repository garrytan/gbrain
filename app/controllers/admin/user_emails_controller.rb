class Admin::UserEmailsController < Admin::BaseController
  before_action :set_digest_run
  before_action :set_digest_email, only: [:update, :approve, :skip, :unskip, :send_single, :reset, :regenerate, :simulate_reply]
  before_action :set_digest_email_with_context, only: [:show]

  # GET /admin/digests/:digest_id/emails.json
  # Lightweight summary for left pane with server-side filtering/search
  #
  # Params:
  #   filter: to_review | skipped | sent | all (default: all)
  #   q:      search by user name or email (ILIKE)
  def index
    base = @digest_run.digest_emails.includes(:user)

    # Counts from full set (one GROUP BY query)
    status_counts = base.group(:status).count
    counts = {
      to_review: %w[pending generating generated approved sending].sum { |s| status_counts[s] || 0 },
      skipped: status_counts["skipped"] || 0,
      sent: status_counts["sent"] || 0,
      all: status_counts.values.sum
    }

    # Filter by tab
    scope = case params[:filter]
    when "to_review"
      base.where(status: %w[pending generating generated approved sending])
    when "skipped"
      base.where(status: "skipped")
    when "sent"
      base.where(status: "sent")
    else
      base
    end

    # Search by user name or email
    if params[:q].present?
      q = "%#{ActiveRecord::Base.sanitize_sql_like(params[:q])}%"
      scope = scope.joins(:user).where("users.name ILIKE ? OR users.email_address ILIKE ?", q, q)
    end

    items = scope.order(:id).map { |e|
      {
        id: e.id,
        user_id: e.user_id,
        user_name: e.user.display_name,
        user_email: e.user.email_address,
        status: e.status,
        subject: e.subject
      }
    }

    render json: { items: items, counts: counts }
  end

  # GET /admin/digests/:digest_id/emails/:id.json
  # Full detail for selected email
  def show
    user = @digest_email.user
    screening = user.applicant_screening

    # Load delivery events for sent emails (1 query, no N+1)
    delivery_events = if @digest_email.sent_message_id.present?
      EmailEvent.where(resend_email_id: @digest_email.sent_message_id)
        .order(:created_at)
        .map { |e| { event_type: e.event_type, at: e.created_at.iso8601 } }
    else
      []
    end

    render json: {
      id: @digest_email.id,
      user_id: @digest_email.user_id,
      user_name: user.display_name,
      user_email: user.email_address,
      status: @digest_email.status,
      generated_subject: @digest_email.generated_subject,
      generated_body: @digest_email.generated_body,
      final_subject: @digest_email.final_subject,
      final_body: @digest_email.final_body,
      subject: @digest_email.subject,
      body: @digest_email.body,
      edited: @digest_email.edited?,
      diff: @digest_email.diff,
      user_context: @digest_email.user_context,
      post_data: @digest_email.post_data,
      personal_references: @digest_email.personal_references,
      membership_status: @digest_email.membership_status,
      affinity_score: screening&.affinity_score,
      admin_rating: user.admin_rating != User::DEFAULT_ADMIN_RATING ? user.admin_rating : nil,
      admin_summary: screening&.admin_summary,
      social_connections: user.social_connections.map { |sc|
        { provider: sc.provider, username: sc.username, profile_url: sc.profile_url, verified: sc.verified_at.present? }
      },
      memories: user.memories.active.high_confidence.order(created_at: :desc).limit(5).map { |m|
        { category: m.category, content: m.content }
      },
      location: user.membership&.location,
      applied_at: user.membership&.applied_at&.iso8601,
      approved_at: user.membership&.approved_at&.iso8601,
      lifetime: user.membership&.lifetime?,
      recommendation: screening&.recommendation,
      affinity_reasoning: screening&.affinity_reasoning,
      flags: screening&.flags,
      essays: user.membership ? {
        why_join: user.membership.why_join,
        civic_issues: user.membership.civic_issues,
        most_broken: user.membership.most_broken,
        influential_leader: user.membership.influential_leader,
        grew_up: user.membership.grew_up,
        civic_anger_story: user.membership.civic_anger_story
      } : nil,
      llm_prompt: @digest_email.llm_prompt,
      llm_response: @digest_email.llm_response,
      llm_model: @digest_email.llm_model,
      input_tokens: @digest_email.input_tokens,
      output_tokens: @digest_email.output_tokens,
      llm_duration_ms: @digest_email.llm_duration_ms,
      error_message: @digest_email.error_message,
      generated_at: @digest_email.generated_at,
      approved_at: @digest_email.approved_at,
      sent_at: @digest_email.sent_at,
      delivery_events: delivery_events
    }
  end

  # PATCH /admin/digests/:digest_id/emails/:id.json
  # Edit subject/body
  def update
    if params[:final_subject].present? || params[:final_body].present?
      @digest_email.update!(
        final_subject: params[:final_subject],
        final_body: params[:final_body]
      )
      @digest_email.compute_diff!
    end

    render json: { id: @digest_email.id, status: @digest_email.status, edited: @digest_email.edited? }
  end

  # POST /admin/digests/:digest_id/emails/:id/approve.json
  def approve
    if params[:final_subject].present? || params[:final_body].present?
      @digest_email.update!(
        final_subject: params[:final_subject],
        final_body: params[:final_body]
      )
      @digest_email.compute_diff!
    end

    @digest_email.update!(status: "approved", approved_at: Time.current)
    DigestRun.increment_counter(:approved_count, @digest_run.id)

    render json: { id: @digest_email.id, status: "approved" }
  end

  # POST /admin/digests/:digest_id/emails/:id/skip.json
  def skip
    was_approved = @digest_email.status == "approved"
    @digest_email.update!(status: "skipped")
    DigestRun.decrement_counter(:approved_count, @digest_run.id) if was_approved

    render json: { id: @digest_email.id, status: "skipped" }
  end

  # POST /admin/digests/:digest_id/emails/:id/unskip.json
  def unskip
    @digest_email.update!(status: "generated")

    render json: { id: @digest_email.id, status: "generated" }
  end

  # POST /admin/digests/:digest_id/emails/:id/send_single.json
  def send_single
    if params[:final_subject].present? || params[:final_body].present?
      @digest_email.update!(
        final_subject: params[:final_subject],
        final_body: params[:final_body]
      )
      @digest_email.compute_diff!
    end

    @digest_email.update!(status: "sending", approved_at: Time.current)
    DigestSendService.new.send_single!(@digest_email)

    render json: { id: @digest_email.id, status: "sending" }
  end

  # POST /admin/digests/:digest_id/emails/:id/regenerate.json
  def regenerate
    was_approved = @digest_email.status == "approved"
    @digest_email.update!(
      status: "pending",
      generated_subject: nil,
      generated_body: nil,
      final_subject: nil,
      final_body: nil,
      diff: nil,
      error_message: nil
    )
    DigestRun.decrement_counter(:approved_count, @digest_run.id) if was_approved
    UserEmailGenerationJob.perform_later(@digest_email.id)

    render json: { id: @digest_email.id, status: "pending" }
  end

  # POST /admin/digests/:digest_id/emails/:id/simulate_reply.json
  # Dev-only: simulate a user replying to this digest email
  def simulate_reply
    unless Rails.env.local?
      render json: { error: "Only available in development" }, status: :forbidden
      return
    end

    body = params[:body].presence || "Thanks Garry, this is a simulated reply for testing."
    user = @digest_email.user

    reply = UserReply.create!(
      user_email: @digest_email,
      user: user,
      raw_body: body,
      extracted_body: body,
      from_email: user.email_address,
      subject: "Re: #{@digest_email.subject}",
      message_id: "<sim-#{SecureRandom.hex(8)}@dev.garryslist.org>",
      in_reply_to: "<digest-#{@digest_email.id}@#{AppConstants.reply_domain}>",
      processing_status: "pending",
      received_at: Time.current
    )

    ProcessUserReplyJob.perform_later(reply.id)

    render json: { id: reply.id, digest_email_id: @digest_email.id, status: "created" }
  end

  # POST /admin/digests/:digest_id/emails/:id/reset.json
  def reset
    @digest_email.update!(final_subject: nil, final_body: nil, diff: nil)

    render json: { id: @digest_email.id, status: @digest_email.status, edited: false }
  end

  private

  def set_digest_run
    @digest_run = DigestRun.find(params[:digest_id])
  end

  def set_digest_email
    @digest_email = @digest_run.digest_emails.find(params[:id])
  end

  def set_digest_email_with_context
    @digest_email = @digest_run.digest_emails
      .includes(user: [:applicant_screening, :social_connections, :memories])
      .find(params[:id])
  end
end
