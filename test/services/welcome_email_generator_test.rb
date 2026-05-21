require "test_helper"

class WelcomeEmailGeneratorTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  setup do
    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      location: "San Francisco, CA",
      why_join: "I care about housing policy and want to make San Francisco better for everyone who lives here",
      civic_issues: "Housing, transit",
      most_broken: "Permitting process is completely broken in San Francisco and it takes years to get anything approved which is insane",
      influential_leader: "Scott Wiener has done more for housing policy than any other California legislator in the last decade and I admire that",
      grew_up: "I grew up in the Bay Area and have watched the housing crisis get worse and worse over the past twenty years of my life",
      civic_anger_story: "The fact that it takes three years to build a duplex in San Francisco while Tokyo builds an entire apartment in six months",
      applied_at: Time.current
    )

    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 62,
      affinity_reasoning: "Strong YIMBY alignment",
      admin_summary: "YIMBY parent, pro-housing, admires Wiener."
    )

    # Move fixture posts out of the 7-day window so they don't interfere with article selection tests
    Post.published.update_all(published_at: 60.days.ago)
  end

  test "generates welcome email with subject and body" do
    stub_welcome_email_response(
      subject: "Welcome to Garry's List, Verified",
      body: "Hey Verified,\n\nYour take on housing resonated...\n\n-Garry"
    )

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_not_nil email
    assert_equal "welcome", email.email_type
    assert_equal "generated", email.status
    assert_equal "Welcome to Garry's List, Verified", email.generated_subject
    assert_includes email.generated_body, "housing"
    assert_equal @user.id, email.user_id
    assert_not_nil email.conversation_id
  end

  test "handles LLM error gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API timeout")

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_not_nil email
    assert_equal "failed", email.status
    assert_includes email.error_message, "API timeout"
  end

  test "skips generation if email already generated (race guard)" do
    existing = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Already done",
      generated_body: "Already generated body",
      generated_at: Time.current
    )

    # LLM should NOT be called
    AnthropicAdapter.any_instance.expects(:chat).never

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_equal existing.id, email.id
    assert_equal "generated", email.status
    assert_equal "Already done", email.generated_subject
  end

  test "skips generation if email already sent (race guard)" do
    existing = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "sent",
      generated_subject: "Sent",
      generated_body: "Sent body",
      generated_at: Time.current,
      sent_at: Time.current
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_equal existing.id, email.id
    assert_equal "sent", email.status
  end

  test "uses existing generating placeholder instead of creating new one" do
    placeholder = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generating"
    )

    stub_welcome_email_response(subject: "Welcome!", body: "Hi\n\n-Garry")

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    # Should reuse the existing placeholder, not create a new record
    assert_equal placeholder.id, email.id
    assert_equal "generated", email.status
    assert_equal 1, @user.welcome_emails.count
  end

  test "includes corrections in prompt when provided" do
    corrections_diff = "- old subject line\n+ new subject line"

    captured_system = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |args|
      captured_system = args[:system]
      true
    end.returns({
      tool_use: [{
        name: "write_welcome_email",
        input: { subject: "Corrected!", body: "Hey - corrected version" }
      }],
      usage: { input_tokens: 2000, output_tokens: 300 }
    })

    generator = WelcomeEmailGenerator.new(@user, corrections: corrections_diff)
    email = generator.generate!

    assert_equal "generated", email.status
    assert_includes captured_system, "Admin Corrections from Previous Version"
    assert_includes captured_system, corrections_diff
  end

  test "uses outreach accept prompt for V2 membership" do
    @user.membership.update!(membership_version: Membership::VERSION_CONVERSATIONAL)

    captured_system = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |args|
      captured_system = args[:system]
      true
    end.returns({
      tool_use: [{
        name: "write_outreach_email",
        input: { subject: "You're in!", body: "Welcome to Garry's List..." }
      }],
      usage: { input_tokens: 3000, output_tokens: 500 }
    })

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_equal "generated", email.status
    assert_equal "welcome", email.email_type  # Still stored as welcome
    assert_includes captured_system, "Welcome / Accept Email"  # OutreachPromptBuilder accept section
    refute_includes captured_system, "50-80 words"  # NOT the terse WelcomePromptBuilder
  end

  test "does not include corrections section when corrections is nil" do
    captured_system = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |args|
      captured_system = args[:system]
      true
    end.returns({
      tool_use: [{
        name: "write_welcome_email",
        input: { subject: "Welcome!", body: "Hey there" }
      }],
      usage: { input_tokens: 2000, output_tokens: 300 }
    })

    generator = WelcomeEmailGenerator.new(@user)
    generator.generate!

    refute_includes captured_system, "Admin Corrections"
  end
end
