class Admin::EventEmailRunsController < Admin::BaseController
  before_action :set_event
  before_action :set_run, only: [:show, :generation_status, :send_queued, :retry_failed, :approve_all, :regenerate, :archive, :restore]

  def index
    @filter = params[:filter] || "active"
    scope = @filter == "archived" ? @event.event_email_runs.deleted : @event.event_email_runs.not_deleted
    @runs = scope.recent
  end

  def show
  end

  def create
    email_type = params[:email_type]
    special_instructions = params[:special_instructions]
    limit = params[:limit].present? ? params[:limit].to_i : nil

    run = EventEmailGenerationService.new.generate!(
      @event,
      email_type: email_type,
      special_instructions: special_instructions,
      triggered_by: "manual",
      limit: limit
    )

    respond_to do |format|
      format.json { render json: { id: run.id, status: run.status, total_count: run.total_count } }
      format.html { redirect_to admin_event_email_run_path(@event, run), notice: "Email generation started for #{run.total_count} users" }
    end
  rescue => e
    Rails.logger.error("[EventEmailRunsController] generate! failed: #{e.class}: #{e.message}")
    respond_to do |format|
      format.json { render json: { error: e.message }, status: :unprocessable_entity }
      format.html { redirect_to admin_event_email_runs_path(@event), alert: "Generation failed: #{e.message}" }
    end
  end

  def generation_status
    failed_count = @run.user_emails.where(status: "failed").count
    render json: {
      status: @run.status,
      total_count: @run.total_count,
      generated_count: @run.generated_count,
      skipped_count: @run.skipped_count,
      approved_count: @run.approved_count,
      sent_count: @run.sent_count,
      failed_count: failed_count,
      progress: @run.generation_progress,
      complete: @run.generation_complete?
    }
  end

  def send_queued
    EventEmailRunSendJob.perform_later(@run.id)

    respond_to do |format|
      format.json { render json: { status: "sending", sent_count: @run.sent_count } }
      format.html { redirect_to admin_event_email_run_path(@event, @run), notice: "Sending queued emails" }
    end
  end

  def retry_failed
    failed = @run.user_emails.where(status: "failed")
    results = ResendBatchSender.retry_failed!(failed,
      mailer_method: ->(email) { EventMailer.ai_event_email(email) },
      on_sent: ->(email) {
        EventEmailRun.increment_counter(:sent_count, email.event_email_run_id)
      }
    )
    render json: results
  end

  def approve_all
    emails = @run.user_emails.where(status: "generated")
    count = emails.count
    emails.update_all(status: "approved", approved_at: Time.current)
    @run.update!(approved_count: @run.user_emails.where(status: "approved").count)
    render json: { approved: count, total_approved: @run.reload.approved_count }
  end

  def regenerate
    special_instructions = params[:special_instructions]

    emails = @run.user_emails
    email_ids = emails.pluck(:id)

    UserEmail.where(id: email_ids).update_all(
      status: "pending", generated_subject: nil, generated_body: nil,
      final_subject: nil, final_body: nil, diff: nil,
      error_message: nil, personal_references: {}
    )
    @run.update!(special_instructions: special_instructions) if special_instructions.present?

    @run.update!(
      status: "generating",
      generated_count: 0,
      generation_started_at: Time.current
    )

    UserEmail.where(id: email_ids).find_each do |email|
      EventEmailGenerationJob.perform_later(email.id)
    end

    respond_to do |format|
      format.json { render json: { status: "generating", regenerating: email_ids.size, total_count: @run.total_count } }
      format.html { redirect_to admin_event_email_run_path(@event, @run), notice: "Regenerating #{email_ids.size} emails" }
    end
  end

  def archive
    @run.soft_delete!
    redirect_back fallback_location: admin_event_email_runs_path(@event), notice: "Run archived"
  end

  def restore
    @run.restore!
    redirect_back fallback_location: admin_event_email_runs_path(@event, filter: "archived"), notice: "Run restored"
  end

  private

  def set_event
    @event = Event.find(params[:event_id])
  end

  def set_run
    @run = @event.event_email_runs.find(params[:id])
  end
end
