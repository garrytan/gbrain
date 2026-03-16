require "test_helper"

class AutoDraftJobTest < ActiveSupport::TestCase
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

    # Stub LLM
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_outreach_email",
        input: { subject: "Hey", body: "Follow-up question\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 100 }
    })
  end

  test "generates next draft when membership is applied and no draft exists" do
    # Create a sent step_1 email so suggest_next_step returns step_2
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_1",
      status: "sent", sent_at: 1.day.ago
    )

    assert_difference -> { @user.user_emails.where(email_type: "outreach", outreach_step: "step_2").count }, 1 do
      AutoDraftJob.perform_now(@user.id)
    end

    draft = @user.user_emails.where(outreach_step: "step_2").last
    assert_equal "generated", draft.status
  end

  test "skips when draft already exists for next step" do
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_1",
      status: "sent", sent_at: 1.day.ago
    )
    # Pre-existing draft for step_2
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_2",
      status: "generated"
    )

    assert_no_difference -> { @user.user_emails.where(email_type: "outreach").count } do
      AutoDraftJob.perform_now(@user.id)
    end
  end

  test "skips when all extractable fields are filled" do
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_1",
      status: "sent", sent_at: 1.day.ago
    )

    # Fill all extractable fields
    all_fields = ConversationIntelligenceExtractor::EXTRACTABLE_FIELDS
    filled_data = all_fields.each_with_object({}) { |f, h| h[f] = "Some value for #{f}" }
    @membership.update!(extracted_profile_data: filled_data)

    assert_no_difference -> { @user.user_emails.where(email_type: "outreach").count } do
      AutoDraftJob.perform_now(@user.id)
    end
  end

  test "skips when membership is not applied (already approved)" do
    @membership.update_columns(status: "approved", approved_at: Time.current)

    assert_no_difference -> { @user.user_emails.count } do
      AutoDraftJob.perform_now(@user.id)
    end
  end

  test "regenerates welcome email on every run" do
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_1",
      status: "sent", sent_at: 1.day.ago
    )

    assert_enqueued_with(job: WelcomeEmailGenerationJob, args: [@user.id]) do
      AutoDraftJob.perform_now(@user.id)
    end

    welcome = @user.welcome_emails.last
    assert_equal "generating", welcome.status
  end

  test "regenerates welcome email even when outreach draft is skipped" do
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_1",
      status: "sent", sent_at: 1.day.ago
    )
    # Pre-existing draft blocks outreach generation
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_2",
      status: "generated"
    )

    assert_enqueued_with(job: WelcomeEmailGenerationJob, args: [@user.id]) do
      AutoDraftJob.perform_now(@user.id)
    end
  end

  test "handles user not found gracefully" do
    assert_nothing_raised do
      AutoDraftJob.perform_now(999999)
    end
  end

  test "broadcasts draft_ready to MembershipOutreachChannel" do
    @user.user_emails.create!(
      email_type: "outreach", outreach_step: "step_1",
      status: "sent", sent_at: 1.day.ago
    )

    MembershipOutreachChannel.expects(:broadcast_to).with(
      @membership,
      has_entries(type: "draft_ready", step: "step_2")
    ).once

    AutoDraftJob.perform_now(@user.id)
  end
end
