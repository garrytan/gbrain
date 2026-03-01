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
    stub_new_pipeline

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

    stub_new_pipeline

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

  test "generate! uses fallback profiles when summary phase fails" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    theme_response = {
      tool_use: [{
        name: "define_groups",
        input: {
          "groups" => [{
            "name" => "Test Group",
            "connection_theme" => "Testing",
            "description_for_matching" => "People who test things."
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    embedding = Array.new(1536) { 0.5 }
    EmbeddingService.stubs(:embed_batch).returns([embedding])   # themes
      .then.returns([embedding, embedding])                      # profiles

    failed_summary = { content: "Error", tool_use: nil, stop_reason: "end_turn" }

    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(theme_response)
      .then.returns(failed_summary)

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    group = @event.event_meeting_groups.first
    assert_not_nil group
    # Fallback profiles should have user_id and name but empty summary
    profiles = group.member_profiles
    assert profiles.any? { |p| p["user_id"] == admin.id }
    assert profiles.any? { |p| p["summary"].blank? }
  end

  # ── Group size + custom instructions tests ──

  test "generate! with custom group_size passes size to theme prompt" do
    @event.update!(ysm_group_size: 6)

    theme_response = {
      tool_use: [{
        name: "define_groups",
        input: {
          "groups" => [{
            "name" => "Test",
            "connection_theme" => "Testing",
            "description_for_matching" => "Testers who test."
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    embedding = Array.new(1536) { 0.5 }
    EmbeddingService.stubs(:embed_batch).returns([embedding])
      .then.returns([embedding, embedding])

    prompt_captured = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |**kwargs|
      prompt_captured ||= kwargs[:messages]&.first&.dig(:content)
      true
    }.returns(theme_response)
      .then.returns(stub_summary_for(users(:admin_user), users(:verified_user)))

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    assert_match(/~6 people/, prompt_captured, "Theme prompt should reference target group size of 6")
  end

  test "generate! with custom_instructions includes them in theme prompt" do
    @event.update!(ysm_custom_instructions: "Put Alice and Bob in different groups")

    theme_response = {
      tool_use: [{
        name: "define_groups",
        input: {
          "groups" => [{
            "name" => "Test",
            "connection_theme" => "Testing",
            "description_for_matching" => "Testers who test."
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    embedding = Array.new(1536) { 0.5 }
    EmbeddingService.stubs(:embed_batch).returns([embedding])
      .then.returns([embedding, embedding])

    prompt_captured = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |**kwargs|
      prompt_captured ||= kwargs[:messages]&.first&.dig(:content)
      true
    }.returns(theme_response)
      .then.returns(stub_summary_for(users(:admin_user), users(:verified_user)))

    service = YouShouldMeetService.new(event: @event)
    service.generate!

    assert_match(/Put Alice and Bob in different groups/, prompt_captured, "Theme prompt should include custom instructions")
  end

  # ── embed_and_assign tests ──

  test "embed_and_assign assigns attendees to nearest group and persists embeddings" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendees = [admin, verified]

    groups = [
      { "name" => "Housing", "connection_theme" => "Housing", "description_for_matching" => "Housing advocates" },
      { "name" => "Tech", "connection_theme" => "Technology", "description_for_matching" => "Tech builders" }
    ]

    # admin closer to group 0 (housing), verified closer to group 1 (tech)
    admin_embedding = Array.new(1536) { |i| i.even? ? 0.9 : 0.1 }
    verified_embedding = Array.new(1536) { |i| i.even? ? 0.1 : 0.9 }
    theme_housing = Array.new(1536) { |i| i.even? ? 0.8 : 0.2 }
    theme_tech = Array.new(1536) { |i| i.even? ? 0.2 : 0.8 }

    EmbeddingService.stubs(:embed_batch).returns([admin_embedding, verified_embedding])

    service = YouShouldMeetService.new(event: @event)
    groups_data = service.send(:embed_and_assign, attendees, groups, [theme_housing, theme_tech])

    # With only 2 attendees, groups with ≤ absorb_threshold members get merged.
    # Both users should be assigned somewhere (no data loss).
    all_user_ids = groups_data.flat_map { |gd| gd["user_ids"] }
    assert_includes all_user_ids, admin.id, "Admin should be assigned"
    assert_includes all_user_ids, verified.id, "Verified should be assigned"
    assert groups_data.none? { |gd| gd["user_ids"].empty? }, "No empty groups"

    # Embeddings should be persisted
    admin.reload
    verified.reload
    assert_not_nil admin.profile_embedding, "Admin's profile_embedding should be persisted"
    assert_not_nil verified.profile_embedding, "Verified's profile_embedding should be persisted"
  end

  test "embed_and_assign raises when embed_batch returns nil" do
    admin = users(:admin_user)
    attendees = [admin]
    groups = [{ "name" => "G1", "connection_theme" => "Theme", "description_for_matching" => "Description" }]

    EmbeddingService.stubs(:embed_batch).returns(nil)

    service = YouShouldMeetService.new(event: @event)
    assert_raises(RuntimeError, /embed_batch returned/) do
      service.send(:embed_and_assign, attendees, groups, [Array.new(1536) { 0.5 }])
    end
  end

  test "embed_and_assign raises when embed_batch returns wrong count for attendees" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendees = [admin, verified]
    groups = [{ "name" => "G1", "connection_theme" => "Theme", "description_for_matching" => "Description" }]

    # Return 1 embedding for 2 attendees — the exact production bug
    EmbeddingService.stubs(:embed_batch).returns([Array.new(1536) { 0.5 }])

    service = YouShouldMeetService.new(event: @event)
    error = assert_raises(RuntimeError) do
      service.send(:embed_and_assign, attendees, groups, [Array.new(1536) { 0.5 }])
    end
    assert_match(/1.*embeddings for 2 attendees/, error.message)
  end

  test "embed_and_assign raises when theme embedding count mismatches groups" do
    admin = users(:admin_user)
    attendees = [admin]
    groups = [
      { "name" => "G1", "connection_theme" => "T1", "description_for_matching" => "Desc 1" },
      { "name" => "G2", "connection_theme" => "T2", "description_for_matching" => "Desc 2" }
    ]

    profile_emb = Array.new(1536) { 0.5 }
    theme_emb = Array.new(1536) { 0.5 }

    # Return correct count for profiles, but wrong count for themes
    EmbeddingService.stubs(:embed_batch)
      .returns([profile_emb])   # 1 profile embedding (correct for 1 attendee)
      .then.returns([theme_emb]) # 1 theme embedding (wrong — should be 2 for 2 groups)

    service = YouShouldMeetService.new(event: @event)
    error = assert_raises(RuntimeError) do
      # Pass nil for theme_embeddings to force recomputation
      service.send(:embed_and_assign, attendees, groups, nil)
    end
    assert_match(/1.*theme embeddings for 2 groups/, error.message)
  end

  test "embed_and_assign uses blank guard for empty profiles" do
    admin = users(:admin_user)
    attendees = [admin]
    groups = [{ "name" => "G1", "connection_theme" => "Theme", "description_for_matching" => "Description" }]

    theme_emb = Array.new(1536) { 0.5 }
    profile_emb = Array.new(1536) { 0.5 }

    # Verify that blank profiles get a fallback text (check that embed_batch is called with non-blank text)
    captured_texts = nil
    EmbeddingService.stubs(:embed_batch).with { |texts|
      captured_texts = texts
      true
    }.returns([profile_emb])

    service = YouShouldMeetService.new(event: @event)
    service.send(:embed_and_assign, attendees, groups, [theme_emb])

    assert captured_texts.all?(&:present?), "All profile texts should be non-blank"
  end

  test "embed_and_assign drops empty groups from output" do
    admin = users(:admin_user)
    verified = users(:verified_user)
    attendees = [admin, verified]

    # Two groups but both attendees will match group 0, leaving group 1 empty
    groups = [
      { "name" => "Housing", "connection_theme" => "Housing", "description_for_matching" => "Housing advocates" },
      { "name" => "Unmatched", "connection_theme" => "Other", "description_for_matching" => "Something nobody matches" }
    ]

    embedding = Array.new(1536) { 0.5 }
    far_embedding = Array.new(1536) { |i| i.even? ? -0.9 : 0.9 }

    EmbeddingService.stubs(:embed_batch).returns([embedding, embedding])

    service = YouShouldMeetService.new(event: @event)
    groups_data = service.send(:embed_and_assign, attendees, groups, [embedding, far_embedding])

    # Empty group should be dropped
    assert groups_data.none? { |gd| gd["user_ids"].empty? }, "No empty groups should remain"
    assert groups_data.all? { |gd| gd["user_ids"].size > 0 }
  end

  test "embed_and_assign recomputes theme embeddings when not provided" do
    admin = users(:admin_user)
    attendees = [admin]
    groups = [{ "name" => "G1", "connection_theme" => "Theme", "description_for_matching" => "Housing advocates" }]

    embedding = Array.new(1536) { 0.5 }

    call_count = 0
    EmbeddingService.stubs(:embed_batch).with { call_count += 1; true }.returns([embedding])

    service = YouShouldMeetService.new(event: @event)
    # Pass nil theme_embeddings — should compute fresh
    service.send(:embed_and_assign, attendees, groups, nil)

    assert_equal 2, call_count, "Should call embed_batch twice: once for profiles, once for themes"
  end

  # ── define_themes tests ──

  test "define_themes returns groups and theme_embeddings on success" do
    theme_response = {
      tool_use: [{
        name: "define_groups",
        input: {
          "groups" => [
            { "name" => "Housing Builders", "connection_theme" => "Housing reform", "description_for_matching" => "People building affordable housing tools and advocating for zoning reform in San Francisco." },
            { "name" => "Education Reformers", "connection_theme" => "Education", "description_for_matching" => "Educators and parents focused on bilingual education, STEM programs, and school safety." }
          ]
        }
      }],
      stop_reason: "tool_use"
    }

    embedding_a = Array.new(1536) { |i| i.even? ? 0.5 : -0.5 }
    embedding_b = Array.new(1536) { |i| i.even? ? -0.5 : 0.5 }

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns(theme_response)
    EmbeddingService.stubs(:embed_batch).returns([embedding_a, embedding_b])

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:define_themes, User.where(id: [users(:admin_user).id, users(:verified_user).id]))

    assert_not_nil result
    assert_equal 2, result[:groups].size
    assert_equal "Housing Builders", result[:groups][0]["name"]
    assert_equal 2, result[:theme_embeddings].size
  end

  test "define_themes returns nil when LLM returns no tool_use" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Error", tool_use: nil, stop_reason: "end_turn" })

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:define_themes, User.where(id: [users(:admin_user).id]))

    assert_nil result
  end

  test "define_themes uses fallback after all validation attempts fail" do
    always_similar_response = {
      tool_use: [{
        name: "define_groups",
        input: {
          "groups" => [
            { "name" => "Housing A", "connection_theme" => "Housing", "description_for_matching" => "Housing advocates building affordable homes." },
            { "name" => "Housing B", "connection_theme" => "Housing", "description_for_matching" => "Housing advocates building affordable homes." }
          ]
        }
      }],
      stop_reason: "tool_use"
    }

    # Identical embeddings = distance 0 (always too similar)
    identical = Array.new(1536) { 0.5 }

    AnthropicAdapter.any_instance.unstub(:chat)
    # Returns similar themes every time (MAX_THEME_VALIDATION_ATTEMPTS + 1 fallback call)
    AnthropicAdapter.any_instance.stubs(:chat).returns(always_similar_response)
    EmbeddingService.stubs(:embed_batch).returns([identical, identical])

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:define_themes, User.where(id: [users(:admin_user).id, users(:verified_user).id]))

    # Should still return groups (use-anyway path), not nil
    assert_not_nil result, "define_themes should use fallback when all validation attempts fail"
    assert_equal 2, result[:groups].size
    assert_equal "Housing A", result[:groups][0]["name"]
    assert_not_nil result[:theme_embeddings]
  end

  test "define_themes retries when themes are too similar" do
    similar_themes = {
      tool_use: [{
        name: "define_groups",
        input: {
          "groups" => [
            { "name" => "Housing A", "connection_theme" => "Housing", "description_for_matching" => "Housing advocates in SF building affordable homes." },
            { "name" => "Housing B", "connection_theme" => "Housing", "description_for_matching" => "Housing advocates in SF building affordable homes." }
          ]
        }
      }],
      stop_reason: "tool_use"
    }

    distinct_themes = {
      tool_use: [{
        name: "define_groups",
        input: {
          "groups" => [
            { "name" => "Housing Builders", "connection_theme" => "Housing", "description_for_matching" => "People who build affordable housing and advocate zoning reform." },
            { "name" => "Tech for Civic Good", "connection_theme" => "Technology", "description_for_matching" => "Engineers and entrepreneurs applying technology to civic problems." }
          ]
        }
      }],
      stop_reason: "tool_use"
    }

    # Identical embeddings = distance 0 (too similar)
    identical_embedding = Array.new(1536) { 0.5 }
    # Distinct embeddings
    embedding_a = Array.new(1536) { |i| i.even? ? 0.5 : -0.5 }
    embedding_b = Array.new(1536) { |i| i.even? ? -0.5 : 0.5 }

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(similar_themes)
      .then.returns(distinct_themes)

    call_count = 0
    EmbeddingService.stubs(:embed_batch).with { call_count += 1; true }
      .returns([identical_embedding, identical_embedding])
      .then.returns([embedding_a, embedding_b])

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:define_themes, User.where(id: [users(:admin_user).id, users(:verified_user).id]))

    assert_not_nil result
    assert_equal "Housing Builders", result[:groups][0]["name"]
    assert call_count >= 2, "Should have called embed_batch at least twice (validation retried)"
  end

  # ── validate_theme_distinctness tests ──

  test "validate_theme_distinctness returns valid for distinct themes" do
    groups = [
      { "name" => "A", "description_for_matching" => "Housing" },
      { "name" => "B", "description_for_matching" => "Education" }
    ]
    embedding_a = Array.new(1536) { |i| i.even? ? 0.5 : -0.5 }
    embedding_b = Array.new(1536) { |i| i.even? ? -0.5 : 0.5 }
    EmbeddingService.stubs(:embed_batch).returns([embedding_a, embedding_b])

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_theme_distinctness, groups)

    assert result[:valid]
    assert_equal 2, result[:theme_embeddings].size
  end

  test "validate_theme_distinctness returns invalid for similar themes" do
    groups = [
      { "name" => "A", "description_for_matching" => "Housing" },
      { "name" => "B", "description_for_matching" => "Housing" }
    ]
    identical = Array.new(1536) { 0.5 }
    EmbeddingService.stubs(:embed_batch).returns([identical, identical])

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_theme_distinctness, groups)

    assert_not result[:valid]
    assert_match(/too similar/, result[:feedback])
  end

  test "validate_theme_distinctness passes when embeddings fail" do
    groups = [{ "name" => "A", "description_for_matching" => "Housing" }]
    EmbeddingService.stubs(:embed_batch).returns(nil)

    service = YouShouldMeetService.new(event: @event)
    result = service.send(:validate_theme_distinctness, groups)

    assert result[:valid], "Should pass validation when embeddings are unavailable"
  end

  # ── cosine_distance tests ──

  test "cosine_distance returns 0 for identical vectors" do
    service = YouShouldMeetService.new(event: @event)
    v = [1.0, 0.0, 0.0]
    assert_in_delta 0.0, service.send(:cosine_distance, v, v), 0.0001
  end

  test "cosine_distance returns ~1 for orthogonal vectors" do
    service = YouShouldMeetService.new(event: @event)
    a = [1.0, 0.0, 0.0]
    b = [0.0, 1.0, 0.0]
    assert_in_delta 1.0, service.send(:cosine_distance, a, b), 0.0001
  end

  test "cosine_distance returns ~2 for opposite vectors" do
    service = YouShouldMeetService.new(event: @event)
    a = [1.0, 0.0]
    b = [-1.0, 0.0]
    assert_in_delta 2.0, service.send(:cosine_distance, a, b), 0.0001
  end

  test "cosine_distance returns 1.0 for zero vector" do
    service = YouShouldMeetService.new(event: @event)
    a = [1.0, 2.0]
    b = [0.0, 0.0]
    assert_in_delta 1.0, service.send(:cosine_distance, a, b), 0.0001
  end

  # ── split_and_absorb! tests ──

  test "split_and_absorb! is no-op when groups are correctly sized" do
    service = YouShouldMeetService.new(event: @event)
    groups_data = [
      { "name" => "G1", "connection_theme" => "T1", "description_for_matching" => "D1", "user_ids" => [1, 2, 3, 4, 5] },
      { "name" => "G2", "connection_theme" => "T2", "description_for_matching" => "D2", "user_ids" => [6, 7, 8, 9, 10] }
    ]
    assignments = (1..10).map { |i| { user_id: i, group_idx: i <= 5 ? 0 : 1, distances: [0.1, 0.5] } }

    service.send(:split_and_absorb!, assignments, groups_data, min_size: 4, max_size: 8, target_size: 5, absorb_threshold: 3)
    assert_equal 2, groups_data.size
    assert_equal [1, 2, 3, 4, 5], groups_data[0]["user_ids"]
    assert_equal [6, 7, 8, 9, 10], groups_data[1]["user_ids"]
  end

  # ── split_oversized! tests ──

  test "split_oversized! splits large group into sub-groups" do
    service = YouShouldMeetService.new(event: @event)
    # 25 members in one group, max_size=12, target_size=8 → ceil(25/8) = 4 sub-groups
    groups_data = [
      { "name" => "Big Group", "connection_theme" => "Theme", "description_for_matching" => "Desc", "user_ids" => (1..25).to_a }
    ]
    assignments = (1..25).map { |i| { user_id: i, group_idx: 0, distances: [i * 0.01] } }

    service.send(:split_oversized!, assignments, groups_data, target_size: 8, max_size: 12)

    assert_equal 4, groups_data.size, "Should split into 4 sub-groups"
    groups_data.each do |gd|
      assert gd["user_ids"].size <= 12, "Sub-group '#{gd['name']}' has #{gd['user_ids'].size} members (max 12)"
      assert gd["user_ids"].size >= 1, "Sub-group should have at least 1 member"
    end
    all_ids = groups_data.flat_map { |gd| gd["user_ids"] }.sort
    assert_equal (1..25).to_a, all_ids, "All members should be assigned to exactly one sub-group"
  end

  test "split_oversized! names sub-groups with (N of M) pattern" do
    service = YouShouldMeetService.new(event: @event)
    groups_data = [
      { "name" => "Tech Founders", "connection_theme" => "Tech", "description_for_matching" => "Desc", "user_ids" => (1..20).to_a }
    ]
    assignments = (1..20).map { |i| { user_id: i, group_idx: 0, distances: [i * 0.01] } }

    service.send(:split_oversized!, assignments, groups_data, target_size: 8, max_size: 10)

    # ceil(20/8) = 3 sub-groups
    assert_equal 3, groups_data.size
    assert_equal "Tech Founders", groups_data[0]["name"]
    assert_equal "Tech Founders (1 of 3)", groups_data[1]["name"]
    assert_equal "Tech Founders (2 of 3)", groups_data[2]["name"]
  end

  test "split_oversized! inherits connection_theme and description_for_matching" do
    service = YouShouldMeetService.new(event: @event)
    groups_data = [
      { "name" => "Housing", "connection_theme" => "Housing reform", "description_for_matching" => "Housing advocates", "user_ids" => (1..16).to_a }
    ]
    assignments = (1..16).map { |i| { user_id: i, group_idx: 0, distances: [i * 0.01] } }

    service.send(:split_oversized!, assignments, groups_data, target_size: 8, max_size: 10)

    groups_data.each do |gd|
      assert_equal "Housing reform", gd["connection_theme"]
      assert_equal "Housing advocates", gd["description_for_matching"]
    end
  end

  test "split_oversized! is no-op when all groups within max_size" do
    service = YouShouldMeetService.new(event: @event)
    groups_data = [
      { "name" => "G1", "connection_theme" => "T1", "description_for_matching" => "D1", "user_ids" => [1, 2, 3] },
      { "name" => "G2", "connection_theme" => "T2", "description_for_matching" => "D2", "user_ids" => [4, 5, 6] }
    ]
    assignments = (1..6).map { |i| { user_id: i, group_idx: i <= 3 ? 0 : 1, distances: [0.1, 0.5] } }

    service.send(:split_oversized!, assignments, groups_data, target_size: 8, max_size: 12)
    assert_equal 2, groups_data.size
  end

  # ── absorb_stragglers! tests ──

  test "absorb_stragglers! dissolves small groups into nearest fit" do
    service = YouShouldMeetService.new(event: @event)
    # G2 has 2 members (≤ absorb_threshold=3), G1 has room
    groups_data = [
      { "name" => "G1", "connection_theme" => "T1", "user_ids" => [1, 2, 3, 4, 5] },
      { "name" => "G2", "connection_theme" => "T2", "user_ids" => [6, 7] }
    ]
    assignments = [
      { user_id: 1, group_idx: 0, distances: [0.1, 0.9] },
      { user_id: 2, group_idx: 0, distances: [0.2, 0.8] },
      { user_id: 3, group_idx: 0, distances: [0.15, 0.85] },
      { user_id: 4, group_idx: 0, distances: [0.12, 0.88] },
      { user_id: 5, group_idx: 0, distances: [0.18, 0.82] },
      { user_id: 6, group_idx: 1, distances: [0.3, 0.1] },  # closer to G1 than G2... but G1 is index 0
      { user_id: 7, group_idx: 1, distances: [0.4, 0.2] }
    ]

    service.send(:absorb_stragglers!, assignments, groups_data, absorb_threshold: 3, max_size: 12)

    assert_equal 0, groups_data[1]["user_ids"].size, "Straggler group should be dissolved"
    assert_equal 7, groups_data[0]["user_ids"].size, "All members should move to G1"
    assert_includes groups_data[0]["user_ids"], 6
    assert_includes groups_data[0]["user_ids"], 7
  end

  test "absorb_stragglers! skips groups above absorb_threshold" do
    service = YouShouldMeetService.new(event: @event)
    # G2 has 4 members, absorb_threshold=3 → should NOT be absorbed
    groups_data = [
      { "name" => "G1", "connection_theme" => "T1", "user_ids" => [1, 2, 3, 4, 5] },
      { "name" => "G2", "connection_theme" => "T2", "user_ids" => [6, 7, 8, 9] }
    ]
    assignments = (1..9).map { |i| { user_id: i, group_idx: i <= 5 ? 0 : 1, distances: [0.1, 0.5] } }

    service.send(:absorb_stragglers!, assignments, groups_data, absorb_threshold: 3, max_size: 12)

    assert_equal 4, groups_data[1]["user_ids"].size, "Group above threshold should be preserved"
  end

  test "absorb_stragglers! leaves straggler when no group has room" do
    service = YouShouldMeetService.new(event: @event)
    # G1 has 5 members (above absorb_threshold), G2 is a straggler with 1 member
    # G1 is at max_size=5, so there's no room for user 6
    groups_data = [
      { "name" => "G1", "connection_theme" => "T1", "user_ids" => [1, 2, 3, 4, 5] },
      { "name" => "G2", "connection_theme" => "T2", "user_ids" => [6] }
    ]
    assignments = [
      { user_id: 1, group_idx: 0, distances: [0.1, 0.9] },
      { user_id: 2, group_idx: 0, distances: [0.2, 0.8] },
      { user_id: 3, group_idx: 0, distances: [0.15, 0.85] },
      { user_id: 4, group_idx: 0, distances: [0.12, 0.88] },
      { user_id: 5, group_idx: 0, distances: [0.18, 0.82] },
      { user_id: 6, group_idx: 1, distances: [0.5, 0.1] }
    ]

    # max_size=5 means G1 is full — straggler user 6 has nowhere to go
    service.send(:absorb_stragglers!, assignments, groups_data, absorb_threshold: 3, max_size: 5)

    assert_equal [6], groups_data[1]["user_ids"], "Straggler should be preserved when no room"
    assert_equal 5, groups_data[0]["user_ids"].size, "Full group should not grow"
  end

  # ── split_and_absorb! interaction tests ──

  test "split_and_absorb! handles absorption pushing group over max then split fixes it" do
    service = YouShouldMeetService.new(event: @event)
    # G1 has 11 members (under max_size=12), G2 has 2 (straggler)
    # After absorb: G1 has 13 (over max). Split should fix it.
    groups_data = [
      { "name" => "G1", "connection_theme" => "T1", "description_for_matching" => "D1", "user_ids" => (1..11).to_a },
      { "name" => "G2", "connection_theme" => "T2", "description_for_matching" => "D2", "user_ids" => [12, 13] }
    ]
    # Stragglers closer to G1
    assignments = (1..13).map do |i|
      { user_id: i, group_idx: i <= 11 ? 0 : 1, distances: [i * 0.01, 0.9] }
    end

    service.send(:split_and_absorb!, assignments, groups_data, min_size: 6, max_size: 12, target_size: 8, absorb_threshold: 3)

    # All groups should now be within bounds
    groups_data.each do |gd|
      next if gd["user_ids"].empty?
      assert gd["user_ids"].size <= 12, "Group '#{gd['name']}' has #{gd['user_ids'].size} members (max 12)"
    end
    # All 13 members should be assigned
    all_ids = groups_data.flat_map { |gd| gd["user_ids"] }.sort
    assert_equal (1..13).to_a, all_ids
  end

  test "split_and_absorb! drops empty groups" do
    service = YouShouldMeetService.new(event: @event)
    groups_data = [
      { "name" => "G1", "connection_theme" => "T1", "description_for_matching" => "D1", "user_ids" => [1, 2, 3, 4, 5] },
      { "name" => "Empty", "connection_theme" => "T2", "description_for_matching" => "D2", "user_ids" => [] }
    ]
    assignments = (1..5).map { |i| { user_id: i, group_idx: 0, distances: [0.1, 0.9] } }

    service.send(:split_and_absorb!, assignments, groups_data, min_size: 4, max_size: 12, target_size: 8, absorb_threshold: 3)

    assert_equal 1, groups_data.size, "Empty group should be dropped"
    assert_equal "G1", groups_data[0]["name"]
  end

  test "split_and_absorb! production-scale skewed distribution" do
    service = YouShouldMeetService.new(event: @event)
    # Simulate production: 30 members, one group with 25 (the bug), two small groups
    groups_data = [
      { "name" => "Huge Group", "connection_theme" => "Tech", "description_for_matching" => "Tech founders", "user_ids" => (1..25).to_a },
      { "name" => "Tiny Group", "connection_theme" => "Housing", "description_for_matching" => "Housing people", "user_ids" => [26, 27] },
      { "name" => "Normal Group", "connection_theme" => "Education", "description_for_matching" => "Educators", "user_ids" => [28, 29, 30] }
    ]
    assignments = (1..30).map do |i|
      gidx = i <= 25 ? 0 : (i <= 27 ? 1 : 2)
      { user_id: i, group_idx: gidx, distances: [i * 0.01, 0.5, 0.5] }
    end

    service.send(:split_and_absorb!, assignments, groups_data, min_size: 6, max_size: 12, target_size: 8, absorb_threshold: 3)

    # No group should exceed max_size
    groups_data.each do |gd|
      next if gd["user_ids"].empty?
      assert gd["user_ids"].size <= 12, "Group '#{gd['name']}' has #{gd['user_ids'].size} members (max 12)"
    end

    # All 30 members should be assigned (no data loss)
    all_ids = groups_data.flat_map { |gd| gd["user_ids"] }.sort
    assert_equal (1..30).to_a, all_ids, "All members must be assigned"

    # No empty groups should remain
    assert groups_data.all? { |gd| gd["user_ids"].size > 0 }, "No empty groups should remain"
  end

  # ── move_member! tests ──

  test "move_member! atomically updates both data structures" do
    service = YouShouldMeetService.new(event: @event)
    groups_data = [
      { "name" => "G1", "user_ids" => [1, 2, 3] },
      { "name" => "G2", "user_ids" => [4, 5] }
    ]
    assignments = [
      { user_id: 1, group_idx: 0, distances: [0.1, 0.5] },
      { user_id: 2, group_idx: 0, distances: [0.2, 0.4] },
      { user_id: 3, group_idx: 0, distances: [0.3, 0.3] },
      { user_id: 4, group_idx: 1, distances: [0.5, 0.1] },
      { user_id: 5, group_idx: 1, distances: [0.6, 0.2] }
    ]

    service.send(:move_member!, assignments, groups_data, 2, 0, 1)

    assert_equal [1, 3], groups_data[0]["user_ids"]
    assert_equal [4, 5, 2], groups_data[1]["user_ids"]
    assert_equal 1, assignments.find { |a| a[:user_id] == 2 }[:group_idx]
  end

  test "move_member! guards against missing user_id in source" do
    service = YouShouldMeetService.new(event: @event)
    groups_data = [
      { "name" => "G1", "user_ids" => [1, 2] },
      { "name" => "G2", "user_ids" => [3] }
    ]
    assignments = [
      { user_id: 1, group_idx: 0, distances: [0.1, 0.5] },
      { user_id: 2, group_idx: 0, distances: [0.2, 0.4] },
      { user_id: 3, group_idx: 1, distances: [0.5, 0.1] }
    ]

    # Try to move user 99 from G1 — doesn't exist, should be a no-op
    service.send(:move_member!, assignments, groups_data, 99, 0, 1)

    assert_equal [1, 2], groups_data[0]["user_ids"]
    assert_equal [3], groups_data[1]["user_ids"]
  end

  test "summarize_single_group returns member_profiles key for empty user_ids" do
    gd = { "name" => "Empty Group", "connection_theme" => "Test", "user_ids" => [] }
    attendees_by_id = { users(:admin_user).id => users(:admin_user) }

    service = YouShouldMeetService.new(event: @event)
    service.instance_variable_set(:@phase2_warnings, Concurrent::Array.new)
    result = service.send(:summarize_single_group, gd, attendees_by_id)

    assert_equal "Empty Group", result["name"]
    assert_equal [], result["member_profiles"]
    assert_equal [], result["talking_points"]
  end

  test "summarize_single_group returns member_profiles key for unknown user_ids" do
    gd = { "name" => "Ghost Group", "connection_theme" => "Test", "user_ids" => [999999] }
    attendees_by_id = { users(:admin_user).id => users(:admin_user) }

    service = YouShouldMeetService.new(event: @event)
    service.instance_variable_set(:@phase2_warnings, Concurrent::Array.new)
    result = service.send(:summarize_single_group, gd, attendees_by_id)

    assert_equal "Ghost Group", result["name"]
    assert_equal [], result["member_profiles"]
    assert_equal [], result["talking_points"]
    assert service.instance_variable_get(:@phase2_warnings).any? { |w| w.include?("Ghost Group") }
  end

  test "absorb_stragglers! does not absorb into empty groups" do
    service = YouShouldMeetService.new(event: @event)
    # G1 has 5 members (above threshold), G2 is empty, G3 is a straggler (2 members)
    # G3 members are closest to G2 by theme distance, but G2 is empty — should go to G1
    groups_data = [
      { "name" => "G1", "connection_theme" => "T1", "user_ids" => [1, 2, 3, 4, 5] },
      { "name" => "G2-Empty", "connection_theme" => "T2", "user_ids" => [] },
      { "name" => "G3-Straggler", "connection_theme" => "T3", "user_ids" => [6, 7] }
    ]
    assignments = [
      { user_id: 1, group_idx: 0, distances: [0.1, 0.9, 0.9] },
      { user_id: 2, group_idx: 0, distances: [0.2, 0.8, 0.8] },
      { user_id: 3, group_idx: 0, distances: [0.15, 0.85, 0.85] },
      { user_id: 4, group_idx: 0, distances: [0.12, 0.88, 0.88] },
      { user_id: 5, group_idx: 0, distances: [0.18, 0.82, 0.82] },
      # Straggler members: closest to G2 (0.05), then G1 (0.3)
      { user_id: 6, group_idx: 2, distances: [0.3, 0.05, 0.1] },
      { user_id: 7, group_idx: 2, distances: [0.4, 0.06, 0.2] }
    ]

    service.send(:absorb_stragglers!, assignments, groups_data, absorb_threshold: 3, max_size: 12)

    assert_equal [], groups_data[1]["user_ids"], "Empty group should not receive stragglers"
    assert_includes groups_data[0]["user_ids"], 6, "Straggler should go to nearest non-empty group"
    assert_includes groups_data[0]["user_ids"], 7, "Straggler should go to nearest non-empty group"
  end

  test "absorb_stragglers! preserves straggler when only empty groups have room" do
    service = YouShouldMeetService.new(event: @event)
    # G1 at max_size (12), G2 empty, G3 is a straggler (2 members)
    # G3 can't go to G1 (full) or G2 (empty) — should stay intact
    groups_data = [
      { "name" => "G1-Full", "connection_theme" => "T1", "user_ids" => (1..12).to_a },
      { "name" => "G2-Empty", "connection_theme" => "T2", "user_ids" => [] },
      { "name" => "G3-Straggler", "connection_theme" => "T3", "user_ids" => [13, 14] }
    ]
    assignments = (1..12).map { |id| { user_id: id, group_idx: 0, distances: [0.1, 0.5, 0.9] } }
    assignments += [
      { user_id: 13, group_idx: 2, distances: [0.3, 0.05, 0.1] },
      { user_id: 14, group_idx: 2, distances: [0.4, 0.06, 0.2] }
    ]

    service.send(:absorb_stragglers!, assignments, groups_data, absorb_threshold: 3, max_size: 12)

    assert_equal [13, 14], groups_data[2]["user_ids"], "Straggler should be preserved when no eligible target exists"
    assert_equal [], groups_data[1]["user_ids"], "Empty group should remain empty"
  end

  test "summarize_single_group uses fallback when LLM returns empty member_profiles" do
    admin = users(:admin_user)
    gd = { "name" => "Test Group", "connection_theme" => "Testing", "user_ids" => [admin.id] }
    attendees_by_id = { admin.id => admin }

    # LLM returns valid tool_use but with empty member_profiles array
    empty_response = {
      tool_use: [{
        name: "write_introductions",
        input: {
          "talking_points" => ["Point 1"],
          "member_profiles" => []
        }
      }],
      stop_reason: "tool_use"
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(empty_response)

    service = YouShouldMeetService.new(event: @event)
    service.instance_variable_set(:@phase2_warnings, Concurrent::Array.new)
    result = service.send(:summarize_single_group, gd, attendees_by_id)

    # Should use fallback profiles, not empty array
    assert result["member_profiles"].any?, "Should use fallback profiles when LLM returns empty"
    assert_equal admin.id, result["member_profiles"].first["user_id"]
    assert_equal admin.name, result["member_profiles"].first["name"]
  end

  test "Phase 2 thread rescue produces fallback profiles and warning" do
    admin = users(:admin_user)
    groups_data = [
      { "name" => "Good Group", "connection_theme" => "T1", "user_ids" => [admin.id] },
      { "name" => "Bad Group", "connection_theme" => "T2", "user_ids" => [admin.id] }
    ]
    attendees = [admin]

    service = YouShouldMeetService.new(event: @event)
    service.instance_variable_set(:@phase2_warnings, Concurrent::Array.new)

    # Make summarize_single_group raise for the second group only
    call_count = 0
    service.define_singleton_method(:summarize_single_group) do |gd, attendees_by_id|
      call_count += 1
      if gd["name"] == "Bad Group"
        raise "Simulated LLM failure"
      else
        gd.merge("member_profiles" => [{ "user_id" => admin.id, "name" => admin.name, "tagline" => "Test", "summary" => "Test" }],
                 "talking_points" => ["Point"])
      end
    end

    results = service.send(:summarize_groups, groups_data, attendees)

    # Good group should have normal profiles
    assert_equal "Good Group", results[0]["name"]
    assert results[0]["member_profiles"].any?

    # Bad group should have fallback profiles (from rescue)
    assert_equal "Bad Group", results[1]["name"]
    assert results[1]["member_profiles"].any?, "Rescued group should have fallback profiles"
    assert_equal admin.id, results[1]["member_profiles"].first["user_id"]

    # Warning should be recorded
    warnings = service.instance_variable_get(:@phase2_warnings)
    assert warnings.any? { |w| w.include?("Bad Group") && w.include?("Simulated LLM failure") }
  end

  test "generate_summaries_with_llm returns talking_points and member_profiles" do
    admin = users(:admin_user)
    verified = users(:verified_user)

    response = {
      tool_use: [{
        name: "write_introductions",
        input: {
          "talking_points" => ["How do your housing approaches compare?", "What's worked in your district?"],
          "member_profiles" => [
            { "user_id" => admin.id, "name" => admin.name, "tagline" => "Tag", "summary" => "Sum" },
            { "user_id" => verified.id, "name" => verified.name, "tagline" => "Tag2", "summary" => "Sum2" }
          ]
        }
      }],
      stop_reason: "tool_use"
    }

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns(response)

    service = YouShouldMeetService.new(event: @event)
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    result = service.send(:generate_summaries_with_llm, llm, "profiles", { "name" => "G1", "connection_theme" => "Test" })

    assert_not_nil result
    assert_equal 2, result[:member_profiles].size
    assert_equal 2, result[:talking_points].size
    assert_equal "How do your housing approaches compare?", result[:talking_points][0]
  end

  test "parse_array handles normal arrays, JSON strings, and corrupted data" do
    service = YouShouldMeetService.new(event: @event)

    # Normal array passes through
    assert_equal [1, 2], service.send(:parse_array, [1, 2])

    # JSON string gets parsed
    assert_equal [{ "a" => 1 }], service.send(:parse_array, '[{"a": 1}]')

    # Blank/nil returns empty
    assert_equal [], service.send(:parse_array, nil)
    assert_equal [], service.send(:parse_array, "")

    # Corrupted JSON returns empty
    assert_equal [], service.send(:parse_array, '[{"a": ')
  end

  test "persist_groups! handles string member_profiles from LLM" do
    admin = users(:admin_user)
    attendees = [admin]

    # Simulate LLM returning member_profiles as a JSON string instead of Array
    mp_string = JSON.generate([{ "user_id" => admin.id, "name" => admin.name, "tagline" => "Tag", "summary" => "Sum" }])
    groups_data = [{
      "name" => "String Test",
      "connection_theme" => "Testing",
      "talking_points" => ["Point 1"],
      "member_profiles" => mp_string,
      "user_ids" => [admin.id]
    }]

    service = YouShouldMeetService.new(event: @event)
    # Should not raise — parse_array handles the string
    service.send(:persist_groups!, groups_data, attendees)

    group = @event.event_meeting_groups.find_by(name: "String Test")
    assert_not_nil group
    assert_equal 1, group.member_profiles.size
    assert_equal admin.id, group.member_profiles.first["user_id"]
    assert_equal 1, @event.event_meeting_emails.where(event_meeting_group: group).count
  end

  test "mp_user_id handles string and symbol keys" do
    service = YouShouldMeetService.new(event: @event)
    assert_equal 42, service.send(:mp_user_id, { "user_id" => 42 })
    assert_equal 42, service.send(:mp_user_id, { user_id: 42 })
    assert_equal 42, service.send(:mp_user_id, { "user_id" => "42" })
    assert_equal 0, service.send(:mp_user_id, {})
  end

  private

  def stub_new_pipeline
    admin = users(:admin_user)
    verified = users(:verified_user)

    # Phase 1a: theme definition (LLM call)
    theme_response = {
      tool_use: [{
        name: "define_groups",
        input: {
          "groups" => [{
            "name" => "The Civic Activists",
            "connection_theme" => "Both care about housing and civic engagement in SF",
            "description_for_matching" => "Civic activists focused on housing policy and community organizing in the Bay Area."
          }]
        }
      }],
      stop_reason: "tool_use"
    }

    # Phase 1b: embeddings (theme validation + profile assignment)
    embedding = Array.new(1536) { 0.5 }
    EmbeddingService.stubs(:embed_batch).returns([embedding])   # themes (1 group)
      .then.returns([embedding, embedding])                      # profiles (2 attendees)

    # LLM calls: theme definition → summary
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(theme_response)
      .then.returns(stub_summary_for(admin, verified))
  end

  def stub_summary_for(admin, verified)
    {
      tool_use: [{
        name: "write_introductions",
        input: {
          "talking_points" => [
            "#{admin.name} and #{verified.name} both work on housing — compare notes on what's worked in your districts",
            "What's the single biggest barrier to building more housing in the Bay Area right now?"
          ],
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
