# Per-email actions for the Hotwire GenericEmailRun reviewer. Intentionally
# standalone (does NOT include BatchEmailActions) because the Hotwire flow
# needs every action to render an HTML turbo-frame partial — the JSON pipeline
# used by the React event/digest reviewers is a different animal.
#
# State mutation logic is duplicated from BatchEmailActions on purpose; the
# surface area is small and the two reviewers will drift intentionally.
class Admin::GenericEmailRunUserEmailsController < Admin::BaseController
  before_action :set_run
  before_action :set_email

  def show
    render_detail
  end

  EDITABLE_STATUSES = %w[pending generating generated failed].freeze

  def update
    # Once approved, the blocks snapshot is frozen on the user_email —
    # editing final_body after approval would silently diverge the
    # preview from what actually sends. Require unapprove first.
    unless EDITABLE_STATUSES.include?(@email.status)
      flash.now[:alert] = "This email is #{@email.status.humanize.downcase}. Unapprove first to make edits."
      return render_detail
    end

    if params[:final_subject].present? || params[:final_body].present?
      @email.update!(
        final_subject: params[:final_subject],
        final_body: params[:final_body]
      )
      @email.compute_diff!
    end
    render_detail
  end

  def approve
    was_edited = params[:final_subject].present? || params[:final_body].present?
    if was_edited
      @email.update!(final_subject: params[:final_subject], final_body: params[:final_body])
      @email.compute_diff!
    end

    # Snapshot run.blocks → user_email.blocks before flipping status.
    # Approval must freeze what's being sent so later edits to the run
    # (or dynamic CTA tokens going stale) don't affect this already-
    # approved row. See EmailRunApprovalService.
    if EmailRunApprovalService.new(@email.reload).approve!
      GenericEmailRun.increment_counter(:approved_count, @run.id)
    end
    render_detail
  end

  # Reverse of approve — flips approved → generated so the admin can make
  # edits or skip without having to regenerate. Atomic conditional flip
  # mirrors approve to keep the counter consistent.
  def unapprove
    flipped = UserEmail.where(id: @email.id, status: "approved")
      .update_all(status: "generated", approved_at: nil)
    GenericEmailRun.decrement_counter(:approved_count, @run.id) if flipped > 0
    render_detail
  end

  def skip
    # Only decrement when transitioning OUT of approved. Atomic conditional
    # flip mirrors approve — protects the counter from double-click drift.
    was_approved_flipped = UserEmail.where(id: @email.id, status: "approved")
      .update_all(status: "skipped", error_message: nil)
    if was_approved_flipped.zero?
      UserEmail.where(id: @email.id).where.not(status: %w[skipped sent]).update_all(status: "skipped", error_message: nil)
    else
      GenericEmailRun.decrement_counter(:approved_count, @run.id)
    end
    render_detail
  end

  def unskip
    @email.update!(status: "generated") if @email.status == "skipped"
    render_detail
  end

  def send_single
    # Refuse to send if already in-flight or sent — prevents double-delivery
    # from a double-click or concurrent admin action. Atomic transition from
    # approved → sending so only one caller wins.
    flipped = UserEmail.where(id: @email.id, status: "approved")
      .update_all(status: "sending", approved_at: Time.current)
    if flipped.zero?
      return render_detail
    end
    GenericEmailRunSendService.new.send_single!(@email.reload)
    render_detail
  end

  def regenerate
    # Refuse to regenerate a sent email — losing generated_body also loses the
    # audit trail of what was actually delivered. Admins can always create a
    # new run if they need a fresh email to the same person.
    if @email.status == "sent"
      return render_detail
    end
    was_approved_flipped = UserEmail.where(id: @email.id, status: "approved")
      .update_all(
        status: "pending",
        generated_subject: nil, generated_body: nil,
        final_subject: nil, final_body: nil,
        diff: nil, error_message: nil
      )
    if was_approved_flipped.zero?
      UserEmail.where(id: @email.id).where.not(status: %w[sent sending]).update_all(
        status: "pending",
        generated_subject: nil, generated_body: nil,
        final_subject: nil, final_body: nil,
        diff: nil, error_message: nil
      )
    else
      GenericEmailRun.decrement_counter(:approved_count, @run.id)
    end
    GenericEmailGenerationJob.perform_later(@email.id)
    render_detail
  end

  def reset
    @email.update!(final_subject: nil, final_body: nil, diff: nil)
    render_detail
  end

  def preview
    body = params[:body].presence || @email.body
    html = body.present? ? GenericEmailMailer.ai_generic_email(@email, body_override: body).html_part&.body&.to_s : ""
    render plain: html
  rescue => e
    Rails.logger.warn("[GenericEmailRunUserEmails#preview] #{e.class}: #{e.message}")
    render plain: ""
  end

  private

  def set_run
    @run = GenericEmailRun.find(params[:generic_email_run_id])
  end

  def set_email
    @email = @run.user_emails.includes(user: [:applicant_screening, :memories]).find(params[:id])
  end

  def render_detail
    email = @email.reload
    @run.reload
    # Broadcast the updated header to any OTHER admin tab watching this run
    # via turbo_stream_from @run. The inline turbo_stream below handles the
    # acting admin's own tab; the broadcast covers everyone else.
    @run.broadcast_header_refresh
    # Use turbo_stream so we can update BOTH the detail frame AND the header
    # counts in one response. Plain HTML response fallback for non-turbo
    # clients (tests, curl) still renders the detail partial on its own.
    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: [
          turbo_stream.replace("generic_email_detail",
            partial: "admin/generic_email_runs/email_detail",
            locals: { run: @run, email: email, rendered_preview_html: preview_html_for(email) }),
          turbo_stream.replace("generic_run_header",
            partial: "admin/generic_email_runs/header",
            locals: { run: @run })
        ]
      end
      format.html do
        render partial: "admin/generic_email_runs/email_detail",
          locals: { run: @run, email: email, rendered_preview_html: preview_html_for(email) }
      end
    end
  end

  def preview_html_for(email)
    # Static runs (no AI block) have an empty body but still render a valid
    # email via EmailBlockRenderer — greeting + static blocks. Don't gate on
    # body.present? or those previews would silently disappear.
    return nil unless %w[generated approved sent].include?(email.status)
    GenericEmailMailer.ai_generic_email(email).html_part&.body&.to_s
  rescue => e
    Rails.logger.warn("[GenericEmailRunUserEmails#preview_html_for] #{e.class}: #{e.message}")
    nil
  end
end
