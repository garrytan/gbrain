require "test_helper"

class EventMeetingGroupTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
  end

  # ── Defensive jsonb readers ──

  test "member_profiles returns array from normal jsonb" do
    group = @event.event_meeting_groups.create!(
      name: "Test",
      member_profiles: [{ "user_id" => 1, "name" => "Alice" }]
    )
    assert_equal [{ "user_id" => 1, "name" => "Alice" }], group.member_profiles
  end

  test "member_profiles parses double-serialized string" do
    group = @event.event_meeting_groups.create!(name: "Test", member_profiles: [])
    # Simulate double-serialized jsonb (string stored in jsonb column)
    group.update_column(:member_profiles, '[{"user_id": 1, "name": "Alice"}]')
    group.reload

    profiles = group.member_profiles
    assert_kind_of Array, profiles
    assert_equal 1, profiles.first["user_id"]
  end

  test "member_profiles returns empty array for corrupted JSON" do
    group = @event.event_meeting_groups.create!(name: "Test", member_profiles: [])
    # Simulate corrupted/truncated JSON
    group.update_column(:member_profiles, '{"user_id": 1, "name": "Al')
    group.reload

    assert_equal [], group.member_profiles
  end

  test "member_profiles returns empty array for nil" do
    group = @event.event_meeting_groups.create!(name: "Test", member_profiles: nil)
    assert_equal [], group.member_profiles
  end

  test "talking_points returns array from normal jsonb" do
    group = @event.event_meeting_groups.create!(
      name: "Test",
      talking_points: ["Point 1", "Point 2"]
    )
    assert_equal ["Point 1", "Point 2"], group.talking_points
  end

  test "talking_points parses double-serialized string" do
    group = @event.event_meeting_groups.create!(name: "Test", talking_points: [])
    group.update_column(:talking_points, '["Point 1", "Point 2"]')
    group.reload

    points = group.talking_points
    assert_kind_of Array, points
    assert_equal "Point 1", points.first
  end

  test "talking_points returns empty array for corrupted JSON" do
    group = @event.event_meeting_groups.create!(name: "Test", talking_points: [])
    group.update_column(:talking_points, '["Point 1", "Poi')
    group.reload

    assert_equal [], group.talking_points
  end

  test "talking_points returns empty array for nil" do
    group = @event.event_meeting_groups.create!(name: "Test", talking_points: nil)
    assert_equal [], group.talking_points
  end

  # ── users helper ──

  test "users returns User records matching member_profiles user_ids" do
    admin = users(:admin_user)
    group = @event.event_meeting_groups.create!(
      name: "Test",
      member_profiles: [{ "user_id" => admin.id, "name" => admin.name }]
    )
    assert_includes group.users, admin
  end

  test "other_members excludes specified user_id" do
    group = @event.event_meeting_groups.create!(
      name: "Test",
      member_profiles: [
        { "user_id" => 1, "name" => "Alice" },
        { "user_id" => 2, "name" => "Bob" }
      ]
    )
    others = group.other_members(1)
    assert_equal 1, others.size
    assert_equal "Bob", others.first["name"]
  end
end
