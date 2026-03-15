class Admin::InboxResponsesController < Admin::BaseController
  before_action :set_response
  after_action :bust_nav_cache, only: %i[approve skip unskip unapprove regenerate send_single]

  def show
    can_send = current_user.email_address.ends_with?("@garryslist.org")
    warning = can_send ? nil : "Your email (#{current_user.email_address}) is not @garryslist.org — sending is disabled"
    admin_name = current_user.first_name
    render json: {
      id: @response.id,
      generated_body: UserEmail.resolve_signoff_in(@response.generated_body, admin_name),
      final_body: UserEmail.resolve_signoff_in(@response.final_body, admin_name),
      diff: @response.diff,
      status: @response.status,
      can_send: can_send,
      from_address_warning: warning
    }
  end

  def update
    apply_edits!
    render json: { status: "updated" }
  end

  # Queue only — marks approved but does NOT send.
  # Frontend [a] key uses this. Use send_single for immediate send.
  #
  # State guard: reject sending/sent/bounced (allow failed — admin can edit & re-approve)
  def approve
    return render_immutable_guard! if @response.status.in?(%w[sending sent bounced])

    apply_edits!
    @response.update!(edited_by: current_user)
    @response.resolve_signoff!(current_user)
    @response.mark_approved!

    reply = @response.in_response_to_reply
    reply.update!(inbox_status: "approved") if reply

    ExtractAdminEditMemoriesJob.perform_later(@response.id)
    render json: { status: "approved" }
  end

  # Approve + send immediately (single item "Approve & Send" button)
  #
  # State guard: same as approve — reject sending/sent/bounced (allow failed)
  def send_single
    return render_immutable_guard! if @response.status.in?(%w[sending sent bounced])

    unless current_user.email_address.ends_with?("@garryslist.org")
      render json: { error: "Cannot send: your email (#{current_user.email_address}) is not a @garryslist.org address" }, status: :unprocessable_entity
      return
    end

    apply_edits!
    @response.update!(edited_by: current_user)
    @response.resolve_signoff!(current_user)
    @response.mark_approved!

    reply = @response.in_response_to_reply
    reply.update!(inbox_status: "responded") if reply

    ExtractAdminEditMemoriesJob.perform_later(@response.id)
    SendResponseJob.perform_later(@response.id)
    render json: { status: "approved", sent: true }
  end

  # State guard: reject sending/sent (can skip generated/approved/failed)
  def skip
    return render_immutable_guard! if @response.status.in?(%w[sending sent])

    reply = @response.in_response_to_reply
    if reply
      reply.update!(inbox_status: "skipped", admin_read_at: Time.current)
      # Reset approved response back to generated since we're skipping
      @response.update!(status: "generated", approved_at: nil) if @response.status == "approved"
    else
      # Reminder: mark the response itself as skipped (no reply to update)
      @response.mark_skipped!
    end

    render json: { status: "skipped" }
  end

  # Reverse an approve — sets reply back to needs_review, response back to generated
  def unapprove
    unless @response.status == "approved"
      render json: { error: "Cannot unapprove — status is #{@response.status}" }, status: :unprocessable_entity
      return
    end

    @response.update!(status: "generated", approved_at: nil)

    reply = @response.in_response_to_reply
    reply.update!(inbox_status: "needs_review") if reply

    render json: { status: "unapproved" }
  end

  # Reverse a skip — sets reply back to needs_review, response back to generated
  def unskip
    reply = @response.in_response_to_reply
    if reply
      reply.update!(inbox_status: "needs_review")
      @response.update!(status: "generated", approved_at: nil) if @response.status == "approved"
    else
      # Reminder: mark back to generated
      @response.mark_generated!
    end

    render json: { status: "unskipped" }
  end

  # State guard: reject sending/sent (can regenerate generated/approved/failed)
  # Reminders: destroy old + create new (reminder_for_email is the stable anchor).
  # Responses: destroy old + re-generate via reply (reply is the stable anchor).
  def regenerate
    return render_immutable_guard! if @response.status.in?(%w[sending sent])

    if @response.email_type == "reminder"
      source_email = @response.reminder_for_email
      # Preserve admin's edited recipients
      default_to = @response.final_to.presence || source_email.final_to.presence || [source_email.user&.email_address].compact
      default_cc = @response.final_cc.presence || source_email.final_cc || []

      @response.destroy!

      reminder = UserEmail.create!(
        email_type: "reminder",
        status: "generating",
        reminder_for_email_id: source_email.id,
        conversation_id: source_email.conversation_id,
        user: source_email.user,
        edited_by: current_user,
        final_to: default_to,
        final_cc: default_cc
      )

      GenerateReminderJob.perform_later(reminder.id)
      render json: { status: "regenerating", reminder_id: reminder.id }
      return
    end

    reply = @response.in_response_to_reply
    instructions = params[:instructions].presence
    @response.destroy!
    reply.update!(inbox_status: "generating")
    GenerateResponseJob.perform_later(reply.id, instructions: instructions)
    render json: { status: "regenerating" }
  rescue ActiveRecord::RecordNotUnique
    existing = UserEmail.reminders
      .where(reminder_for_email_id: @response&.reminder_for_email_id)
      .where.not(status: %w[sent bounced])
      .first
    render json: { status: "already_exists", reminder_id: existing&.id }, status: :unprocessable_entity
  end

  private

  def set_response
    @response = UserEmail.responses_and_reminders.find(params[:id])
  end

  def render_immutable_guard!
    render json: { error: "Cannot modify — email is #{@response.status}" }, status: :unprocessable_entity
  end

  def apply_edits!
    updates = {}
    updates[:final_body] = params[:final_body] if params[:final_body].present?
    updates[:final_subject] = params[:final_subject] if params[:final_subject].present?
    updates[:final_to] = params[:final_to] if params[:final_to].present?
    updates[:final_cc] = params[:final_cc] if params[:final_cc].present?
    updates[:final_bcc] = params[:final_bcc] if params[:final_bcc].present?
    @response.update!(updates) if updates.any?
    @response.compute_diff! if @response.edited?
  end
end
