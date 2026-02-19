require "test_helper"

class EventAutoInviteJobTest < ActiveJob::TestCase
  include ActionMailer::TestHelper

  setup do
    @event = events(:launch_party)
    @event.update!(auto_invite_enabled: true, score_threshold: 50)
    @user = users(:regular_user)
  end

  test "creates invitation for eligible user" do
    # Give user active membership and high score
    Membership.create!(
      user: @user,
      status: "active",
      membership_type: "standard",
      activation_source: "admin",
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: @user,
      screening_status: "completed",
      affinity_score: 75,
      screened_at: Time.current
    )

    assert_difference "EventInvitation.count", 1 do
      assert_enqueued_emails 1 do
        EventAutoInviteJob.perform_now(@user.id)
      end
    end

    invitation = EventInvitation.find_by(event: @event, user: @user)
    assert_equal "awaiting_reply", invitation.status
    assert_equal 1, invitation.drip_step
    assert_not_nil invitation.next_drip_at
  end

  test "skips user below threshold" do
    Membership.create!(
      user: @user,
      status: "active",
      membership_type: "standard",
      activation_source: "admin",
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: @user,
      screening_status: "completed",
      affinity_score: 30,
      screened_at: Time.current
    )

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  test "skips already invited user" do
    Membership.create!(
      user: @user,
      status: "active",
      membership_type: "standard",
      activation_source: "admin",
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: @user,
      screening_status: "completed",
      affinity_score: 75,
      screened_at: Time.current
    )
    EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  test "skips events without auto_invite_enabled" do
    @event.update!(auto_invite_enabled: false)
    Membership.create!(
      user: @user,
      status: "active",
      membership_type: "standard",
      activation_source: "admin",
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: @user,
      screening_status: "completed",
      affinity_score: 75,
      screened_at: Time.current
    )

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  test "handles missing user gracefully" do
    assert_nothing_raised do
      EventAutoInviteJob.perform_now(-1)
    end
  end

  test "skips user without active membership" do
    # regular_user has no membership by default
    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  test "uses event drip_interval_days for start_drip" do
    @event.update!(drip_interval_days: 7)
    Membership.create!(
      user: @user,
      status: "active",
      membership_type: "standard",
      activation_source: "admin",
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: @user,
      screening_status: "completed",
      affinity_score: 75,
      screened_at: Time.current
    )

    EventAutoInviteJob.perform_now(@user.id)

    invitation = EventInvitation.find_by(event: @event, user: @user)
    assert_in_delta 7.days.from_now, invitation.next_drip_at, 5.seconds
  end
end
