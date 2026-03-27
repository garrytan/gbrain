class Admin::DigestsController < Admin::BaseController
  before_action :set_digest_run, only: [:show, :generation_status, :send_queued, :regenerate, :retry_failed, :approve_all, :archive, :restore]

  def index
    @filter = params[:filter] || "active"
    scope = @filter == "archived" ? DigestRun.deleted : DigestRun.not_deleted
    @pagy, @digest_runs = pagy(scope.recent, limit: 20)

    # Compute smart defaults for the generate dialog
    @default_period_end = Time.current
    @default_frequency = "daily"
    @default_period_start = DigestGenerationService.default_period_start(@default_period_end, frequency: @default_frequency)

    # Approximate audience counts for the generate dialog
    @audience_counts = compute_audience_counts
  end

  def show
    @embeddable_posts = Post.published.order(published_at: :desc).limit(30).map do |p|
      { id: p.id, title: p.title, url: post_url(p) }
    end
    @embeddable_media = Post.published.order(published_at: :desc).limit(30)
      .filter_map(&:featured_content_media)
      .map { |m| { id: m.id, alt: m.visual_description, url: m.email_url } }
  end

  def create
    frequency = params[:frequency] || "daily"
    audience = params[:audience] || "active"
    special_instructions = params[:special_instructions]

    # Parse optional period overrides
    period_start = params[:period_start].present? ? Time.zone.parse(params[:period_start]) : nil
    period_end = params[:period_end].present? ? Time.zone.parse(params[:period_end]) : nil

    limit = params[:limit].present? ? params[:limit].to_i : nil

    run = DigestGenerationService.new.generate!(
      frequency,
      "manual",
      audience: audience,
      special_instructions: special_instructions,
      period_start: period_start,
      period_end: period_end,
      limit: limit,
      writing_voice_id: params[:writing_voice_id].presence&.to_i
    )

    respond_to do |format|
      format.json { render json: { id: run.id, status: run.status, total_count: run.total_count } }
      format.html { redirect_to admin_digest_path(run), notice: "Digest generation started" }
    end
  end

  def generation_status
    @digest_run.sweep_stale_generating_emails!

    # Cumulative swept count (not per-poll) so the client can set directly
    # without accumulation — prevents double-counting on retried polls.
    # Matches both inline sweep ("auto-recovered by polling sweep") and
    # cron safety net ("auto-recovered") error messages.
    # Filter in Ruby to avoid leading-wildcard LIKE on the hot polling path.
    total_swept = if @digest_run.generation_started_at
      @digest_run.user_emails
        .where(status: "failed")
        .where("updated_at >= ?", @digest_run.generation_started_at)
        .select { |e| e.error_message&.include?("auto-recovered") }.size
    else
      0
    end

    render json: {
      status: @digest_run.status,
      total_count: @digest_run.total_count,
      generated_count: @digest_run.generated_count,
      skipped_count: @digest_run.skipped_count,
      failed_count: @digest_run.failed_count,
      approved_count: @digest_run.approved_count,
      sent_count: @digest_run.sent_count,
      progress: @digest_run.generation_progress,
      complete: @digest_run.generation_complete?,
      generation_started_at: @digest_run.generation_started_at&.iso8601,
      last_email_completed_at: @digest_run.user_emails
        .where(status: %w[generated skipped failed])
        .maximum(:updated_at)&.iso8601,
      swept_count: total_swept
    }
  end

  def send_queued
    unless @digest_run.status == "ready_for_review"
      return render json: { error: "Run is not ready to send (status: #{@digest_run.status})" }, status: :unprocessable_entity
    end

    @digest_run.mark_sending!
    DigestSendJob.perform_later(@digest_run.id)

    respond_to do |format|
      format.json { render json: { status: "sending", sent_count: @digest_run.sent_count } }
      format.html { redirect_to admin_digest_path(@digest_run), notice: "Sending queued emails" }
    end
  rescue => e
    @digest_run.update_column(:status, "ready_for_review") if @digest_run.status == "sending"
    raise
  end

  def retry_failed
    failed = @digest_run.digest_emails.where(status: "failed")
    results = ResendBatchSender.retry_failed!(failed,
      mailer_method: ->(email) { DigestMailer.digest(email) },
      on_sent: ->(email) {
        email.user.update_columns(last_digest_sent_at: Time.current)
        DigestRun.increment_counter(:sent_count, email.digest_run_id)
      }
    )
    render json: results
  end

  def approve_all
    emails = @digest_run.digest_emails.where(status: "generated")
    count = emails.count
    emails.update_all(status: "approved", approved_at: Time.current)
    @digest_run.update!(approved_count: @digest_run.digest_emails.where(status: "approved").count)
    render json: { approved: count, total_approved: @digest_run.reload.approved_count }
  end

  def regenerate
    special_instructions = params[:special_instructions]
    scope = params[:scope] || "pending"
    additional_count = params[:additional_count].to_i

    # Add new users BEFORE selecting emails
    if scope == "all"
      service = DigestGenerationService.new
      new_users = service.additional_eligible_users(@digest_run)
      DigestGenerationService.add_users_to_run!(@digest_run, users: new_users, queue_jobs: false) if new_users.any?
    elsif scope == "generated_plus_n" && additional_count > 0
      service = DigestGenerationService.new
      new_users = service.additional_eligible_users(@digest_run, count: additional_count)
      DigestGenerationService.add_users_to_run!(@digest_run, users: new_users) unless new_users.empty?
    end

    emails = case scope
    when "all"
      @digest_run.digest_emails
    when "generated"
      # Includes failed — if you generated and it failed, you want it retried (Arch-2B)
      @digest_run.digest_emails.where(status: %w[generated approved skipped failed])
    when "generated_plus_n"
      @digest_run.digest_emails.where(status: %w[generated approved skipped failed])
    when "failed"
      @digest_run.digest_emails.where(status: "failed")
    else # "pending" (legacy default)
      @digest_run.digest_emails.where(status: %w[pending generated])
    end

    # Capture IDs before update_all clears the status filter match (CQ-1B)
    email_ids = emails.pluck(:id)

    UserEmail.where(id: email_ids).update_all(
      status: "pending", generated_subject: nil, generated_body: nil,
      final_subject: nil, final_body: nil, diff: nil,
      error_message: nil, personal_references: {}, post_data: {}
    )
    @digest_run.update!(special_instructions: special_instructions) if special_instructions.present?

    UserEmail.where(id: email_ids).find_each do |email|
      UserEmailGenerationJob.perform_later(email.id)
    end

    @digest_run.update!(
      status: "generating",
      generated_count: @digest_run.digest_emails.where(status: %w[generated approved sent]).count,
      failed_count: @digest_run.digest_emails.where(status: "failed").count,
      error_message: nil,
      generation_started_at: Time.current
    )

    respond_to do |format|
      format.json { render json: { status: "generating", regenerating: email_ids.size, total_count: @digest_run.reload.total_count } }
      format.html { redirect_to admin_digest_path(@digest_run), notice: "Regenerating #{email_ids.size} emails" }
    end
  end

  def archive
    @digest_run.soft_delete!
    redirect_back fallback_location: admin_digests_path, notice: "Digest archived"
  end

  def restore
    @digest_run.restore!
    redirect_back fallback_location: admin_digests_path(filter: "archived"), notice: "Digest restored"
  end

  private

  def set_digest_run
    @digest_run = DigestRun.find(params[:id])
  end

  # Approximate counts for the generate dialog audience dropdown.
  # Skips bounced-email and frequency filtering for speed — uses "~" prefix in UI.
  def compute_audience_counts
    base = User.real.where.not(email_address: [nil, ""])
    {
      active: base.joins(:membership).where.not(memberships: { status: "rejected" }).count,
      all: base.count
    }
  end
end
