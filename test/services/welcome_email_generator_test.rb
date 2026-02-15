require "test_helper"

class WelcomeEmailGeneratorTest < ActiveSupport::TestCase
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
  end

  test "generates welcome email with subject and body" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_welcome_email",
        input: {
          subject: "Welcome to Garry's List, Verified",
          body: "Hey Verified,\n\nYour take on housing resonated...\n\n-Garry"
        }
      }],
      usage: { input_tokens: 2000, output_tokens: 300 }
    })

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

  test "builds search queries from essays" do
    generator = WelcomeEmailGenerator.new(@user)
    queries = generator.send(:build_search_queries)

    assert_equal 3, queries.size
    assert_includes queries, "Housing, transit"
    assert queries.any? { |q| q.include?("Permitting process") }
    assert queries.any? { |q| q.include?("Scott Wiener") }
  end

  test "skips RAG when essays are blank" do
    @user.membership.update_columns(civic_issues: nil, most_broken: nil, influential_leader: nil)

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    assert_empty articles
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

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_welcome_email",
        input: { subject: "Welcome!", body: "Hi\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 200 }
    })

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    # Should reuse the existing placeholder, not create a new record
    assert_equal placeholder.id, email.id
    assert_equal "generated", email.status
    assert_equal 1, @user.welcome_emails.count
  end
end
