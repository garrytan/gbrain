# Admin CRUD for GenericEmailRun (audience-filter-based batch email).
#
# Flow:
#   new      → audience picker form
#   create   → builds run, redirects to builder
#   builder  → renders the shared email block builder (admin/email_blocks/_builder)
#   show     → if status is pending, redirects to builder; otherwise renders show stub
class Admin::GenericEmailRunsController < Admin::BaseController
  before_action :set_run, only: [:show, :builder, :generate, :review, :generation_status, :send_queued, :retry_failed, :regenerate, :approve_all, :update_subject, :archive, :restore]

  def create
    @run = GenericEmailRun.new(create_params)
    @run.status ||= "pending"

    if @run.save
      redirect_to builder_admin_generic_email_run_path(@run), notice: "Generic email run created. Edit blocks below."
    else
      redirect_to admin_email_runs_path, alert: @run.errors.full_messages.to_sentence
    end
  end

  def show
    if @run.status == "pending"
      redirect_to builder_admin_generic_email_run_path(@run)
    else
      redirect_to review_admin_generic_email_run_path(@run)
    end
  end

  def builder
    @runnable = @run
    @generate_path = generate_admin_generic_email_run_path(@run)
    render "admin/generic_email_runs/builder"
  end

  # Claim the run synchronously (cheap: validation + atomic status flip +
  # EXISTS audience check) and hand the expensive recipient resolution +
  # insert + fan-out to EmailRunGenerationJob. The admin redirects to the
  # reviewer immediately instead of staring at a 30s+ frozen request while
  # 5k UserEmails are inserted and 5k jobs enqueued one-by-one.
  def generate
    run = EmailRunGenerationService.new(@run).claim!
    EmailRunGenerationJob.perform_later(run.id)
    respond_to do |format|
      format.json { render json: { id: run.id, status: run.status, total_count: run.total_count } }
      format.html { redirect_to admin_generic_email_run_path(run), notice: "Generating emails — preparing recipients" }
    end
  rescue EmailRunGenerationService::Error => e
    respond_to do |format|
      format.json { render json: { error: e.message }, status: :unprocessable_entity }
      format.html { redirect_to builder_admin_generic_email_run_path(@run), alert: e.message }
    end
  end

  # Inline auto-save endpoint for the Subject field on the builder. Kept
  # separate from the polymorphic email_blocks#update so the field can live
  # on the run itself (not in the blocks JSONB). Failures (status guard,
  # validation) are reflected back into the builder flash via turbo_stream
  # so the admin sees them — silent JSON-only 422s would mean the field
  # appears to save but doesn't.
  def update_subject
    unless @run.status.to_s == "pending"
      return render_subject_error("Run is no longer editable (status: #{@run.status})")
    end

    if @run.update(static_subject: params[:static_subject].to_s.strip.presence)
      respond_to do |format|
        format.turbo_stream { head :no_content }
        format.json { render json: { static_subject: @run.static_subject } }
        format.html { head :no_content }
      end
    else
      render_subject_error(@run.errors.full_messages.to_sentence)
    end
  end

  # Cap the sidebar to a recipients-window that's actually usable. 5k+ runs
  # were loading the full collection on every poll (every 3s while
  # generating), blowing past 5-second pool checkout windows under load.
  # Pagination is a follow-up; for now the cap is enough to keep the page
  # interactive while still showing a meaningful slice.
  REVIEW_LIST_LIMIT = 250

  def review
    @runnable = @run
    @total_recipients = @run.user_emails.count
    @user_emails = @run.user_emails.includes(:user).order(:id).limit(REVIEW_LIST_LIMIT)
    if params[:only] == "list"
      render "admin/generic_email_runs/review_list", layout: false
    else
      render "admin/generic_email_runs/review"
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

    GenericEmailRunSendJob.perform_later(@run.id)

    respond_to do |format|
      format.json { render json: { status: "sending", sent_count: @run.sent_count } }
      format.html { redirect_to review_admin_generic_email_run_path(@run), notice: "Sending queued emails" }
    end
  rescue => e
    @run.update_column(:status, "ready_for_review") if @run.status == "sending"
    Rails.logger.error("[GenericEmailRunsController#send_queued] #{e.class}: #{e.message}")
    raise
  end

  def retry_failed
    # Guard: only retry when the run is in a state that allows re-send. Avoids
    # racing the generation pipeline or double-sending on top of an in-flight
    # batch.
    unless @run.status.in?(%w[ready_for_review sending sent failed])
      return render json: { error: "Run not in retryable state (status: #{@run.status})" }, status: :unprocessable_entity
    end

    failed = @run.user_emails.where(status: "failed")
    results = ResendBatchSender.retry_failed!(failed,
      mailer_method: ->(email) { GenericEmailMailer.ai_generic_email(email) },
      on_sent: ->(email) {
        GenericEmailRun.increment_counter(:sent_count, email.generic_email_run_id)
      }
    )
    render json: results
  end

  def approve_all
    result = @run.approve_all!
    respond_to do |format|
      format.json { render json: result }
      format.html { redirect_to review_admin_generic_email_run_path(@run), notice: "Approved #{result[:approved]} emails" }
    end
  end

  # Block archive while a run is mid-flight. Soft-delete does not stop the
  # generation or send jobs (they don't check deleted_at), so archiving an
  # actively `generating` or `sending` run would be a false safety control:
  # emails would keep going out from a "deleted" run.
  ARCHIVE_BLOCKED_STATUSES = %w[generating sending].freeze

  def archive
    if ARCHIVE_BLOCKED_STATUSES.include?(@run.status)
      message = "Cannot archive a run that is currently #{@run.status}. Wait for it to finish or fail."
      return respond_to do |format|
        format.json { render json: { error: message }, status: :unprocessable_entity }
        format.html { redirect_back fallback_location: admin_email_runs_path(type: "generic_email"), alert: message }
      end
    end

    @run.soft_delete!
    respond_to do |format|
      format.json { render json: { status: "archived", deleted_at: @run.deleted_at } }
      format.html { redirect_back fallback_location: admin_email_runs_path(type: "generic_email"), notice: "Email run archived" }
    end
  end

  def restore
    @run.restore!
    respond_to do |format|
      format.json { render json: { status: "restored" } }
      format.html { redirect_back fallback_location: admin_email_runs_path(type: "generic_email", filter: "archived"), notice: "Email run restored" }
    end
  end

  def regenerate
    count = @run.regenerate!(special_instructions: params[:special_instructions])

    respond_to do |format|
      format.json { render json: { status: "generating", regenerating: count, total_count: @run.total_count } }
      format.html { redirect_to review_admin_generic_email_run_path(@run), notice: "Regenerating #{count} emails" }
    end
  rescue RuntimeError => e
    respond_to do |format|
      format.json { render json: { error: e.message }, status: :unprocessable_entity }
      format.html { redirect_to review_admin_generic_email_run_path(@run), alert: e.message }
    end
  end

  private

  def set_run
    @run = GenericEmailRun.find(params[:id])
  end

  # Render an inline error in the builder flash for update_subject failures.
  # The form submits via Turbo, so a JSON-only 422 would render nothing —
  # admin would see the field appear to save successfully when it didn't.
  def render_subject_error(message)
    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: turbo_stream.replace(
          "email-builder-flash",
          partial: "admin/email_blocks/flash",
          locals: { message: message, kind: "error" }
        ), status: :unprocessable_entity
      end
      format.json { render json: { error: message }, status: :unprocessable_entity }
      format.html { redirect_to builder_admin_generic_email_run_path(@run), alert: message }
    end
  end

  def create_params
    name = params.dig(:generic_email_run, :name).presence || params[:name].presence || "Untitled run"
    audience_choice = params.dig(:generic_email_run, :audience_choice).presence || params[:audience_choice].presence || "members_only"
    event_id = params.dig(:generic_email_run, :event_id).presence

    # Email type — defaults to initial_invite for back-compat. Event-typed
    # types (save_the_date / you_should_meet / waitlist_invite) require an
    # event and bypass audience_choice entirely (the resolver dispatches on
    # type — see GenericEmailRun::EVENT_TYPED_EMAIL_TYPES).
    email_type = params.dig(:generic_email_run, :email_type).presence || "initial_invite"
    unless GenericEmailRun::EMAIL_TYPES.include?(email_type)
      email_type = "initial_invite"
    end
    event_typed = GenericEmailRun::EVENT_TYPED_EMAIL_TYPES.include?(email_type)

    # Chip UI submits an explicit exclude_press toggle (default: true). The
    # sentence builder's "press is OK" chip flips it to false.
    exclude_press_param = params.dig(:generic_email_run, :exclude_press)
    exclude_press = exclude_press_param.nil? ? true : ActiveModel::Type::Boolean.new.cast(exclude_press_param)

    # For the not_rsvped audience, the cohort chip narrows Members/Non-Members.
    # Other audiences ignore this param.
    include_param = Array(params.dig(:generic_email_run, :include))
    include_cohort = include_param.map(&:to_s) & %w[member non_member]

    # For event-typed runs, audience is type-driven. Membership narrowing
    # via the cohort chip still applies where the type supports it
    # (save_the_date, waitlist_invite — see apply_membership_narrowing).
    filter = if event_typed
      cohort = include_cohort.presence || %w[member non_member]
      base = { "exclude_press" => exclude_press, "exclude_unsubscribed" => true }
      # Only narrow when the admin explicitly selected a single cohort —
      # both members + non-members is the default and means "no narrowing."
      cohort.length == 1 ? base.merge("membership_status" => cohort) : base
    else
      audience_filter_for(audience_choice, exclude_press: exclude_press, include_cohort: include_cohort)
    end

    if ActiveModel::Type::Boolean.new.cast(params.dig(:generic_email_run, :limit_enabled))
      limit = params.dig(:generic_email_run, :limit).to_i
      filter["limit"] = limit if limit.positive?
    end

    attrs = {
      name: name,
      email_type: email_type,
      audience_filter: filter,
      status: "pending"
    }
    attrs[:event_id] = event_id.to_i if event_id
    attrs
  end

  def audience_filter_for(choice, exclude_press: true, include_cohort: [])
    base = { "exclude_press" => exclude_press, "exclude_unsubscribed" => true }

    case choice
    when "all"
      base.merge("membership_status" => %w[member non_member])
    when "non_members_only"
      base.merge("membership_status" => ["non_member"])
    when "event_invite_list"
      # Recipients come from event.event_invitations (awaiting_reply) via
      # EmailRunRecipientResolver#resolve_event_invite_list. Membership status
      # filter is irrelevant — whoever's on the list gets emailed.
      base.merge("audience_choice" => "event_invite_list")
    when "actblue_contributors"
      # Everyone confirmed for this event — members, non-members comped via
      # webhooks, shadow users. Resolver queries EventInvitation.confirmed.
      # After the processor auto-confirms custom amounts >= min tier, this
      # is "everyone we got a paid webhook for above the threshold."
      base.merge("audience_choice" => "actblue_contributors")
    when "not_rsvped"
      # Base Members + Non-Members audience minus anyone confirmed for this
      # event. Useful for nudging the initial-blast recipients who haven't
      # paid yet. Respects the cohort chip so "Members only — haven't RSVPed"
      # actually narrows to members.
      cohort = include_cohort.presence || %w[member non_member]
      base.merge("audience_choice" => "not_rsvped", "membership_status" => cohort)
    else
      base.merge("membership_status" => ["member"])
    end
  end
end
