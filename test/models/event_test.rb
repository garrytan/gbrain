require "test_helper"

class EventTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
  end

  # ─── Validations ────────────────────────────────────────────

  test "requires name" do
    @event.name = nil
    refute @event.valid?
  end

  test "name must be unique" do
    duplicate = Event.new(name: @event.name)
    refute duplicate.valid?
    assert_includes duplicate.errors[:name], "has already been taken"
  end

  # ─── at_capacity? ───────────────────────────────────────────

  test "at_capacity? returns false when no capacity set" do
    @event.capacity = nil
    refute @event.at_capacity?
  end

  test "at_capacity? returns false when under capacity" do
    @event.capacity = 1000
    refute @event.at_capacity?
  end

  test "at_capacity? returns true when at capacity" do
    @event.capacity = 0
    assert @event.at_capacity?
  end

  # ─── Validations (score_threshold) ─────────────────────────

  test "score_threshold must be in -100..100" do
    @event.score_threshold = 101
    refute @event.valid?

    @event.score_threshold = -101
    refute @event.valid?

    @event.score_threshold = 50
    assert @event.valid?
  end

  test "score_threshold allows nil" do
    @event.score_threshold = nil
    assert @event.valid?
  end

  # ─── auto_invite_eligible_users ─────────────────────────────

  test "auto_invite_eligible_users returns none without score_threshold" do
    @event.score_threshold = nil
    assert_equal User.none, @event.auto_invite_eligible_users
  end

  test "auto_invite_eligible_users queries with score threshold" do
    @event.score_threshold = 50
    result = @event.auto_invite_eligible_users
    # Just verify it returns an ActiveRecord relation (doesn't crash)
    assert_respond_to result, :to_a
  end
end
