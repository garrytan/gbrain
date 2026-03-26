require "test_helper"

class PostGenerationCoreTimingTest < ActiveSupport::TestCase
  # Test the record_timing and store_timing methods from PostGenerationCore
  # by creating a minimal class that includes the concern.
  class TimingTestService
    include PostGenerationCore

    attr_reader :processing_run, :bundle, :post

    def initialize(processing_run: nil)
      @processing_run = processing_run
      @bundle = nil
      @post = nil
      @deadline = nil
    end

    # Expose private methods for testing
    public :record_timing, :store_timing, :store_timing_batch
  end

  setup do
    @post = posts(:published_post)
    @processing_run = ProcessingRun.start!(
      job_id: "timing-test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "GeneratePostFromBundleJob",
      metadata: {}
    )
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # record_timing
  # ═══════════════════════════════════════════════════════════════════════════

  test "record_timing stores duration in metadata and returns block value" do
    service = TimingTestService.new(processing_run: @processing_run)

    result = service.record_timing("test_step") { 42 }

    assert_equal 42, result
    @processing_run.reload
    timings = @processing_run.metadata["timings"]
    assert timings.present?, "Expected timings in metadata"
    assert timings["test_step"].present?, "Expected test_step in timings"
    assert timings["test_step"]["duration_ms"].is_a?(Integer)
    assert timings["test_step"]["duration_ms"] >= 0
  end

  test "record_timing stores extra metadata alongside duration" do
    service = TimingTestService.new(processing_run: @processing_run)

    service.record_timing("test_step", extra: { sources: 3, sections: 5 }) { "ok" }

    @processing_run.reload
    step_data = @processing_run.metadata.dig("timings", "test_step")
    assert_equal 3, step_data["sources"]
    assert_equal 5, step_data["sections"]
    assert step_data["duration_ms"].present?
  end

  test "record_timing no-ops when processing_run is nil" do
    service = TimingTestService.new(processing_run: nil)

    result = service.record_timing("test_step") { "hello" }

    assert_equal "hello", result
  end

  test "record_timing propagates exceptions without storing timing" do
    service = TimingTestService.new(processing_run: @processing_run)

    assert_raises(RuntimeError) do
      service.record_timing("failing_step") { raise "boom" }
    end

    @processing_run.reload
    timings = @processing_run.metadata&.dig("timings")
    assert_nil timings&.dig("failing_step"), "Should not store timing for failed step"
  end

  test "record_timing preserves prior timing entries" do
    service = TimingTestService.new(processing_run: @processing_run)

    service.record_timing("step_one") { "first" }
    service.record_timing("step_two") { "second" }

    @processing_run.reload
    timings = @processing_run.metadata["timings"]
    assert timings["step_one"].present?, "step_one should be preserved"
    assert timings["step_two"].present?, "step_two should be present"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # store_timing — error resilience
  # ═══════════════════════════════════════════════════════════════════════════

  test "store_timing rescues DB write failures gracefully" do
    service = TimingTestService.new(processing_run: @processing_run)

    # Simulate DB failure by stubbing update_column to raise
    @processing_run.stubs(:update_column).raises(ActiveRecord::ActiveRecordError, "connection lost")

    # Should not raise — just logs a warning
    assert_nothing_raised do
      service.store_timing("broken_step", { "duration_ms" => 100 })
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # store_timing_batch
  # ═══════════════════════════════════════════════════════════════════════════

  test "store_timing_batch writes multiple entries in one call" do
    service = TimingTestService.new(processing_run: @processing_run)

    service.store_timing_batch({
      "rag_materialization" => { "duration_ms" => 5000, "sources" => 2 },
      "phase_1b_briefing" => { "duration_ms" => 12000, "sections" => 4 }
    })

    @processing_run.reload
    timings = @processing_run.metadata["timings"]
    assert_equal 5000, timings.dig("rag_materialization", "duration_ms")
    assert_equal 12000, timings.dig("phase_1b_briefing", "duration_ms")
  end

  test "store_timing_batch no-ops with blank entries" do
    service = TimingTestService.new(processing_run: @processing_run)

    assert_nothing_raised { service.store_timing_batch({}) }
    assert_nothing_raised { service.store_timing_batch(nil) }
  end

  test "store_timing_batch rescues DB write failures" do
    service = TimingTestService.new(processing_run: @processing_run)

    @processing_run.stubs(:update_column).raises(ActiveRecord::ActiveRecordError, "connection lost")

    assert_nothing_raised do
      service.store_timing_batch({ "step" => { "duration_ms" => 100 } })
    end
  end
end
