require "test_helper"

class OutreachStepServiceTest < ActiveSupport::TestCase
  setup do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      applied_at: Time.current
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

    # Stub LLM for all tests
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: { subject: "Hey", body: "Hello\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 100 }
    })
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

  test "accept! approves membership and generates email" do
    email = OutreachStepService.accept!(@membership, with_email: true)

    assert_equal "generated", email.status
    assert_equal "accept", email.outreach_step
    @membership.reload
    assert @membership.approved?
  end

  test "accept! without email still approves" do
    result = OutreachStepService.accept!(@membership, with_email: false)

    assert_nil result
    @membership.reload
    assert @membership.approved?
  end

  test "reject! rejects membership and generates email" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: { body: "Not a fit.\n\n-Garry" }
      }],
      usage: { input_tokens: 500, output_tokens: 30 }
    })

    email = OutreachStepService.reject!(@membership, with_email: true)

    assert_equal "generated", email.status
    @membership.reload
    assert @membership.rejected?
  end

  test "reject! without email still rejects" do
    result = OutreachStepService.reject!(@membership, with_email: false)

    assert_nil result
    @membership.reload
    assert @membership.rejected?
  end

  test "ping! generates ping email and sets ping_sent_at" do
    email = OutreachStepService.ping!(@membership)

    assert_equal "generated", email.status
    @membership.reload
    assert_not_nil @membership.ping_sent_at
  end

  test "ping! skips if already pinged within 24h" do
    @membership.update!(ping_sent_at: 1.hour.ago)

    result = OutreachStepService.ping!(@membership)

    assert_nil result
  end

  test "ping! allows after 24h" do
    @membership.update!(ping_sent_at: 2.days.ago)

    email = OutreachStepService.ping!(@membership)

    assert_equal "generated", email.status
  end

  test "on_reply_received! clears ping_sent_at" do
    @membership.update!(ping_sent_at: 1.hour.ago, outreach_step: "step_1")
    reply = OpenStruct.new(body: "I care about housing")

    OutreachStepService.on_reply_received!(@membership, reply)

    @membership.reload
    assert_nil @membership.ping_sent_at
  end

  test "suggest_next_step returns correct progression" do
    assert_equal "step_1", OutreachStepService.suggest_next_step(@membership)

    @membership.outreach_step = "step_1"
    assert_equal "step_2", OutreachStepService.suggest_next_step(@membership)

    @membership.outreach_step = "step_2"
    assert_equal "step_2b", OutreachStepService.suggest_next_step(@membership)

    @membership.outreach_step = "step_2b"
    assert_nil OutreachStepService.suggest_next_step(@membership)
  end
end
