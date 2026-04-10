require "test_helper"

class UserEmailGenerationJobTest < ActiveSupport::TestCase
  setup do
    @digest_email = user_emails(:pending_email)
    @run = @digest_email.digest_run
    @run.update!(status: "generating", post_catalog: [
      { id: 1, title: "Test", url: "https://garryslist.org/posts/test", channels: [] }
    ], total_count: 1, generated_count: 0, skipped_count: 0)

    stub_digest_writer_response(
      subject: "Test Subject",
      body: "Hi there\n\n-Garry"
    )
  end

  test "uses default queue" do
    assert_equal "default", UserEmailGenerationJob.new.queue_name
  end

  test "declares max_execution_time for watchdog reaper" do
    assert_equal 2.minutes, UserEmailGenerationJob.max_execution_time
  end

  test "generates email and updates status" do
    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "generated", @digest_email.status
    assert_equal "Test Subject", @digest_email.generated_subject
  end

  test "increments generated_count on run" do
    UserEmailGenerationJob.perform_now(@digest_email.id)

    @run.reload
    assert_equal 1, @run.generated_count
  end

  test "marks run ready_for_review when all complete" do
    UserEmailGenerationJob.perform_now(@digest_email.id)

    @run.reload
    assert_equal "ready_for_review", @run.status
  end

  test "does nothing for non-existent email" do
    assert_nothing_raised do
      UserEmailGenerationJob.perform_now(999_999)
    end
  end

  test "does nothing for already generated email" do
    @digest_email.update!(status: "generated")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "generated", @digest_email.status
  end

  test "increments skipped_count for skipped emails" do
    # Make user bounced so email gets skipped
    EmailEvent.create!(
      email_address: @digest_email.user.email_address,
      event_type: "bounced",
      resend_email_id: "test_#{SecureRandom.hex(4)}"
    )

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "skipped", @digest_email.status

    @run.reload
    assert_equal 1, @run.skipped_count
  end

  test "generates email for user without membership" do
    user = users(:one)
    assert_nil user.membership, "Precondition: user(:one) should have no membership"

    email = UserEmail.create!(
      digest_run: @run,
      user: user,
      status: "pending",
      email_type: "digest",
      user_context: {},
      post_data: {}
    )
    @run.update!(total_count: 2, generated_count: 0)

    UserEmailGenerationJob.perform_now(email.id)

    email.reload
    assert_equal "generated", email.status
    assert_equal "Test Subject", email.generated_subject

    @run.reload
    assert_equal 1, @run.generated_count
  end

  test "handles job failure gracefully" do
    DigestWriterService.any_instance.stubs(:generate!).raises(StandardError, "boom")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "failed", @digest_email.status
    assert_includes @digest_email.error_message, "boom"
  end

  # ─── Crash recovery (retry from "generating" status) ──────────

  test "retries email stuck in generating status" do
    @digest_email.update!(status: "generating")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "generated", @digest_email.status
    assert_equal "Test Subject", @digest_email.generated_subject

    @run.reload
    assert_equal 1, @run.generated_count
  end

  test "does nothing for failed email" do
    @digest_email.update!(status: "failed")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "failed", @digest_email.status

    @run.reload
    assert_equal 0, @run.generated_count
    assert_equal 0, @run.skipped_count
  end

  test "does nothing for skipped email" do
    @digest_email.update!(status: "skipped")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "skipped", @digest_email.status

    @run.reload
    assert_equal 0, @run.generated_count
    assert_equal 0, @run.skipped_count
  end

  test "skips generation when run is paused and leaves email as pending" do
    @run.update!(status: "paused")
    @digest_email.update!(status: "pending")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "pending", @digest_email.status, "Email should stay pending when run is paused"
  end

  test "skips generation when run is ready_for_review" do
    @run.update!(status: "ready_for_review")
    @digest_email.update!(status: "pending")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "pending", @digest_email.status, "Email should stay pending when run is not generating"
  end

  test "times out hung LLM calls and marks email failed" do
    DigestWriterService.any_instance.stubs(:generate!).raises(Timeout::Error, "digest generation exceeded 90s for email ##{@digest_email.id}")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "failed", @digest_email.status
    assert_includes @digest_email.error_message, "exceeded 90s"
  end

  test "rescue block increments failed_count and transitions run to ready_for_review when last email fails" do
    DigestWriterService.any_instance.stubs(:generate!).raises(StandardError, "LLM timeout")

    UserEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "failed", @digest_email.status

    @run.reload
    assert_equal 1, @run.failed_count
    assert_equal 0, @run.skipped_count
    assert_equal "ready_for_review", @run.status
  end
end
