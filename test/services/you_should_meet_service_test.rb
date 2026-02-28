require "test_helper"

class YouShouldMeetServiceTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
    # Make verified_user confirmed (fixture has awaiting_reply)
    inv = event_invitations(:verified_user_launch)
    inv.update!(status: "confirmed", responded_at: 3.days.ago, confirmed_at: 3.days.ago)
    # admin_user is already confirmed via fixture
  end

  test "generate! creates groups and emails for confirmed attendees" do
    stub_clustering_response
    stub_summary_response

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    @event.reload
    assert_equal "ready", @event.you_should_meet_status
    assert_not_nil @event.you_should_meet_generated_at
    assert @event.event_meeting_groups.count > 0
    assert @event.event_meeting_emails.count > 0
  end

  test "generate! cleans up old groups on regeneration" do
    # Create existing group
    old_group = @event.event_meeting_groups.create!(name: "Old Group", member_profiles: [])

    stub_clustering_response
    stub_summary_response

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    assert_not EventMeetingGroup.exists?(old_group.id)
    assert @event.event_meeting_groups.count > 0
  end

  test "generate! does nothing when no confirmed attendees" do
    EventInvitation.where(event: @event).update_all(status: "awaiting_reply")
    # Clear any fixture groups
    @event.event_meeting_groups.destroy_all

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    assert_equal 0, @event.event_meeting_groups.reload.count
  end

  test "generate! sets status to failed on LLM error" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API timeout")

    service = YouShouldMeetService.new(event: @event)
    assert_raises(StandardError) { service.generate! }

    @event.reload
    assert_equal "failed", @event.you_should_meet_status
  end

  test "generate! handles malformed LLM response gracefully" do
    # Return response with no tool_use
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I can't do that",
      tool_use: nil,
      stop_reason: "end_turn"
    })

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    assert_equal 0, @event.event_meeting_groups.count
  end

  test "generate! skips invalid user_ids from LLM" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    clustering_response = {
      tool_use: [{
        name: "cluster_attendees",
        input: {
          "groups" => [{
            "name" => "Test Group",
            "connection_theme" => "Testing",
            "talking_points" => ["Talk about tests"],
            "user_ids" => [admin.id, verified.id, 999999]
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    summary_response = {
      tool_use: [{
        name: "write_introductions",
        input: {
          "member_profiles" => [
            { "user_id" => admin.id, "name" => admin.name, "summary" => "Great admin" },
            { "user_id" => verified.id, "name" => verified.name, "summary" => "Great member" },
            { "user_id" => 999999, "name" => "Ghost", "summary" => "Doesn't exist" }
          ]
        }
      }],
      stop_reason: "tool_use"
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(clustering_response).then.returns(summary_response)

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    # Should create emails only for valid user_ids
    emails = @event.event_meeting_emails.reload
    email_user_ids = emails.map(&:user_id)
    assert_includes email_user_ids, admin.id
    assert_includes email_user_ids, verified.id
    assert_not_includes email_user_ids, 999999
  end

  test "generate! uses fallback profiles when summary phase fails" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    clustering_response = {
      tool_use: [{
        name: "cluster_attendees",
        input: {
          "groups" => [{
            "name" => "Test Group",
            "connection_theme" => "Testing",
            "talking_points" => ["Topic"],
            "user_ids" => [admin.id, verified.id]
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    failed_summary = {
      content: "Error",
      tool_use: nil,
      stop_reason: "end_turn"
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(clustering_response).then.returns(failed_summary)

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    group = @event.event_meeting_groups.first
    assert_not_nil group
    # Fallback profiles should have user_id and name but empty summary
    profiles = group.member_profiles
    assert profiles.any? { |p| p["user_id"] == admin.id }
    assert profiles.any? { |p| p["summary"].blank? }
  end

  private

  def stub_clustering_response
    admin = users(:admin_user)
    verified = users(:verified_user)

    AnthropicAdapter.any_instance.stubs(:chat).returns(
      {
        tool_use: [{
          name: "cluster_attendees",
          input: {
            "groups" => [{
              "name" => "The Civic Activists",
              "connection_theme" => "Both care about housing and civic engagement in SF",
              "talking_points" => ["Housing policy", "Community organizing"],
              "user_ids" => [admin.id, verified.id]
            }]
          }
        }],
        stop_reason: "tool_use"
      }
    ).then.returns(stub_summary_for(admin, verified))
  end

  def stub_summary_response
    # Already handled by stub_clustering_response chaining
  end

  def stub_summary_for(admin, verified)
    {
      tool_use: [{
        name: "write_introductions",
        input: {
          "member_profiles" => [
            { "user_id" => admin.id, "name" => admin.name, "summary" => "A civic leader from SF." },
            { "user_id" => verified.id, "name" => verified.name, "summary" => "A housing advocate." }
          ]
        }
      }],
      stop_reason: "tool_use"
    }
  end
end
