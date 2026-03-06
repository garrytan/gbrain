require "test_helper"

class AsyncStatusSafetyNetTest < ActiveSupport::TestCase
  # Test job that includes the concern, using Story as the backing model.
  class TestSafetyNetJob < ApplicationJob
    include AsyncStatusSafetyNet

    attr_accessor :story, :should_raise

    def safety_net_record = @story

    def perform(story_id, should_raise: false)
      @story = Story.find(story_id)
      @should_raise = should_raise
      raise "Simulated crash" if should_raise
    end
  end

  # Test job with custom field/values (like YSM)
  class CustomFieldJob < ApplicationJob
    include AsyncStatusSafetyNet

    attr_accessor :event

    def safety_net_record = @event
    def safety_net_status_field = :you_should_meet_status
    def safety_net_active_values = %w[generating validating]

    def perform(event_id, should_raise: false)
      @event = Event.find(event_id)
      raise "Simulated crash" if should_raise
    end
  end

  # Test job where safety_net_record returns nil (record not found before crash)
  class NilRecordJob < ApplicationJob
    include AsyncStatusSafetyNet

    def safety_net_record = nil

    def perform
      raise "Crash before record assigned"
    end
  end

  setup do
    @story = stories(:wealth_tax)
  end

  # ─── Job crash → status set to "failed" ───

  test "clears stuck status when job raises an exception" do
    @story.update_columns(generation_status: "generating")

    assert_raises(RuntimeError) do
      TestSafetyNetJob.perform_now(@story.id, should_raise: true)
    end

    @story.reload
    assert_equal "failed", @story.generation_status
  end

  # ─── Job success + status already cleared → no change ───

  test "does not change status when job succeeds and status is already cleared" do
    @story.update_columns(generation_status: "generated")

    TestSafetyNetJob.perform_now(@story.id, should_raise: false)

    @story.reload
    assert_equal "generated", @story.generation_status
  end

  test "does not change status when job succeeds and status is idle" do
    @story.update_columns(generation_status: "idle")

    TestSafetyNetJob.perform_now(@story.id, should_raise: false)

    @story.reload
    assert_equal "idle", @story.generation_status
  end

  # ─── safety_net_record returns nil → no error ───

  test "does not raise when safety_net_record is nil" do
    assert_raises(RuntimeError, "Crash before record assigned") do
      NilRecordJob.perform_now
    end
    # If we get here without a double-raise from ensure, we're good
  end

  # ─── Custom field/active values (YSM-style) ───

  test "clears custom status field with custom active values" do
    event = events(:launch_party)
    event.update_columns(you_should_meet_status: "validating")

    assert_raises(RuntimeError) do
      CustomFieldJob.perform_now(event.id, should_raise: true)
    end

    event.reload
    assert_equal "failed", event.you_should_meet_status
  end

  test "does not clear custom field when status is not active" do
    event = events(:launch_party)
    event.update_columns(you_should_meet_status: "ready")

    # Job succeeds normally
    CustomFieldJob.perform_now(event.id, should_raise: false)

    event.reload
    assert_equal "ready", event.you_should_meet_status
  end

  # ─── Ensure block doesn't mask original exception ───

  test "original exception propagates even when ensure runs" do
    @story.update_columns(generation_status: "generating")

    error = assert_raises(RuntimeError) do
      TestSafetyNetJob.perform_now(@story.id, should_raise: true)
    end

    assert_equal "Simulated crash", error.message
    @story.reload
    assert_equal "failed", @story.generation_status
  end

  # ─── Safety net only fires on failure, not success ───

  test "does not mark failed when job succeeds even if status still active" do
    @story.update_columns(generation_status: "generating")

    TestSafetyNetJob.perform_now(@story.id, should_raise: false)

    @story.reload
    assert_equal "generating", @story.generation_status,
      "Safety net should not fire on success — job is responsible for clearing status"
  end

  # ─── Retryable jobs skip cleanup on non-final attempts ───

  class RetryableJob < ApplicationJob
    include AsyncStatusSafetyNet

    retry_on StandardError, wait: 0, attempts: 3

    def safety_net_record = @story
    def safety_net_max_attempts = 3

    def perform(story_id)
      @story = Story.find(story_id)
      raise "Transient error"
    end
  end

  test "retryable job does not mark failed on non-final attempt" do
    @story.update_columns(generation_status: "generating")

    # perform_now with retry_on: the job fails, retry_on re-enqueues for later,
    # and the ensure block skips cleanup because executions (1) < max_attempts (3)
    RetryableJob.perform_now(@story.id)

    @story.reload
    assert_equal "generating", @story.generation_status,
      "Safety net should skip cleanup when retries remain"
  end
end
