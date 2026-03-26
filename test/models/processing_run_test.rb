require "test_helper"

class ProcessingRunTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # record_tool_call
  # ═══════════════════════════════════════════════════════════════════════════

  test "record_tool_call increments count atomically" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    run.record_tool_call("search_knowledge")
    run.reload
    assert_equal 1, run.current_step_detail["tool_call_count"]

    run.record_tool_call("search_garry_takes")
    run.reload
    assert_equal 2, run.current_step_detail["tool_call_count"]
  end

  test "record_tool_call stores last tool name and time" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    run.record_tool_call("search_knowledge")
    run.reload

    assert_equal "search_knowledge", run.current_step_detail["last_tool"]
    assert run.current_step_detail["last_tool_at"].present?
  end

  test "record_tool_call handles concurrent calls" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    # Simulate 10 concurrent tool calls
    threads = 10.times.map do |i|
      Thread.new { run.record_tool_call("tool_#{i}") }
    end
    threads.each(&:join)

    run.reload
    assert_equal 10, run.current_step_detail["tool_call_count"]
  end

  test "record_tool_call works when current_step_detail is nil" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )
    run.update_columns(current_step_detail: nil)

    run.record_tool_call("search_knowledge")
    run.reload
    assert_equal 1, run.current_step_detail["tool_call_count"]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # record_tool_error
  # ═══════════════════════════════════════════════════════════════════════════

  test "record_tool_error stores truncated message" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    long_error = "a" * 300
    run.record_tool_error(long_error)
    run.reload

    assert_equal 255, run.current_step_detail["last_error"].length
    assert run.current_step_detail["last_error"].end_with?("...")
  end

  test "record_tool_error preserves other step details" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    run.record_tool_call("search_knowledge")
    run.record_tool_error("test error")
    run.reload

    assert_equal 1, run.current_step_detail["tool_call_count"]
    assert_equal "test error", run.current_step_detail["last_error"]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # record_failure
  # ═══════════════════════════════════════════════════════════════════════════

  test "record_failure captures full error details" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    begin
      raise StandardError, "Test error message"
    rescue => e
      run.record_failure(e)
    end

    run.reload
    assert_equal "failed", run.status
    assert_equal "StandardError", run.error_class
    assert_equal "Test error message", run.error_message
    assert run.error_backtrace.present?
    assert run.completed_at.present?
    assert run.duration_ms.present?
  end

  test "record_failure truncates long error messages" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    begin
      raise StandardError, "x" * 2000
    rescue => e
      run.record_failure(e)
    end

    run.reload
    assert_equal 1000, run.error_message.length
  end

  test "record_failure limits backtrace to 10 lines" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    # Create a deep stack to test backtrace truncation
    begin
      def deep_method(n)
        n > 0 ? deep_method(n - 1) : raise(StandardError, "Deep error")
      end
      deep_method(20)
    rescue => e
      run.record_failure(e)
    end

    run.reload
    backtrace_lines = run.error_backtrace.split("\n")
    assert backtrace_lines.length <= 10
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # update_step_detail
  # ═══════════════════════════════════════════════════════════════════════════

  test "update_step_detail merges with existing data" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    run.update_step_detail(foo: "bar")
    run.update_step_detail(baz: "qux")
    run.reload

    assert_equal "bar", run.current_step_detail["foo"]
    assert_equal "qux", run.current_step_detail["baz"]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Phase timing
  # ═══════════════════════════════════════════════════════════════════════════

  test "phase timing methods record timestamps" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    run.start_phase_1!
    run.reload
    assert run.phase_1_started_at.present?

    run.complete_phase_1!(research_prompt: "test prompt", research_response: "test response")
    run.reload
    assert run.phase_1_completed_at.present?
    assert_equal "test prompt", run.research_prompt
    assert_equal "test response", run.research_response

    run.start_phase_2!
    run.complete_phase_2!(generation_prompt: "gen prompt", generation_response: "gen response")
    run.reload
    assert run.phase_2_completed_at.present?
    assert_equal "gen prompt", run.generation_prompt
    assert_equal "gen response", run.generation_response
  end

  test "phase_1_duration returns seconds when both timestamps exist" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    run.update_columns(
      phase_1_started_at: 30.seconds.ago,
      phase_1_completed_at: Time.current
    )

    assert_in_delta 30.0, run.phase_1_duration, 1.0
  end

  test "phase_1_duration returns nil when timestamps missing" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "PostReingestJob"
    )

    assert_nil run.phase_1_duration
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # content_source association
  # ═══════════════════════════════════════════════════════════════════════════

  test "start! accepts content_source parameter" do
    source = content_sources(:garry_tweet)
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      content_source: source,
      job_type: "MediaIngestJob"
    )

    assert_equal source, run.content_source
    assert_equal "running", run.status
  end

  test "target returns content_source when no x_post or post" do
    source = content_sources(:garry_tweet)
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      content_source: source,
      job_type: "MediaIngestJob"
    )

    assert_equal source, run.target
  end

  test "target prefers post over content_source" do
    source = content_sources(:garry_tweet)
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      content_source: source,
      job_type: "ProcessJob"
    )

    assert_equal @post, run.target
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # timing_waterfall
  # ═══════════════════════════════════════════════════════════════════════════

  test "timing_waterfall returns structured array from metadata" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "GeneratePostFromBundleJob",
      metadata: {
        "timings" => {
          "rag_materialization" => { "duration_ms" => 5000 },
          "phase_1b_briefing" => { "duration_ms" => 12000 },
          "phase_2_llm_call" => { "duration_ms" => 180000 }
        }
      }
    )

    waterfall = run.timing_waterfall
    assert_equal 3, waterfall.length

    rag = waterfall.find { |s| s[:name] == "Rag Materialization" }
    assert_equal 5000, rag[:duration_ms]
    assert_in_delta 2.5, rag[:percentage], 0.5  # 5000/197000 ≈ 2.5%

    llm = waterfall.find { |s| s[:name] == "Phase 2 Llm Call" }
    assert_equal 180000, llm[:duration_ms]
  end

  test "timing_waterfall returns empty array when no timings" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "GeneratePostFromBundleJob",
      metadata: {}
    )

    assert_equal [], run.timing_waterfall
  end

  test "timing_waterfall returns empty array when metadata is nil" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "GeneratePostFromBundleJob"
    )
    run.update_column(:metadata, nil)

    assert_equal [], run.timing_waterfall
  end

  test "timing_waterfall handles partial timings gracefully" do
    run = ProcessingRun.start!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "GeneratePostFromBundleJob",
      metadata: {
        "timings" => {
          "phase_2_prompt_build" => { "duration_ms" => 1500 }
          # Only one step — simulates crash mid-pipeline
        }
      }
    )

    waterfall = run.timing_waterfall
    assert_equal 1, waterfall.length
    assert_equal 100.0, waterfall.first[:percentage]
  end
end
