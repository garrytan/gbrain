require "test_helper"

class EventInvitationDripJobTest < ActiveJob::TestCase
  include ActionMailer::TestHelper

  setup do
    @event = events(:launch_party)
    @user = users(:regular_user)
    @invitation = EventInvitation.create!(
      event: @event,
      user: @user,
      status: "awaiting_reply",
      drip_step: 1,
      next_drip_at: 1.hour.ago
    )
  end

  test "sends drip_2 for step 1 invitation" do
    assert_enqueued_emails 1 do
      EventInvitationDripJob.perform_now(@invitation.id)
    end

    @invitation.reload
    assert_equal 2, @invitation.drip_step
    assert_not_nil @invitation.last_drip_at
  end

  test "sends drip_3 for step 2 invitation" do
    @invitation.update!(drip_step: 2)

    assert_enqueued_emails 1 do
      EventInvitationDripJob.perform_now(@invitation.id)
    end

    @invitation.reload
    assert_equal 3, @invitation.drip_step
    assert_nil @invitation.next_drip_at # final step
  end

  test "skips confirmed invitations" do
    @invitation.update!(status: "confirmed")

    assert_no_enqueued_emails do
      EventInvitationDripJob.perform_now(@invitation.id)
    end
  end

  test "skips declined invitations" do
    @invitation.update!(status: "declined")

    assert_no_enqueued_emails do
      EventInvitationDripJob.perform_now(@invitation.id)
    end
  end

  test "skips completed drip campaigns" do
    @invitation.update!(drip_step: 3)

    assert_no_enqueued_emails do
      EventInvitationDripJob.perform_now(@invitation.id)
    end
  end

  test "skips bounced email addresses" do
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "test_123"
    )

    assert_no_enqueued_emails do
      EventInvitationDripJob.perform_now(@invitation.id)
    end
  end

  test "handles missing invitation gracefully" do
    assert_nothing_raised do
      EventInvitationDripJob.perform_now(-1)
    end
  end

  test "uses event drip_interval_days for advance_drip" do
    @event.update!(drip_interval_days: 7)

    EventInvitationDripJob.perform_now(@invitation.id)

    @invitation.reload
    assert_equal 2, @invitation.drip_step
    assert_in_delta 7.days.from_now, @invitation.next_drip_at, 5.seconds
  end
end
