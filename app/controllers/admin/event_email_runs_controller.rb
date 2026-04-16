class Admin::EventEmailRunsController < Admin::BaseController
  class EventEmailRunError < StandardError; end
  before_action :set_event
  before_action :set_run, only: [:show, :builder, :generate, :generation_status, :send_queued, :retry_failed, :approve_all, :regenerate, :archive, :restore]

  BLOCK_BASED_EMAIL_TYPES = %w[initial_invite follow_up].freeze

  def index
    redirect_to admin_email_runs_path(type: "event_email", event_id: @event.id), status: :moved_permanently
  end

  def show
  end

  def builder
    @runnable = @run
    @generate_path = generate_admin_event_email_run_path(@event, @run)
    render "admin/event_email_runs/builder"
  end

  def generate
    run = EmailRunGenerationService.new(@run).generate!
    respond_to do |format|
      format.json { render json: { id: run.id, status: run.status, total_count: run.total_count } }
      format.html { redirect_to admin_event_email_run_path(@event, run), notice: "Generating #{run.total_count} emails" }
    end
  rescue EmailRunGenerationService::Error => e
    respond_to do |format|
      format.json { render json: { error: e.message }, status: :unprocessable_entity }
      format.html { redirect_to builder_admin_event_email_run_path(@event, @run), alert: e.message }
    end
  end

  def create
    email_type = params[:email_type]
    special_instructions = params[:special_instructions]
    limit = params[:limit].present? ? params[:limit].to_i : nil
    static_subject = params[:static_subject].presence
    static_body = params[:static_body].presence

    audience = params[:audience] || "all"
    unless EventEmailRun::AUDIENCES.include?(audience)
      raise Admin::EventEmailRunsController::EventEmailRunError, "Invalid audience: #{audience}"
    end

    # Gate invite-style emails behind confirmed time + venue address (waitlist_invite exempt — pre-logistics hype)
    invite_types = %w[initial_invite follow_up you_should_meet]
    if invite_types.include?(email_type) && !@event.ready_for_invite_emails?
      missing = []
      missing << "a confirmed time" unless @event.has_confirmed_time?
      missing << "a confirmed venue address" unless @event.has_confirmed_location?
      raise Admin::EventEmailRunsController::EventEmailRunError, "Cannot send #{email_type.titleize} emails without #{missing.join(' and ')}. Update the event details first."
    end

    if email_type == "static_content"
      raise Admin::EventEmailRunsController::EventEmailRunError, "Subject is required for Static Content." if static_subject.blank?
      raise Admin::EventEmailRunsController::EventEmailRunError, "Body is required for Static Content." if static_body.blank?
    end

    if BLOCK_BASED_EMAIL_TYPES.include?(email_type)
      # Block-based flow: create a draft run with seeded blocks, send the
      # admin to the builder. They edit blocks then click Generate to kick
      # off per-recipient AI generation.
      run = EventEmailRun.new(
        event: @event,
        email_type: email_type,
        audience: audience,
        status: "pending",
        total_count: 0,
        special_instructions: special_instructions,
        triggered_by: "manual"
      )
      run.blocks = run.default_blocks_for(@event)
      # Allow the seeded ai block to inherit any provided special instructions.
      if special_instructions.present?
        ai_block = run.blocks.find { |b| b["type"] == "ai" }
        ai_block["instructions"] = special_instructions if ai_block
      end
      run.save!

      respond_to do |format|
        format.json { render json: { id: run.id, status: run.status, total_count: run.total_count } }
        format.html { redirect_to builder_admin_event_email_run_path(@event, run), notice: "Draft created. Edit blocks below, then click Generate." }
      end
    else
      run = EventEmailGenerationService.new.generate!(
        @event,
        email_type: email_type,
        audience: audience,
        special_instructions: special_instructions,
        static_subject: static_subject,
        static_body: static_body,
        triggered_by: "manual",
        limit: limit
      )

      respond_to do |format|
        format.json { render json: { id: run.id, status: run.status, total_count: run.total_count } }
        format.html { redirect_to admin_event_email_run_path(@event, run), notice: "Email generation started for #{run.total_count} users" }
      end
    end
  rescue => e
    Rails.logger.error("[EventEmailRunsController] generate! failed: #{e.class}: #{e.message}")
    respond_to do |format|
      format.json { render json: { error: e.message }, status: :unprocessable_entity }
      format.html { redirect_to admin_email_runs_path(type: "event_email", event_id: @event.id), alert: "Generation failed: #{e.message}" }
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
    unless @run.claim_for_sending!
      return render json: { error: "Run is not ready to send (status: #{@run.reload.status})" }, status: :unprocessable_entity
    end

    EventEmailRunSendJob.perform_later(@run.id)

    respond_to do |format|
      format.json { render json: { status: "sending", sent_count: @run.sent_count } }
      format.html { redirect_to admin_event_email_run_path(@event, @run), notice: "Sending queued emails" }
    end
  rescue => e
    @run.update_column(:status, "ready_for_review") if @run.status == "sending"
    raise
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
    result = @run.approve_all!
    render json: result
  end

  def regenerate
    count = @run.regenerate!(special_instructions: params[:special_instructions])

    respond_to do |format|
      format.json { render json: { status: "generating", regenerating: count, total_count: @run.total_count } }
      format.html { redirect_to admin_event_email_run_path(@event, @run), notice: "Regenerating #{count} emails" }
    end
  end

  def archive
    @run.soft_delete!
    redirect_back fallback_location: admin_email_runs_path(type: "event_email", event_id: @event.id), notice: "Run archived"
  end

  def restore
    @run.restore!
    redirect_back fallback_location: admin_email_runs_path(type: "event_email", event_id: @event.id, filter: "archived"), notice: "Run restored"
  end

  private

  def set_event
    @event = Event.find(params[:event_id])
  end

  def set_run
    @run = @event.event_email_runs.find(params[:id])
  end
end
