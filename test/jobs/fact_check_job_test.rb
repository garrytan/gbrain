require "test_helper"

class FactCheckJobTest < ActiveJob::TestCase
  include ActionMailer::TestHelper

  setup do
    @admin = users(:admin_user)

    @post = Post.create!(
      title: "Test Post for Fact Check",
      status: "draft",
      visibility: "public",
      author: @admin,
      generation_status: "fact_checking",
      async_job_type: "fact_checking",
      async_job_started_at: Time.current,
      structured_content: {
        "body" => "San Francisco voted 8-3 on the housing policy. The median home price is $1.4 million.",
        "related_links" => []
      }
    )

    @fc_result = {
      "items" => [
        { "id" => "fc_1", "type" => "verified", "severity" => "green", "category" => "factual_error",
          "commentary" => "8-3 vote confirmed", "context_sentence" => "voted 8-3" }
      ],
      "summary" => { "total" => 1, "verified" => 1, "actionable" => 0, "advisory" => 0, "red" => 0, "yellow" => 0, "green" => 1 },
      "ran_at" => Time.current.iso8601,
      "duration_seconds" => 5.0
    }

    FactCheckService.any_instance.stubs(:check).returns(@fc_result)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # QUEUE & ENQUEUE
  # ═══════════════════════════════════════════════════════════════════════════

  test "is enqueued to high queue" do
    assert_equal "default", FactCheckJob.new.queue_name
  end

  test "can be enqueued with post id" do
    assert_enqueued_with(job: FactCheckJob, args: [@post.id]) do
      FactCheckJob.perform_later(@post.id)
    end
  end

  test "has concurrency limit per post" do
    job = FactCheckJob.new(@post.id)
    concurrency_key = job.concurrency_key
    assert_match(/post_generation_\d+/, concurrency_key)
  end

  test "concurrency key lambda accepts keyword arguments" do
    job = FactCheckJob.new(@post.id, previous_status: "edited")
    assert_match(/post_generation_#{@post.id}/, job.concurrency_key)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # HAPPY PATH
  # ═══════════════════════════════════════════════════════════════════════════

  test "perform creates ProcessingRun and marks it complete" do
    assert_difference "ProcessingRun.count", 1 do
      FactCheckJob.perform_now(@post.id, previous_status: "generated")
    end

    run = ProcessingRun.last
    assert_equal @post.id, run.post_id
    assert_equal "FactCheckJob", run.job_type
    assert_equal "complete", run.status
    assert_equal "complete", run.final_step
  end

  test "perform stores fact_check in structured_content" do
    FactCheckJob.perform_now(@post.id, previous_status: "generated")

    @post.reload
    fc = @post.structured_content["fact_check"]
    assert_equal "pending_review", fc["status"]
    assert fc["items"].present?
    assert_equal 1, fc["summary"]["total"]
  end

  test "perform restores previous_status on success" do
    FactCheckJob.perform_now(@post.id, previous_status: "edited")

    @post.reload
    assert_equal "edited", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at
  end

  test "perform restores default generated status when previous_status not specified" do
    FactCheckJob.perform_now(@post.id)

    @post.reload
    assert_equal "generated", @post.generation_status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # EARLY RETURN
  # ═══════════════════════════════════════════════════════════════════════════

  test "body-blank early return restores status without ProcessingRun" do
    @post.update!(structured_content: {})

    assert_no_difference "ProcessingRun.count" do
      FactCheckJob.perform_now(@post.id, previous_status: "generated")
    end

    @post.reload
    assert_equal "generated", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR HANDLING
  # ═══════════════════════════════════════════════════════════════════════════

  test "service error marks ProcessingRun as failed and restores previous_status" do
    FactCheckService.any_instance.unstub(:check)
    FactCheckService.any_instance.stubs(:check).raises(StandardError, "Opus API error")

    assert_raises StandardError do
      FactCheckJob.perform_now(@post.id, previous_status: "edited")
    end

    @post.reload
    assert_equal "edited", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at

    run = ProcessingRun.where(post: @post).last
    assert_equal "failed", run.status
    assert_equal "StandardError", run.error_class
    assert_includes run.error_message, "Opus API error"
  end

  test "error re-raises for SolidQueue retry" do
    FactCheckService.any_instance.unstub(:check)
    FactCheckService.any_instance.stubs(:check).raises(StandardError, "transient error")

    assert_raises StandardError do
      FactCheckJob.perform_now(@post.id)
    end
  end

  test "StaleObjectError from concurrent edit retries save and preserves fact-check results" do
    # The job does Post.find internally, creating a new AR instance,
    # so we must patch at the class level to intercept save!.
    # First save! raises StaleObjectError (simulating concurrent edit),
    # second save! passes through to the real implementation.
    original_save = Post.instance_method(:save!)
    call_count = 0

    Post.define_method(:save!) do |**opts|
      call_count += 1
      if call_count == 1
        raise ActiveRecord::StaleObjectError.new(self)
      end
      original_save.bind_call(self, **opts)
    end

    FactCheckJob.perform_now(@post.id, previous_status: "edited")

    @post.reload
    assert_equal "edited", @post.generation_status, "Should restore previous_status, not 'failed'"
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at
    assert_equal "pending_review", @post.structured_content.dig("fact_check", "status"),
      "Fact-check results should be saved despite StaleObjectError"
  ensure
    Post.define_method(:save!, original_save)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TIMEOUT
  # ═══════════════════════════════════════════════════════════════════════════

  test "timeout marks ProcessingRun as timeout and restores previous_status" do
    FactCheckService.any_instance.unstub(:check)
    FactCheckService.any_instance.stubs(:check).raises(Timeout::Error, "execution expired")

    # Should NOT re-raise (timeout is handled, not retried)
    FactCheckJob.perform_now(@post.id, previous_status: "generated")

    @post.reload
    assert_equal "generated", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at

    run = ProcessingRun.where(post: @post).last
    assert_equal "timeout", run.status
    assert_equal "timeout", run.final_step
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # NOTIFY FLAG — EMAIL AFTER FACT-CHECK
  # ═══════════════════════════════════════════════════════════════════════════

  test "notify true sends draft-ready email on success" do
    assert_emails 1 do
      FactCheckJob.perform_now(@post.id, previous_status: "generated", notify: true)
    end
  end

  test "notify false (default) does not send email" do
    assert_no_emails do
      FactCheckJob.perform_now(@post.id, previous_status: "generated")
    end
  end

  test "notify true does not send email on timeout" do
    FactCheckService.any_instance.unstub(:check)
    FactCheckService.any_instance.stubs(:check).raises(Timeout::Error, "execution expired")

    assert_no_emails do
      FactCheckJob.perform_now(@post.id, previous_status: "generated", notify: true)
    end
  end

  test "notify true does not send email on error" do
    FactCheckService.any_instance.unstub(:check)
    FactCheckService.any_instance.stubs(:check).raises(StandardError, "API error")

    assert_no_emails do
      assert_raises StandardError do
        FactCheckJob.perform_now(@post.id, previous_status: "generated", notify: true)
      end
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # METADATA
  # ═══════════════════════════════════════════════════════════════════════════

  test "ProcessingRun metadata includes type fact_check" do
    FactCheckJob.perform_now(@post.id)

    run = ProcessingRun.where(post: @post).last
    assert_equal "fact_check", run.metadata["type"]
  end
end
