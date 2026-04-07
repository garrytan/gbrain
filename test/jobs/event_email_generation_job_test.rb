require "test_helper"

class EventEmailGenerationJobTest < ActiveSupport::TestCase
  setup do
    @run = event_email_runs(:generating_event_run)
    @event = events(:launch_party)
    @user = users(:verified_user)

    # Create a pending user_email on the generating run
    @user_email = UserEmail.create!(
      event_email_run: @run,
      event_invitation: event_invitations(:verified_user_launch),
      user: @user,
      email_type: "event_initial_invite",
      status: "pending",
      user_context: {},
      post_data: {}
    )

    # Set run total_count to 1 so generation_complete? can fire
    @run.update!(total_count: 1, generated_count: 0, skipped_count: 0)

    stub_event_email_writer_response(
      subject: "You're invited to Launch Party",
      body: "Hi Verified - come celebrate with us.\n\n-Garry"
    )
  end

  # ─── queue ────────────────────────────────────────────────

  test "uses default queue" do
    assert_equal "default", EventEmailGenerationJob.new.queue_name
  end

  # ─── happy path: generates email + increments count ───────

  test "generates email and increments generated_count" do
    EventEmailGenerationJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "generated", @user_email.status
    assert_equal "You're invited to Launch Party", @user_email.generated_subject

    @run.reload
    assert_equal 1, @run.generated_count
  end

  # ─── marks run ready_for_review when complete ─────────────

  test "marks run ready_for_review when generation complete" do
    EventEmailGenerationJob.perform_now(@user_email.id)

    @run.reload
    assert_equal "ready_for_review", @run.status
    assert_not_nil @run.generation_completed_at
  end

  # ─── does nothing for non-existent email ──────────────────

  test "does nothing for non-existent email" do
    assert_nothing_raised do
      EventEmailGenerationJob.perform_now(999_999)
    end
  end

  # ─── does nothing when run not generating ─────────────────

  test "does nothing when run not generating" do
    @run.update!(status: "ready_for_review")

    EventEmailGenerationJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "pending", @user_email.status

    @run.reload
    assert_equal 0, @run.generated_count
  end

  # ─── does nothing for email not pending/generating ────────

  test "does nothing for email not pending or generating" do
    @user_email.update!(status: "approved")

    EventEmailGenerationJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "approved", @user_email.status

    @run.reload
    assert_equal 0, @run.generated_count
  end

  # ─── increments skipped_count for skipped emails ──────────

  test "increments skipped_count for skipped emails" do
    # Make writer skip the email (return with skipped status)
    EventEmailWriterService.any_instance.stubs(:generate!).with do
      @user_email.update!(status: "skipped")
      true
    end

    EventEmailGenerationJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "skipped", @user_email.status

    @run.reload
    assert_equal 1, @run.skipped_count
    assert_equal 0, @run.generated_count
  end

  # ─── handles failure gracefully ───────────────────────────

  test "handles failure gracefully and marks email failed" do
    EventEmailWriterService.any_instance.stubs(:generate!).raises(StandardError, "LLM timeout")

    EventEmailGenerationJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "failed", @user_email.status
    assert_includes @user_email.error_message, "LLM timeout"
  end

  # ─── rescue transitions run on last email failure ─────────

  test "rescue transitions run to ready_for_review when last email fails" do
    EventEmailWriterService.any_instance.stubs(:generate!).raises(StandardError, "LLM timeout")

    EventEmailGenerationJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "failed", @user_email.status

    @run.reload
    assert_equal 1, @run.skipped_count
    assert_equal "ready_for_review", @run.status
  end
end
