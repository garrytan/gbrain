class Admin::EventsController < Admin::BaseController
  before_action :set_event, only: %i[show edit update destroy invite reset_invitation campaign_settings batch_invite_above_threshold update_invitation_status]

  def index
    @events = Event.order(event_date: :desc)
  end

  def show
    # Default to the "Confirmed" tab when the event has confirmed attendees,
    # otherwise "All" (so there's always a highlighted tab, no nil edge).
    # Respect an explicit ?status= param regardless. Pass the resolved filter
    # into the presenter so the members list matches the highlighted tab —
    # otherwise admins would see "Confirmed" selected but the full list
    # rendered underneath.
    bootstrap = Admin::EventShowPresenter.new(@event, params[:status])
    @active_filter = params[:status].presence || bootstrap.default_status_filter
    @presenter = Admin::EventShowPresenter.new(@event, @active_filter)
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

    unless %w[confirmed declined awaiting_reply].include?(new_status)
      redirect_back fallback_location: admin_event_path(@event), alert: "Invalid status."
      return
    end

    if params[:seats].present? && params[:seats].to_i < 1
      redirect_back fallback_location: admin_event_path(@event), alert: "Seats must be at least 1."
      return
    end

    was_confirmed = invitation.status == "confirmed"
    audit_metadata = {
      event_id: @event.id,
      from_status: invitation.status,
      to_status: new_status,
      review_reason: invitation.review_reason,
      needs_review_before: invitation.needs_review?
    }

    # Wrap ALL state changes in a single transaction so a mid-flight failure
    # can't leave the row half-updated (e.g. confirmed but still needs_review,
    # or seats updated but status not — which would silently double-count
    # against capacity). Email enqueue lives OUTSIDE the transaction so a
    # rollback doesn't leave a ghost email queued for a decision that didn't
    # commit.
    ActiveRecord::Base.transaction do
      # Review rows expose an editable seats input (repeat_purchase only in
      # v1 UI). Apply it before the status change so confirmed_count reflects
      # the admin's decision in one atomic write.
      if params[:seats].present?
        invitation.update!(seats: params[:seats].to_i)
        audit_metadata[:seats] = params[:seats].to_i
      end

      case new_status
      when "confirmed"
        # Intentionally no capacity check — admins can override event capacity.
        invitation.confirm!
        invitation.clear_review!
      when "declined"
        invitation.decline!
        invitation.clear_review!
      when "awaiting_reply"
        invitation.reopen!
        invitation.clear_review!
      end

      AdminAuditEvent.log!(
        action: "event_invitation_#{new_status}",
        target: invitation.user,
        metadata: audit_metadata
      )
    end

    # Send confirmation email after the transaction commits. Prevents
    # enqueuing a ghost email for a rolled-back decision. Skip ticketed
    # (ActBlue) events — ActBlue already emails a receipt, ours would dupe.
    if new_status == "confirmed" && !was_confirmed && !invitation.event.ticketed?
      EventMailer.confirmation(invitation).deliver_later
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
    params.require(:event).permit(:name, :description, :event_date_date, :event_time, :capacity, :location, :location_confirmed, :ticketing_mode, :actblue_form_url, :ticket_tiers_text, :alternate_form_slugs_text)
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
