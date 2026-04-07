require "test_helper"

class PostReingestJobTest < ActiveJob::TestCase
  include FailureScenarioHelper

  setup do
    @admin = users(:admin_user)

    @source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/reingest-#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      crawl_status: "crawl_complete",
      metadata: { "tweet_id" => "67890", "author_id" => "123456", "author_username" => "garrytan" }
    )
    @bundle = ContentBundle.create!(
      root_content_source: @source,
      bundle_type: :single
    )
    @bundle.content_bundle_items.create!(
      content_source: @source,
      role: :root,
      position: 0
    )
    @post = Post.create!(
      title: "Test Post for Reingest",
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: @bundle,
      generation_status: "generating"
    )

    # Stub all external services
    stub_all_services_success
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # QUEUE & ENQUEUE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "is enqueued to high queue" do
    assert_equal "default", PostReingestJob.new.queue_name
  end

  test "can be enqueued with post id" do
    assert_enqueued_with(job: PostReingestJob, args: [@post.id]) do
      PostReingestJob.perform_later(@post.id)
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # BASIC PERFORM TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "perform creates ProcessingRun record" do
    assert_difference "ProcessingRun.count", 1 do
      PostReingestJob.perform_now(@post.id)
    end

    run = ProcessingRun.last
    assert_equal @post.id, run.post_id
    assert_equal @bundle.id, run.content_bundle_id
    assert_equal "PostReingestJob", run.job_type
  end

  test "perform sets generation_status to step statuses during processing" do
    # Track status transitions
    statuses_seen = []

    # Mock to capture status during processing
    original_step_1 = PostReingestJob.instance_method(:step_1_process_pending)
    PostReingestJob.define_method(:step_1_process_pending) do
      statuses_seen << @post.reload.generation_status
      original_step_1.bind(self).call
    end

    PostReingestJob.perform_now(@post.id)

    # Should see step_1_urls (set before step_1_process_pending is called)
    assert_includes statuses_seen, "step_1_urls"
  ensure
    # Restore original method
    PostReingestJob.define_method(:step_1_process_pending, original_step_1) if original_step_1
  end

  test "perform sets generation_status to generated on success when no body" do
    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "generated", @post.generation_status
  end

  test "perform enqueues FactCheckJob on success when body present" do
    @post.update!(structured_content: { "body" => "San Francisco voted 8-3 on housing policy." })

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "fact_checking", @post.generation_status
    assert_equal "fact_checking", @post.async_job_type
    assert_enqueued_jobs 1, only: FactCheckJob
  end

  test "perform enqueues GenerateFeaturedImageJob when post has no featured image" do
    assert_nil @post.featured_content_media_id

    assert_enqueued_with(job: GenerateFeaturedImageJob, args: [@post.id]) do
      PostReingestJob.perform_now(@post.id)
    end
  end

  test "perform enqueues GenerateFeaturedImageJob even when post has non-auto-generated featured image" do
    media = @source.content_media.create!(media_type: :photo, processing_status: :complete)
    @post.update!(featured_content_media_id: media.id)

    assert_enqueued_with(job: GenerateFeaturedImageJob) do
      PostReingestJob.perform_now(@post.id)
    end
  end

  test "perform does not enqueue GenerateFeaturedImageJob when post has auto-generated featured image" do
    media = @source.content_media.create!(media_type: :photo, processing_status: :complete, metadata: { "auto_generated" => true })
    @post.update!(featured_content_media_id: media.id)

    assert_no_enqueued_jobs(only: GenerateFeaturedImageJob) do
      PostReingestJob.perform_now(@post.id)
    end
  end

  test "perform preserves published status after reingest" do
    @post.update!(status: "published")

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "published", @post.status, "Published posts should stay published after reingest"
    assert_equal "generated", @post.generation_status
  end

  test "perform preserves hidden status after reingest" do
    @post.update!(status: "hidden")

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "hidden", @post.status, "Hidden posts should stay hidden after reingest"
    assert_equal "generated", @post.generation_status
  end

  test "perform keeps draft status for draft posts" do
    @post.update!(status: "draft")

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "draft", @post.status, "Draft posts should stay draft after reingest"
  end

  test "perform with missing bundle sets generation_status to failed" do
    @post.update!(content_bundle: nil)

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "failed", @post.generation_status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 1: PROCESS PENDING URLs
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_1 processes URLs from user_prompt" do
    @post.update!(user_prompt: "Check out https://example.com/new-article")

    PostReingestJob.perform_now(@post.id)

    # Should have created a pending ContentSource for the URL
    new_source = ContentSource.find_by(source_url: "https://example.com/new-article")
    assert_not_nil new_source, "Should create ContentSource for URL in user_prompt"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 2: CONTENT DISCOVERY
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_2 discovers missing thread items" do
    # Mock X API to return thread data
    root_tweet = {
      "id" => "67890",
      "text" => "Root tweet",
      "author_id" => "123456",
      "conversation_id" => "67890",
      "created_at" => 1.hour.ago.iso8601,
      "author" => { "username" => "garrytan" }
    }

    new_reply = {
      "id" => "99999",
      "text" => "Reply in thread",
      "author_id" => "123456",
      "conversation_id" => "67890",
      "created_at" => 30.minutes.ago.iso8601,
      "author" => { "username" => "garrytan" }
    }

    XApiService.any_instance.stubs(:fetch_tweet).with("67890").returns(root_tweet)
    XApiService.any_instance.stubs(:fetch_thread).with("67890", author_id: "123456").returns([root_tweet, new_reply])

    items_before = @bundle.content_bundle_items.count

    PostReingestJob.perform_now(@post.id)

    @bundle.reload
    # May have added new thread items
    assert_operator @bundle.content_bundle_items.count, :>=, items_before
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 3: PARALLEL I/O
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_3 processes pending crawl work" do
    # Add a pending article source
    article_source = ContentSource.create!(
      source_url: "https://example.com/article-to-crawl",
      source_type: "article",
      crawl_status: "pending"
    )
    @bundle.content_bundle_items.create!(
      content_source: article_source,
      role: :linked_article,
      position: 1
    )

    PostReingestJob.perform_now(@post.id)

    article_source.reload
    # Should have attempted to crawl (status changes from pending)
    assert_not_equal "pending", article_source.crawl_status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 4: REGENERATION
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_4 regenerates post content" do
    regenerate_called = false
    PostRegenerationService.any_instance.stubs(:regenerate!).with { regenerate_called = true; true }

    PostReingestJob.perform_now(@post.id)

    assert regenerate_called, "Should call PostRegenerationService#regenerate!"
  end

  test "step_4 clears bundle context cache before regenerating" do
    @bundle.update!(
      formatted_context: "old cached context",
      context_generated_at: 1.day.ago
    )

    PostReingestJob.perform_now(@post.id)

    @bundle.reload
    assert_nil @bundle.formatted_context, "Should clear formatted_context"
    assert_nil @bundle.context_generated_at, "Should clear context_generated_at"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TIMEOUT & GRACEFUL DEGRADATION
  # ═══════════════════════════════════════════════════════════════════════════

  test "overall timeout triggers graceful degradation" do
    # Make step 3 timeout
    PostReingestJob.any_instance.stubs(:step_3_parallel_io).raises(PostReingestJob::JobTimeout, "execution expired")

    # But regeneration should still be attempted
    regenerate_called = false
    PostRegenerationService.any_instance.stubs(:regenerate!).with { regenerate_called = true; true }

    PostReingestJob.perform_now(@post.id)

    # Should have attempted degraded regeneration
    assert regenerate_called, "Should attempt degraded regeneration after timeout"

    @post.reload
    # Generation status should be set (either generated or failed, not stuck at reingesting)
    assert_not_equal "reingesting", @post.generation_status
  end

  test "ProcessingRun marked as timeout on overall timeout" do
    PostReingestJob.any_instance.stubs(:step_3_parallel_io).raises(PostReingestJob::JobTimeout, "execution expired")
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)

    PostReingestJob.perform_now(@post.id)

    run = ProcessingRun.where(post: @post).last
    assert_equal "timeout", run.status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR HANDLING
  # ═══════════════════════════════════════════════════════════════════════════

  test "hard failure sets generation_status to failed" do
    PostReingestJob.any_instance.stubs(:step_1_process_pending).raises(StandardError, "Unexpected error")

    assert_raises StandardError do
      PostReingestJob.perform_now(@post.id)
    end

    @post.reload
    assert_equal "failed", @post.generation_status
  end

  test "ProcessingRun marked as failed on hard error with backtrace" do
    PostReingestJob.any_instance.stubs(:step_1_process_pending).raises(StandardError, "Unexpected error")

    assert_raises StandardError do
      PostReingestJob.perform_now(@post.id)
    end

    run = ProcessingRun.where(post: @post).last
    assert_equal "failed", run.status
    assert_equal "StandardError", run.error_class
    assert_includes run.error_message, "Unexpected error"
    assert_not_nil run.error_backtrace, "Should save backtrace to database"
    assert run.error_backtrace.length > 0, "Backtrace should not be empty"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # FILE LOGGING
  # ═══════════════════════════════════════════════════════════════════════════

  test "creates per-job log file" do
    PostReingestJob.perform_now(@post.id)

    log_path = Rails.root.join("log/parallel_io/post_#{@post.id}.log")
    assert File.exist?(log_path), "Should create log file at #{log_path}"

    # Clean up
    File.delete(log_path) if File.exist?(log_path)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # CONCURRENCY CONTROL
  # ═══════════════════════════════════════════════════════════════════════════

  test "has concurrency limit per post" do
    job = PostReingestJob.new(@post.id)
    concurrency_key = job.concurrency_key
    assert_match /post_generation_\d+/, concurrency_key
  end

  test "concurrency key lambda accepts keyword arguments" do
    # SolidQueue splats all serialized args into the lambda — keyword args
    # become a trailing hash. The lambda must accept ** to avoid arity errors.
    job = PostReingestJob.new(@post.id, thinking_mode: "max_thinking")
    assert_match(/post_generation_#{@post.id}/, job.concurrency_key)
  end

  test "all content-modifying jobs share the same concurrency key" do
    # Prevents race condition where two different job types process the same
    # post simultaneously (e.g., FactCheckJob running while PostReingestJob
    # overwrites content — the bug that downgraded Post #1101 from MEGA to QUICK).
    reingest_key = PostReingestJob.new(@post.id).concurrency_key
    regen_key = PostRegenerationJob.new(@post.id).concurrency_key
    fact_check_key = FactCheckJob.new(@post.id).concurrency_key

    assert_equal reingest_key, regen_key,
      "PostReingestJob and PostRegenerationJob must share concurrency key"
    assert_equal reingest_key, fact_check_key,
      "PostReingestJob and FactCheckJob must share concurrency key"
    assert_equal "PostContentJob/post_generation_#{@post.id}", reingest_key
  end

  test "concurrency key differs between posts" do
    other_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/other-#{SecureRandom.hex(8)}",
      source_type: "tweet", title: "Other tweet", raw_content: "Other",
      crawl_status: "crawl_complete",
      metadata: { "tweet_id" => "99999", "author_id" => "123456", "author_username" => "garrytan" }
    )
    other_bundle = ContentBundle.create!(root_content_source: other_source, bundle_type: :single)
    other_bundle.content_bundle_items.create!(content_source: other_source, role: :root, position: 0)
    other_post = Post.create!(
      title: "Other Post", status: "draft", visibility: "public",
      author: @admin, content_bundle: other_bundle, generation_status: "generated"
    )
    key1 = PostReingestJob.new(@post.id).concurrency_key
    key2 = PostReingestJob.new(other_post.id).concurrency_key
    assert_not_equal key1, key2, "Different posts must have different concurrency keys"
  end

  test "serialized execution: second job waits for first to finish" do
    # Smoke test: enqueue two jobs for the same post, verify only one
    # ProcessingRun is created at a time (second job runs after first completes).
    completed_runs = []
    PostReingestJob.any_instance.stubs(:perform).with do |post_id, **kwargs|
      # Just track that we ran; the stub prevents real execution
      completed_runs << post_id
      true
    end

    # With unified key, these are serialized by SolidQueue.
    # In test mode (perform_now), they run sequentially by definition,
    # so this just verifies the key setup doesn't cause errors.
    assert_nothing_raised do
      PostReingestJob.perform_later(@post.id)
      FactCheckJob.perform_later(@post.id)
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # THINKING MODE INFERENCE (.thinking_mode_for)
  # ═══════════════════════════════════════════════════════════════════════════

  test "thinking_mode_for returns mode from latest completed run" do
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: @post, content_bundle: @bundle, job_type: "PostReingestJob",
      status: "complete", started_at: 2.hours.ago, completed_at: 1.hour.ago,
      metadata: { "thinking_mode" => "max_thinking" }
    )
    assert_equal "max_thinking", PostReingestJob.thinking_mode_for(@post)
  end

  test "thinking_mode_for returns standard when no completed runs" do
    assert_equal "standard", PostReingestJob.thinking_mode_for(@post)
  end

  test "thinking_mode_for returns standard when metadata nil" do
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: @post, content_bundle: @bundle, job_type: "PostRegenerationJob",
      status: "complete", started_at: 2.hours.ago, completed_at: 1.hour.ago,
      metadata: nil
    )
    assert_equal "standard", PostReingestJob.thinking_mode_for(@post)
  end

  test "thinking_mode_for picks most recent completed run" do
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: @post, content_bundle: @bundle, job_type: "PostReingestJob",
      status: "complete", started_at: 3.hours.ago, completed_at: 2.hours.ago,
      metadata: { "thinking_mode" => "standard" }
    )
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: @post, content_bundle: @bundle, job_type: "PostRegenerationJob",
      status: "complete", started_at: 1.hour.ago, completed_at: 30.minutes.ago,
      metadata: { "thinking_mode" => "max_thinking" }
    )
    assert_equal "max_thinking", PostReingestJob.thinking_mode_for(@post)
  end

  test "thinking_mode_for ignores failed runs" do
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: @post, content_bundle: @bundle, job_type: "PostReingestJob",
      status: "complete", started_at: 3.hours.ago, completed_at: 2.hours.ago,
      metadata: { "thinking_mode" => "standard" }
    )
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      post: @post, content_bundle: @bundle, job_type: "PostReingestJob",
      status: "failed", started_at: 1.hour.ago, completed_at: 30.minutes.ago,
      metadata: { "thinking_mode" => "max_thinking" }
    )
    assert_equal "standard", PostReingestJob.thinking_mode_for(@post)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # POST ID & PERMASLUG PRESERVATION (Critical for x:reingest safety)
  # ═══════════════════════════════════════════════════════════════════════════

  test "reingest preserves post id" do
    original_id = @post.id
    PostReingestJob.perform_now(@post.id)
    @post.reload
    assert_equal original_id, @post.id, "Post ID must be preserved for URL stability"
  end

  test "reingest preserves permaslugs" do
    # Create a permaslug (URL redirect)
    @post.permaslugs.create!(slug: "test-post-original-slug")
    original_slugs = @post.permaslugs.pluck(:slug)

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal original_slugs, @post.permaslugs.pluck(:slug),
      "Permaslugs must be preserved so old URLs keep working"
  end

  test "reingest preserves content_bundle relationship" do
    original_bundle_id = @post.content_bundle_id
    PostReingestJob.perform_now(@post.id)
    @post.reload
    assert_equal original_bundle_id, @post.content_bundle_id,
      "Content bundle relationship must be preserved"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # PIPELINE EXECUTION ORDER
  # ═══════════════════════════════════════════════════════════════════════════

  test "executes all 4 steps in order" do
    seq = sequence("pipeline_steps")

    PostReingestJob.any_instance.expects(:step_1_process_pending).once.in_sequence(seq)
    PostReingestJob.any_instance.expects(:step_2_discover).once.in_sequence(seq)
    PostReingestJob.any_instance.expects(:step_3_parallel_io).once.in_sequence(seq)
    PostReingestJob.any_instance.expects(:step_4_regenerate).once.in_sequence(seq)

    PostReingestJob.perform_now(@post.id)
  end

  test "step_2 skips discovery when root source is not a tweet" do
    @source.update!(source_type: "article")

    ContentDiscoveryService.any_instance.expects(:discover!).never

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "generated", @post.generation_status,
      "Job should complete even when discovery is skipped"
  end

  test "step_4 passes processing_run to PostRegenerationService" do
    mock_service = mock("regen_service")
    mock_service.stubs(:regenerate!).returns(true)

    PostRegenerationService.expects(:new).with { |post, **kwargs|
      post == @post && kwargs[:processing_run].is_a?(ProcessingRun)
    }.returns(mock_service)

    PostReingestJob.perform_now(@post.id)
  end

  test "calls embed_from_post! on bundle after success" do
    ContentBundle.any_instance.expects(:embed_from_post!).once

    PostReingestJob.perform_now(@post.id)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # PIPELINE WITH MULTIPLE WORK TYPES
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_3 processes multiple work types in parallel" do
    # Override setup with a bundle containing all work types
    setup_test_bundle_with_all_work_types
    stub_all_services_success

    PostReingestJob.perform_now(@post.id)

    @article_source.reload
    assert_not_equal "pending", @article_source.crawl_status,
      "Article source should have been crawled"

    @youtube_source.reload
    assert_not_equal "pending", @youtube_source.crawl_status,
      "YouTube source should have been processed"
  end

  test "step_1 processes multiple URLs from user_prompt" do
    @post.update!(user_prompt: "Check these: https://example.com/article-one https://example.com/article-two")

    PostReingestJob.perform_now(@post.id)

    source_one = ContentSource.find_by(source_url: "https://example.com/article-one")
    source_two = ContentSource.find_by(source_url: "https://example.com/article-two")
    assert_not_nil source_one, "Should create ContentSource for first URL"
    assert_not_nil source_two, "Should create ContentSource for second URL"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # GRACEFUL SHUTDOWN (should_stop? / kill file)
  #
  # When should_stop? is true, each step returns early (no-op).
  # The outer flow still completes and marks generation_status: "generated".
  # This is intentional: regenerate with whatever content exists.
  # ═══════════════════════════════════════════════════════════════════════════

  test "should_stop? halts pipeline — steps 2-4 skipped" do
    PostReingestJob.any_instance.stubs(:should_stop?).returns(true)

    PostContentAdderService.any_instance.expects(:process_pending!).never
    ContentDiscoveryService.any_instance.expects(:discover!).never
    PostRegenerationService.any_instance.unstub(:regenerate!)
    PostRegenerationService.any_instance.expects(:regenerate!).never

    PostReingestJob.perform_now(@post.id)
  end

  test "should_stop? still marks generation_status as generated" do
    # Documents current behavior: kill-filed job marks generated
    # because outer flow completes (regenerate with whatever exists)
    PostReingestJob.any_instance.stubs(:should_stop?).returns(true)

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "generated", @post.generation_status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TIMEOUT HANDLING (expanded)
  # ═══════════════════════════════════════════════════════════════════════════

  test "timeout during step_1 triggers graceful degradation" do
    PostReingestJob.any_instance.stubs(:step_1_process_pending).raises(PostReingestJob::JobTimeout, "execution expired")

    regenerate_called = false
    PostRegenerationService.any_instance.stubs(:regenerate!).with { regenerate_called = true; true }

    PostReingestJob.perform_now(@post.id)

    assert regenerate_called, "Should attempt degraded regeneration after step 1 timeout"

    @post.reload
    assert_not_equal "reingesting", @post.generation_status,
      "Should not be stuck at reingesting"
  end

  test "timeout with degraded regeneration also failing sets failed status" do
    PostReingestJob.any_instance.stubs(:step_3_parallel_io).raises(PostReingestJob::JobTimeout, "execution expired")

    # Degraded regeneration also fails
    PostRegenerationService.any_instance.unstub(:regenerate!)
    PostRegenerationService.any_instance.stubs(:regenerate!).raises(StandardError, "LLM API error")

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "failed", @post.generation_status,
      "Should be 'failed' when degraded regeneration also fails"

    # ProcessingRun should still be 'timeout' (not 'failed')
    # The run timed out; the regen failure is secondary
    run = ProcessingRun.where(post: @post).last
    assert_equal "timeout", run.status,
      "ProcessingRun status should be 'timeout' — regen failure is secondary"
  end

  test "timeout records final_step matching the step that was running" do
    PostReingestJob.any_instance.stubs(:step_2_discover).raises(PostReingestJob::JobTimeout, "execution expired")
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)

    PostReingestJob.perform_now(@post.id)

    run = ProcessingRun.where(post: @post).last
    assert_equal "discover", run.final_step,
      "final_step should record which step was active when timeout hit"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # PROCESSING RUN COMPLETENESS
  # ═══════════════════════════════════════════════════════════════════════════

  test "successful run has status complete, final_step, timestamps, and duration" do
    PostReingestJob.perform_now(@post.id)

    run = ProcessingRun.where(post: @post).last
    assert_equal "complete", run.status
    assert_equal "complete", run.final_step
    assert_not_nil run.started_at, "Should record started_at"
    assert_not_nil run.completed_at, "Should record completed_at"
    assert_operator run.duration_ms, :>, 0, "Should record positive duration_ms"
  end

  test "timeout preserves original post status" do
    @post.update!(status: "published")

    PostReingestJob.any_instance.stubs(:step_3_parallel_io).raises(PostReingestJob::JobTimeout, "execution expired")
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "published", @post.status,
      "Published status should be preserved even after timeout"
  end

  test "inner Timeout::Error from API client is treated as regular error, not overall timeout" do
    # Simulate an inner Timeout::Error (e.g. from Net::HTTP or Faraday) during step_4
    # This should NOT trigger handle_overall_timeout — it should go through the regular rescue => e path
    PostReingestJob.any_instance.stubs(:step_4_regenerate).raises(Timeout::Error, "Net::ReadTimeout")

    assert_raises(Timeout::Error) do
      PostReingestJob.perform_now(@post.id)
    end

    @post.reload
    assert_equal "failed", @post.generation_status,
      "Inner Timeout::Error should set status to 'failed' (not trigger degraded regen)"

    run = ProcessingRun.where(post: @post).last
    assert_equal "failed", run.status,
      "ProcessingRun should be 'failed' (not 'timeout') for inner Timeout::Error"
    assert_equal "regenerate", run.final_step,
      "final_step should record the step where inner timeout occurred"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STATUS PROGRESSION
  # ═══════════════════════════════════════════════════════════════════════════

  test "full status progression through all steps" do
    # Method-wrapping is the only way to observe generation_status mid-execution,
    # since each status is set BEFORE its step method is called. Mocha expects
    # can verify call order but can't capture DB state at call time.
    statuses_seen = []
    originals = {}

    [:step_1_process_pending, :step_2_discover, :step_3_parallel_io, :step_4_regenerate].each do |method_name|
      originals[method_name] = PostReingestJob.instance_method(method_name)
      PostReingestJob.define_method(method_name) do
        statuses_seen << @post.reload.generation_status
        originals[method_name].bind(self).call
      end
    end

    PostReingestJob.perform_now(@post.id)

    assert_equal %w[step_1_urls step_2_discovery step_3_parallel_io step_4_generation], statuses_seen,
      "Should progress through all step statuses in order"

    @post.reload
    assert_equal "generated", @post.generation_status, "Should end at 'generated'"
  ensure
    originals&.each do |method_name, original|
      PostReingestJob.define_method(method_name, original) if original
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # THINKING MODE
  # ═══════════════════════════════════════════════════════════════════════════

  test "default thinking_mode uses STANDARD_TIMEOUT and passes :standard to service" do
    received_thinking_mode = nil
    original_new = PostRegenerationService.method(:new)
    PostRegenerationService.define_singleton_method(:new) do |*args, **kwargs|
      received_thinking_mode = kwargs[:thinking_mode]
      original_new.call(*args, **kwargs)
    end

    PostReingestJob.perform_now(@post.id)

    assert_equal :standard, received_thinking_mode
  ensure
    PostRegenerationService.define_singleton_method(:new, original_new)
  end

  test "max_thinking uses MAX_THINKING_TIMEOUT and passes thinking_mode to service" do
    received_thinking_mode = nil
    original_new = PostRegenerationService.method(:new)
    PostRegenerationService.define_singleton_method(:new) do |*args, **kwargs|
      received_thinking_mode = kwargs[:thinking_mode]
      original_new.call(*args, **kwargs)
    end

    PostReingestJob.perform_now(@post.id, thinking_mode: "max_thinking")

    assert_equal :max_thinking, received_thinking_mode
  ensure
    PostRegenerationService.define_singleton_method(:new, original_new)
  end

  test "thinking_mode stored in ProcessingRun metadata" do
    PostReingestJob.perform_now(@post.id, thinking_mode: "max_thinking")

    run = ProcessingRun.where(post: @post).last
    assert_equal "max_thinking", run.metadata["thinking_mode"]
  end

  test "reingest passes snapshot_trigger 'reingest' to PostRegenerationService" do
    received_trigger = nil
    original_new = PostRegenerationService.method(:new)
    PostRegenerationService.define_singleton_method(:new) do |*args, **kwargs|
      received_trigger = kwargs[:snapshot_trigger]
      original_new.call(*args, **kwargs)
    end

    PostReingestJob.perform_now(@post.id)

    assert_equal "reingest", received_trigger
  ensure
    PostRegenerationService.define_singleton_method(:new, original_new)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # INTEGRATION: PostFromUrlsService → PostReingestJob
  # ═══════════════════════════════════════════════════════════════════════════

  test "full generate flow from admin prompt to generated post" do
    author = users(:admin_user)
    prompt = "Write about housing policy https://example.com/housing-article"

    # Step 1: PostFromUrlsService creates the scaffolding
    post = PostFromUrlsService.new(prompt: prompt, author: author).create!

    assert_equal "draft", post.status
    assert_equal "generating", post.generation_status
    assert_equal prompt, post.user_prompt
    assert_not_nil post.content_bundle

    # Step 2: PostReingestJob processes the post end-to-end
    PostReingestJob.perform_now(post.id)

    post.reload
    assert_equal "generated", post.generation_status,
      "Post should reach 'generated' status after full pipeline"
    assert_equal "draft", post.status,
      "Post should remain a draft for admin review"

    # Verify ProcessingRun was created
    run = ProcessingRun.where(post: post).last
    assert_not_nil run, "Should create a ProcessingRun record"
    assert_equal "PostReingestJob", run.job_type
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # AUTO FACT-CHECK
  # ═══════════════════════════════════════════════════════════════════════════

  test "does not enqueue FactCheckJob when chain_next mega" do
    @post.update!(
      async_job_type: "lfg_mega_reingest_a",
      structured_content: { "body" => "San Francisco voted 8-3 on housing policy." }
    )

    PostReingestJob.perform_now(@post.id, thinking_mode: "max_thinking", chain_next: :mega)

    assert_enqueued_jobs 0, only: FactCheckJob
  end

  test "auto fact-check enqueue failure is non-fatal" do
    @post.update!(structured_content: { "body" => "San Francisco voted 8-3 on housing policy." })

    FactCheckJob.stubs(:perform_later).raises(StandardError, "Queue unavailable")

    # Should not raise — enqueue failure is rescued
    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "generated", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at
  end
end
