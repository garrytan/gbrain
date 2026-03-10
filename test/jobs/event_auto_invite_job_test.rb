require "test_helper"

class EventAutoInviteJobTest < ActiveSupport::TestCase
  include ActionMailer::TestHelper

  setup do
    @event = events(:launch_party)
    @event.update!(auto_invite_enabled: true, score_threshold: 50)
    @user = users(:regular_user)
    Membership.create!(
      user: @user, status: "active", membership_type: "standard",
      activation_source: "admin", activated_at: Time.current,
      expires_at: 1.year.from_now
    )
  end

  test "creates invitation for eligible user" do
    ApplicantScreening.find_or_create_by!(user: @user) { |s| s.affinity_score = 60 }

    assert_difference "EventInvitation.count", 1 do
      EventAutoInviteJob.perform_now(@user.id)
    end

    invitation = EventInvitation.find_by(event: @event, user: @user)
    assert_equal "awaiting_reply", invitation.status
  end

  test "does not send any emails" do
    ApplicantScreening.find_or_create_by!(user: @user) { |s| s.affinity_score = 60 }

    assert_enqueued_emails 0 do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  test "skips user below score threshold" do
    ApplicantScreening.find_or_create_by!(user: @user) { |s| s.affinity_score = 40 }

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  test "skips user who opted out of event notifications" do
    @user.update!(event_notifications: false)
    ApplicantScreening.find_or_create_by!(user: @user) { |s| s.affinity_score = 60 }

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  test "skips already invited user" do
    user = users(:verified_user) # already has invitation fixture
    ApplicantScreening.find_or_create_by!(user: user) { |s| s.affinity_score = 60 }

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(user.id)
    end
  end
end
