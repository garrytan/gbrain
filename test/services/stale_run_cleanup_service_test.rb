require "test_helper"

class StaleRunCleanupServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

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

  test "recover_run with content enqueues featured image generation" do
    post = Post.create!(
      title: "Content Post",
      author: @admin,
      status: "draft",
      generation_status: "phase_2_write",
      structured_content: { "body" => "Full article content here" }
    )

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      post: post,
      job_type: "PostReingestJob"
    )
    run.update_columns(started_at: 1.hour.ago, updated_at: 30.minutes.ago)

    assert_enqueued_with(job: GenerateFeaturedImageJob, args: [post.id]) do
      @service.detect_and_recover!
    end

    post.reload
    assert_equal "generated", post.generation_status
  end

  # ─── No-op ───────────────────────────────────────────────────

  test "returns zeros when nothing is stuck" do
    results = @service.detect_and_recover!

    assert_equal 0, results[:runs_recovered]
    assert_equal 0, results[:posts_reset]
    assert_equal 0, results[:posts_retried]
  end

  # ─── Failed post auto-retry ─────────────────────────────────

  test "retries failed post after cooldown with enqueued job" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Failed Post", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle,
      structured_content: {}
    )
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: post, job_type: "PostReingestJob", status: "failed",
      error_class: "ActiveRecord::ConnectionFailed",
      error_message: "connection dropped",
      started_at: 2.hours.ago, completed_at: 2.hours.ago
    )
    post.update_columns(updated_at: 1.hour.ago)

    assert_enqueued_with(job: PostReingestJob) do
      results = @service.detect_and_recover!
      assert_equal 1, results[:posts_retried]
    end

    post.reload
    assert_equal "reingesting", post.generation_status
  end

  test "retries failed post with zero processing runs" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Draft: Tweet by @test", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle,
      structured_content: {}
    )
    post.update_columns(updated_at: 1.hour.ago)

    assert_enqueued_with(job: PostReingestJob) do
      @service.detect_and_recover!
    end

    post.reload
    assert_equal "reingesting", post.generation_status
  end

  test "skips failed post that failed too recently" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Recent Failure", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle,
      structured_content: {}
    )
    # updated_at is within cooldown window (default is now)

    results = @service.detect_and_recover!

    assert_equal 0, results[:posts_retried]
    post.reload
    assert_equal "failed", post.generation_status
  end

  test "skips failed post at max retries" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Max Retries Post", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle,
      structured_content: {}
    )
    # Create 3 failed runs (= AppConstants.max_retry_count)
    3.times do |i|
      ProcessingRun.create!(
        job_id: SecureRandom.uuid,
        post: post, job_type: "PostReingestJob", status: "failed",
        error_class: "SomeError", error_message: "attempt #{i}",
        started_at: (3 - i).hours.ago, completed_at: (3 - i).hours.ago
      )
    end
    post.update_columns(updated_at: 1.hour.ago)

    results = @service.detect_and_recover!

    assert_equal 0, results[:posts_retried]
    post.reload
    assert_equal "failed", post.generation_status
  end

  test "skips failed post with repeated error class and message" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Same Error Post", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle,
      structured_content: {}
    )
    # Two runs with identical error_class + error_message
    2.times do |i|
      ProcessingRun.create!(
        job_id: SecureRandom.uuid,
        post: post, job_type: "PostReingestJob", status: "failed",
        error_class: "NoMethodError",
        error_message: "undefined method 'dig' for an instance of String",
        started_at: (2 - i).hours.ago, completed_at: (2 - i).hours.ago
      )
    end
    post.update_columns(updated_at: 1.hour.ago)

    results = @service.detect_and_recover!

    assert_equal 0, results[:posts_retried]
    post.reload
    assert_equal "failed", post.generation_status
  end

  test "retries failed post when last two errors differ" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Different Errors Post", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle,
      structured_content: {}
    )
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: post, job_type: "PostReingestJob", status: "failed",
      error_class: "ActiveRecord::ConnectionFailed",
      error_message: "connection dropped",
      started_at: 3.hours.ago, completed_at: 3.hours.ago
    )
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: post, job_type: "PostReingestJob", status: "timeout",
      error_class: "Timeout::Error",
      error_message: "execution expired",
      started_at: 2.hours.ago, completed_at: 2.hours.ago
    )
    post.update_columns(updated_at: 1.hour.ago)

    assert_enqueued_with(job: PostReingestJob) do
      @service.detect_and_recover!
    end
  end

  test "skips failed post with nil content_bundle_id" do
    post = Post.create!(
      title: "No Bundle Post", author: @admin, status: "draft",
      generation_status: "failed", structured_content: {}
    )
    post.update_columns(updated_at: 1.hour.ago)

    results = @service.detect_and_recover!

    assert_equal 0, results[:posts_retried]
  end

  test "retries multiple failed posts in same cycle" do
    # Each post needs its own bundle (unique index on content_bundle_id)
    root_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/test/status/multi_fail_root",
      title: "Multi fail root",
      raw_content: "test"
    )
    posts = 2.times.map do |i|
      src = ContentSource.create!(
        source_type: :tweet,
        source_url: "https://x.com/test/status/multi_fail_#{i}",
        title: "Multi fail #{i}",
        raw_content: "test #{i}"
      )
      b = ContentBundle.create!(
        bundle_type: "thread",
        root_content_source: src,
        post_worthy: true,
        worthiness_evaluated_at: Time.current
      )
      p = Post.create!(
        title: "Multi Fail #{i}", author: @admin, status: "draft",
        generation_status: "failed", content_bundle: b,
        structured_content: {}
      )
      p.update_columns(updated_at: 1.hour.ago)
      p
    end

    results = @service.detect_and_recover!

    assert_equal 2, results[:posts_retried]
    posts.each do |p|
      p.reload
      assert_equal "reingesting", p.generation_status
    end
  end

  test "sends Sentry gave-up alert when max retries exhausted" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Gave Up Post", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle,
      structured_content: {}
    )
    3.times do |i|
      ProcessingRun.create!(
        job_id: SecureRandom.uuid,
        post: post, job_type: "PostReingestJob", status: "failed",
        error_class: "SomeError", error_message: "attempt #{i}",
        started_at: (3 - i).hours.ago, completed_at: (3 - i).hours.ago
      )
    end
    # Make the last run recent enough that post_already_alerted? returns false
    post.processing_runs.order(created_at: :desc).first.update_columns(created_at: 20.minutes.ago)
    post.update_columns(updated_at: 1.hour.ago)

    Sentry.expects(:capture_message).with(
      "Post exhausted auto-retries",
      has_entries(level: :warning, extra: has_entry(:post_id, post.id))
    ).once

    @service.detect_and_recover!
  end

  test "returns results hash with posts_retried count" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Retried Post", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle,
      structured_content: {}
    )
    post.update_columns(updated_at: 1.hour.ago)

    results = @service.detect_and_recover!

    assert_equal 0, results[:runs_recovered]
    assert_equal 0, results[:posts_reset]
    assert_equal 1, results[:posts_retried]
  end

  # ─── Stuck XPost recovery (Phase 2) ────────────────────────

  test "recovers stuck XPost and linked Post both at generating" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Draft: Tweet by @test", author: @admin, status: "draft",
      generation_status: "generating", content_bundle: bundle,
      structured_content: {}
    )
    xpost = XPost.create!(
      tweet_id: "stuck_xpost_001", author_username: "test",
      text: "Stuck tweet about policy", tweeted_at: 4.hours.ago,
      processing_step: "generating",
      processing_attempted_at: 3.hours.ago,
      post_id: post.id
    )

    results = @service.detect_and_recover!

    assert_equal 1, results[:xposts_recovered]

    xpost.reload
    assert_equal "failed", xpost.processing_step
    assert_match(/auto-recovered/, xpost.processing_error)

    post.reload
    assert_equal "failed", post.generation_status
  end

  test "recovers stuck XPost but leaves Post at reingesting untouched" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Draft: Tweet by @test", author: @admin, status: "draft",
      generation_status: "reingesting", content_bundle: bundle,
      structured_content: {},
      async_job_type: "reingesting",
      async_job_started_at: 10.minutes.ago
    )
    xpost = XPost.create!(
      tweet_id: "stuck_xpost_002", author_username: "test",
      text: "Another stuck tweet", tweeted_at: 4.hours.ago,
      processing_step: "generating",
      processing_attempted_at: 3.hours.ago,
      post_id: post.id
    )

    @service.detect_and_recover!

    xpost.reload
    assert_equal "failed", xpost.processing_step

    post.reload
    assert_equal "reingesting", post.generation_status  # untouched
  end

  test "recovers stuck XPost with no linked Post" do
    xpost = XPost.create!(
      tweet_id: "stuck_xpost_003", author_username: "test",
      text: "Orphan stuck tweet", tweeted_at: 4.hours.ago,
      processing_step: "generating",
      processing_attempted_at: 3.hours.ago,
      post_id: nil
    )

    results = @service.detect_and_recover!

    assert_equal 1, results[:xposts_recovered]

    xpost.reload
    assert_equal "failed", xpost.processing_step
  end

  test "recovers stuck XPost with orphaned post via bundle and enqueues image gen" do
    root_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/test/status/orphan_repair_#{SecureRandom.hex(4)}",
      title: "Orphan repair test",
      raw_content: "test"
    )
    bundle = ContentBundle.create!(
      bundle_type: "thread",
      root_content_source: root_source,
      post_worthy: true,
      worthiness_evaluated_at: Time.current
    )
    # Post was created by ProcessJob but xpost was never linked
    post = Post.create!(
      title: "Orphaned Post",
      author: @admin,
      status: "draft",
      generation_status: "generated",
      content_bundle: bundle,
      structured_content: { "body" => "Generated content" }
    )
    xpost = XPost.create!(
      tweet_id: "orphan_repair_#{SecureRandom.hex(4)}",
      author_username: "test",
      text: "Orphan tweet",
      tweeted_at: 4.hours.ago,
      processing_step: "generating",
      processing_attempted_at: 3.hours.ago,
      post_id: nil,
      content_bundle: bundle
    )

    assert_enqueued_with(job: GenerateFeaturedImageJob, args: [post.id]) do
      results = @service.detect_and_recover!
      assert_equal 1, results[:xposts_recovered]
    end

    xpost.reload
    assert_equal "failed", xpost.processing_step
    assert_equal post.id, xpost.post_id, "xpost.post_id should be repaired via bundle lookup"
  end

  test "recovers stuck XPost with no post_id and no bundle gracefully" do
    xpost = XPost.create!(
      tweet_id: "no_bundle_#{SecureRandom.hex(4)}",
      author_username: "test",
      text: "No bundle tweet",
      tweeted_at: 4.hours.ago,
      processing_step: "generating",
      processing_attempted_at: 3.hours.ago,
      post_id: nil,
      content_bundle_id: nil
    )

    results = @service.detect_and_recover!

    assert_equal 1, results[:xposts_recovered]

    xpost.reload
    assert_equal "failed", xpost.processing_step
    assert_nil xpost.post_id
  end

  test "skips XPost at generating less than 2 hours old" do
    xpost = XPost.create!(
      tweet_id: "stuck_xpost_004", author_username: "test",
      text: "Recent tweet still processing", tweeted_at: 2.hours.ago,
      processing_step: "generating",
      processing_attempted_at: 1.hour.ago,
      post_id: nil
    )

    results = @service.detect_and_recover!

    assert_equal 0, results[:xposts_recovered]

    xpost.reload
    assert_equal "generating", xpost.processing_step
  end

  # ─── Stuck Post recovery (Phase 3) ─────────────────────────

  test "recovers orphaned Post stuck at generating without async_job" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Orphaned Post", author: @admin, status: "draft",
      generation_status: "generating", content_bundle: bundle,
      structured_content: {}
    )
    post.update_columns(updated_at: 3.hours.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:orphaned_posts_recovered]

    post.reload
    assert_equal "failed", post.generation_status
  end

  test "skips Post with recent async_job_started_at" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Admin Reingest Post", author: @admin, status: "draft",
      generation_status: "generating", content_bundle: bundle,
      structured_content: {},
      async_job_type: "reingesting",
      async_job_started_at: 10.minutes.ago
    )
    post.update_columns(updated_at: 3.hours.ago)

    results = @service.detect_and_recover!

    assert_equal 0, results[:orphaned_posts_recovered]

    post.reload
    assert_equal "generating", post.generation_status
  end

  test "recovers Post with stale async_job_started_at" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Stale Admin Post", author: @admin, status: "draft",
      generation_status: "phase_1_research", content_bundle: bundle,
      structured_content: {},
      async_job_type: "reingesting",
      async_job_started_at: 3.hours.ago
    )
    post.update_columns(updated_at: 3.hours.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:orphaned_posts_recovered]

    post.reload
    assert_equal "failed", post.generation_status
    assert_nil post.async_job_type
    assert_nil post.async_job_started_at
  end

  test "skips Post at generating less than 2 hours old" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Recent Post", author: @admin, status: "draft",
      generation_status: "generating", content_bundle: bundle,
      structured_content: {}
    )
    # updated_at is recent (default is now)

    results = @service.detect_and_recover!

    assert_equal 0, results[:orphaned_posts_recovered]

    post.reload
    assert_equal "generating", post.generation_status
  end

  test "recovers orphaned Post stuck at phase_1_research without content" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Draft: Tweet by @test", author: @admin, status: "draft",
      generation_status: "phase_1_research", content_bundle: bundle,
      structured_content: {}
    )
    post.update_columns(updated_at: 3.hours.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:orphaned_posts_recovered]

    post.reload
    assert_equal "failed", post.generation_status
    assert_nil post.async_job_type
    assert_nil post.async_job_started_at
  end

  test "recovers orphaned Post stuck at phase_1_research with content to generated" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Draft: Tweet by @test", author: @admin, status: "draft",
      generation_status: "phase_1_research", content_bundle: bundle,
      structured_content: { "body" => "Previously generated article content" }
    )
    post.update_columns(updated_at: 3.hours.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:orphaned_posts_recovered]

    post.reload
    assert_equal "generated", post.generation_status
    assert_nil post.async_job_type
    assert_nil post.async_job_started_at
  end

  # ─── Phase 1: Bundle fallback ─────────────────────────────

  test "recover_run! finds post via content_bundle when run.post is nil" do
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/test/status/bundle_fallback_1",
      title: "Bundle fallback test",
      raw_content: "test"
    )
    bundle = ContentBundle.create!(
      bundle_type: "thread",
      root_content_source: source,
      post_worthy: true,
      worthiness_evaluated_at: Time.current
    )
    post = Post.create!(
      title: "Draft: Tweet by @test", author: @admin, status: "draft",
      generation_status: "phase_1_research", content_bundle: bundle,
      structured_content: {}
    )

    # ProcessingRun targets the bundle, not the post (like GeneratePostFromBundleJob)
    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      content_bundle: bundle,
      job_type: "GeneratePostFromBundleJob"
    )
    run.update_columns(started_at: 1.hour.ago, updated_at: 30.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:runs_recovered]
    assert_equal 1, results[:posts_reset]

    run.reload
    assert_equal "timeout", run.status

    post.reload
    assert_equal "failed", post.generation_status
  end

  test "recover_run! handles bundle without post gracefully" do
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/test/status/bundle_no_post_1",
      title: "No post bundle",
      raw_content: "test"
    )
    bundle = ContentBundle.create!(
      bundle_type: "thread",
      root_content_source: source,
      post_worthy: true,
      worthiness_evaluated_at: Time.current
    )

    # ProcessingRun targets bundle, but post was never created (crash before Post.create!)
    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      content_bundle: bundle,
      job_type: "GeneratePostFromBundleJob"
    )
    run.update_columns(started_at: 1.hour.ago, updated_at: 30.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:runs_recovered]
    assert_equal 0, results[:posts_reset]

    run.reload
    assert_equal "timeout", run.status
  end

  # ─── Phase 2: XPost expansion ─────────────────────────────

  test "recovers XPost stuck at parallel_io" do
    xpost = XPost.create!(
      tweet_id: "stuck_xpost_parallel_io", author_username: "test",
      text: "Stuck during parallel IO", tweeted_at: 4.hours.ago,
      processing_step: "parallel_io",
      processing_attempted_at: 3.hours.ago,
      post_id: nil
    )

    results = @service.detect_and_recover!

    assert_equal 1, results[:xposts_recovered]

    xpost.reload
    assert_equal "failed", xpost.processing_step
    assert_match(/parallel_io/, xpost.processing_error)
  end

  test "recovers linked Post at phase_1_research when XPost stuck" do
    bundle = content_bundles(:thread_bundle)
    post = Post.create!(
      title: "Draft: Tweet by @test", author: @admin, status: "draft",
      generation_status: "phase_1_research", content_bundle: bundle,
      structured_content: {}
    )
    xpost = XPost.create!(
      tweet_id: "stuck_xpost_linked_phase1", author_username: "test",
      text: "Stuck tweet with phase_1 post", tweeted_at: 4.hours.ago,
      processing_step: "generating",
      processing_attempted_at: 3.hours.ago,
      post_id: post.id
    )

    @service.detect_and_recover!

    xpost.reload
    assert_equal "failed", xpost.processing_step

    post.reload
    assert_equal "failed", post.generation_status
  end

  # ─── Phase 3b: Nil-async orphan recovery ──────────────────────────

  test "phase 3b recovers post with nil async_job_type after 15 min" do
    post = Post.create!(
      title: "Orphaned Post",
      author: @admin,
      status: "draft",
      generation_status: "phase_1_research",
      structured_content: {},
      async_job_type: nil,
      async_job_started_at: nil
    )
    post.update_columns(updated_at: 20.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:nil_async_recovered]
    post.reload
    assert_equal "failed", post.generation_status
  end

  test "phase 3b skips post updated less than 15 min ago" do
    post = Post.create!(
      title: "Recent Orphan",
      author: @admin,
      status: "draft",
      generation_status: "phase_1_research",
      structured_content: {},
      async_job_type: nil,
      async_job_started_at: nil
    )
    post.update_columns(updated_at: 5.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 0, results[:nil_async_recovered]
    post.reload
    assert_equal "phase_1_research", post.generation_status
  end

  test "phase 3b resets to generated if post has content" do
    post = Post.create!(
      title: "Orphan With Content",
      author: @admin,
      status: "draft",
      generation_status: "step_4_generation",
      structured_content: { "body" => "Good content here" },
      async_job_type: nil,
      async_job_started_at: nil
    )
    post.update_columns(updated_at: 20.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:nil_async_recovered]
    post.reload
    assert_equal "generated", post.generation_status
  end

  test "phase 3b resets to failed if post has no content" do
    post = Post.create!(
      title: "Orphan Without Content",
      author: @admin,
      status: "draft",
      generation_status: "generating",
      structured_content: {},
      async_job_type: nil,
      async_job_started_at: nil
    )
    post.update_columns(updated_at: 20.minutes.ago)

    results = @service.detect_and_recover!

    assert_equal 1, results[:nil_async_recovered]
    post.reload
    assert_equal "failed", post.generation_status
  end

  # ─── Thinking mode preservation in retry ──────────────────────────

  test "phase 4 retry passes thinking_mode from last completed run" do
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/retry-#{SecureRandom.hex(8)}",
      source_type: "tweet", title: "Test", raw_content: "Test",
      crawl_status: "crawl_complete",
      metadata: { "tweet_id" => "123", "author_id" => "456", "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    bundle.content_bundle_items.create!(content_source: source, role: :root, position: 0)
    post = Post.create!(
      title: "Failed Post", author: @admin, status: "draft",
      generation_status: "failed", content_bundle: bundle
    )
    post.update_columns(updated_at: 1.hour.ago)

    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: post, content_bundle: bundle, job_type: "PostReingestJob",
      status: "complete", started_at: 2.hours.ago, completed_at: 1.hour.ago,
      metadata: { "thinking_mode" => "max_thinking" }
    )

    assert_enqueued_with(job: PostReingestJob, args: [post.id, { thinking_mode: "max_thinking" }]) do
      @service.detect_and_recover!
    end
  end
end
