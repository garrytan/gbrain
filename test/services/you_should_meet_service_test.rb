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

  test "generate! removes hallucinated user_ids via validation" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    # Initial clustering has a hallucinated ID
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

    # Repair returns clean clustering
    repaired_response = {
      tool_use: [{
        name: "cluster_attendees",
        input: {
          "groups" => [{
            "name" => "Test Group",
            "connection_theme" => "Testing",
            "talking_points" => ["Talk about tests"],
            "user_ids" => [admin.id, verified.id]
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
            { "user_id" => verified.id, "name" => verified.name, "summary" => "Great member" }
          ]
        }
      }],
      stop_reason: "tool_use"
    }

    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(clustering_response)
      .then.returns(repaired_response)
      .then.returns(summary_response)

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

  # ── Validation tests ──

  test "validate_clustering detects missing attendees" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendee_ids = Set.new([admin.id, verified.id])
    groups_data = [{ "name" => "G1", "user_ids" => [admin.id] }]

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_clustering, groups_data, attendee_ids)

    assert_not result[:valid]
    assert_includes result[:errors][:missing], verified.id
  end

  test "validate_clustering detects duplicates" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendee_ids = Set.new([admin.id, verified.id])
    groups_data = [
      { "name" => "G1", "user_ids" => [admin.id, verified.id] },
      { "name" => "G2", "user_ids" => [admin.id] }
    ]

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_clustering, groups_data, attendee_ids)

    assert_not result[:valid]
    assert_includes result[:errors][:duplicates], admin.id
  end

  test "validate_clustering detects hallucinated IDs" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendee_ids = Set.new([admin.id, verified.id])
    groups_data = [{ "name" => "G1", "user_ids" => [admin.id, verified.id, 999999] }]

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_clustering, groups_data, attendee_ids)

    assert_not result[:valid]
    assert_includes result[:errors][:hallucinated], 999999
  end

  test "validate_clustering detects undersized groups" do
    admin = users(:admin_user)
    attendee_ids = Set.new([admin.id])
    groups_data = [{ "name" => "Tiny", "user_ids" => [admin.id] }]

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_clustering, groups_data, attendee_ids)

    assert_not result[:valid]
    assert result[:errors][:undersized].any? { |g| g[:name] == "Tiny" }
  end

  test "validate_clustering detects oversized groups" do
    attendee_ids = Set.new
    user_ids = []
    13.times do |i|
      u = User.create!(email_address: "oversized#{i}@example.com", name: "User #{i}")
      attendee_ids.add(u.id)
      user_ids << u.id
    end
    groups_data = [{ "name" => "Huge", "user_ids" => user_ids }]

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_clustering, groups_data, attendee_ids)

    assert_not result[:valid]
    assert result[:errors][:oversized].any? { |g| g[:name] == "Huge" }
  end

  test "validate_clustering returns valid for clean clustering" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendee_ids = Set.new([admin.id, verified.id])
    # 2 members isn't undersized-free, but with only 2 attendees that's expected
    # Use 3+ IDs to test a clean case
    user3 = User.create!(email_address: "test3@example.com", name: "Test Three")
    attendee_ids.add(user3.id)
    groups_data = [{ "name" => "G1", "user_ids" => [admin.id, verified.id, user3.id] }]

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_clustering, groups_data, attendee_ids)

    assert result[:valid]
    assert_empty result[:errors]
  end

  # ── Programmatic fix tests ──

  test "apply_programmatic_fixes strips hallucinated IDs" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendee_ids = Set.new([admin.id, verified.id])
    groups_data = [{ "name" => "G1", "user_ids" => [admin.id, verified.id, 999999] }]

    service = YouShouldMeetService.new(event: @event)
    fixed = service.send(:apply_programmatic_fixes, groups_data, attendee_ids)

    assert_equal [admin.id, verified.id], fixed[0]["user_ids"]
  end

  test "apply_programmatic_fixes deduplicates keeping first occurrence" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendee_ids = Set.new([admin.id, verified.id])
    groups_data = [
      { "name" => "G1", "user_ids" => [admin.id, verified.id] },
      { "name" => "G2", "user_ids" => [admin.id] }
    ]

    service = YouShouldMeetService.new(event: @event)
    fixed = service.send(:apply_programmatic_fixes, groups_data, attendee_ids)

    all_ids = fixed.flat_map { |gd| gd["user_ids"] }
    assert_equal all_ids.size, all_ids.uniq.size
    assert_includes fixed[0]["user_ids"], admin.id
  end

  test "apply_programmatic_fixes distributes missing attendees" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendee_ids = Set.new([admin.id, verified.id])
    groups_data = [{ "name" => "G1", "user_ids" => [admin.id] }]

    service = YouShouldMeetService.new(event: @event)
    fixed = service.send(:apply_programmatic_fixes, groups_data, attendee_ids)

    all_ids = fixed.flat_map { |gd| gd["user_ids"] }
    assert_includes all_ids, admin.id
    assert_includes all_ids, verified.id
  end

  test "apply_programmatic_fixes removes empty groups" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendee_ids = Set.new([admin.id, verified.id])
    groups_data = [
      { "name" => "Real", "user_ids" => [admin.id, verified.id] },
      { "name" => "Ghost", "user_ids" => [999999] }
    ]

    service = YouShouldMeetService.new(event: @event)
    fixed = service.send(:apply_programmatic_fixes, groups_data, attendee_ids)

    assert_equal 1, fixed.size
    assert_equal "Real", fixed[0]["name"]
  end

  # ── Repair loop integration tests ──

  test "generate! applies programmatic fixes after max repair attempts" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    # All clustering calls return hallucinated IDs — repair never fixes it
    bad_clustering = {
      tool_use: [{
        name: "cluster_attendees",
        input: {
          "groups" => [{
            "name" => "Test Group",
            "connection_theme" => "Testing",
            "talking_points" => ["Topic"],
            "user_ids" => [admin.id, verified.id, 999999]
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    summary_response = stub_summary_for(admin, verified)

    # 3 clustering calls (initial + 2 repairs), then summary
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(bad_clustering)
      .then.returns(bad_clustering)
      .then.returns(bad_clustering)
      .then.returns(summary_response)

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    @event.reload
    assert_equal "ready", @event.you_should_meet_status

    # Programmatic fix should have removed 999999
    emails = @event.event_meeting_emails.reload
    assert_not emails.map(&:user_id).include?(999999)
    assert_includes emails.map(&:user_id), admin.id
  end

  test "generate! falls back to programmatic fixes when repair returns nil" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    bad_clustering = {
      tool_use: [{
        name: "cluster_attendees",
        input: {
          "groups" => [{
            "name" => "Test Group",
            "connection_theme" => "Testing",
            "talking_points" => ["Topic"],
            "user_ids" => [admin.id, verified.id, 999999]
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    # Repair returns nil (no tool_use)
    nil_repair = {
      content: "I can't fix this",
      tool_use: nil,
      stop_reason: "end_turn"
    }

    summary_response = stub_summary_for(admin, verified)

    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(bad_clustering)
      .then.returns(nil_repair)
      .then.returns(summary_response)

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    @event.reload
    assert_equal "ready", @event.you_should_meet_status
    assert_not @event.event_meeting_emails.map(&:user_id).include?(999999)
    assert_includes @event.event_meeting_emails.map(&:user_id), admin.id
  end

  test "generate! sets status to validating during repair" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    # First clustering has hallucinated ID
    bad_clustering = {
      tool_use: [{
        name: "cluster_attendees",
        input: {
          "groups" => [{
            "name" => "Test Group",
            "connection_theme" => "Testing",
            "talking_points" => ["Topic"],
            "user_ids" => [admin.id, verified.id, 999999]
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    # Repair fixes it
    good_clustering = {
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

    summary_response = stub_summary_for(admin, verified)

    statuses_seen = []
    # Capture status transitions
    @event.define_singleton_method(:update!) do |attrs|
      statuses_seen << attrs[:you_should_meet_status] if attrs[:you_should_meet_status]
      super(attrs)
    end

    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(bad_clustering)
      .then.returns(good_clustering)
      .then.returns(summary_response)

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    assert_includes statuses_seen, "validating"
    assert_equal "ready", @event.reload.you_should_meet_status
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
