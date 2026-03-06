require "test_helper"

class GenerationStalenessDetectorTest < ActiveSupport::TestCase
  # Use a real model (Story) for integration-level concern tests.
  # Story has generation_status and generation_started_at columns.

  class FakeController
    include GenerationStalenessDetector
    # Make the private method public for testing
    public :clear_stale_generation!
  end

  setup do
    @controller = FakeController.new
    @story = stories(:wealth_tax)
  end

  # ─── Happy path: stale record gets marked "failed" ───

  test "clears stale generation_status to failed when past timeout" do
    @story.update_columns(generation_status: "generating", generation_started_at: 20.minutes.ago)

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at)

    @story.reload
    assert_equal "failed", @story.generation_status
  end

  test "uses atomic WHERE to prevent TOCTOU race" do
    @story.update_columns(generation_status: "generating", generation_started_at: 20.minutes.ago)

    # Simulate the job completing between our check and update by changing status
    # after the concern reads it but before update_all executes.
    # We test this by pre-setting to "generated" — the WHERE clause should not match.
    @story.update_columns(generation_status: "generated")

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at)

    @story.reload
    assert_equal "generated", @story.generation_status, "Should NOT overwrite completed status"
  end

  # ─── No-op cases ───

  test "does nothing when status is not in active_values" do
    @story.update_columns(generation_status: "generated", generation_started_at: 20.minutes.ago)

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at)

    @story.reload
    assert_equal "generated", @story.generation_status
  end

  test "does nothing when generation_started_at is nil" do
    @story.update_columns(generation_status: "generating", generation_started_at: nil)

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at)

    @story.reload
    assert_equal "generating", @story.generation_status
  end

  test "does nothing when within timeout window" do
    @story.update_columns(generation_status: "generating", generation_started_at: 5.minutes.ago)

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at)

    @story.reload
    assert_equal "generating", @story.generation_status
  end

  test "does nothing when status is idle" do
    @story.update_columns(generation_status: "idle", generation_started_at: 20.minutes.ago)

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at)

    @story.reload
    assert_equal "idle", @story.generation_status
  end

  # ─── Custom options ───

  test "supports custom status_field and active_values" do
    event = events(:launch_party)
    event.update_columns(you_should_meet_status: "validating", generation_started_at: 20.minutes.ago)

    @controller.clear_stale_generation!(event,
      status_field: :you_should_meet_status,
      active_values: %w[generating validating],
      timeout: 15.minutes,
      started_field: :generation_started_at)

    event.reload
    assert_equal "failed", event.you_should_meet_status
  end

  test "sets error_field when provided" do
    event = events(:launch_party)
    event.update_columns(
      you_should_meet_status: "generating",
      generation_started_at: 20.minutes.ago,
      you_should_meet_progress: "In progress..."
    )

    @controller.clear_stale_generation!(event,
      status_field: :you_should_meet_status,
      active_values: %w[generating],
      timeout: 15.minutes,
      started_field: :generation_started_at,
      error_field: :you_should_meet_progress)

    event.reload
    assert_equal "failed", event.you_should_meet_status
    assert_match(/Timed out/, event.you_should_meet_progress)
  end

  test "fires on_stale callback when clearing" do
    @story.update_columns(generation_status: "generating", generation_started_at: 20.minutes.ago)

    callback_fired = false
    callback_record = nil

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at,
      on_stale: ->(record) {
        callback_fired = true
        callback_record = record
      })

    assert callback_fired, "on_stale callback should fire"
    assert_equal @story.id, callback_record.id
  end

  test "does not fire on_stale callback when not stale" do
    @story.update_columns(generation_status: "generated", generation_started_at: 20.minutes.ago)

    callback_fired = false

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at,
      on_stale: ->(_record) { callback_fired = true })

    assert_not callback_fired
  end

  test "supports custom failed_status" do
    @story.update_columns(generation_status: "generating", generation_started_at: 20.minutes.ago)

    @controller.clear_stale_generation!(@story,
      timeout: 15.minutes,
      started_field: :generation_started_at,
      failed_status: "timed_out")

    @story.reload
    assert_equal "timed_out", @story.generation_status
  end

  # ─── Error handling ───

  test "does not raise when rescue catches error" do
    @story.update_columns(generation_status: "generating", generation_started_at: 20.minutes.ago)

    # Stub update_all to raise
    Story.stubs(:where).raises(ActiveRecord::StatementInvalid, "DB gone")

    assert_nothing_raised do
      @controller.clear_stale_generation!(@story,
        timeout: 15.minutes,
        started_field: :generation_started_at)
    end
  end

  # ─── Time-travel precision test ───

  test "uses freeze_time for exact boundary" do
    freeze_time do
      @story.update_columns(
        generation_status: "generating",
        generation_started_at: 15.minutes.ago - 1.second
      )

      @controller.clear_stale_generation!(@story,
        timeout: 15.minutes,
        started_field: :generation_started_at)

      @story.reload
      assert_equal "failed", @story.generation_status, "Should clear at exactly timeout + 1s"
    end
  end

  test "does not clear at exact timeout boundary" do
    freeze_time do
      @story.update_columns(
        generation_status: "generating",
        generation_started_at: 15.minutes.ago
      )

      @controller.clear_stale_generation!(@story,
        timeout: 15.minutes,
        started_field: :generation_started_at)

      @story.reload
      # At exactly the boundary, started_at < timeout.ago is false (equal, not less than)
      assert_equal "generating", @story.generation_status, "Should not clear at exact boundary"
    end
  end
end
