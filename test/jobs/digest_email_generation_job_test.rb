require "test_helper"

class DigestEmailGenerationJobTest < ActiveSupport::TestCase
  setup do
    @digest_email = digest_emails(:pending_email)
    @run = @digest_email.digest_run
    @run.update!(post_catalog: [
      { id: 1, title: "Test", url: "https://garryslist.org/posts/test", channels: [] }
    ], total_count: 1, generated_count: 0, skipped_count: 0)

    stub_digest_writer_response(
      subject: "Test Subject",
      body: "Hi there\n\n-Garry"
    )
  end

  test "uses bulk queue" do
    assert_equal "bulk", DigestEmailGenerationJob.new.queue_name
  end

  test "generates email and updates status" do
    DigestEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "generated", @digest_email.status
    assert_equal "Test Subject", @digest_email.generated_subject
  end

  test "increments generated_count on run" do
    DigestEmailGenerationJob.perform_now(@digest_email.id)

    @run.reload
    assert_equal 1, @run.generated_count
  end

  test "marks run ready_for_review when all complete" do
    DigestEmailGenerationJob.perform_now(@digest_email.id)

    @run.reload
    assert_equal "ready_for_review", @run.status
  end

  test "does nothing for non-existent email" do
    assert_nothing_raised do
      DigestEmailGenerationJob.perform_now(999_999)
    end
  end

  test "does nothing for already generated email" do
    @digest_email.update!(status: "generated")

    DigestEmailGenerationJob.perform_now(@digest_email.id)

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

    DigestEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "skipped", @digest_email.status

    @run.reload
    assert_equal 1, @run.skipped_count
  end

  test "handles job failure gracefully" do
    DigestWriterService.any_instance.stubs(:generate!).raises(StandardError, "boom")

    DigestEmailGenerationJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "failed", @digest_email.status
    assert_includes @digest_email.error_message, "boom"
  end
end
