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

    # Tagline flows through to persisted member_profiles
    group = @event.event_meeting_groups.first
    assert group.member_profiles.first["tagline"].present?, "Tagline should be persisted in member_profiles"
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

    groups_before = @event.event_meeting_groups.count

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    # Old groups should be preserved when Phase 1 fails
    assert_equal groups_before, @event.event_meeting_groups.reload.count
  end

  test "generate! preserves existing groups when Phase 1 fails" do
    # Create existing groups that should survive a failed regeneration
    old_group = @event.event_meeting_groups.create!(
      name: "Existing Group",
      connection_theme: "Already here",
      member_profiles: [{ "user_id" => users(:admin_user).id, "name" => "Admin", "summary" => "Test" }]
    )

    # Phase 1 returns nil (no tool_use) — clustering failed
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I can't cluster these",
      tool_use: nil,
      stop_reason: "end_turn"
    })

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    # Old group should still exist
    assert EventMeetingGroup.exists?(old_group.id), "Old groups should be preserved when Phase 1 fails"
    assert_equal "Existing Group", old_group.reload.name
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
            { "user_id" => admin.id, "name" => admin.name, "tagline" => "Great at admin things", "summary" => "Great admin" },
            { "user_id" => verified.id, "name" => verified.name, "tagline" => "Verified and ready", "summary" => "Great member" }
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

  test "generate! deduplicates users assigned to multiple groups" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    # LLM returns admin in both groups (duplicate)
    # Validation detects duplicates → repair returns nil → programmatic fix deduplicates
    clustering_response = {
      tool_use: [{
        name: "cluster_attendees",
        input: {
          "groups" => [
            { "name" => "Group A", "connection_theme" => "A", "talking_points" => ["T1"], "user_ids" => [admin.id, verified.id] },
            { "name" => "Group B", "connection_theme" => "B", "talking_points" => ["T2"], "user_ids" => [admin.id] }
          ]
        }
      }],
      stop_reason: "tool_use"
    }

    # Repair returns nil → falls through to programmatic fix
    nil_repair = { content: "Can't fix", tool_use: nil, stop_reason: "end_turn" }

    summary_a = { tool_use: [{ name: "write_introductions", input: { "member_profiles" => [
      { "user_id" => admin.id, "name" => admin.name, "tagline" => "Tag A1", "summary" => "S1" },
      { "user_id" => verified.id, "name" => verified.name, "tagline" => "Tag A2", "summary" => "S2" }
    ] } }], stop_reason: "tool_use" }

    # clustering → repair (nil) → programmatic fix → summary for surviving group
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(clustering_response)
      .then.returns(nil_repair)
      .then.returns(summary_a)

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    # Programmatic fix deduplicates (first-group-wins) and removes empty Group B
    groups = @event.event_meeting_groups.reload.order(:position)
    all_user_ids = groups.flat_map { |g| (g.member_profiles || []).map { |mp| (mp["user_id"] || mp[:user_id]).to_i } }
    assert_equal all_user_ids.size, all_user_ids.uniq.size, "No user should appear in multiple groups"

    # Group B should be removed (empty after dedup)
    assert_nil groups.find { |g| g.name == "Group B" }, "Empty Group B should be removed by programmatic fix"
    assert_includes all_user_ids, admin.id
    assert_includes all_user_ids, verified.id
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
    # Default group_size=8, min=max(8-2,2)=6. Group of 5 is undersized.
    attendee_ids = Set.new
    user_ids = []
    5.times do |i|
      u = User.create!(email_address: "under#{i}@example.com", name: "Under #{i}")
      attendee_ids.add(u.id)
      user_ids << u.id
    end
    groups_data = [{ "name" => "Tiny", "user_ids" => user_ids }]

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_clustering, groups_data, attendee_ids)

    assert_not result[:valid]
    assert result[:errors][:undersized].any? { |g| g[:name] == "Tiny" }
  end

  test "validate_clustering detects oversized groups" do
    # Default group_size=8, max=8+4=12. Group of 13 is oversized.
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
    # Default group_size=8, min=6. Need 6+ members for a valid group.
    extra_users = 4.times.map { |i| User.create!(email_address: "clean#{i}@example.com", name: "Clean #{i}") }
    extra_users.each { |u| attendee_ids.add(u.id) }
    all_ids = [admin.id, verified.id] + extra_users.map(&:id)
    groups_data = [{ "name" => "G1", "user_ids" => all_ids }]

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

  # ── Group size + custom instructions tests ──

  test "generate! with custom group_size passes size to prompt" do
    @event.update!(ysm_group_size: 6)
    stub_clustering_response
    stub_summary_response

    service = YouShouldMeetService.new(event: @event)

    # Verify the prompt includes the custom group size
    prompt_captured = nil
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).with { |**kwargs|
      prompt_captured ||= kwargs[:messages]&.first&.dig(:content)
      true
    }.returns(
      {
        tool_use: [{
          name: "cluster_attendees",
          input: {
            "groups" => [{
              "name" => "Test",
              "connection_theme" => "Testing",
              "talking_points" => ["Topic"],
              "user_ids" => [users(:admin_user).id, users(:verified_user).id]
            }]
          }
        }],
        stop_reason: "tool_use"
      }
    ).then.returns(stub_summary_for(users(:admin_user), users(:verified_user)))

    service.generate!

    assert_match(/target 6/, prompt_captured, "Prompt should reference target group size of 6")
  end

  test "generate! with custom_instructions includes them in prompt" do
    @event.update!(ysm_custom_instructions: "Put Alice and Bob in different groups")
    stub_clustering_response
    stub_summary_response

    service = YouShouldMeetService.new(event: @event)

    prompt_captured = nil
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).with { |**kwargs|
      prompt_captured ||= kwargs[:messages]&.first&.dig(:content)
      true
    }.returns(
      {
        tool_use: [{
          name: "cluster_attendees",
          input: {
            "groups" => [{
              "name" => "Test",
              "connection_theme" => "Testing",
              "talking_points" => ["Topic"],
              "user_ids" => [users(:admin_user).id, users(:verified_user).id]
            }]
          }
        }],
        stop_reason: "tool_use"
      }
    ).then.returns(stub_summary_for(users(:admin_user), users(:verified_user)))

    service.generate!

    assert_match(/Put Alice and Bob in different groups/, prompt_captured, "Prompt should include custom instructions")
  end

  test "validate_clustering uses dynamic bounds from group_size" do
    @event.update!(ysm_group_size: 6)
    service = YouShouldMeetService.new(event: @event)

    # With group_size=6: min=4, max=10
    # A group of 3 members should be undersized with group_size=6
    ids = []
    3.times { |i| ids << User.create!(email_address: "dyn#{i}@example.com", name: "Dyn #{i}").id }
    attendee_ids = Set.new(ids)
    groups_data = [{ "name" => "Small", "user_ids" => ids }]

    result = service.send(:validate_clustering, groups_data, attendee_ids)
    assert_not result[:valid]
    assert result[:errors][:undersized].any? { |g| g[:name] == "Small" }
  end

  test "mp_user_id handles string and symbol keys" do
    service = YouShouldMeetService.new(event: @event)
    assert_equal 42, service.send(:mp_user_id, { "user_id" => 42 })
    assert_equal 42, service.send(:mp_user_id, { user_id: 42 })
    assert_equal 42, service.send(:mp_user_id, { "user_id" => "42" })
    assert_equal 0, service.send(:mp_user_id, {})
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
            { "user_id" => admin.id, "name" => admin.name, "tagline" => "Built the platform 50K Bay Area civic activists use daily", "summary" => "A civic leader from SF." },
            { "user_id" => verified.id, "name" => verified.name, "tagline" => "The coalition builder who got three rival groups to co-sign", "summary" => "A housing advocate." }
          ]
        }
      }],
      stop_reason: "tool_use"
    }
  end
end
