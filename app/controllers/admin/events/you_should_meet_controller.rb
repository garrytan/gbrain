class Admin::Events::YouShouldMeetController < Admin::BaseController
  before_action :set_event

  def show
    @groups = @event.event_meeting_groups.order(:position)
    @emails = @event.event_meeting_emails.includes(:user, :event_meeting_group)
    @email_counts = {
      total: @emails.count,
      draft: @emails.draft.count,
      approved: @emails.approved.count,
      sent: @emails.sent.count,
      failed: @emails.failed.count
    }
  end

  def generation_status
    render json: {
      status: @event.you_should_meet_status,
      group_count: @event.event_meeting_groups.count,
      message: @event.you_should_meet_progress
    }
  end

  def generate
    YouShouldMeetGenerateJob.perform_later(@event.id)
    @event.update!(you_should_meet_status: "generating")
    redirect_to admin_event_you_should_meet_path(@event), notice: "Generating groups..."
  end

  def approve_email
    find_email.update!(status: "approved")
    redirect_back fallback_location: admin_event_you_should_meet_path(@event)
  end

  def send_email
    email = find_email
    email.mark_sending!
    YouShouldMeetMailJob.perform_later(email.id)
    redirect_back fallback_location: admin_event_you_should_meet_path(@event)
  end

  def approve_all
    @event.event_meeting_emails.draft.update_all(status: "approved")
    redirect_to admin_event_you_should_meet_path(@event), notice: "All emails approved."
  end

  def send_all
    @event.event_meeting_emails.approved.find_each do |email|
      email.mark_sending!
      YouShouldMeetMailJob.perform_later(email.id)
    end
    redirect_to admin_event_you_should_meet_path(@event), notice: "All approved emails queued."
  end

  def group_print
    @group = @event.event_meeting_groups.find(params[:id])
    render layout: "minimal"
  end

  private

  def set_event
    @event = Event.find(params[:event_id])
  end

  def find_email
    @event.event_meeting_emails.find(params[:email_id])
  end
end
