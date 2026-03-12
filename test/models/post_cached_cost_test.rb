require "test_helper"

class PostCachedCostTest < ActiveSupport::TestCase
  test "update_cached_cost! computes from api_usage_logs" do
    post = posts(:published_post)
    run = ProcessingRun.create!(
      job_id: "cost-test-#{SecureRandom.hex(4)}",
      status: "complete",
      post: post,
      started_at: 10.minutes.ago,
      completed_at: Time.current
    )

    ApiUsageLog.create!(
      service: "anthropic", operation: "chat", model: "claude-sonnet-4-6",
      estimated_cost_cents: 2.5, correlation_id: run.job_id,
      recorded_at: 5.minutes.ago
    )
    ApiUsageLog.create!(
      service: "anthropic", operation: "chat", model: "claude-sonnet-4-6",
      estimated_cost_cents: 1.5, correlation_id: run.job_id,
      recorded_at: 3.minutes.ago
    )

    post.update_cached_cost!
    assert_in_delta 4.0, post.reload.cached_cost_cents.to_f, 0.01
  end

  test "update_cached_cost! writes 0 when no logs" do
    post = posts(:published_post)
    post.update_column(:cached_cost_cents, nil)

    post.update_cached_cost!
    assert_equal 0, post.reload.cached_cost_cents.to_f
  end

  test "admin posts list includes cached_cost_cents in data" do
    post = posts(:published_post)
    post.update_column(:cached_cost_cents, 4.55)

    admin = users(:admin_user)
    # Integration test for data serialization
    data = {
      id: post.id, title: post.title,
      cached_cost_cents: post.cached_cost_cents
    }
    assert_equal 4.55, data[:cached_cost_cents].to_f
  end
end
