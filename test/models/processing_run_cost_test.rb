require "test_helper"

class ProcessingRunCostTest < ActiveSupport::TestCase
  setup do
    @run = ProcessingRun.create!(
      job_id: "test-job-#{SecureRandom.hex(4)}",
      status: "complete",
      started_at: 10.minutes.ago,
      completed_at: Time.current
    )

    # Create some API usage logs linked by correlation_id
    ApiUsageLog.create!(
      service: "anthropic", operation: "chat", model: "claude-sonnet-4-6",
      input_tokens: 1000, output_tokens: 500,
      estimated_cost_cents: 1.05,
      correlation_id: @run.job_id,
      recorded_at: 5.minutes.ago
    )
    ApiUsageLog.create!(
      service: "anthropic", operation: "chat", model: "claude-opus-4-6",
      input_tokens: 2000, output_tokens: 1000,
      estimated_cost_cents: 3.5,
      correlation_id: @run.job_id,
      recorded_at: 3.minutes.ago
    )
    ApiUsageLog.create!(
      service: "exa", operation: "search",
      estimated_cost_cents: nil,
      correlation_id: @run.job_id,
      recorded_at: 4.minutes.ago
    )

    # Unrelated log (no correlation_id)
    ApiUsageLog.create!(
      service: "anthropic", operation: "chat", model: "claude-sonnet-4-6",
      estimated_cost_cents: 0.5,
      correlation_id: nil,
      recorded_at: 2.minutes.ago
    )
  end

  test "#api_usage_logs returns matching entries by correlation_id" do
    assert_equal 3, @run.api_usage_logs.count
  end

  test "#api_usage_logs does NOT return entries with nil correlation_id" do
    unrelated = ApiUsageLog.where(correlation_id: nil)
    assert unrelated.count > 0, "Should have unrelated entries"
    @run.api_usage_logs.each do |log|
      assert_equal @run.job_id, log.correlation_id
    end
  end

  test "#total_cost_cents sums correctly" do
    # 1.05 + 3.5 + nil(0) = 4.55
    assert_in_delta 4.55, @run.total_cost_cents.to_f, 0.01
  end

  test "#cost_by_model groups correctly" do
    costs = @run.cost_by_model
    assert_in_delta 1.05, costs["claude-sonnet-4-6"].to_f, 0.01
    assert_in_delta 3.5, costs["claude-opus-4-6"].to_f, 0.01
  end

  test "#api_usage_logs returns empty for run with no matching logs" do
    other_run = ProcessingRun.create!(
      job_id: "other-job-#{SecureRandom.hex(4)}",
      status: "complete",
      started_at: 5.minutes.ago
    )
    assert_equal 0, other_run.api_usage_logs.count
    assert_equal 0, other_run.total_cost_cents.to_f
  end
end
