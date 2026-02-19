class Admin::EventsController < Admin::BaseController
  before_action :set_event, only: %i[show edit update destroy invite]

  def index
    @events = Event.order(event_date: :desc)
  end

  def show
    # All active members LEFT JOIN event_invitations for this event
    members = User.joins(:membership).where(memberships: { status: "active" })
      .includes(:membership, :applicant_screening)
      .left_joins(:event_invitations)
      .where("event_invitations.event_id = ? OR event_invitations.event_id IS NULL", @event.id)
      .select("users.*, event_invitations.id AS invitation_id, event_invitations.status AS invitation_status, event_invitations.responded_at AS invitation_responded_at")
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
    @total_members = User.joins(:membership).where(memberships: { status: "active" }).count
    @confirmed_count = @event.event_invitations.confirmed.count
    @awaiting_count = @event.event_invitations.awaiting_reply.count
    @declined_count = @event.event_invitations.declined.count
    @not_invited_count = @total_members - @confirmed_count - @awaiting_count - @declined_count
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
      inv.invited_at = Time.current
    end

    EventMailer.invitation(invitation).deliver_later

    redirect_back fallback_location: admin_event_path(@event), notice: "Invitation sent to #{user.name || user.email_address}."
  end

  private

  def set_event
    @event = Event.find(params[:id])
  end

  def event_params
    params.require(:event).permit(:name, :description, :event_date, :capacity)
  end
end
