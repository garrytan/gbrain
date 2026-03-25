require "test_helper"

class OutreachPromptBuilderTest < ActiveSupport::TestCase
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
      affinity_reasoning: "Strong tech background, housing advocate",
      admin_summary: "Tech founder, pro-housing, active in local politics.",
      profile_snapshot: {
        "linkedin" => { "headline" => "CEO at BuildHousing.io", "company" => "BuildHousing", "title" => "CEO" },
        "x" => { "bio" => "Building more homes in the Bay Area. YIMBY.", "username" => "janebuilds", "followers_count" => 2400 }
      }
    )
  end

  test "raises on invalid step" do
    assert_raises(ArgumentError) do
      OutreachPromptBuilder.new(user: @user, step: "invalid_step")
    end
  end

  test "step_1 prompt is terse with profile reference and one question" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build

    assert result[:system].include?("First Outreach")
    assert result[:system].include?("40-60 words")
    # Should ask ONE question, not multiple
    assert result[:system].include?("ONE question only")
    assert result[:user_message].include?("CEO at BuildHousing.io")
    assert result[:user_message].include?("janebuilds")
    assert result[:user_message].include?("YIMBY")
    assert_equal "write_outreach_email", result[:tool][:name]
    assert_includes result[:tool][:input_schema][:properties].keys, :subject
    assert_includes result[:tool][:input_schema][:required], "subject"
  end

  test "step_2 prompt is terse with conversation thread and paraphrased examples" do
    thread = [
      { type: :outbound, at: 1.day.ago, body: "Hey, what civic issues matter to you?", step: "step_1" },
      { type: :inbound, at: 12.hours.ago, body: "I care about housing and transit. Permitting is broken." }
    ]

    result = OutreachPromptBuilder.new(user: @user, step: "step_2", conversation_thread: thread).build

    assert result[:system].include?("Follow-up")
    assert result[:system].include?("40-60 words")
    # Should include paraphrased Garry's examples (shared_personal_example not set)
    assert result[:system].include?("Garry's Personal Examples")
    assert result[:system].include?("Fremont")
    # Should include conversation thread
    assert result[:user_message].include?("housing and transit")
    assert result[:user_message].include?("Permitting is broken")
  end

  test "step_3 prompt works as terse follow-up exchange" do
    thread = [
      { type: :outbound, at: 2.days.ago, body: "What issues do you care about?", step: "step_1" },
      { type: :inbound, at: 1.day.ago, body: "Housing." },
      { type: :outbound, at: 1.day.ago, body: "Can you tell me more?", step: "step_2" },
      { type: :inbound, at: 12.hours.ago, body: "I work in tech and live in Oakland." }
    ]

    result = OutreachPromptBuilder.new(user: @user, step: "step_3", conversation_thread: thread).build

    assert result[:system].include?("Follow-up (Exchange 3)")
    assert result[:system].include?("40-60 words")
    assert result[:user_message].include?("I work in tech")
  end

  test "accept prompt includes welcome content and what they get" do
    result = OutreachPromptBuilder.new(user: @user, step: "accept").build

    assert result[:system].include?("Accept Email")
    assert result[:system].include?("150-300 words")
    assert result[:system].include?("garryslist.org/chat")
  end

  test "accept prompt does not instruct LLM to generate preferences footer" do
    result = OutreachPromptBuilder.new(user: @user, step: "accept").build

    # The mailer layout already adds an unsubscribe/account link footer.
    # The LLM should not be instructed to generate a duplicate.
    refute_includes result[:system], "change how often"
    refute_includes result[:system], "preferences_url"
    refute_includes result[:system], "PS here"
  end

  test "reject prompt is brief with no explanation" do
    result = OutreachPromptBuilder.new(user: @user, step: "reject").build

    assert result[:system].include?("Rejection Email")
    assert result[:system].include?("Under 50 words")
    assert result[:system].include?("Do NOT explain why")
    # Reject tool doesn't require subject
    assert_not_includes result[:tool][:input_schema][:properties].keys, :subject
  end

  test "reply prompt handles applicant-initiated emails" do
    thread = [
      { type: :inbound, at: 1.hour.ago, body: "Hi, I just signed up. When will I hear back?" }
    ]

    result = OutreachPromptBuilder.new(user: @user, step: "reply", conversation_thread: thread).build

    assert result[:system].include?("Reply to Applicant-Initiated Email")
    assert result[:system].include?("50-150 words")
    assert result[:user_message].include?("When will I hear back?")
  end

  test "includes screening data in user message" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build

    assert result[:user_message].include?("Affinity Score: 72")
    assert result[:user_message].include?("Tech founder, pro-housing")
  end

  test "includes extracted profile data when present" do
    @user.membership.update!(extracted_profile_data: {
      "occupation" => "Software engineer",
      "civic_interests" => "Housing, transit, education"
    })

    result = OutreachPromptBuilder.new(user: @user, step: "step_2").build

    assert result[:user_message].include?("Software engineer")
    assert result[:user_message].include?("Housing, transit, education")
  end

  test "includes user memories when present" do
    @user.memories.create!(content: "Works at Google on housing tech", confidence: 90, memory_type: "fact")
    @user.memories.create!(content: "Lives in Oakland, commutes to SF", confidence: 80, memory_type: "fact")

    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build

    assert result[:user_message].include?("Works at Google on housing tech")
    assert result[:user_message].include?("Lives in Oakland")
  end

  test "includes voice DNA and email voice rules" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build

    # Voice DNA from GarryVoiceConcern
    assert result[:system].include?("How Garry Actually Sounds")
    # Email voice section
    assert result[:system].include?("Sound like a real person typing quickly in Gmail")
  end

  test "includes corrections section when provided" do
    result = OutreachPromptBuilder.new(
      user: @user,
      step: "step_1",
      corrections: "- Changed greeting\n+ Hey Jane,"
    ).build

    assert result[:system].include?("Admin Corrections")
    assert result[:system].include?("Changed greeting")
  end

  test "works with no screening data" do
    @user.applicant_screening.destroy
    @user.reload

    result = OutreachPromptBuilder.new(user: @user, step: "step_1", screening: nil).build

    assert result[:user_message].include?("Regular User")
    assert_not result[:user_message].include?("Affinity Score")
  end

  test "step_1 includes paraphrased example answers when shared_personal_example is false" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build
    assert result[:system].include?("Garry's Personal Examples")
  end

  test "step_2 omits example answers when shared_personal_example is true" do
    @user.membership.update!(shared_personal_example: true)
    result = OutreachPromptBuilder.new(user: @user, step: "step_2").build
    assert_not result[:system].include?("Garry's Personal Examples")
    assert result[:system].include?("already shared a personal example")
  end

  test "includes self-check section for step emails" do
    result = OutreachPromptBuilder.new(user: @user, step: "step_1").build
    assert result[:system].include?("Final Check")
    assert result[:system].include?("Garry Tan")
    assert result[:system].include?("would actually send")
  end

  test "dynamic step_N validation accepts arbitrary step numbers" do
    # step_99 should be valid
    result = OutreachPromptBuilder.new(user: @user, step: "step_99").build
    assert result[:system].include?("Follow-up (Exchange 99)")
  end
end
