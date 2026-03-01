require "test_helper"

class StaleRunCleanupServiceTest < ActiveSupport::TestCase
  setup do
    @service = StaleRunCleanupService.new
    @admin = users(:admin_user)
  end

  # ─── Stale run recovery ──────────────────────────────────────

  test "marks stale run as timeout and resets post with body to generated" do
    post = Post.create!(
      title: "Test Post",
      author: @admin,
      status: "draft",
      generation_status: "phase_1_research",
      structured_content: { "body" => "Some content here" },
      async_job_type: "reingesting",
      async_job_started_at: 1.hour.ago
    )

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: post,
      job_type: "PostReingestJob"
    )
    run.update_columns(started_at: 1.hour.ago, updated_at: 30.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:runs_recovered]
    assert_equal 1, results[:posts_reset]

    run.reload
    assert_equal "timeout", run.status
    assert_equal "stale_cleanup", run.final_step

    post.reload
    assert_equal "generated", post.generation_status
    assert_nil post.async_job_type
    assert_nil post.async_job_started_at
  end

  test "resets post without structured_content body to failed" do
    post = Post.create!(
      title: "Empty Post",
      author: @admin,
      status: "draft",
      generation_status: "step_1_urls",
      structured_content: {}
    )

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: post,
      job_type: "ProcessJob"
    )
    run.update_columns(started_at: 1.hour.ago, updated_at: 30.minutes.ago)

    @service.detect_and_recover!

    post.reload
    assert_equal "failed", post.generation_status
  end

  test "ignores run that was recently updated" do
    post = Post.create!(
      title: "Active Post",
      author: @admin,
      status: "draft",
      generation_status: "phase_2_write",
      structured_content: { "body" => "Writing..." }
    )

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: post,
      job_type: "PostReingestJob"
    )
    # Started long ago but updated recently — still alive
    run.update_columns(started_at: 1.hour.ago, updated_at: 5.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 0, results[:runs_recovered]

    run.reload
    assert_equal "running", run.status

    post.reload
    assert_equal "phase_2_write", post.generation_status
  end

  test "ignores already-completed runs" do
    post = Post.create!(
      title: "Done Post",
      author: @admin,
      status: "draft",
      generation_status: "generated",
      structured_content: { "body" => "Done" }
    )

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: post,
      job_type: "PostReingestJob"
    )
    run.complete!(final_step: "complete")
    run.update_columns(started_at: 2.hours.ago, updated_at: 2.hours.ago)

    results = @service.detect_and_recover!

    assert_equal 0, results[:runs_recovered]
  end

  test "handles run without associated post" do
    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob"
    )
    run.update_columns(started_at: 1.hour.ago, updated_at: 30.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:runs_recovered]
    assert_equal 0, results[:posts_reset]

    run.reload
    assert_equal "timeout", run.status
  end

  test "clears async_job_type and async_job_started_at on post" do
    post = Post.create!(
      title: "Async Post",
      author: @admin,
      status: "draft",
      generation_status: "generating",
      structured_content: { "body" => "Has content" },
      async_job_type: "lfg_mega_reingest_a",
      async_job_started_at: 1.hour.ago
    )

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: post,
      job_type: "PostReingestJob"
    )
    run.update_columns(started_at: 1.hour.ago, updated_at: 30.minutes.ago)

    @service.detect_and_recover!

    post.reload
    assert_nil post.async_job_type
    assert_nil post.async_job_started_at
  end

  # ─── No-op ───────────────────────────────────────────────────

  test "returns zeros when nothing is stuck" do
    results = @service.detect_and_recover!

    assert_equal 0, results[:runs_recovered]
    assert_equal 0, results[:posts_reset]
  end
end
