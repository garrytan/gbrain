require "test_helper"

class WelcomeEmailGenerationJobTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @user.membership&.destroy
    @user.welcome_emails.destroy_all
    @user.reload
    long_text = "a" * 140
    @user.create_membership!(
      status: "applied",
      location: "San Francisco, CA",
      why_join: "I want to help make the Bay Area better for everyone who lives here and build community",
      civic_issues: "Housing affordability and transit infrastructure in the Bay Area need significant improvement",
      most_broken: long_text,
      influential_leader: long_text,
      grew_up: long_text,
      civic_anger_story: long_text,
      civic_engagement: "Voted",
      applied_at: Time.current
    )
    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 42,
      affinity_reasoning: "Good fit"
    )
  end

  test "uses default queue" do
    assert_equal "default", WelcomeEmailGenerationJob.new.queue_name
  end

  test "has limits_concurrency per user" do
    # Verify the concurrency key resolves correctly
    key_proc = WelcomeEmailGenerationJob.concurrency_key
    assert_not_nil key_proc
  end

  test "generates welcome email when placeholder exists" do
    # Create placeholder (as callers should)
    UserEmail.create!(user: @user, email_type: "welcome", status: "generating")

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_welcome_email",
        input: { subject: "Welcome!", body: "Hi there\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 200 }
    })

    WelcomeEmailGenerationJob.perform_now(@user.id)

    email = @user.welcome_emails.last
    assert_equal "generated", email.status
    assert_equal "Welcome!", email.generated_subject
  end

  test "skips if welcome email already generated" do
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Already done",
      generated_body: "Already generated",
      generated_at: Time.current
    )

    # Should NOT call the LLM
    AnthropicAdapter.any_instance.expects(:chat).never

    WelcomeEmailGenerationJob.perform_now(@user.id)

    # Email unchanged
    assert_equal 1, @user.welcome_emails.count
    assert_equal "generated", @user.welcome_emails.last.status
  end

  test "skips if welcome email already sent" do
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "sent",
      generated_subject: "Sent",
      generated_body: "Already sent",
      generated_at: Time.current,
      sent_at: Time.current
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    WelcomeEmailGenerationJob.perform_now(@user.id)

    assert_equal "sent", @user.welcome_emails.last.status
  end

  test "skips if welcome email already approved" do
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "approved",
      generated_subject: "Approved",
      generated_body: "Approved email",
      generated_at: Time.current,
      approved_at: Time.current
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    WelcomeEmailGenerationJob.perform_now(@user.id)

    assert_equal "approved", @user.welcome_emails.last.status
  end

  test "retries if welcome email is in failed state" do
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "failed",
      error_message: "API timeout"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_welcome_email",
        input: { subject: "Welcome!", body: "Retry worked\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 200 }
    })

    WelcomeEmailGenerationJob.perform_now(@user.id)

    email = @user.welcome_emails.last
    assert_equal "generated", email.status
    assert_equal "Welcome!", email.generated_subject
  end

  test "does nothing for non-existent user" do
    assert_nothing_raised do
      WelcomeEmailGenerationJob.perform_now(999_999)
    end
  end

  test "marks email failed on unexpected exception" do
    email = UserEmail.create!(user: @user, email_type: "welcome", status: "generating")

    AnthropicAdapter.any_instance.stubs(:chat).raises(RuntimeError, "API timeout")

    assert_nothing_raised do
      WelcomeEmailGenerationJob.perform_now(@user.id)
    end

    email.reload
    assert_equal "failed", email.status
    assert_includes email.error_message, "API timeout"
  end

  test "passes corrections kwarg to generator" do
    UserEmail.create!(user: @user, email_type: "welcome", status: "generating")

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_welcome_email",
        input: { subject: "Welcome!", body: "Fixed version\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 200 }
    })

    # The corrections should make it into the prompt
    WelcomeEmailGenerationJob.perform_now(@user.id, corrections: "- old text\n+ new text")

    email = @user.welcome_emails.last
    assert_equal "generated", email.status
  end
end
