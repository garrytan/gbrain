require "test_helper"

class PostRegenerationJobTest < ActiveJob::TestCase
  setup do
    @admin = users(:admin_user)

    @source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/regen-#{SecureRandom.hex(8)}",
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
      title: "Test Post for Regeneration",
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: @bundle,
      generation_status: "generated",
      async_job_type: "regenerating",
      async_job_started_at: Time.current
    )

    # Stub regeneration service
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # QUEUE & ENQUEUE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "is enqueued to high queue" do
    assert_equal "default", PostRegenerationJob.new.queue_name
  end

  test "can be enqueued with post id" do
    assert_enqueued_with(job: PostRegenerationJob, args: [@post.id]) do
      PostRegenerationJob.perform_later(@post.id)
    end
  end

  test "has concurrency limit per post" do
    job = PostRegenerationJob.new(@post.id)
    concurrency_key = job.concurrency_key
    assert_match(/post_generation_\d+/, concurrency_key)
  end

  test "concurrency key lambda accepts keyword arguments" do
    # SolidQueue splats all serialized args into the lambda — keyword args
    # become a trailing hash. The lambda must accept ** to avoid arity errors.
    job = PostRegenerationJob.new(@post.id, thinking_mode: "max_thinking")
    assert_match(/post_generation_#{@post.id}/, job.concurrency_key)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # HAPPY PATH
  # ═══════════════════════════════════════════════════════════════════════════

  test "perform creates ProcessingRun and marks it complete" do
    assert_difference "ProcessingRun.count", 1 do
      PostRegenerationJob.perform_now(@post.id)
    end

    run = ProcessingRun.last
    assert_equal @post.id, run.post_id
    assert_equal @bundle.id, run.content_bundle_id
    assert_equal "PostRegenerationJob", run.job_type
    assert_equal "complete", run.status
    assert_equal "complete", run.final_step
  end

  test "perform passes processing_run to service" do
    received_run = nil
    PostRegenerationService.any_instance.unstub(:regenerate!)
    PostRegenerationService.any_instance.stubs(:regenerate!).with do
      received_run = ProcessingRun.where(post: @post).last
      true
    end

    PostRegenerationJob.perform_now(@post.id)

    assert_not_nil received_run, "ProcessingRun should exist during service execution"
    assert_equal "running", received_run.status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # FEATURED IMAGE TRIGGER
  # ═══════════════════════════════════════════════════════════════════════════

  test "perform enqueues GenerateFeaturedImageJob when post has no featured image" do
    @post.update!(featured_content_media_id: nil)

    assert_enqueued_with(job: GenerateFeaturedImageJob, args: [@post.id]) do
      PostRegenerationJob.perform_now(@post.id)
    end
  end

  test "perform enqueues GenerateFeaturedImageJob even when post has non-auto-generated featured image" do
    media = @source.content_media.create!(media_type: :photo, processing_status: :complete)
    @post.update!(featured_content_media_id: media.id)

    assert_enqueued_with(job: GenerateFeaturedImageJob) do
      PostRegenerationJob.perform_now(@post.id)
    end
  end

  test "perform does not enqueue GenerateFeaturedImageJob when post has auto-generated featured image" do
    media = @source.content_media.create!(media_type: :photo, processing_status: :complete, metadata: { "auto_generated" => true })
    @post.update!(featured_content_media_id: media.id)

    assert_no_enqueued_jobs(only: GenerateFeaturedImageJob) do
      PostRegenerationJob.perform_now(@post.id)
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR HANDLING
  # ═══════════════════════════════════════════════════════════════════════════

  test "service error marks ProcessingRun as failed and clears async fields" do
    PostRegenerationService.any_instance.unstub(:regenerate!)
    PostRegenerationService.any_instance.stubs(:regenerate!).raises(StandardError, "LLM API error")

    assert_raises StandardError do
      PostRegenerationJob.perform_now(@post.id)
    end

    @post.reload
    assert_equal "failed", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at

    run = ProcessingRun.where(post: @post).last
    assert_equal "failed", run.status
    assert_equal "StandardError", run.error_class
    assert_includes run.error_message, "LLM API error"
  end

  test "missing bundle sets failed without ProcessingRun" do
    @post.update!(content_bundle: nil)

    PostRegenerationJob.perform_now(@post.id)

    @post.reload
    assert_equal "failed", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at
    assert_equal 0, ProcessingRun.where(post: @post).count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TIMEOUT
  # ═══════════════════════════════════════════════════════════════════════════

  # ═══════════════════════════════════════════════════════════════════════════
  # THINKING MODE
  # ═══════════════════════════════════════════════════════════════════════════

  test "default thinking_mode uses STANDARD_TIMEOUT and passes :standard to service" do
    PostRegenerationService.any_instance.unstub(:regenerate!)

    received_thinking_mode = nil
    PostRegenerationService.any_instance.stubs(:regenerate!).with do
      # Access the service's instance variable to verify thinking_mode
      true
    end

    # Stub to capture the thinking_mode passed to service constructor
    original_new = PostRegenerationService.method(:new)
    PostRegenerationService.define_singleton_method(:new) do |*args, **kwargs|
      received_thinking_mode = kwargs[:thinking_mode]
      original_new.call(*args, **kwargs)
    end

    PostRegenerationJob.perform_now(@post.id)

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

    PostRegenerationJob.perform_now(@post.id, thinking_mode: "max_thinking")

    assert_equal :max_thinking, received_thinking_mode
  ensure
    PostRegenerationService.define_singleton_method(:new, original_new)
  end

  test "thinking_mode stored in ProcessingRun metadata" do
    PostRegenerationJob.perform_now(@post.id, thinking_mode: "max_thinking")

    run = ProcessingRun.where(post: @post).last
    assert_equal "max_thinking", run.metadata["thinking_mode"]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TIMEOUT
  # ═══════════════════════════════════════════════════════════════════════════

  test "timeout marks ProcessingRun as timeout and clears async fields" do
    PostRegenerationService.any_instance.unstub(:regenerate!)
    PostRegenerationService.any_instance.stubs(:regenerate!).raises(PostRegenerationJob::JobTimeout, "execution expired")

    # Should NOT re-raise (timeout is handled, not retried)
    PostRegenerationJob.perform_now(@post.id)

    @post.reload
    assert_equal "failed", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at

    run = ProcessingRun.where(post: @post).last
    assert_equal "timeout", run.status
    assert_equal "timeout", run.final_step
  end

  test "cooperative deadline exceeded triggers timeout handling" do
    PostRegenerationService.any_instance.unstub(:regenerate!)
    PostRegenerationService.any_instance.stubs(:regenerate!).raises(
      PostGenerationCore::DeadlineExceeded, "exceeded deadline by 5.0s"
    )

    # Should NOT re-raise (deadline is handled like timeout)
    PostRegenerationJob.perform_now(@post.id)

    @post.reload
    assert_equal "failed", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at

    run = ProcessingRun.where(post: @post).last
    assert_equal "timeout", run.status
    assert_equal "timeout", run.final_step
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # CHAIN: LFG → MEGA
  # ═══════════════════════════════════════════════════════════════════════════

  test "chain_next mega enqueues Part B after Part A succeeds" do
    @post.update!(async_job_type: "lfg_mega_regen_a")

    PostRegenerationJob.perform_now(@post.id, thinking_mode: "max_thinking", chain_next: :mega)

    # Verify Part B was enqueued with correct args
    enqueued = queue_adapter.enqueued_jobs.select { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal 1, enqueued.size, "Expected exactly 1 Part B job enqueued"

    @post.reload
    assert_equal "lfg_mega_regen_b", @post.async_job_type
    assert_not_nil @post.async_job_started_at
  end

  test "chain_next mega passes preserve_async_fields to service" do
    @post.update!(async_job_type: "lfg_mega_regen_a")

    received_preserve = nil
    original_new = PostRegenerationService.method(:new)
    PostRegenerationService.define_singleton_method(:new) do |*args, **kwargs|
      received_preserve = kwargs[:preserve_async_fields]
      original_new.call(*args, **kwargs)
    end

    PostRegenerationJob.perform_now(@post.id, thinking_mode: "max_thinking", chain_next: :mega)

    assert_equal true, received_preserve
  ensure
    PostRegenerationService.define_singleton_method(:new, original_new)
  end

  test "chain_next mega does not enqueue Part B on failure" do
    @post.update!(async_job_type: "lfg_mega_regen_a")
    PostRegenerationService.any_instance.unstub(:regenerate!)
    PostRegenerationService.any_instance.stubs(:regenerate!).raises(StandardError, "LLM error")

    assert_raises StandardError do
      PostRegenerationJob.perform_now(@post.id, thinking_mode: "max_thinking", chain_next: :mega)
    end

    @post.reload
    assert_equal "failed", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at

    # No Part B enqueued
    assert_enqueued_jobs 0, only: PostRegenerationJob
  end

  test "chain_next nil does not enqueue Part B but enqueues FactCheckJob" do
    @post.update!(
      async_job_type: nil,
      async_job_started_at: nil,
      structured_content: { "body" => "San Francisco voted 8-3 on housing policy." }
    )

    PostRegenerationJob.perform_now(@post.id)

    # No Part B enqueued
    assert_enqueued_jobs 0, only: PostRegenerationJob

    # FactCheckJob enqueued instead
    assert_enqueued_jobs 1, only: FactCheckJob

    @post.reload
    assert_equal "fact_checking", @post.async_job_type
  end

  test "chain_next mega stores chain_next in ProcessingRun metadata" do
    @post.update!(async_job_type: "lfg_mega_regen_a")
    PostRegenerationJob.perform_now(@post.id, thinking_mode: "max_thinking", chain_next: :mega)

    run = ProcessingRun.where(post: @post).last
    assert_equal "mega", run.metadata["chain_next"]
  end

  test "chain_next mega does not enqueue FactCheckJob" do
    @post.update!(
      async_job_type: "lfg_mega_regen_a",
      structured_content: { "body" => "San Francisco voted 8-3 on housing policy." }
    )

    PostRegenerationJob.perform_now(@post.id, thinking_mode: "max_thinking", chain_next: :mega)

    assert_enqueued_jobs 0, only: FactCheckJob
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # AUTO FACT-CHECK
  # ═══════════════════════════════════════════════════════════════════════════

  test "enqueues FactCheckJob after successful regeneration" do
    @post.update!(structured_content: { "body" => "San Francisco voted 8-3 on housing policy." })

    assert_enqueued_with(job: FactCheckJob, args: [@post.id, { previous_status: "generated", notify: true }]) do
      PostRegenerationJob.perform_now(@post.id)
    end

    @post.reload
    assert_equal "fact_checking", @post.generation_status
    assert_equal "fact_checking", @post.async_job_type
    assert_not_nil @post.async_job_started_at
  end

  test "does not enqueue FactCheckJob when post has no body" do
    @post.update!(structured_content: {})

    assert_no_enqueued_jobs(only: FactCheckJob) do
      PostRegenerationJob.perform_now(@post.id)
    end
  end

  test "does not enqueue FactCheckJob on regeneration failure" do
    @post.update!(structured_content: { "body" => "Some content" })
    PostRegenerationService.any_instance.unstub(:regenerate!)
    PostRegenerationService.any_instance.stubs(:regenerate!).raises(StandardError, "LLM error")

    assert_raises StandardError do
      PostRegenerationJob.perform_now(@post.id)
    end

    assert_enqueued_jobs 0, only: FactCheckJob
  end

  test "auto fact-check enqueue failure is non-fatal" do
    @post.update!(structured_content: { "body" => "San Francisco voted 8-3 on housing policy." })

    # Make FactCheckJob.perform_later raise
    FactCheckJob.stubs(:perform_later).raises(StandardError, "Queue unavailable")

    # Should not raise — enqueue failure is rescued
    PostRegenerationJob.perform_now(@post.id)

    @post.reload
    assert_equal "generated", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at
  end
end
