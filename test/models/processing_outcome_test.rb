require "test_helper"

class ProcessingOutcomeTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      post: @post,
      job_type: "test",
      status: "running"
    )
  end

  # ─── Validations ────────────────────────────────────────────

  test "validates outcome inclusion" do
    outcome = ProcessingOutcome.new(processing_run: @run, operation_type: "crawl", outcome: "invalid")
    refute outcome.valid?
    assert_includes outcome.errors[:outcome], "is not included in the list"
  end

  test "validates operation_type presence" do
    outcome = ProcessingOutcome.new(processing_run: @run, outcome: "success", operation_type: nil)
    refute outcome.valid?
  end

  test "validates status inclusion" do
    outcome = ProcessingOutcome.new(processing_run: @run, operation_type: "crawl", outcome: "success", status: "bogus")
    refute outcome.valid?
  end

  test "allows nil status" do
    outcome = ProcessingOutcome.new(processing_run: @run, operation_type: "crawl", outcome: "success", status: nil)
    assert outcome.valid?
  end

  # ─── record_success ─────────────────────────────────────────

  test "record_success creates a success outcome" do
    outcome = ProcessingOutcome.record_success(
      processing_run: @run,
      operation_type: :crawl,
      duration_ms: 500
    )
    assert outcome.persisted?
    assert_equal "success", outcome.outcome
    assert_equal "crawl", outcome.operation_type
    assert_equal 500, outcome.duration_ms
    assert_not_nil outcome.started_at
    assert_not_nil outcome.completed_at
  end

  # ─── record_failure ─────────────────────────────────────────

  test "record_failure creates a failure with classified error" do
    error = Timeout::Error.new("execution expired")
    outcome = ProcessingOutcome.record_failure(
      processing_run: @run,
      operation_type: :crawl,
      error: error,
      duration_ms: 30_000
    )
    assert outcome.persisted?
    assert_equal "timeout", outcome.outcome
    assert_equal "Timeout::Error", outcome.error_class
    assert_includes outcome.error_message, "execution expired"
  end

  test "record_failure truncates long error messages" do
    error = StandardError.new("x" * 2000)
    outcome = ProcessingOutcome.record_failure(
      processing_run: @run,
      operation_type: :crawl,
      error: error
    )
    assert outcome.error_message.length <= 1000
  end

  # ─── classify_error ─────────────────────────────────────────

  test "classifies Timeout::Error as timeout" do
    assert_equal "timeout", ProcessingOutcome.classify_error(Timeout::Error.new)
  end

  test "classifies NoMethodError as code_error" do
    assert_equal "code_error", ProcessingOutcome.classify_error(NoMethodError.new("undefined method"))
  end

  test "classifies NameError as code_error" do
    assert_equal "code_error", ProcessingOutcome.classify_error(NameError.new("uninitialized"))
  end

  test "classifies TypeError as code_error" do
    assert_equal "code_error", ProcessingOutcome.classify_error(TypeError.new("wrong type"))
  end

  test "classifies ArgumentError as code_error" do
    assert_equal "code_error", ProcessingOutcome.classify_error(ArgumentError.new("wrong args"))
  end

  test "classifies rate limit message as rate_limited" do
    assert_equal "rate_limited", ProcessingOutcome.classify_error(StandardError.new("429 Too Many Requests"))
  end

  test "classifies auth message as auth_error" do
    assert_equal "auth_error", ProcessingOutcome.classify_error(StandardError.new("401 Unauthorized"))
  end

  test "classifies server error message as server_error" do
    assert_equal "server_error", ProcessingOutcome.classify_error(StandardError.new("502 Bad Gateway"))
  end

  test "classifies unknown error as api_error" do
    assert_equal "api_error", ProcessingOutcome.classify_error(StandardError.new("something weird"))
  end

  # ─── should_retry? ─────────────────────────────────────────

  test "should_retry? returns false for code_error" do
    record = OpenStruct.new(error_count: 0)
    refute ProcessingOutcome.should_retry?("code_error", record)
  end

  test "should_retry? returns false without record" do
    refute ProcessingOutcome.should_retry?("timeout", nil)
  end

  test "should_retry? returns true when under max retries" do
    record = OpenStruct.new(error_count: 1)
    assert ProcessingOutcome.should_retry?("timeout", record)
  end

  test "should_retry? returns false when at max retries" do
    record = OpenStruct.new(error_count: AppConstants.max_retry_count)
    refute ProcessingOutcome.should_retry?("timeout", record)
  end

  # ─── stats_for ──────────────────────────────────────────────

  test "stats_for returns correct aggregation" do
    # Clear any crawl outcomes from parallel workers to avoid pollution
    ProcessingOutcome.where(operation_type: "crawl").delete_all

    ProcessingOutcome.record_success(processing_run: @run, operation_type: :crawl, duration_ms: 100)
    ProcessingOutcome.record_success(processing_run: @run, operation_type: :crawl, duration_ms: 200)
    ProcessingOutcome.record_failure(processing_run: @run, operation_type: :crawl, error: StandardError.new("err"))

    stats = ProcessingOutcome.stats_for(:crawl, since: 1.hour.ago)
    assert_equal 3, stats[:total_calls]
    assert_equal 2, stats[:success_count]
    assert_in_delta 33.3, stats[:error_rate], 0.1
    assert_not_nil stats[:avg_duration_ms]
  end

  test "stats_for returns zeros for no data" do
    stats = ProcessingOutcome.stats_for(:youtube_transcript, since: 1.hour.ago)
    assert_equal 0, stats[:total_calls]
    assert_equal 0, stats[:success_count]
    assert_equal 0, stats[:error_rate]
    assert_nil stats[:avg_duration_ms]
  end

  # ─── Scopes ─────────────────────────────────────────────────

  test "successes scope" do
    s = ProcessingOutcome.record_success(processing_run: @run, operation_type: :crawl, duration_ms: 100)
    f = ProcessingOutcome.record_failure(processing_run: @run, operation_type: :crawl, error: StandardError.new("err"))

    assert_includes ProcessingOutcome.successes, s
    refute_includes ProcessingOutcome.successes, f
  end

  test "failures scope" do
    s = ProcessingOutcome.record_success(processing_run: @run, operation_type: :crawl, duration_ms: 100)
    f = ProcessingOutcome.record_failure(processing_run: @run, operation_type: :crawl, error: StandardError.new("err"))

    assert_includes ProcessingOutcome.failures, f
    refute_includes ProcessingOutcome.failures, s
  end

  # ─── status_badge_class ─────────────────────────────────────

  test "status_badge_class returns correct classes" do
    assert_includes ProcessingOutcome.new(outcome: "success").status_badge_class, "green"
    assert_includes ProcessingOutcome.new(outcome: "code_error").status_badge_class, "red"
    assert_includes ProcessingOutcome.new(outcome: "rate_limited").status_badge_class, "purple"
  end
end
