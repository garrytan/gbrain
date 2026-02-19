class Admin::EventsController < Admin::BaseController
  def index
    @events = Event.order(event_date: :desc)
    if @events.count == 1
      redirect_to admin_event_path(@events.first)
    end
  end

  def show
    @event = Event.find(params[:id])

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
end
