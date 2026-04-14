class Admin::EventsController < Admin::BaseController
  before_action :set_event, only: %i[show edit update destroy invite reset_invitation campaign_settings batch_invite_above_threshold update_invitation_status]

  def index
    @events = Event.order(event_date: :desc)
  end

  def show
    @presenter = Admin::EventShowPresenter.new(@event, params[:status])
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
    EventInvitation.find_or_create_by!(event: @event, user: user) do |inv|
      inv.status = "awaiting_reply"
    end

    redirect_back fallback_location: admin_event_path(@event),
      notice: "#{user.name || user.email_address} added to invite list."
  rescue => e
    redirect_back fallback_location: admin_event_path(@event),
      alert: "Failed to add to invite list: #{e.message.truncate(200)}"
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
      if @event.auto_invite_enabled && @event.score_threshold.present?
        count = invite_eligible_users!
        notice = "Settings saved."
        notice += " #{count} member#{'s' if count != 1} added to invite list." if count > 0
      else
        notice = "Settings saved."
      end
      redirect_to admin_event_path(@event), notice: notice
    else
      redirect_to admin_event_path(@event), alert: "Failed to save: #{@event.errors.full_messages.join(', ')}"
    end
  end

  def batch_invite_above_threshold
    count = invite_eligible_users!
    if count > 0
      redirect_to admin_event_path(@event),
        notice: "#{count} member#{'s' if count != 1} added to invite list."
    else
      redirect_to admin_event_path(@event), notice: "No new eligible members to add."
    end
  end

  def update_invitation_status
    invitation = EventInvitation.find_by!(event: @event, id: params[:invitation_id])
    new_status = params[:status]

    case new_status
    when "confirmed"
      # Intentionally no capacity check — admins can override event capacity
      was_confirmed = invitation.status == "confirmed"
      invitation.confirm!
      EventMailer.confirmation(invitation).deliver_later unless was_confirmed
    when "declined"
      invitation.decline!
    when "awaiting_reply"
      invitation.reopen!
    else
      redirect_back fallback_location: admin_event_path(@event), alert: "Invalid status."
      return
    end

    redirect_back fallback_location: admin_event_path(@event),
      notice: "Status updated to #{new_status.humanize} for #{invitation.user.name || invitation.user.email_address}."
  rescue ActiveRecord::RecordInvalid => e
    redirect_back fallback_location: admin_event_path(@event), alert: "Failed: #{e.message}"
  end

  private

  def set_event
    @event = Event.find(params[:id])
  end

  def event_params
    params.require(:event).permit(:name, :description, :event_date_date, :event_time, :capacity, :location, :location_confirmed, :ticketing_mode, :actblue_form_url, :ticket_tiers_text)
  end

  def campaign_settings_params
    params.require(:event).permit(:score_threshold, :auto_invite_enabled)
  end

  def invite_eligible_users!
    count = 0
    @event.auto_invite_eligible_users.find_each do |user|
      invitation = EventInvitation.find_or_create_by!(event: @event, user: user) do |inv|
        inv.status = "awaiting_reply"
      end
      count += 1 if invitation.previously_new_record?
    end
    count
  end
end
