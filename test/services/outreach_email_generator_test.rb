require "test_helper"

class OutreachEmailGeneratorTest < ActiveSupport::TestCase
  setup do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      applied_at: Time.current,
      membership_version: Membership::VERSION_CONVERSATIONAL
    )

    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 72,
      affinity_reasoning: "Strong tech background",
      admin_summary: "Tech founder, pro-housing.",
      profile_snapshot: {
        "linkedin" => { "headline" => "CEO at BuildHousing.io" },
        "x" => { "bio" => "YIMBY builder", "username" => "janebuilds" }
      }
    )
  end

  test "generates step_1 outreach email with subject and body" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: {
          subject: "Hey Regular - saw you're at BuildHousing.io",
          body: "Hey Regular,\n\nJust saw you signed up...\n\n-Garry"
        }
      }],
      usage: { input_tokens: 1500, output_tokens: 200 }
    })

    email = OutreachEmailGenerator.new(@user, step: "step_1").generate!

    assert_not_nil email
    assert_equal "outreach", email.email_type
    assert_equal "step_1", email.outreach_step
    assert_equal "generated", email.status
    assert_equal "Hey Regular - saw you're at BuildHousing.io", email.generated_subject
    assert_includes email.generated_body, "signed up"
  end

  test "generates reject email with body only" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: {
          body: "Hey, thanks for your interest. It's not a fit right now.\n\n-Garry"
        }
      }],
      usage: { input_tokens: 1000, output_tokens: 50 }
    })

    email = OutreachEmailGenerator.new(@user, step: "reject").generate!

    # Reject emails auto-send: generated → approved via approve_and_queue!
    assert_equal "approved", email.reload.status
    assert_equal "reject", email.outreach_step
    assert_includes email.generated_body, "not a fit"
  end

  test "handles LLM error gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API timeout")

    email = OutreachEmailGenerator.new(@user, step: "step_1").generate!

    assert_equal "failed", email.status
    assert_includes email.error_message, "API timeout"
  end

  test "skips if email already in non-retryable state" do
    # Create an email that's already "generated" (past generating/pending/failed)
    existing = UserEmail.create!(
      user: @user,
      email_type: "outreach",
      outreach_step: "step_1",
      status: "generated",
      generated_subject: "Already done",
      generated_body: "Already generated"
    )

    # find_or_create_email finds this one, generate! sees it's already generated and returns early
    email = OutreachEmailGenerator.new(@user, step: "step_1").generate!

    assert_equal existing.id, email.id
    assert_equal "generated", email.status
  end

  test "reuses existing failed email on retry" do
    existing = UserEmail.create!(
      user: @user,
      email_type: "outreach",
      outreach_step: "step_1",
      status: "failed",
      error_message: "Previous error"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: { subject: "Hey", body: "Hello\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 100 }
    })

    email = OutreachEmailGenerator.new(@user, step: "step_1").generate!

    assert_equal existing.id, email.id
    assert_equal "generated", email.status
  end

  test "includes conversation thread in generation" do
    # Create a sent email — it gets auto-assigned a conversation_id
    sent_email = UserEmail.create!(
      user: @user,
      email_type: "outreach",
      outreach_step: "step_1",
      status: "sent",
      generated_body: "What issues matter to you?"
    )
    conversation_id = sent_email.conversation_id

    # Link membership to this conversation
    @user.membership.update_columns(outreach_conversation_id: conversation_id)

    prompt_captured = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |**kwargs|
      prompt_captured = kwargs[:messages]&.first&.dig(:content)
      true
    end.returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: { subject: "Re:", body: "Great to hear...\n\n-Garry" }
      }],
      usage: { input_tokens: 2000, output_tokens: 200 }
    })

    OutreachEmailGenerator.new(@user, step: "step_2").generate!

    assert prompt_captured.present?
    assert_includes prompt_captured, "What issues matter to you?"
  end

  test "creates new email when cancelled one exists (T9)" do
    cancelled = UserEmail.create!(
      user: @user,
      email_type: "outreach",
      outreach_step: "step_1",
      status: "cancelled"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: { subject: "Fresh draft", body: "New content\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 100 }
    })

    email = OutreachEmailGenerator.new(@user, step: "step_1").generate!

    assert_not_equal cancelled.id, email.id
    assert_equal "generated", email.status
    assert_equal "Fresh draft", email.generated_subject
  end
end
