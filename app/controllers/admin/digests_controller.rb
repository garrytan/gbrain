class Admin::DigestsController < Admin::BaseController
  before_action :set_digest_run, only: [:show, :generation_status, :send_queued, :regenerate, :retry_failed, :approve_all, :archive, :restore, :toggle_pause, :force_ready]

  def index
    redirect_to admin_email_runs_path(type: "digest"), status: :moved_permanently
  end

  # 5-min cache on the "most recent 30 published posts" data the React
  # reviewer uses for its embed-post picker. Recomputing these per page-load
  # was ~1.7s on staging (the post_url helper + email_url on each featured
  # ContentMedia generate signed CloudFront URLs and walk variant/blob
  # chains — N+1 on top of N+1 that AR `includes` can't preload). The data
  # changes when a post is published, which is fine to lag by a few
  # minutes in the embed picker — admins picking an embed don't need
  # second-fresh recency.
  EMBEDDABLES_CACHE_TTL = 5.minutes
  EMBEDDABLES_CACHE_KEY = "digest_reviewer/embeddables/v1".freeze

  def show
    @embeddable_posts, @embeddable_media = Rails.cache.fetch(EMBEDDABLES_CACHE_KEY, expires_in: EMBEDDABLES_CACHE_TTL) do
      recent_posts = Post.published.includes(:featured_content_media)
        .order(published_at: :desc).limit(30)
      posts = recent_posts.map { |p| { id: p.id, title: p.title, url: post_url(p) } }
      media = recent_posts.filter_map(&:featured_content_media)
        .map { |m| { id: m.id, alt: m.visual_description, url: m.email_url } }
      [posts, media]
    end
  end

  def create
    # Default matches the UI (which now offers Weekly only). Daily is still
    # supported on the backend (cron, model enum) but the admin form no longer
    # produces it, so the server default tracks the form.
    frequency = params[:frequency].presence || "weekly"
    special_instructions = params[:special_instructions]

    # Parse optional period overrides
    period_start = params[:period_start].present? ? Time.zone.parse(params[:period_start]) : nil
    period_end = params[:period_end].present? ? Time.zone.parse(params[:period_end]) : nil

    limit = params[:limit].present? ? params[:limit].to_i : nil

    # Claim synchronously (cheap: just create the DigestRun in `generating`),
    # then defer EVERYTHING else (post catalog build + subscriber resolve +
    # bulk insert + fan-out) to the job. The catalog was ~900ms on staging
    # in the request; now it runs off-thread. The reviewer polls
    # generation_status while the job does its work.
    run = DigestGenerationService.new.claim!(
      frequency,
      "manual",
      audience: "all",
      special_instructions: special_instructions,
      period_start: period_start,
      period_end: period_end,
      writing_voice_id: params[:writing_voice_id].presence&.to_i
    )
    DigestRunGenerationJob.perform_later(run.id, limit, Current.newsroom&.slug)

    respond_to do |format|
      format.json { render json: { id: run.id, status: run.status, total_count: run.total_count } }
      format.html { redirect_to admin_digest_path(run), notice: "Digest generation started" }
    end
  end

  def generation_status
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
      paused: @digest_run.status == "paused"
    }
  end

  def send_queued
    unless @digest_run.claim_for_sending!
      return render json: { error: "Run is not ready to send (status: #{@digest_run.reload.status})" }, status: :unprocessable_entity
    end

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

  def toggle_pause
    if @digest_run.status == "paused"
      @digest_run.resume!
      render json: { status: "generating", paused: false }
    elsif @digest_run.status == "generating"
      @digest_run.pause!
      render json: { status: "paused", paused: true }
    else
      render json: { error: "Cannot pause/resume a run in #{@digest_run.status} status" }, status: :unprocessable_entity
    end
  end

  def force_ready
    unless @digest_run.force_ready_for_review!
      return render json: { error: "Run is not in generating/paused status (status: #{@digest_run.status})" }, status: :unprocessable_entity
    end

    stranded = @digest_run.user_emails.where(status: %w[pending generating]).count
    render json: {
      status: @digest_run.status,
      stranded_count: stranded,
      generated_count: @digest_run.generated_count,
      total_count: @digest_run.total_count
    }
  end

  def archive
    @digest_run.soft_delete!
    redirect_back fallback_location: admin_email_runs_path(type: "digest"), notice: "Digest archived"
  end

  def restore
    @digest_run.restore!
    redirect_back fallback_location: admin_email_runs_path(type: "digest", filter: "archived"), notice: "Digest restored"
  end

  private

  def set_digest_run
    @digest_run = DigestRun.find(params[:id])
  end
end
