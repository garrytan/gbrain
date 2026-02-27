class Admin::EventsController < Admin::BaseController
  before_action :set_event, only: %i[show edit update destroy invite reset_invitation campaign_settings update_drip_templates batch_invite_above_threshold retry_failed backfill_invitations]

  def index
    @events = Event.order(event_date: :desc)
    redirect_to admin_event_path(@events.first) if @events.size == 1
  end

  def show
    # All active members LEFT JOIN event_invitations for this event
    members = User.joins(:membership).where(memberships: { status: ["approved", "active"] })
      .includes(:membership, :applicant_screening)
      .left_joins(:event_invitations)
      .where("event_invitations.event_id = ? OR event_invitations.event_id IS NULL", @event.id)
      .select("users.*, event_invitations.id AS invitation_id, event_invitations.status AS invitation_status, event_invitations.responded_at AS invitation_responded_at, event_invitations.drip_step AS invitation_drip_step")
      .order("users.name ASC")

    # Apply status filter
    case params[:status]
    when "not_invited"
      members = members.where(event_invitations: { id: nil })
    when "awaiting_reply"
      members = members.where(event_invitations: { status: "awaiting_reply" })
    when "confirmed"
      members = members.where(event_invitations: { status: "confirmed" })
    when "declined"
      members = members.where(event_invitations: { status: "declined" })
    when "failed"
      failed_invitation_ids = UserEmail.where(email_type: "event_invitation", status: "failed")
        .where(event_invitation_id: @event.event_invitation_ids)
        .select(:event_invitation_id)
      members = members.where(event_invitations: { id: failed_invitation_ids })
    end

    @members = members

    # Stats
    @total_members = User.joins(:membership).where(memberships: { status: ["approved", "active"] }).count
    @confirmed_count = @event.event_invitations.confirmed.count
    @awaiting_count = @event.event_invitations.awaiting_reply.count
    @declined_count = @event.event_invitations.declined.count
    @not_invited_count = @total_members - @confirmed_count - @awaiting_count - @declined_count
    @eligible_count = @event.score_threshold.present? ? @event.auto_invite_eligible_users.count : 0

    # Email delivery stats
    event_user_emails = UserEmail.where(email_type: "event_invitation", event_invitation_id: @event.event_invitation_ids)
    @sent_email_count = event_user_emails.where(status: "sent").count
    @failed_count = event_user_emails.where(status: "failed").count
    @bounced_count = event_user_emails.where(status: "bounced").count

    # Untracked invitations (pre-migration, no UserEmail records)
    @untracked_count = @event.event_invitations
      .where("drip_step >= 1")
      .where.not(id: UserEmail.where(email_type: "event_invitation").select(:event_invitation_id))
      .count

    # Eager-load user_emails for email status display (keyed by invitation_id)
    invitation_ids = @event.event_invitation_ids
    @email_statuses = UserEmail.where(email_type: "event_invitation", event_invitation_id: invitation_ids)
      .order(created_at: :desc)
      .group_by(&:event_invitation_id)
      .transform_values(&:first)
  end

  def new
    @event = Event.new(capacity: 888)
  end

  def create
    @event = Event.new(event_params)
    if @event.save
      redirect_to admin_event_path(@event), notice: "Event created successfully."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
  end

  def update
    if @event.update(event_params)
      redirect_to admin_event_path(@event), notice: "Event updated successfully."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @event.destroy
    redirect_to admin_events_path, notice: "Event deleted."
  end

  def invite
    user = User.find(params[:user_id])
    invitation = EventInvitation.find_or_create_by!(event: @event, user: user) do |inv|
      inv.status = "awaiting_reply"
    end

    # Only start drip if not already in campaign
    if invitation.drip_step == 0
      EventEmailSendService.new.send_single!(invitation, drip_step: 1)
    end

    redirect_back fallback_location: admin_event_path(@event),
      notice: "Invitation sent to #{user.name || user.email_address}."
  rescue => e
    redirect_back fallback_location: admin_event_path(@event),
      alert: "Failed to send invitation: #{e.message.truncate(200)}"
  end

  def reset_invitation
    user = User.find(params[:user_id])
    invitation = EventInvitation.find_by!(event: @event, user: user)
    invitation.destroy
    redirect_back fallback_location: admin_event_path(@event),
      notice: "Invitation reset for #{user.name || user.email_address}."
  end

  def campaign_settings
    if @event.update(campaign_settings_params)
      # When enabling auto_invite (or changing threshold while enabled), backfill eligible members
      if @event.auto_invite_enabled && @event.score_threshold.present?
        count = invite_eligible_users!
        notice = "Campaign settings saved."
        notice += " #{count} new invitation#{'s' if count != 1} queued — emails sending in background." if count > 0
      else
        notice = "Campaign settings saved."
      end
      redirect_to admin_event_path(@event), notice: notice
    else
      redirect_to admin_event_path(@event), alert: "Failed to save: #{@event.errors.full_messages.join(', ')}"
    end
  end

  def update_drip_templates
    if @event.update(drip_template_params)
      redirect_to admin_event_path(@event), notice: "Email templates saved."
    else
      redirect_to admin_event_path(@event), alert: "Failed to save templates: #{@event.errors.full_messages.join(', ')}"
    end
  end

  def batch_invite_above_threshold
    count = invite_eligible_users!
    if count > 0
      redirect_to admin_event_path(@event),
        notice: "#{count} invitation#{'s' if count != 1} queued — emails sending in background."
    else
      redirect_to admin_event_path(@event), notice: "No new eligible members to invite."
    end
  end

  def retry_failed
    results = EventEmailSendService.retry_failed!(@event)
    if results[:sent] > 0 || results[:failed] > 0
      redirect_to admin_event_path(@event),
        notice: "Retry complete: #{results[:sent]} sent, #{results[:failed]} failed."
    else
      redirect_to admin_event_path(@event), notice: "No failed emails to retry."
    end
  end

  def backfill_invitations
    results = EventEmailSendService.backfill!(@event)
    parts = []
    parts << "#{results[:confirmed]} confirmed as delivered" if results[:confirmed] > 0
    parts << "#{results[:reset]} drip steps corrected" if results[:reset] > 0
    parts << "#{results[:resent][:sent]} re-sent" if results[:resent][:sent] > 0
    parts << "#{results[:resent][:failed]} failed to re-send" if results[:resent][:failed] > 0
    notice = parts.any? ? "Backfill complete: #{parts.join(', ')}." : "No untracked invitations to backfill."
    redirect_to admin_event_path(@event), notice: notice
  end

  private

  def set_event
    @event = Event.find(params[:id])
  end

  def event_params
    params.require(:event).permit(:name, :description, :event_date, :capacity, :location)
  end

  def campaign_settings_params
    params.require(:event).permit(:score_threshold, :auto_invite_enabled, :drip_interval_days)
  end

  def drip_template_params
    params.require(:event).permit(
      :drip_1_subject, :drip_1_body,
      :drip_2_subject, :drip_2_body,
      :drip_3_subject, :drip_3_body,
      :confirmation_subject, :confirmation_body
    )
  end

  def invite_eligible_users!
    invitation_ids = []
    @event.auto_invite_eligible_users.find_each do |user|
      invitation = EventInvitation.find_or_create_by!(event: @event, user: user) do |inv|
        inv.status = "awaiting_reply"
      end
      # Only include new invitations (drip_step == 0 means not yet started)
      invitation_ids << invitation.id if invitation.drip_step == 0
    end

    EventBatchInviteJob.perform_later(@event.id, invitation_ids) if invitation_ids.any?
    invitation_ids.size
  end
end
