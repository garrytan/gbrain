class Admin::EventsController < Admin::BaseController
  before_action :set_event, only: %i[show edit update destroy invite reset_invitation campaign_settings update_drip_templates batch_invite_above_threshold]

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
    end

    @members = members

    # Stats
    @total_members = User.joins(:membership).where(memberships: { status: ["approved", "active"] }).count
    @confirmed_count = @event.event_invitations.confirmed.count
    @awaiting_count = @event.event_invitations.awaiting_reply.count
    @declined_count = @event.event_invitations.declined.count
    @not_invited_count = @total_members - @confirmed_count - @awaiting_count - @declined_count
    @eligible_count = @event.score_threshold.present? ? @event.auto_invite_eligible_users.count : 0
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
      invitation.start_drip!(@event.drip_interval_days)
      EventMailer.drip_1(invitation).deliver_later
    end

    redirect_back fallback_location: admin_event_path(@event),
      notice: "Invitation sent to #{user.name || user.email_address}."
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
        notice += " #{count} new invitation#{'s' if count != 1} sent." if count > 0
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
    redirect_to admin_event_path(@event),
      notice: "#{count} invitation#{'s' if count != 1} sent to members above threshold."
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
    count = 0
    @event.auto_invite_eligible_users.find_each do |user|
      invitation = EventInvitation.create!(
        event: @event,
        user: user,
        status: "awaiting_reply"
      )
      invitation.start_drip!(@event.drip_interval_days)
      EventMailer.drip_1(invitation).deliver_later
      count += 1
    end
    count
  end
end
