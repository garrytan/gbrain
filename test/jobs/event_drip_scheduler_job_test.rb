require "test_helper"

class EventDripSchedulerJobTest < ActiveJob::TestCase
  setup do
    @event = events(:launch_party)
    # Clear fixture invitations that might interfere with scheduler tests
    EventInvitation.update_all(next_drip_at: nil)
  end

  test "enqueues drip jobs for due invitations" do
    user = users(:regular_user)
    invitation = EventInvitation.create!(
      event: @event,
      user: user,
      status: "awaiting_reply",
      drip_step: 1,
      next_drip_at: 1.hour.ago
    )

    assert_enqueued_with(job: EventInvitationDripJob, args: [invitation.id]) do
      EventDripSchedulerJob.perform_now
    end
  end

  test "does not enqueue for future drips" do
    user = users(:regular_user)
    EventInvitation.create!(
      event: @event,
      user: user,
      status: "awaiting_reply",
      drip_step: 1,
      next_drip_at: 1.day.from_now
    )

    assert_no_enqueued_jobs(only: EventInvitationDripJob) do
      EventDripSchedulerJob.perform_now
    end
  end

  test "does not enqueue for confirmed invitations" do
    inv = event_invitations(:admin_user_launch)
    inv.update_columns(drip_step: 1, next_drip_at: 1.hour.ago)

    assert_no_enqueued_jobs(only: EventInvitationDripJob) do
      EventDripSchedulerJob.perform_now
    end
  end
end
