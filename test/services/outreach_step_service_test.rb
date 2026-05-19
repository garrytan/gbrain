require "test_helper"

class OutreachStepServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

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
    @membership = @user.membership

    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 72,
      affinity_reasoning: "Strong tech background",
      admin_summary: "Tech founder.",
      profile_snapshot: {
        "linkedin" => { "headline" => "CEO" },
        "x" => { "bio" => "Builder", "username" => "test" }
      }
    )

    # Stub LLM for all tests.
    #
    # Stub at the FACTORY (AnthropicAdapter.for_channel) rather than via
    # `any_instance.stubs(:chat)`. The any_instance form is racy under parallel
    # test workers: when this file shares a worker with another test that
    # constructs AnthropicAdapter directly, the stub silently doesn't catch
    # the chat call, the SDK opens a real socket to api.anthropic.com, and the
    # worker blocks for CLIENT_HARD_TIMEOUT (10 min) per attempt. Stubbing the
    # factory is deterministic — no real adapter is ever constructed.
    fake_adapter = mock("AnthropicAdapter")
    fake_adapter.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: { subject: "Hey", body: "Hello\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 100 }
    })
    fake_adapter.stubs(:model).returns("claude-sonnet-test")
    AnthropicAdapter.stubs(:for_channel).returns(fake_adapter)
    AnthropicAdapter.stubs(:for_user).returns(fake_adapter)
    AnthropicAdapter.stubs(:for_tier).returns(fake_adapter)
  end

  test "send_outreach! generates email and sets outreach_step" do
    email = OutreachStepService.send_outreach!(@membership, step: "step_1")

    assert_equal "generated", email.status
    assert_equal "outreach", email.email_type
    assert_equal "step_1", email.outreach_step
    @membership.reload
    assert_equal "step_1", @membership.outreach_step
  end

  test "send_outreach! links conversation_id on first outreach" do
    assert_nil @membership.outreach_conversation_id

    email = OutreachStepService.send_outreach!(@membership, step: "step_1")

    @membership.reload
    assert_not_nil @membership.outreach_conversation_id
    assert_equal email.conversation_id, @membership.outreach_conversation_id
  end

  test "accept! approves membership immediately and queues email generation" do
    assert_enqueued_with(job: OutreachEmailGenerationJob) do
      OutreachStepService.accept!(@membership, with_email: true)
    end

    @membership.reload
    assert @membership.approved?, "Membership should be approved before email gen job runs"
  end

  test "accept! without email still approves" do
    OutreachStepService.accept!(@membership, with_email: false)

    @membership.reload
    assert @membership.approved?
    assert_no_enqueued_jobs(only: OutreachEmailGenerationJob)
  end

  test "reject! rejects membership immediately and queues email generation" do
    assert_enqueued_with(job: OutreachEmailGenerationJob) do
      OutreachStepService.reject!(@membership, with_email: true)
    end

    @membership.reload
    assert @membership.rejected?, "Membership should be rejected before email gen job runs"
  end

  test "reject! without email still rejects" do
    OutreachStepService.reject!(@membership, with_email: false)

    @membership.reload
    assert @membership.rejected?
    assert_no_enqueued_jobs(only: OutreachEmailGenerationJob)
  end

  test "on_reply_received! returns suggested next step" do
    reply = OpenStruct.new(body: "I care about housing")

    result = OutreachStepService.on_reply_received!(@membership, reply)

    # With no sent emails, suggests step_1
    assert_equal "step_1", result
    assert_equal "step_1", @membership.reload.outreach_step
  end

  test "suggest_next_step is dynamic based on sent emails" do
    # No emails sent → step_1
    assert_equal "step_1", OutreachStepService.suggest_next_step(@membership)

    # Create a sent step_1 email
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_1",
      status: "sent", sent_at: 1.day.ago
    )
    assert_equal "step_2", OutreachStepService.suggest_next_step(@membership)

    # Create a sent step_2 email
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_2",
      status: "sent", sent_at: 12.hours.ago
    )
    assert_equal "step_3", OutreachStepService.suggest_next_step(@membership)

    # Create a sent step_3 email
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_3",
      status: "sent", sent_at: 6.hours.ago
    )
    assert_equal "step_4", OutreachStepService.suggest_next_step(@membership)
  end

  test "suggest_next_step ignores non-step emails" do
    # Create sent accept email — should not affect step counting
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "accept",
      status: "sent", sent_at: 1.day.ago
    )
    assert_equal "step_1", OutreachStepService.suggest_next_step(@membership)
  end

  test "suggest_next_step ignores generating/pending emails" do
    # Create generating step_1 email — not yet sent
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_1",
      status: "generating"
    )
    assert_equal "step_1", OutreachStepService.suggest_next_step(@membership)
  end
end
